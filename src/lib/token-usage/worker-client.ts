import { Worker } from "node:worker_threads"

import type { UpstreamQuotaTarget } from "@copilot-api/runtime/http/request-context-store"
import type { ApiKeyQuotaBucket } from "@copilot-api/core/types/api-key"
import type {
  PersistedTokenUsageEvent,
  RequestTiming,
  TokenUsageDailySummary,
  TokenUsageEventsPage,
  TokenUsagePageInput,
  TokenUsagePeriod,
  TokenUsageQuery,
  TokenUsageSessionsPage,
  TokenUsageSummary,
  VideoUsageJob,
} from "@copilot-api/core/types/token-usage"
import type { UpstreamQuotaCooldown } from "./quota-cooldowns-db"

export interface CopilotChatAttachment {
  hash: string
  url: string | null
}

export interface UsageDatabaseOperations {
  writeTokenUsageEvent: (event: PersistedTokenUsageEvent) => Promise<boolean>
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
  writeTokenUsageTiming: (
    timing: Pick<
      RequestTiming,
      "id" | "firstTokenMs" | "durationMs" | "outcome"
    >,
  ) => Promise<void>
  getTokenUsageSummary: (
    period: TokenUsagePeriod,
    nowMs: number,
    query?: TokenUsageQuery,
  ) => Promise<TokenUsageSummary>
  getTokenUsageDailySummary: (
    period: TokenUsagePeriod,
    nowMs: number,
    query?: TokenUsageQuery,
  ) => Promise<TokenUsageDailySummary>
  getTokenUsageEventsPage: (
    input: TokenUsagePageInput,
    nowMs: number,
  ) => Promise<TokenUsageEventsPage>
  getTokenUsageSessionsPage: (
    input: TokenUsagePageInput,
    nowMs: number,
  ) => Promise<TokenUsageSessionsPage>
  pruneTokenUsageEvents: (cutoffMs: number) => Promise<number>
  closeUsageDatabase: () => Promise<void>
  flushApiKeyQuotas: () => Promise<void>
  readQuotaBuckets: (
    dayStartMs: number,
    monthStartMs: number,
  ) => Promise<Array<ApiKeyQuotaBucket>>
  getVideoUsageJob: (
    provider: string,
    requestId: string,
  ) => Promise<VideoUsageJob | undefined>
  saveVideoUsageJob: (
    job: Omit<VideoUsageJob, "settled" | "next_poll_at_ms">,
  ) => Promise<void>
  getDueVideoUsageJobs: (
    provider: string,
    now: number,
    limit: number,
  ) => Promise<Array<VideoUsageJob>>
  deferVideoUsageJob: (
    job: VideoUsageJob,
    nextPollAt: number,
  ) => Promise<boolean>
  stopPollingVideoUsageJob: (job: VideoUsageJob) => Promise<void>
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

export class InlineUsageWorker implements UsageWorkerClient {
  private queue = Promise.resolve()
  private pendingCount = 0
  private idle: PromiseWithResolvers<void> | undefined
  private failure: Error | undefined
  private readonly handlers: UsageDatabaseHandlers
  private readonly onTerminate?: () => void

  constructor(options: {
    handlers: UsageDatabaseHandlers
    onTerminate?: () => void
  }) {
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
      this.queue = this.queue.then(async () => {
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
