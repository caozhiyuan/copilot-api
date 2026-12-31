import {
  currentSharedSnapshot,
  stageSharedConfig,
  usesSharedConfig,
} from "./shared-config-context"
import consola from "consola"
import { randomBytes } from "node:crypto"
import fs from "node:fs"

import {
  getExchangeRatePerUsd,
  normalizeExchangeRates,
  type ExchangeRatesConfig,
} from "@copilot-api/core/currency"
import { writeFileAtomically } from "../storage/atomic-file"
import {
  normalizeApiKeyRecord,
  normalizeApiKeyRecords,
  reconcileApiKeyRecords,
  type GatewayApiKeyConfig,
} from "./api-key-config"
import { PATHS } from "../storage/paths"
import type {
  AppConfig,
  ContextManagementConfig,
  ProviderConfig,
  ProviderType,
  UpstreamTransportConfig,
} from "@copilot-api/core/types/config"

export type {
  AppConfig,
  CodexReasoningEffort,
  ContextManagementConfig,
  ModelConfig,
  ModelReasoningField,
  ProviderAuthType,
  ProviderConfig,
  ProviderType,
  SmallModelsConfig,
  ToolContentSupportType,
  UpstreamTransportConfig,
} from "@copilot-api/core/types/config"

// A label for admin/UI responses. Never put connection strings in the response.
export function getConfigSourceName(): string {
  return usesSharedConfig() ?
      "postgres:copilot_config.document"
    : PATHS.CONFIG_PATH
}

export const defaultUpstreamTransportConfig = {
  codexCatalogTimeoutMs: 4_000,
  headersTimeoutMs: 5 * 60 * 1000,
  streamInactivityTimeoutMs: 5 * 60 * 1000,
  websocketMaxBufferedBytes: 8 * 1024 * 1024,
  websocketMaxBufferedMessages: 1024,
  websocketOpenTimeoutMs: 30_000,
  websocketPoolIdleTimeoutMs: 270_000,
  zstdMaxOutputBytes: 64 * 1024 * 1024,
} satisfies Required<UpstreamTransportConfig>

export const SUPPORTED_PROVIDER_TYPES = [
  "anthropic",
  "openai-compatible",
  "openai-responses",
  "google",
] as const satisfies ReadonlyArray<ProviderType>

const modelResponsesApiCompactThresholds = {
  "gpt-5.4": 272_000 * 0.8,
  "gpt-5.5": 272_000 * 0.8,
}

export const defaultContextManagement = {
  messages: true,
  responses: false,
} satisfies Required<ContextManagementConfig>

export const defaultOpencodeModelContextWindow = 400_000
const defaultResponsesImageSoftLimit = 45

export const defaultConfig: AppConfig = {
  auth: {
    apiKeyConfigs: [],
  },
  providers: {},
  modelMappings: {
    "codex-auto-review": "codex/codex-auto-review",
    "gpt-reserve": "codex/gpt-reserve",
  },
  smallModels: {
    codex: "gpt-6-luna",
    copilot: "gpt-6-luna",
  },
  showSingleProviderModelSuffix: true,
  contextManagement: defaultContextManagement,
  opencodeModelContextWindow: defaultOpencodeModelContextWindow,
  modelResponsesApiCompactThresholds,
  useMessagesApi: true,
  useResponsesApiWebSocket: true,
  useCopilotChatImageUploads: false,
  useCopilotResponsesImageUploads: false,
  responsesImageSoftLimit: defaultResponsesImageSoftLimit,
  codexMultiAgentV1: false,
  noEncryptedOutputModels: [],
  upstreamTransport: defaultUpstreamTransportConfig,
  useResponsesApiWebSearch: true,
  alphaSearchCodexPriority: true,
  alphaSearchModel: "gpt-6-luna",
  messageApiWebSearchModel: "gpt-6-luna",
}

let cachedConfig: AppConfig | null = null

function normalizeAdminApiKey(adminApiKey: unknown): string | null {
  if (typeof adminApiKey !== "string") {
    if (adminApiKey !== undefined) {
      consola.warn(
        "Invalid auth.adminApiKey config. Expected a non-empty string.",
      )
    }
    return null
  }

  const normalizedAdminApiKey = adminApiKey.trim()
  if (!normalizedAdminApiKey) {
    consola.warn(
      "Invalid auth.adminApiKey config. Expected a non-empty string.",
    )
    return null
  }

  return normalizedAdminApiKey
}

function generateAdminApiKey(): string {
  return randomBytes(32).toString("hex")
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error
}

function ensureConfigFile(): void {
  try {
    fs.accessSync(PATHS.CONFIG_PATH, fs.constants.F_OK)
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw error
    }

    writeFileAtomically(
      PATHS.CONFIG_PATH,
      `${JSON.stringify(defaultConfig, null, 2)}\n`,
    )
  }
}

function readConfigFromDisk(): AppConfig {
  ensureConfigFile()
  const raw = fs.readFileSync(PATHS.CONFIG_PATH, "utf8")
  if (!raw.trim()) {
    writeFileAtomically(
      PATHS.CONFIG_PATH,
      `${JSON.stringify(defaultConfig, null, 2)}\n`,
    )
    return defaultConfig
  }

  try {
    const config = JSON.parse(raw) as AppConfig
    const migrated = migrateApiKeyConfig(config)
    if (migrated !== config) writeConfigToDisk(migrated)
    return migrated
  } catch (error) {
    // Fail closed: falling back to the default config here would let the
    // startup merge overwrite the corrupt file (discarding providers, API
    // keys, and model mappings) and, because the default has no apiKeys,
    // silently disable API key authentication on normal routes.
    const message = `Config file is not valid JSON: ${PATHS.CONFIG_PATH}. Refusing to start with the default config. Fix the JSON syntax or delete the file to regenerate a fresh config.`
    consola.error(message, error)
    throw new Error(message, { cause: error })
  }
}

export function readEditableConfigFromDisk(): AppConfig {
  if (usesSharedConfig())
    return structuredClone(
      migrateProviderAgentModels(
        migrateApiKeyConfig(currentSharedSnapshot().config),
      ).mergedConfig,
    )
  try {
    const raw = fs.readFileSync(PATHS.CONFIG_PATH, "utf8")
    if (!raw.trim()) {
      return {}
    }
    const config = migrateProviderAgentModels(
      JSON.parse(raw) as AppConfig,
    ).mergedConfig
    const migrated = migrateApiKeyConfig(config)
    if (migrated !== config) writeConfigToDisk(migrated)
    return migrated
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return {}
    }
    if (error instanceof SyntaxError) {
      throw new Error(`Config file is not valid JSON: ${PATHS.CONFIG_PATH}`)
    }
    throw error
  }
}

export function writeConfigToDisk(config: AppConfig): void {
  const { mergedConfig } = migrateProviderAgentModels(
    migrateApiKeyConfig(config),
  )
  if (usesSharedConfig()) return stageSharedConfig(mergedConfig)
  writeFileAtomically(
    PATHS.CONFIG_PATH,
    `${JSON.stringify(mergedConfig, null, 2)}\n`,
  )
}

export function setConfiguredApiKeys(apiKeys: Array<string>): Array<string> {
  const editableConfig = readEditableConfigFromDisk()
  const apiKeyConfigs =
    apiKeys.length === 0 ?
      []
    : reconcileApiKeyRecords(editableConfig.auth?.apiKeyConfigs, apiKeys)
  writeConfigToDisk({
    ...editableConfig,
    auth: { ...editableConfig.auth, apiKeyConfigs },
  })
  reloadConfig()
  return apiKeyConfigs.map((entry) => entry.key)
}

function mergeDefaultConfig(inputConfig: AppConfig): {
  mergedConfig: AppConfig
  changed: boolean
} {
  const { mergedConfig: config, changed: agentModelsMigrated } =
    migrateProviderAgentModels(inputConfig)
  const modelMappings = config.modelMappings ?? {}
  const defaultModelMappings = defaultConfig.modelMappings ?? {}
  const extraPrompts = config.extraPrompts ?? {}
  const defaultExtraPrompts = defaultConfig.extraPrompts ?? {}
  const responsesApiCompactThresholds =
    config.modelResponsesApiCompactThresholds ?? {}
  const defaultResponsesApiCompactThresholds =
    defaultConfig.modelResponsesApiCompactThresholds ?? {}
  const modelReasoningEfforts = config.modelReasoningEfforts ?? {}
  const defaultModelReasoningEfforts = defaultConfig.modelReasoningEfforts ?? {}
  const contextManagement = normalizeContextManagementConfig(
    config.contextManagement,
  )
  const {
    changed: upstreamTransportMigrated,
    migrated: migratedUpstreamTransport,
  } = migrateUpstreamTransportConfig(config)

  const upstreamTransport = normalizeUpstreamTransportConfig(
    migratedUpstreamTransport,
  )
  const defaultContextManagementConfig = defaultConfig.contextManagement ?? {}

  const missingModelMappings = Object.keys(defaultModelMappings).filter(
    (model) => !Object.hasOwn(modelMappings, model),
  )
  const missingExtraPromptModels = Object.keys(defaultExtraPrompts).filter(
    (model) => !Object.hasOwn(extraPrompts, model),
  )

  const missingReasoningEffortModels = Object.keys(
    defaultModelReasoningEfforts,
  ).filter((model) => !Object.hasOwn(modelReasoningEfforts, model))
  const missingResponsesApiCompactThresholdModels = Object.keys(
    defaultResponsesApiCompactThresholds,
  ).filter((model) => !Object.hasOwn(responsesApiCompactThresholds, model))
  const missingContextManagementKeys = Object.keys(
    defaultContextManagementConfig,
  ).filter((key) => !Object.hasOwn(contextManagement, key))

  const hasModelMappingChanges = missingModelMappings.length > 0
  const hasExtraPromptChanges = missingExtraPromptModels.length > 0
  const hasReasoningEffortChanges = missingReasoningEffortModels.length > 0
  const hasResponsesApiCompactThresholdChanges =
    missingResponsesApiCompactThresholdModels.length > 0
  const hasContextManagementChanges = missingContextManagementKeys.length > 0
  const hasUpstreamTransportChanges = Object.entries(upstreamTransport).some(
    ([key, value]) =>
      migratedUpstreamTransport[key as keyof UpstreamTransportConfig] !== value,
  )

  if (
    !hasModelMappingChanges
    && !hasExtraPromptChanges
    && !hasReasoningEffortChanges
    && !hasResponsesApiCompactThresholdChanges
    && !hasContextManagementChanges
    && !hasUpstreamTransportChanges
    && !upstreamTransportMigrated
    && !agentModelsMigrated
  ) {
    return { mergedConfig: config, changed: false }
  }

  // The deprecated responsesTransport key is dropped once it is migrated.
  const { responsesTransport: _legacyResponsesTransport, ...persistedConfig } =
    config as LegacyAppConfig

  return {
    mergedConfig: {
      ...persistedConfig,
      modelMappings: {
        ...defaultModelMappings,
        ...modelMappings,
      },
      contextManagement: {
        ...((
          config.contextManagement
          && typeof config.contextManagement === "object"
          && !Array.isArray(config.contextManagement)
        ) ?
          config.contextManagement
        : {}),
        ...defaultContextManagementConfig,
        ...contextManagement,
      },
      extraPrompts: {
        ...defaultExtraPrompts,
        ...extraPrompts,
      },
      modelResponsesApiCompactThresholds: {
        ...defaultResponsesApiCompactThresholds,
        ...responsesApiCompactThresholds,
      },
      modelReasoningEfforts: {
        ...defaultModelReasoningEfforts,
        ...modelReasoningEfforts,
      },
      upstreamTransport: {
        ...migratedUpstreamTransport,
        ...upstreamTransport,
      },
    },
    changed: true,
  }
}

function migrateProviderAgentModels(config: AppConfig): {
  mergedConfig: AppConfig
  changed: boolean
} {
  let migratedProviders: AppConfig["providers"]
  for (const [name, provider] of Object.entries(config.providers ?? {})) {
    if (!Object.hasOwn(provider, "codexModels")) continue
    const { codexModels, ...currentProvider } = provider as ProviderConfig & {
      codexModels?: Array<string>
    }
    migratedProviders ??= { ...config.providers }
    migratedProviders[name] = { agentsModels: codexModels, ...currentProvider }
  }
  return migratedProviders ?
      {
        mergedConfig: { ...config, providers: migratedProviders },
        changed: true,
      }
    : { mergedConfig: config, changed: false }
}

function normalizeContextManagementConfig(
  value: ContextManagementConfig | undefined,
): ContextManagementConfig {
  if (!value || typeof value !== "object") {
    return {}
  }

  return {
    ...(typeof value.messages === "boolean" ?
      { messages: value.messages }
    : {}),
    ...(typeof value.responses === "boolean" ?
      { responses: value.responses }
    : {}),
  }
}

function migrateRetiredRoleModels(config: AppConfig): {
  mergedConfig: AppConfig
  changed: boolean
} {
  const mergedConfig = { ...config }
  let changed = false

  for (const key of [
    "alphaSearchModel",
    "messageApiWebSearchModel",
    "claudeAutoModel",
  ] as const) {
    if (mergedConfig[key] === "gpt-5-mini") {
      mergedConfig[key] = "gpt-6-luna"
      changed = true
    }
  }

  return { mergedConfig, changed }
}

// responsesTransport was renamed to upstreamTransport, and headersTimeoutMsV2
// to headersTimeoutMs, when this block started applying to every upstream HTTP
// transport. Legacy configs are migrated once during the startup merge and the
// old keys are dropped from disk.
interface LegacyAppConfig extends AppConfig {
  responsesTransport?: LegacyUpstreamTransportConfig
}

interface LegacyUpstreamTransportConfig extends UpstreamTransportConfig {
  headersTimeoutMsV2?: number
}

export const migrateUpstreamTransportConfig = (
  config: AppConfig,
): { changed: boolean; migrated: UpstreamTransportConfig } => {
  const legacyBlock = (config as LegacyAppConfig).responsesTransport
  const { headersTimeoutMsV2, ...migrated } = (config.upstreamTransport
    ?? legacyBlock
    ?? {}) as LegacyUpstreamTransportConfig

  const hasLegacyBlock = legacyBlock !== undefined
  const hasLegacyHeadersTimeout = headersTimeoutMsV2 !== undefined
  if (!hasLegacyBlock && !hasLegacyHeadersTimeout) {
    return { changed: false, migrated }
  }

  consola.info(
    "Migrating deprecated transport config: responsesTransport -> upstreamTransport, headersTimeoutMsV2 -> headersTimeoutMs",
  )

  return {
    changed: true,
    migrated:
      migrated.headersTimeoutMs === undefined && hasLegacyHeadersTimeout ?
        { ...migrated, headersTimeoutMs: headersTimeoutMsV2 }
      : migrated,
  }
}

function ensureAdminApiKey(config: AppConfig): {
  mergedConfig: AppConfig
  changed: boolean
} {
  const normalizedAdminApiKey = normalizeAdminApiKey(config.auth?.adminApiKey)
  if (normalizedAdminApiKey) {
    if (config.auth?.adminApiKey === normalizedAdminApiKey) {
      return { mergedConfig: config, changed: false }
    }

    return {
      mergedConfig: {
        ...config,
        auth: {
          ...config.auth,
          adminApiKey: normalizedAdminApiKey,
        },
      },
      changed: true,
    }
  }

  const editableConfig = readEditableConfigFromDisk()
  const { mergedConfig } = mergeDefaultConfig({
    ...editableConfig,
    auth: {
      ...editableConfig.auth,
      adminApiKey: generateAdminApiKey(),
    },
  })

  return { mergedConfig, changed: true }
}

export function mergeConfigWithDefaults(): AppConfig {
  if (usesSharedConfig()) return getConfig()
  const config = readConfigFromDisk()
  const { mergedConfig, changed } = mergeDefaultConfig(config)
  const {
    mergedConfig: mergedConfigWithAdminApiKey,
    changed: adminApiKeyChanged,
  } = ensureAdminApiKey(mergedConfig)
  // Admin key setup may reread the file, so migrate models after it completes.
  const { mergedConfig: migratedConfig, changed: modelsMigrated } =
    migrateRetiredRoleModels(mergedConfigWithAdminApiKey)
  const shouldPersistConfig = changed || adminApiKeyChanged || modelsMigrated

  if (modelsMigrated) {
    consola.info("Migrating retired role models: gpt-5-mini -> gpt-6-luna")
  }

  if (shouldPersistConfig) {
    try {
      writeConfigToDisk(migratedConfig)
    } catch (writeError) {
      if (adminApiKeyChanged) {
        throw writeError
      }

      consola.warn(
        "Failed to write merged default config to config file",
        writeError,
      )
    }
  }

  cachedConfig = migratedConfig
  return migratedConfig
}

// Cache only normalized views of immutable, independently versioned snapshots.
const sharedViews = new WeakMap<AppConfig, AppConfig>()
export function getConfig(): AppConfig {
  if (usesSharedConfig()) {
    const raw = currentSharedSnapshot().config
    let view = sharedViews.get(raw)
    if (!view) {
      const merged = mergeDefaultConfig(migrateApiKeyConfig(raw)).mergedConfig
      const config = migrateRetiredRoleModels(merged).mergedConfig
      // Shared usage is always per client key, including for older stored documents.
      view = { ...config, auth: { ...config.auth, isolateApiKeyUsage: true } }
      sharedViews.set(raw, view)
    }
    return view
  }
  cachedConfig ??= mergeDefaultConfig(readConfigFromDisk()).mergedConfig
  return cachedConfig
}

// Refresh this process on its next read without rewriting defaults to disk.
export function invalidateConfigCache(): void {
  cachedConfig = null
}

export function reloadConfig(): AppConfig {
  return mergeConfigWithDefaults()
}

export function isMessagesApiEnabled(): boolean {
  const config = getConfig()
  return config.useMessagesApi ?? true
}

export function isResponsesApiWebSocketEnabled(): boolean {
  const config = getConfig()
  return config.useResponsesApiWebSocket ?? true
}

export function resolveTokenUsageRetentionDays(value: unknown): number | null {
  if (value === undefined || value === null || value === "") {
    return null
  }

  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    consola.warn(
      "Invalid tokenUsageRetentionDays config. Expected a positive integer, or omit the field to keep all usage history.",
    )
    return null
  }

  return value
}

export function getTokenUsageRetentionDays(
  config: AppConfig = getConfig(),
): number | null {
  return resolveTokenUsageRetentionDays(config.tokenUsageRetentionDays)
}

export function getResponsesImageSoftLimit(): number {
  const limit =
    getConfig().responsesImageSoftLimit ?? defaultResponsesImageSoftLimit
  return Number.isSafeInteger(limit) && limit > 0 ?
      limit
    : defaultResponsesImageSoftLimit
}

export function getOpencodeModelContextWindow(): number {
  return positiveIntegerOrDefault(
    getConfig().opencodeModelContextWindow,
    defaultOpencodeModelContextWindow,
  )
}

// Applies to every upstream HTTP transport (Copilot Chat Completions and
// Messages, Codex Responses, and provider-forwarded requests), not only the
// Responses API.
export function getUpstreamTransportConfig(): Required<UpstreamTransportConfig> {
  return normalizeUpstreamTransportConfig(getConfig().upstreamTransport)
}

export const normalizeUpstreamTransportConfig = (
  configured: UpstreamTransportConfig | undefined,
): Required<UpstreamTransportConfig> => ({
  codexCatalogTimeoutMs: positiveIntegerOrDefault(
    configured?.codexCatalogTimeoutMs,
    defaultUpstreamTransportConfig.codexCatalogTimeoutMs,
  ),
  headersTimeoutMs: positiveIntegerOrDefault(
    configured?.headersTimeoutMs,
    defaultUpstreamTransportConfig.headersTimeoutMs,
  ),
  streamInactivityTimeoutMs: positiveIntegerOrDefault(
    configured?.streamInactivityTimeoutMs,
    defaultUpstreamTransportConfig.streamInactivityTimeoutMs,
  ),
  websocketMaxBufferedBytes: positiveIntegerOrDefault(
    configured?.websocketMaxBufferedBytes,
    defaultUpstreamTransportConfig.websocketMaxBufferedBytes,
  ),
  websocketMaxBufferedMessages: positiveIntegerOrDefault(
    configured?.websocketMaxBufferedMessages,
    defaultUpstreamTransportConfig.websocketMaxBufferedMessages,
  ),
  websocketOpenTimeoutMs: positiveIntegerOrDefault(
    configured?.websocketOpenTimeoutMs,
    defaultUpstreamTransportConfig.websocketOpenTimeoutMs,
  ),
  websocketPoolIdleTimeoutMs: positiveIntegerOrDefault(
    configured?.websocketPoolIdleTimeoutMs,
    defaultUpstreamTransportConfig.websocketPoolIdleTimeoutMs,
  ),
  zstdMaxOutputBytes: positiveIntegerOrDefault(
    configured?.zstdMaxOutputBytes,
    defaultUpstreamTransportConfig.zstdMaxOutputBytes,
  ),
})

const positiveIntegerOrDefault = (value: unknown, fallback: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback

  const normalized = Math.floor(value)
  return normalized > 0 ? normalized : fallback
}

export function getAnthropicApiKey(): string | undefined {
  const config = getConfig()
  return config.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY ?? undefined
}

export function shouldShowSingleProviderModelSuffix(
  config: AppConfig = getConfig(),
): boolean {
  return config.showSingleProviderModelSuffix !== false
}

export function isResponsesApiWebSearchEnabled(): boolean {
  const config = getConfig()
  return config.useResponsesApiWebSearch ?? true
}

export function isAlphaSearchCodexPriorityEnabled(): boolean {
  const config = getConfig()
  return config.alphaSearchCodexPriority ?? true
}

export function getAlphaSearchModel(): string | undefined {
  const model = getConfig().alphaSearchModel ?? "gpt-6-luna"
  return model.trim() || undefined
}

export function getMessageApiWebSearchModel(): string | undefined {
  const config = getConfig()
  const model = config.messageApiWebSearchModel ?? "gpt-6-luna"
  return model && model.trim().length > 0 ? model : undefined
}

export function getClaudeTokenMultiplier(): number {
  const config = getConfig()
  return config.claudeTokenMultiplier ?? 1.15
}

export function getExchangeRates(
  config: AppConfig = getConfig(),
): ExchangeRatesConfig {
  return normalizeExchangeRates(config.exchangeRates)
}

export function getQuotaCurrencyError(keys: unknown, rates: unknown) {
  const effective = normalizeExchangeRates(rates)
  for (const { quota } of normalizeApiKeyRecords(keys)) {
    const currency = quota?.currency
    if (currency && getExchangeRatePerUsd(currency, effective) === undefined)
      return `Cannot remove currency '${currency}' while it is used by an API key spending limit`
  }
  return null
}

// Retain the old field for reference. Presence of the new field, including an
// empty array, means migration has finished and old keys must never be revived.
export function migrateApiKeyConfig(config: AppConfig): AppConfig {
  if (
    !config.auth
    || Object.hasOwn(config.auth, "apiKeyConfigs")
    || !Object.hasOwn(config.auth, "apiKeys")
  )
    return config
  const old = config.auth.apiKeys
  if (
    !Array.isArray(old)
    || old.some((key: unknown) => typeof key !== "string")
  )
    throw new Error("Legacy auth.apiKeys must be an array of strings")
  const apiKeyConfigs = normalizeApiKeyRecords(old)
  return { ...config, auth: { ...config.auth, apiKeyConfigs } }
}

export function upsertConfiguredApiKey(
  value: GatewayApiKeyConfig,
): GatewayApiKeyConfig {
  const key = normalizeApiKeyRecord(value)
  const config = readEditableConfigFromDisk()
  if (
    key.quota?.currency
    && getExchangeRatePerUsd(key.quota.currency, getExchangeRates(config))
      === undefined
  ) {
    throw new Error(
      `Exchange rate for currency '${key.quota.currency}' is not configured`,
    )
  }
  const entries = normalizeApiKeyRecords(config.auth?.apiKeyConfigs)
  if (entries.some((entry) => entry.id !== key.id && entry.key === key.key))
    throw new Error("API key is already configured")
  const index = entries.findIndex((entry) => entry.id === key.id)
  if (index < 0) entries.push(key)
  else entries[index] = key
  writeConfigToDisk({
    ...config,
    auth: { ...config.auth, apiKeyConfigs: entries },
  })
  reloadConfig()
  return key
}

export function removeConfiguredApiKey(id: string): void {
  const config = readEditableConfigFromDisk()
  const entries = normalizeApiKeyRecords(config.auth?.apiKeyConfigs).filter(
    (key) => key.id !== id,
  )
  writeConfigToDisk({
    ...config,
    auth: { ...config.auth, apiKeyConfigs: entries },
  })
  reloadConfig()
}
