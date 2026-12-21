import {
  currentSharedSnapshot,
  usesSharedConfig,
} from "./shared-config-context"
import { createHash } from "node:crypto"
import fs from "node:fs"
import { z } from "zod"

import { DEFAULT_EXCHANGE_RATES } from "@copilot-api/core/currency"
import { PATHS } from "../storage/paths"
import {
  canonicalConfigJson,
  parseConfigContent,
  validateConfigContent,
} from "@copilot-api/core/config-editor"
import {
  ConfigEditorError,
  type ConfigEditorErrorCode,
  type ConfigEditorReply,
} from "@copilot-api/core/config-editor-errors"
import type {
  AppConfigDocument,
  AppConfigSaveResult,
  AppConfigUpdate,
} from "@copilot-api/core/types/admin"
import {
  defaultConfig,
  getConfigSourceName,
  writeConfigToDisk,
} from "./config-store"

export type { AppConfigDocument, AppConfigSaveResult, AppConfigUpdate }

export const configRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/)
const updateSchema = z
  .object({
    content: z.string(),
    revision: configRevisionSchema,
  })
  .strict()

export function getEditorDefaults() {
  return {
    ...defaultConfig,
    claudeTokenMultiplier: 1.15,
    exchangeRates: { ...DEFAULT_EXCHANGE_RATES },
  }
}

function readSource(): { raw: string; exists: boolean } {
  if (usesSharedConfig())
    throw new ConfigEditorError(
      "sharedConsoleRequired",
      "Raw config editor is unavailable with PostgreSQL. Use the gateway Web Console for visual settings.",
    )
  try {
    return { raw: fs.readFileSync(PATHS.CONFIG_PATH, "utf8"), exists: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { raw: "", exists: false }
    }
    throw error
  }
}

export function createConfigRevision(content: string, exists = true): string {
  const shared = usesSharedConfig()
  return createHash("sha256")
    .update(
      shared ?
        `${getConfigSourceName()}:${currentSharedSnapshot().revision}`
      : PATHS.CONFIG_PATH,
    )
    .update(exists ? "\0file\0" : "\0missing\0")
    .update(shared ? canonicalConfigJson(parseConfigContent(content)) : content)
    .digest("hex")
}

export function readAppConfigDocument(): AppConfigDocument {
  const { raw, exists } = readSource()
  return {
    configPath: PATHS.CONFIG_PATH,
    content: raw.trim() ? raw : "{}\n",
    revision: createConfigRevision(raw, exists),
    // This getter fallback is not part of defaultConfig's persisted defaults.
    defaultContent: JSON.stringify(getEditorDefaults()),
  }
}

export function readAppConfigAtRevision(revision: string): AppConfigDocument {
  const parsed = configRevisionSchema.safeParse(revision)
  if (!parsed.success) {
    throw new ConfigEditorError("validation", "Invalid config revision.")
  }
  const document = readAppConfigDocument()
  if (document.revision !== parsed.data) {
    throw new ConfigEditorError(
      "conflict",
      "Config changed on disk. Reload the file before saving or applying it.",
    )
  }
  return document
}

export function writeAppConfigDocument(input: unknown): void {
  const parsed = updateSchema.safeParse(input)
  if (!parsed.success) {
    throw new ConfigEditorError("validation", "Invalid config update.")
  }
  const current = readAppConfigAtRevision(parsed.data.revision)
  const config = validateConfigContent(parsed.data.content, current.content)
  writeConfigToDisk(config)
}

export function validateAppConfigAtRevision(revision: unknown): void {
  if (typeof revision !== "string") {
    throw new ConfigEditorError("validation", "Invalid config revision.")
  }
  const { content } = readAppConfigAtRevision(revision)
  validateConfigContent(content, content)
}

export async function configEditorReply<T>(
  operation: () => T | Promise<T>,
  fallback: ConfigEditorErrorCode,
): Promise<ConfigEditorReply<T>> {
  try {
    return await operation()
  } catch (error) {
    return {
      error: {
        code: error instanceof ConfigEditorError ? error.code : fallback,
        ...(error instanceof ConfigEditorError && error.code === "validation" ?
          { message: error.message }
        : {}),
      },
    }
  }
}
