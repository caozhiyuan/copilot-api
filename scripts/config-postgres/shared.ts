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
  const url = process.env.COPILOT_API_CONFIG_POSTGRES_URL
  const key = process.env.COPILOT_API_CONFIG_ENCRYPTION_KEY
  if (!url || !key) {
    throw new Error(
      "Set COPILOT_API_CONFIG_POSTGRES_URL and COPILOT_API_CONFIG_ENCRYPTION_KEY",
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
  const url = process.env.COPILOT_API_CONFIG_REDIS_URL
  if (!url) return
  try {
    const { publishConfigRevisionOnce } =
      await import("../../packages/runtime/src/config/config-revision-notifier")
    if (await publishConfigRevisionOnce(url, revision)) return
  } catch {
    // Never expose connection options, config values or credentials.
  }
  console.warn(
    "Configuration saved. Redis notification not confirmed; new requests still read PostgreSQL.",
  )
}
