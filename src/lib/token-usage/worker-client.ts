import { Worker } from "node:worker_threads"

import type { UpstreamQuotaTarget } from "@copilot-api/runtime/http/request-context-store"
import type { UsageStore } from "./usage-store"
import type { UpstreamQuotaCooldown } from "./quota-cooldowns-db"

export interface CopilotChatAttachment {
  hash: string
  url: string
}

export interface UsageDatabaseOperations extends UsageStore {
  checkUsageDatabase: (mode?: "readiness") => Promise<void>
  readCopilotChatAttachments: (
    accountKey: string,
    hashes: Array<string>,
  ) => Promise<Array<CopilotChatAttachment>>
  saveCopilotChatAttachments: (
    accountKey: string,
    attachments: Array<CopilotChatAttachment>,
  ) => Promise<void>
  deleteCopilotChatAttachments: (
    accountKey: string,
    attachments: Array<CopilotChatAttachment>,
  ) => Promise<void>
  resolveOAuthSessionAccount: (
    provider: string,
    apiKeyId: string,
    sessionId: string | undefined,
    preferredAccountIds: Array<string>,
    target: UpstreamQuotaTarget,
    now: number,
    persist?: boolean,
  ) => Promise<{ accountId?: string; retryAt?: number }>
  readUpstreamQuotaCooldowns: (
    provider: string,
    target: UpstreamQuotaTarget,
    now: number,
  ) => Promise<Array<UpstreamQuotaCooldown>>
  writeUpstreamQuotaCooldown: (
    provider: string,
    credentialId: string,
    target: UpstreamQuotaTarget,
    retryAt: number,
    now: number,
  ) => Promise<void>
  closeUsageDatabase: () => Promise<void>
}

export type UsageOperation = keyof UsageDatabaseOperations
type OperationArgs = {
  [Name in UsageOperation]: Parameters<UsageDatabaseOperations[Name]>
}
type OperationResult = {
  [Name in UsageOperation]: Awaited<ReturnType<UsageDatabaseOperations[Name]>>
}

export type UsageDatabaseHandlers = {
  [Name in UsageOperation]: (
    ...args: OperationArgs[Name]
  ) => Promise<OperationResult[Name]>
}

export type UsageWorkerRequest<Name extends UsageOperation = UsageOperation> = {
  [Key in Name]: { id: number; operation: Key; args: OperationArgs[Key] }
}[Name]

export type UsageWorkerResponse<Name extends UsageOperation = UsageOperation> =
  {
    id: number
  } & (
    { ok: true; value: OperationResult[Name] } | { ok: false; error: string }
  )

interface PendingOperation {
  resolve: (value: OperationResult[UsageOperation]) => void
  reject: (reason: Error) => void
}

export interface UsageWorkerClient {
  execute<Name extends UsageOperation>(
    operation: Name,
    ...args: OperationArgs[Name]
  ): Promise<OperationResult[Name]>
  readonly failed: boolean
  waitForIdle(): Promise<void>
  terminate(): Promise<void>
}

type UsageTask = {
  [Key in UsageOperation]: { operation: Key; args: OperationArgs[Key] }
}[UsageOperation]

// Both transports report errors to the caller inside run(), so a failed
// operation releases its dependents without poisoning the next operation.
function createUsageScheduler(postgres: boolean) {
  let serial = Promise.resolve()
  const pending = new Map<string, Set<Promise<void>>>()

  // Snapshot only earlier writes. Never make later writes wait for a report.
  function submit(
    run: () => Promise<void>,
    after: string,
    ...groups: Array<string>
  ) {
    const prior = pending.get(after)
    const task =
      prior ? Promise.all(prior).then(run) : Promise.resolve().then(run)
    for (const group of groups) {
      if (!group) continue
      const writes = pending.get(group) ?? new Set<Promise<void>>()
      writes.add(task)
      pending.set(group, writes)
    }
    if (groups.length) {
      void task.then(() => {
        for (const group of groups) {
          const writes = pending.get(group)
          writes?.delete(task)
          if (writes?.size === 0) pending.delete(group)
        }
      })
    }
  }

  function video(provider: string, id: string) {
    return JSON.stringify([provider, id])
  }

  return (task: UsageTask, run: () => Promise<void>) => {
    if (postgres) {
      switch (task.operation) {
        case "checkUsageDatabase":
          return submit(run, "")
        case "writeTokenUsageEvent": {
          const [event] = task.args
          const job =
            (
              event.endpoint === "videos_generations"
              && event.provider_name
              && event.upstream_request_id
            ) ?
              video(event.provider_name, event.upstream_request_id)
            : ""
          return submit(
            run,
            job,
            "events",
            "charges",
            event.request_id ? "request:" + event.request_id : "",
            event.api_key_id ? "key:" + event.api_key_id : "",
            job,
            job ? "videos" : "",
          )
        }
        case "writeTokenUsageTiming":
          return submit(run, "request:" + task.args[0].id, "events")
        case "readQuotaBuckets":
          return submit(
            run,
            task.args[2] === undefined ? "charges" : "key:" + task.args[2],
          )
        case "flushApiKeyQuotas":
          return submit(run, "charges")
        case "getTokenUsageSummary":
        case "getTokenUsageDailySummary":
        case "getTokenUsageEventsPage":
        case "getTokenUsageSessionsPage":
          return submit(run, "events")
        case "pruneTokenUsageEvents":
          return submit(run, "events", "events")
        case "getVideoUsageJob":
          return submit(run, video(...task.args))
        case "getDueVideoUsageJobs":
          return submit(run, "videos")
        case "saveVideoUsageJob":
        case "deferVideoUsageJob":
        case "stopPollingVideoUsageJob": {
          const [job] = task.args
          const id = video(job.provider_name, job.request_id)
          return submit(run, id, id, "videos")
        }
      }
    }
    // SQLite (including local affinity and attachment data) stays FIFO.
    // closeUsageStore drains both transports before submitting close.
    serial = serial.then(run)
  }
}

export class InlineUsageWorker implements UsageWorkerClient {
  private readonly schedule: ReturnType<typeof createUsageScheduler>
  private pendingCount = 0
  private idle: PromiseWithResolvers<void> | undefined
  private failure: Error | undefined
  private readonly handlers: UsageDatabaseHandlers
  private readonly onTerminate?: () => void

  constructor(options: {
    handlers: UsageDatabaseHandlers
    postgres?: boolean
    onTerminate?: () => void
  }) {
    this.schedule = createUsageScheduler(options.postgres ?? false)
    this.handlers = options.handlers
    this.onTerminate = options.onTerminate
  }

  execute<Name extends UsageOperation>(
    operation: Name,
    ...args: OperationArgs[Name]
  ): Promise<OperationResult[Name]> {
    if (this.failure) return Promise.reject(this.failure)

    this.pendingCount += 1
    return new Promise<OperationResult[Name]>((resolve, reject) => {
      this.schedule({ operation, args } as UsageTask, async () => {
        try {
          const handler = this.handlers[operation] as (
            ...operationArgs: OperationArgs[Name]
          ) => Promise<OperationResult[Name]>
          resolve(await handler(...args))
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)))
        } finally {
          this.pendingCount -= 1
          if (this.pendingCount === 0) {
            this.idle?.resolve()
            this.idle = undefined
          }
        }
      })
    })
  }

  get failed(): boolean {
    return this.failure !== undefined
  }

  async waitForIdle(): Promise<void> {
    while (this.pendingCount > 0) {
      this.idle ??= Promise.withResolvers<void>()
      await this.idle.promise
    }
  }

  terminate(): Promise<void> {
    this.failure ??= new Error("SQLite inline usage worker terminated")
    this.onTerminate?.()
    return Promise.resolve()
  }
}

export class UsageWorker implements UsageWorkerClient {
  private readonly worker: Worker
  private readonly pending = new Map<number, PendingOperation>()
  private idle: PromiseWithResolvers<void> | undefined
  private nextId = 0
  private failure: Error | undefined

  constructor(dbPath: string) {
    const filename =
      import.meta.url.endsWith(".ts") ? "./worker.ts" : "./usage-worker.js"
    this.worker = new Worker(new URL(filename, import.meta.url), {
      workerData: dbPath,
    })
    this.worker.on("message", (response: UsageWorkerResponse) => {
      const pending = this.pending.get(response.id)
      this.pending.delete(response.id)
      if (response.ok) pending?.resolve(response.value)
      else pending?.reject(new Error(response.error))
      this.unrefWhenIdle()
    })
    this.worker.on("error", (error: unknown) =>
      this.fail(error instanceof Error ? error : new Error(String(error))),
    )
    this.worker.on("exit", (code) =>
      this.fail(new Error(`SQLite usage worker exited with code ${code}`)),
    )
    this.worker.unref()
  }

  execute<Name extends UsageOperation>(
    operation: Name,
    ...args: OperationArgs[Name]
  ): Promise<OperationResult[Name]> {
    if (this.failure) return Promise.reject(this.failure)

    return new Promise((resolve, reject) => {
      const id = this.nextId++
      this.pending.set(id, {
        resolve: (value) => resolve(value as OperationResult[Name]),
        reject,
      })
      this.worker.ref()
      try {
        this.worker.postMessage({
          id,
          operation,
          args,
        } satisfies UsageWorkerRequest<Name>)
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
        this.unrefWhenIdle()
      }
    })
  }

  get failed(): boolean {
    return this.failure !== undefined
  }

  async waitForIdle(): Promise<void> {
    while (this.pending.size > 0) {
      this.idle ??= Promise.withResolvers<void>()
      await this.idle.promise
    }
  }

  async terminate(): Promise<void> {
    await this.worker.terminate()
  }

  private unrefWhenIdle(): void {
    if (this.pending.size > 0) return
    this.worker.unref()
    this.notifyIdle()
  }

  private notifyIdle(): void {
    this.idle?.resolve()
    this.idle = undefined
  }

  private fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    for (const operation of this.pending.values()) operation.reject(error)
    this.pending.clear()
    this.notifyIdle()
  }
}
