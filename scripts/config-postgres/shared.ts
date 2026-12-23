import { readFile } from "node:fs/promises"

import {
  getConfigValue,
  validateConfigContent,
} from "@copilot-api/core/config-editor"

import {
  createPostgresConfigStore,
  PostgresConfigConflictError,
} from "../../packages/runtime/src/config/postgres-config-store"

export function openConfigStoreForCommand() {
  const url = process.env.COPILOT_API_POSTGRES_URL
  const key = process.env.COPILOT_API_CONFIG_ENCRYPTION_KEY
  if (!url || !key) {
    throw new Error(
      "Set COPILOT_API_POSTGRES_URL and COPILOT_API_CONFIG_ENCRYPTION_KEY",
    )
  }
  return createPostgresConfigStore(url, key)
}

export async function readValidatedConfig(
  file: string,
  baseline?: Record<string, unknown>,
) {
  let config: Record<string, unknown>
  try {
    const content = await readFile(file, "utf8")
    config = validateConfigContent(
      content,
      baseline ? JSON.stringify(baseline) : undefined,
    )
  } catch {
    throw new Error(
      "Unable to read or validate the configuration file; check it in the local config editor",
    )
  }
  const adminKey = getConfigValue(config, "auth.adminApiKey")
  if (
    typeof adminKey !== "string"
    || !adminKey.trim()
    || adminKey.trim() !== adminKey
  ) {
    throw new Error(
      "The configuration requires an existing non-empty auth.adminApiKey without surrounding whitespace",
    )
  }
  // No supported unauthenticated fallback for shared configuration.
  return config
}

export function reportConfigCommandError(error: unknown) {
  console.error(
    error instanceof PostgresConfigConflictError ?
      "PostgreSQL configuration already exists or changed; no settings were overwritten"
    : error instanceof Error ? error.message
    : "PostgreSQL configuration command failed",
  )
  process.exitCode = 1
}

// A missing Redis acknowledgement cannot undo an already committed PG update.
export async function announceConfigRevision(revision: number): Promise<void> {
  const url = process.env.COPILOT_API_REDIS_URL
  if (!url) return
  try {
    const { publishConfigRevisionOnce } =
      await import("../../packages/runtime/src/config/config-revision-notifier")
    if (await publishConfigRevisionOnce(url, revision)) return
  } catch {
    // Never expose connection options, config values or credentials.
  }
  console.warn(
    "Configuration saved. Redis notification not confirmed; gateways also check the primary every 30 seconds.",
  )
}

// An absent key list is not a request to delete keys. An explicit replacement
// is an offline operation because config revisions no longer track key edits.
export function splitApplyConfig(
  doc: Record<string, unknown>,
  replaceClientKeys: boolean,
): { config: Record<string, unknown>; records?: unknown[] } {
  const auth = (doc.auth ?? {}) as Record<string, unknown>
  const { apiKeyConfigs, apiKeys, ...otherAuth } = auth
  const modern = Object.hasOwn(auth, "apiKeyConfigs")
  const legacy = Object.hasOwn(auth, "apiKeys")
  if (!replaceClientKeys) {
    if (modern || legacy)
      throw new Error(
        "Remove client key fields or explicitly use --replace-client-keys with all gateways stopped",
      )
    return { config: doc }
  }
  if (modern === legacy) {
    throw new Error(
      "Offline replacement requires exactly one explicit client key array",
    )
  }
  const records = modern ? apiKeyConfigs : apiKeys
  if (
    !Array.isArray(records)
    || (legacy && records.some((key) => typeof key !== "string" || !key.trim()))
  ) {
    throw new Error("Invalid client key array")
  }
  return { config: { ...doc, auth: otherAuth }, records }
}

export async function invalidateClientKeys(
  fingerprints: string[],
): Promise<void> {
  const url = process.env.COPILOT_API_REDIS_URL
  if (!url || !fingerprints.length) return
  try {
    const { createRedisClientKeyCache } =
      await import("@copilot-api/cluster/config/redis-client-key-cache")
    const cache = createRedisClientKeyCache(url)
    try {
      await cache.invalidate(fingerprints)
    } finally {
      await cache.close({ drain: true })
    }
  } catch {
    throw new Error(
      "Configuration saved, but Redis client key invalidation could not be confirmed. Keep gateways stopped and wait for cache entries to expire (1 hour) or clear only the client key cache namespace before restarting. Do not retry assuming the cache was cleared.",
    )
  }
}
