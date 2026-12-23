import consola from "consola"
import path from "node:path"
import { createPrimaryPoll } from "@copilot-api/runtime/storage/primary-poll"

import { registerProcessCleanup } from "~/lib/process-cleanup"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { isSqliteRuntimeSupported } from "~/lib/storage/sqlite"

import { setInlineUsageDbPath } from "./db"
import { createConfiguredUsageWorker } from "./configured-operations"
import { UsageWorker, type UsageWorkerClient } from "./worker-client"

const DB_PATH_ENV = "COPILOT_API_SQLITE_DB_PATH"
const INLINE_WORKER_ENV = "COPILOT_API_SQLITE_INLINE"
const DEFAULT_DB_FILENAME = "copilot-api.sqlite"
const WORKER_HEALTHY_WINDOW_MS = 30_000
const INITIAL_WORKER_RESTART_BACKOFF_MS = 1_000
const MAX_WORKER_RESTART_BACKOFF_MS = 30_000

export const usageRuntimeDependencies = {
  now: (): number => Date.now(),
}

let worker: UsageWorkerClient | undefined
let workerCreatedAt = 0
let nextWorkerRestartAt = 0
let workerRestartBackoffMs = 0
let closing: Promise<void> | undefined
let closingWorker = false

const shutdownHooks = new Set<() => void | Promise<void>>()
const resetHooks = new Set<() => void>()

function getDbPath(): string {
  return (
    process.env[DB_PATH_ENV] ?? path.join(PATHS.APP_DIR, DEFAULT_DB_FILENAME)
  )
}

function createUsageWorker(): UsageWorkerClient {
  const dbPath = getDbPath()
  if (process.env[INLINE_WORKER_ENV] === "1") {
    setInlineUsageDbPath(dbPath)
    return createConfiguredUsageWorker(() => setInlineUsageDbPath(null))
  }
  return new UsageWorker(dbPath)
}

function resetWorkerRestartState(): void {
  workerCreatedAt = 0
  nextWorkerRestartAt = 0
  workerRestartBackoffMs = 0
}

export function isTokenUsageStorageEnabled(): boolean {
  return isSqliteRuntimeSupported()
}

export function isUsageStoreClosing(): boolean {
  return closing !== undefined
}

export function isUsageWorkerFailed(): boolean {
  return worker?.failed === true
}

let ledgerPoll: ReturnType<typeof createPrimaryPoll> | undefined

export async function startLedgerAdmission(): Promise<void> {
  ledgerPoll?.stop()
  ledgerPoll = createPrimaryPoll(() =>
    getUsageWorker().execute("checkUsageDatabase"),
  )
  await ledgerPoll.start()
}

export function isLedgerAvailable(): boolean {
  return (
    !!ledgerPoll?.healthy() && !isUsageStoreClosing() && !isUsageWorkerFailed()
  )
}

export function markLedgerWriteFailed(): void {
  ledgerPoll?.fail()
}

export function getUsageStoreHealthStatus(): {
  enabled: boolean
  status: "ok" | "degraded" | "disabled" | "closing"
} {
  const enabled = isTokenUsageStorageEnabled()
  if (!enabled) {
    return { enabled: false, status: "disabled" }
  }
  if (isUsageStoreClosing()) {
    return { enabled: true, status: "closing" }
  }
  if (isUsageWorkerFailed()) {
    return { enabled: true, status: "degraded" }
  }
  return { enabled: true, status: "ok" }
}

export async function getUsageStoreReadiness(): Promise<
  ReturnType<typeof getUsageStoreHealthStatus>
> {
  const health = getUsageStoreHealthStatus()
  if (
    health.status !== "ok"
    || (process.env.COPILOT_API_POSTGRES_URL === undefined
      && process.env.COPILOT_API_REDIS_URL === undefined)
  )
    return health
  try {
    await getUsageWorker().execute("checkUsageDatabase", "readiness")
    // A live probe alone must not advertise readiness before admission recovers.
    return ledgerPoll && !isLedgerAvailable() ?
        { ...health, status: "degraded" }
      : health
  } catch {
    return { enabled: true, status: "degraded" }
  }
}

export function getUsageWorker(): UsageWorkerClient {
  if (closingWorker) throw new Error("SQLite usage store is closing")
  if (worker?.failed) {
    const now = usageRuntimeDependencies.now()
    if (now < nextWorkerRestartAt) {
      return worker
    }

    const previous = worker
    const survivedMs = now - workerCreatedAt
    workerRestartBackoffMs =
      survivedMs >= WORKER_HEALTHY_WINDOW_MS || workerRestartBackoffMs === 0 ?
        INITIAL_WORKER_RESTART_BACKOFF_MS
      : Math.min(workerRestartBackoffMs * 2, MAX_WORKER_RESTART_BACKOFF_MS)
    nextWorkerRestartAt = now + workerRestartBackoffMs
    consola.warn("SQLite usage worker failed; restarting worker")
    void previous.terminate().catch(() => {})
    worker = undefined
  }
  if (!worker) {
    worker = createUsageWorker()
    workerCreatedAt = usageRuntimeDependencies.now()
    registerProcessCleanup(closeUsageStore)
  }
  return worker
}

export function registerUsageStoreShutdownHook(
  hook: () => void | Promise<void>,
): void {
  shutdownHooks.add(hook)
}

export function registerUsageStoreResetHook(hook: () => void): void {
  resetHooks.add(hook)
}

export function closeUsageStore(): Promise<void> {
  ledgerPoll?.stop()
  ledgerPoll = undefined
  closing ??= (async () => {
    for (const hook of shutdownHooks) {
      await hook()
    }

    const current = worker
    // Settlements can still enqueue writes while the poll and worker drain.
    if (current && !current.failed) await current.waitForIdle()
    closingWorker = true
    try {
      if (current && !current.failed) {
        await current.execute("closeUsageDatabase")
      }
    } finally {
      worker = undefined
      resetWorkerRestartState()
      for (const hook of resetHooks) {
        hook()
      }
      await current?.terminate().catch(() => {})
    }
  })().finally(() => {
    closingWorker = false
    closing = undefined
  })
  return closing
}
