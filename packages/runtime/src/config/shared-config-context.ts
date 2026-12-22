import consola from "consola"
import { timingSafeEqual } from "node:crypto"
import { AsyncLocalStorage } from "node:async_hooks"

import type { GatewayApiKeyConfig } from "@copilot-api/core/types/api-key"
import type { RedisClientKeyCache } from "@copilot-api/cluster/config/redis-client-key-cache"
import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import type { AppConfig } from "@copilot-api/core/types/config"
import type { PostgresConfigStore } from "./postgres-config-store"

type Snapshot = { revision: number; config: AppConfig }
type Scope = { snapshot: Snapshot; writable?: boolean; modified?: boolean }
const contexts = new AsyncLocalStorage<Scope>()
let store: PostgresConfigStore | undefined
let latest: Snapshot | undefined
let keyCache: RedisClientKeyCache | undefined
let notifier:
  | { publish: (revision: number) => void; close: () => Promise<void> }
  | undefined

// Even an empty setting is an explicit (invalid) opt-in, never a fallback.
export const usesSharedConfig = (): boolean =>
  process.env.COPILOT_API_POSTGRES_URL !== undefined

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
    const previous = latest
    const snapshot =
      (await client.readIfChanged(previous?.revision)) ?? previous
    if (!snapshot) throw new Error()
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
    process.env.COPILOT_API_POSTGRES_URL ?? "",
    process.env.COPILOT_API_CONFIG_ENCRYPTION_KEY ?? "",
  )
  const redisUrl = process.env.COPILOT_API_REDIS_URL
  try {
    if (redisUrl !== undefined) {
      const { createRedisClientKeyCache } =
        await import("@copilot-api/cluster/config/redis-client-key-cache")
      keyCache = createRedisClientKeyCache(redisUrl)
    }
    await readPrimary()
  } catch (error) {
    await stopSharedConfig()
    throw error
  }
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
  const cache = keyCache
  keyCache = undefined
  const notifications = notifier
  notifier = undefined
  store = undefined
  latest = undefined
  try {
    await Promise.all([
      notifications?.close(),
      cache?.close({ drain: true }),
    ]).catch(() => {})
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

// A cache entry contains policy only. The bearer lives in this request exactly as
// in file mode; never send it to Redis, diagnostics or a process-global cache.
export async function lookupSharedClientKey(
  bearer: string,
): Promise<GatewayApiKeyConfig | null> {
  const client = requireStore()
  const fingerprint = client.fingerprintClientKey(bearer)
  const cache = keyCache
  let cacheAvailable = Boolean(cache)
  if (cache) {
    try {
      const hit = await cache.read(fingerprint)
      if (hit) return { ...hit, key: bearer }
    } catch {
      cacheAvailable = false
    }
  }
  let record: GatewayApiKeyConfig | null
  try {
    record = await client.lookupClientKey(fingerprint)
  } catch {
    throw new ConfigUnavailableError("Client API key lookup is unavailable.")
  }
  // The database index selects the candidate; authorize only the actual bearer.
  if (record) {
    const current = Buffer.from(record.key)
    const supplied = Buffer.from(bearer)
    if (
      current.length !== supplied.length
      || !timingSafeEqual(current, supplied)
    )
      return null
  }
  if (record && cache && cacheAvailable) {
    const { key: _secret, ...policy } = record
    // Await the bounded write before returning. Delayed background fills after a
    // completed request would needlessly widen the invalidation race.
    await cache.write(fingerprint, policy).catch(() => {})
  }
  return record
}

export function listSharedClientKeys(): Promise<GatewayApiKeyConfig[]> {
  return requireStore()
    .listClientKeys()
    .catch(() => {
      throw new ConfigUnavailableError("Could not list shared Client API keys.")
    })
}

export function hasSharedClientKeys(): Promise<boolean> {
  return requireStore()
    .hasClientKeys()
    .catch(() => {
      throw new ConfigUnavailableError(
        "Could not check shared Client API keys.",
      )
    })
}

function throwMutationError(error: unknown): never {
  if (error instanceof Error && error.name === "PostgresConfigConflictError")
    throw new ConfigEditorError(
      "conflict",
      "Shared configuration changed. Reload and retry.",
    )
  if (error instanceof Error && error.name === "PostgresConfigValidationError")
    throw new ConfigEditorError("validation", error.message)
  throw new ConfigUnavailableError(
    "Could not confirm the shared configuration or Client API key update. Read the current state before retrying.",
  )
}

async function invalidateCommittedKeys(fingerprints: string[]): Promise<void> {
  if (!fingerprints.length || !keyCache) return
  try {
    await keyCache.invalidate(fingerprints)
  } catch {
    throw new ConfigUnavailableError(
      "PostgreSQL committed the Client API key change, but Redis invalidation was not confirmed. The previous policy may remain cached for up to one hour.",
    )
  }
}

export async function upsertSharedClientKey(
  record: GatewayApiKeyConfig,
): Promise<void> {
  const revision = currentSharedSnapshot().revision
  const changed = await requireStore()
    .upsertClientKey(record, revision)
    .catch(throwMutationError)
  await invalidateCommittedKeys(changed)
}

export async function deleteSharedClientKey(id: string): Promise<void> {
  const revision = currentSharedSnapshot().revision
  const changed = await requireStore()
    .deleteClientKey(id, revision)
    .catch(throwMutationError)
  await invalidateCommittedKeys(changed)
}

// Only the legacy management endpoint explicitly replacing the entire list
// materializes keys. Never publish that management-only view as a config snapshot.
export function mutateSharedConfigWithClientKeys<T>(
  operation: () => T | Promise<T>,
): Promise<T> {
  return mutateSharedConfig(operation, true)
}

// Stage updates in a private scope. CAS prevents a superseded request (even one
// authenticated with a now-revoked admin key) from overwriting newer settings.
export async function mutateSharedConfig<T>(
  operation: () => T | Promise<T>,
  replaceKeys = false,
): Promise<T> {
  const client = requireStore()
  const caller = contexts.getStore()
  if (caller?.writable) return operation()
  const snapshot = caller?.snapshot ?? (await readPrimary())
  const baselineKeys = replaceKeys ? await listSharedClientKeys() : undefined
  const initial =
    baselineKeys ?
      {
        ...snapshot,
        config: {
          ...snapshot.config,
          auth: { ...snapshot.config.auth, apiKeyConfigs: baselineKeys },
        },
      }
    : snapshot
  const scope: Scope = { snapshot: initial, writable: true }
  try {
    const value = await contexts.run(scope, operation)
    if (scope.modified) {
      // Config defaults may synthesize an empty array. Never interpret this as
      // a bulk key deletion when an unrelated setting is edited.
      const staged = scope.snapshot.config
      const { apiKeys: _legacy, apiKeyConfigs, ...auth } = staged.auth ?? {}
      const config = { ...staged, auth }
      let revision: number
      let changed: string[] = []
      if (replaceKeys) {
        const result = await client
          .writeWithClientKeys(
            config,
            snapshot.revision,
            apiKeyConfigs ?? [],
            baselineKeys,
          )
          .catch(throwMutationError)
        revision = result.revision
        changed = result.fingerprints
      } else {
        revision = await client
          .write(config, snapshot.revision)
          .catch(throwMutationError)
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
      await invalidateCommittedKeys(changed)
    }
    return value
  } finally {
    scope.writable = false
  }
}
