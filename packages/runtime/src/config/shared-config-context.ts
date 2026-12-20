import consola from "consola"
import { AsyncLocalStorage } from "node:async_hooks"

import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import type { AppConfig } from "@copilot-api/core/types/config"
import type { PostgresConfigStore } from "./postgres-config-store"

type Snapshot = { revision: number; config: AppConfig }
type Scope = { snapshot: Snapshot; writable?: boolean; modified?: boolean }
const contexts = new AsyncLocalStorage<Scope>()
let store: PostgresConfigStore | undefined
let latest: Snapshot | undefined
let notifier:
  | { publish: (revision: number) => void; close: () => Promise<void> }
  | undefined

// Even an empty setting is an explicit (invalid) opt-in, never a fallback.
export const usesSharedConfig = (): boolean =>
  process.env.COPILOT_API_CONFIG_POSTGRES_URL !== undefined

export function assertFileConfigMode(): void {
  if (usesSharedConfig())
    throw new Error(
      "This local management operation is disabled in shared config mode. Use the gateway admin API or offline config tool.",
    )
}

export class ConfigUnavailableError extends Error {
  constructor(
    message = "Shared configuration is unavailable. Check PostgreSQL and provisioning.",
  ) {
    super(message)
  }
}

function requireStore(): PostgresConfigStore {
  if (!store)
    throw new Error(
      "Shared config must be accessed through a running gateway or the offline config tool.",
    )
  return store
}

function publish(snapshot: Snapshot): void {
  if (!latest || snapshot.revision > latest.revision) latest = snapshot
}

async function readPrimary(): Promise<Snapshot> {
  try {
    const client = requireStore()
    const snapshot = await client.read()
    const config: AppConfig = snapshot.config
    if (!config.auth?.adminApiKey?.trim()) throw new Error()
    if (store !== client) throw new Error()
    publish(snapshot)
    return snapshot
  } catch {
    throw new ConfigUnavailableError()
  }
}

export async function startSharedConfig(): Promise<void> {
  const { createPostgresConfigStore } = await import("./postgres-config-store")
  store = createPostgresConfigStore(
    process.env.COPILOT_API_CONFIG_POSTGRES_URL ?? "",
    process.env.COPILOT_API_CONFIG_ENCRYPTION_KEY ?? "",
  )
  try {
    await readPrimary()
  } catch (error) {
    await stopSharedConfig()
    throw error
  }
  const redisUrl = process.env.COPILOT_API_CONFIG_REDIS_URL
  if (redisUrl) {
    try {
      const { createRedisConfigRevisionNotifier } =
        await import("./config-revision-notifier")
      notifier = createRedisConfigRevisionNotifier(
        redisUrl,
        async (revision) => {
          // Redis only hints. Publish canonical data from the same PG primary
          // used by auth. Zero requests catch-up after a reconnect.
          if (!revision || revision > (latest?.revision ?? 0))
            await readPrimary()
        },
      )
    } catch {
      consola.warn(
        "Shared config notifications unavailable; request authentication still reads PostgreSQL.",
      )
    }
  }
}

export async function stopSharedConfig(): Promise<void> {
  const client = store
  const notifications = notifier
  notifier = undefined
  store = undefined
  latest = undefined
  try {
    await notifications?.close().catch(() => {})
  } finally {
    await client?.close()
  }
}

export function currentSharedSnapshot(): Snapshot {
  const snapshot = contexts.getStore()?.snapshot ?? latest
  if (!snapshot)
    throw new Error(
      "No shared configuration snapshot. Use the gateway or offline config tool instead.",
    )
  return snapshot
}

export async function withFreshSharedConfig<T>(
  operation: () => T,
): Promise<Awaited<T>> {
  return await contexts.run({ snapshot: await readPrimary() }, operation)
}

export function stageSharedConfig(config: AppConfig): void {
  const scope = contexts.getStore()
  if (!scope?.writable)
    throw new Error("Shared config writes require a gateway config mutation.")
  if (!config.auth?.adminApiKey?.trim())
    throw new ConfigEditorError(
      "validation",
      "The shared admin API key must not be empty.",
    )
  scope.snapshot = { ...scope.snapshot, config }
  scope.modified = true
}

// Stage updates in a private scope. CAS prevents a superseded request (even one
// authenticated with a now-revoked admin key) from overwriting newer settings.
export async function mutateSharedConfig<T>(
  operation: () => T | Promise<T>,
): Promise<T> {
  const client = requireStore()
  const caller = contexts.getStore()
  if (caller?.writable) return operation()
  const snapshot = caller?.snapshot ?? (await readPrimary())
  const scope: Scope = { snapshot, writable: true }
  try {
    const value = await contexts.run(scope, operation)
    if (scope.modified) {
      const config = scope.snapshot.config
      let revision: number
      try {
        revision = await client.write({ ...config }, snapshot.revision)
      } catch (error) {
        if (
          error instanceof Error
          && error.name === "PostgresConfigConflictError"
        )
          throw new ConfigEditorError(
            "conflict",
            "Shared configuration changed. Reload and retry.",
          )
        throw new ConfigUnavailableError(
          "Could not confirm shared configuration update. Reload the revision before retrying.",
        )
      }
      const committed = { config, revision }
      publish(committed)
      if (caller) caller.snapshot = committed
      // Notification is an independent best-effort side effect, not part
      // of the PG transaction or its acknowledgement.
      try {
        notifier?.publish(revision)
      } catch {
        consola.warn(
          "Shared config saved; Redis notification was not confirmed.",
        )
      }
    }
    return value
  } finally {
    scope.writable = false
  }
}
