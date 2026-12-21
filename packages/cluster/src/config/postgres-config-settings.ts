import type { AppConfig } from "@copilot-api/core/types/config"

type Document = Record<string, unknown>
type Check = (value: unknown) => boolean
type Allowlist<T> = Partial<Record<keyof T, Check>>

function isObject(value: unknown): value is Document {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

// PostgreSQL JSONB cannot represent NUL or unpaired UTF-16 surrogates.
const text: Check = (value) =>
  typeof value === "string" && !value.includes("\0") && value.isWellFormed()
const texts: Check = (value) => Array.isArray(value) && value.every(text)
const flag: Check = (value) => typeof value === "boolean"
const numeric: Check = (value) => Number.isFinite(value)

function dictionary(check: Check): Check {
  return (value) =>
    isObject(value)
    && Object.entries(value).every(([key, item]) => text(key) && check(item))
}

// Only move fields with a known public shape. Keep auth, providers (including
// URLs and arbitrary extraBody), prompts and unknown top-level fields encrypted.
const fields = {
  modelMappings: dictionary((target) => text(target) || texts(target)),
  listedModelMappings: texts,
  modelMappingStrategies: dictionary(text),
  smallModels: dictionary(text),
  // Both groups are public in full, including any new subfields.
  contextManagement: isObject,
  upstreamTransport: isObject,
  opencodeModelContextWindow: numeric,
  modelResponsesApiCompactThresholds: dictionary(numeric),
  modelReasoningEfforts: dictionary(text),
  useMessagesApi: flag,
  useResponsesApiWebSocket: flag,
  useCopilotChatImageUploads: flag,
  useCopilotResponsesImageUploads: flag,
  responsesImageSoftLimit: numeric,
  codexMultiAgentV1: flag,
  noEncryptedOutputModels: texts,
  useResponsesApiWebSearch: flag,
  alphaSearchCodexPriority: flag,
  alphaSearchModel: text,
  messageApiWebSearchModel: text,
  claudeAutoModel: text,
  claudeSafeguardsModel: text,
  claudeTokenMultiplier: numeric,
  exchangeRates: dictionary(numeric),
  tokenUsageRetentionDays: numeric,
} satisfies Allowlist<AppConfig>

export function splitSettings(config: Document) {
  const secrets = { ...config }
  const settings: Document = {}
  for (const [name, check] of Object.entries(fields)) {
    if (Object.hasOwn(config, name) && check(config[name])) {
      settings[name] = config[name]
      delete secrets[name]
    }
  }
  return { settings, secrets }
}

// JSONB reorders object keys. Authenticate the same values in a stable order
// on write and read, preserving array order (e.g. model failover priority).
export function configBinding(revision: number, settings: Document): string {
  const canonical = JSON.stringify(settings, (_, value: unknown) =>
    isObject(value) ?
      Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      )
    : value,
  )
  return `copilot-api:postgres-config:settings:v1:${revision}:${canonical}`
}
