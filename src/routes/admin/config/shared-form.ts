import {
  equalConfigValue,
  getConfigValue,
  parseConfigContent,
  setConfigValue,
  validateConfigContent,
  type ConfigObject,
} from "@copilot-api/core/config-editor"
import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import type { AppConfigDocument } from "@copilot-api/core/types/admin"
import {
  createConfigRevision,
  getEditorDefaults,
} from "@copilot-api/runtime/config/config-document"
import {
  getConfigSourceName,
  getQuotaCurrencyError,
  migrateUpstreamTransportConfig,
} from "@copilot-api/runtime/config/config-store"
import {
  currentSharedSnapshot,
  listSharedClientKeys,
  stageSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import { z } from "zod"

// Explicit allowlist, not a redacted full document. Adding a field to the
// local editor must not automatically expose it (or its siblings) over HTTP.
const formPaths = [
  "modelMappings",
  "modelMappingStrategies",
  "listedModelMappings",
  "useMessagesApi",
  "useResponsesApiWebSocket",
  "useCopilotChatImageUploads",
  "useCopilotResponsesImageUploads",
  "responsesImageSoftLimit",
  "opencodeModelContextWindow",
  "codexMultiAgentV1",
  "claudeTokenMultiplier",
  "exchangeRates",
  "tokenUsageRetentionDays",
  "smallModels",
  "claudeAutoModel",
  "claudeSafeguardsModel",
  "modelReasoningEfforts",
  "noEncryptedOutputModels",
  "extraPrompts",
  "useResponsesApiWebSearch",
  "alphaSearchCodexPriority",
  "alphaSearchModel",
  "messageApiWebSearchModel",
  "upstreamTransport.codexCatalogTimeoutMs",
  "upstreamTransport.headersTimeoutMs",
  "upstreamTransport.streamInactivityTimeoutMs",
  "upstreamTransport.websocketOpenTimeoutMs",
  "upstreamTransport.websocketPoolIdleTimeoutMs",
  "upstreamTransport.websocketMaxBufferedBytes",
  "upstreamTransport.websocketMaxBufferedMessages",
  "upstreamTransport.zstdMaxOutputBytes",
] as const

function withCurrentTransport(source: ConfigObject): ConfigObject {
  const { changed, migrated } = migrateUpstreamTransportConfig(source)
  if (!changed) return source
  const { responsesTransport: _legacy, ...rest } = source
  return { ...rest, upstreamTransport: migrated }
}

export function projectSharedForm(source: ConfigObject) {
  const current = withCurrentTransport(source)
  let projected: ConfigObject = {}
  for (const path of formPaths) {
    const value = getConfigValue(current, path)
    if (value !== undefined) projected = setConfigValue(projected, path, value)
  }
  return projected
}

export function readSharedForm(): AppConfigDocument {
  const { config } = currentSharedSnapshot()
  const content = JSON.stringify(projectSharedForm({ ...config }), null, 2)
  return {
    formOnly: true,
    configPath: getConfigSourceName(),
    content,
    revision: createConfigRevision(content),
    defaultContent: JSON.stringify(projectSharedForm(getEditorDefaults())),
  }
}

const formUpdate = z.strictObject({
  revision: z.string(),
  content: z.string(),
})

// Invoked inside withConfigMutation so the authenticated request snapshot is
// also the expected PG revision at commit. Never reconstruct the full document
// from the client-provided form.
export async function writeSharedForm(input: unknown): Promise<void> {
  const result = formUpdate.safeParse(input)
  if (!result.success)
    throw new ConfigEditorError("validation", "Invalid form update.")
  const current = readSharedForm()
  if (result.data.revision !== current.revision)
    throw new ConfigEditorError("conflict")
  const config = { ...currentSharedSnapshot().config }
  const requested = parseConfigContent(result.data.content)
  const keys =
    equalConfigValue(config.exchangeRates, requested.exchangeRates) ? undefined
    : await listSharedClientKeys()
  const updated = mergeSharedForm(
    config,
    result.data.content,
    current.content,
    keys,
  )
  if (updated !== config) stageSharedConfig(updated)
}

export function mergeSharedForm(
  original: ConfigObject,
  content: string,
  baseline: string,
  keys = getConfigValue(original, "auth.apiKeyConfigs"),
): ConfigObject {
  const requested = parseConfigContent(content)
  if (!equalConfigValue(requested, projectSharedForm(requested)))
    throw new ConfigEditorError(
      "validation",
      "Unsupported shared configuration field.",
    )
  validateConfigContent(content, baseline)
  if (!equalConfigValue(original.exchangeRates, requested.exchangeRates)) {
    const error = getQuotaCurrencyError(keys, requested.exchangeRates)
    if (error) throw new ConfigEditorError("validation", error)
  }

  // Only persist legacy transport migration when editing this group.
  const transportChanged = !equalConfigValue(
    parseConfigContent(baseline).upstreamTransport,
    requested.upstreamTransport,
  )
  let config = transportChanged ? withCurrentTransport(original) : original
  for (const path of formPaths) {
    if (!transportChanged && path.startsWith("upstreamTransport.")) continue
    const value = getConfigValue(requested, path)
    if (equalConfigValue(getConfigValue(config, path), value)) continue
    config = setConfigValue(config, path, value)
  }
  return config
}
