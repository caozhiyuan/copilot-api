import { z } from "zod"

import {
  getExchangeRatePerUsd,
  isValidCostAmount,
  isValidExchangeRate,
  MAX_EXCHANGE_RATE,
  MIN_EXCHANGE_RATE,
  normalizeCurrencyCode,
  normalizeExchangeRates,
} from "./currency"
import { ConfigEditorError } from "./config-editor-errors"

export type ConfigObject = Record<string, unknown>

const positiveInteger = z.number().int().positive()
const nonEmptyString = z.string().refine((value) => value.trim().length > 0, {
  message: "Must not be empty",
})
const stringMap = z.record(z.string(), z.string())
const reasoningEffort = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
])
const modelReasoningEffort = z.union([reasoningEffort, z.literal("ultra")])
const pricingTier = z.looseObject({
  input: z.number().nonnegative().optional(),
  output: z.number().nonnegative().optional(),
  cachedInput: z.number().nonnegative().optional(),
  cacheCreationInput: z.number().nonnegative().optional(),
  explicitCachedInput: z.number().nonnegative().optional(),
  maxInputTokens: positiveInteger.optional(),
})
const customModelFields = {
  temperature: z.number().optional(),
  topP: z.number().optional(),
  topK: z.number().optional(),
  extraBody: z.record(z.string(), z.unknown()).optional(),
  contextCache: z.boolean().optional(),
  contextWindow: positiveInteger.optional(),
  maxOutputTokens: positiveInteger.optional(),
  inputModalities: z.array(z.enum(["text", "image"])).optional(),
  reasoningEfforts: z.array(modelReasoningEffort).optional(),
  defaultReasoningEffort: modelReasoningEffort.optional(),
  supportPdf: z.boolean().optional(),
  toolContentSupportType: z.array(z.enum(["array", "image", "pdf"])).optional(),
  type: z
    .enum(["anthropic", "openai-compatible", "openai-responses", "google"])
    .optional(),
  reasoningField: z.enum(["reasoning", "reasoning_content"]).optional(),
}

export const customModelSchema = z
  .strictObject(customModelFields)
  .refine(
    (model) => Object.values(model).some((value) => value !== undefined),
    "Set at least one model field.",
  )

const { extraBody: customModelExtraBody, ...customModelDetailFields } =
  customModelFields

export const customModelDetailsSchema = z.object(customModelDetailFields)

function nullableFields<T extends Record<string, z.ZodType>>(fields: T) {
  return Object.fromEntries(
    Object.entries(fields).map(([key, schema]) => [key, schema.nullable()]),
  ) as { [K in keyof T]: z.ZodNullable<T[K]> }
}

export const customModelPatchSchema = z
  .strictObject({
    ...nullableFields(customModelDetailFields),
    extraBody: customModelExtraBody,
  })
  .refine(
    (model) => Object.values(model).some((value) => value !== undefined),
    "Set at least one model field.",
  )

const modelSchema = z.looseObject({
  ...customModelFields,
  pricing: pricingTier
    .extend({
      offPeak: pricingTier.optional(),
      tiers: z.array(pricingTier).optional(),
      peakWindows: z
        .array(
          z.looseObject({
            startMinuteUtc: z.number(),
            endMinuteUtc: z.number(),
            weekdays: z.array(z.number()).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
})
export const upstreamRoutingStrategySchema = z.enum([
  "failover",
  "session-balanced",
])
export const providerApiKeyStrategySchema = z.enum([
  ...upstreamRoutingStrategySchema.options,
  "client-key-balanced",
])
export const providerAccountStrategySchema = z.enum([
  "default",
  "session-balanced",
  "client-key-balanced",
])
const providerSchema = z.looseObject({
  type: z.string().optional(),
  enabled: z.boolean().optional(),
  baseUrl: z.string().optional(),
  modelsDevProviderId: z.string().optional(),
  apiKey: z.string().optional(),
  apiKeys: z.array(nonEmptyString).optional(),
  apiKeyStrategy: providerApiKeyStrategySchema.optional(),
  authType: z
    .enum([
      "authorization",
      "azure-entra",
      "oauth2",
      "x-api-key",
      "x-goog-api-key",
    ])
    .optional(),
  accountId: z.string().optional(),
  accountStrategy: providerAccountStrategySchema.optional(),
  pricingCurrency: z.string().optional(),
  agentsModels: z.array(z.string()).optional(),
  models: z.record(z.string(), modelSchema).optional(),
})

// Validate known fields without stripping future or provider-specific fields.
// The original parsed document is persisted, not Zod's transformed output.
export const appConfigSchema = z
  .looseObject({
    auth: z
      .looseObject({
        apiKeyConfigs: z
          .array(
            z.looseObject({
              id: z.string().regex(/^[\w-]{1,128}$/),
              key: nonEmptyString,
              name: nonEmptyString.optional(),
              enabled: z.boolean().optional(),
              expiresAt: z
                .string()
                .refine(
                  (value) => Number.isFinite(Date.parse(value)),
                  "Invalid expiry date",
                )
                .optional(),
              allowedModels: z.array(nonEmptyString).optional(),
              quota: z
                .looseObject({
                  period: z.enum(["day", "month", "lifetime"]),
                  amount: z
                    .number()
                    .refine(
                      isValidCostAmount,
                      "Amount must be non-negative and fit in cost nanos",
                    ),
                  currency: z
                    .string()
                    .refine(
                      (value) => normalizeCurrencyCode(value) !== null,
                      "API key quota currency must be a 3-letter ISO currency code",
                    )
                    .optional(),
                })
                .optional(),
              rateLimit: z
                .looseObject({
                  rpm: positiveInteger.optional(),
                  tpm: positiveInteger.optional(),
                  maxConcurrency: positiveInteger.optional(),
                })
                .optional(),
            }),
          )
          .optional(),
        adminApiKey: z.string().optional(),
        isolateApiKeyUsage: z.boolean().optional(),
      })
      .optional(),
    providers: z.record(z.string(), providerSchema).optional(),
    modelMappings: z
      .record(
        nonEmptyString,
        z.union([nonEmptyString, z.array(nonEmptyString).min(1)]),
      )
      .optional(),
    listedModelMappings: z.array(nonEmptyString).optional(),
    modelMappingStrategies: z
      .record(nonEmptyString, upstreamRoutingStrategySchema)
      .optional(),
    extraPrompts: stringMap.optional(),
    smallModels: stringMap.optional(),
    showSingleProviderModelSuffix: z.boolean().optional(),
    contextManagement: z
      .looseObject({
        messages: z.boolean().optional(),
        responses: z.boolean().optional(),
      })
      .optional(),
    opencodeModelContextWindow: positiveInteger.optional(),
    modelResponsesApiCompactThresholds: z
      .record(z.string(), positiveInteger)
      .optional(),
    modelReasoningEfforts: z.record(z.string(), reasoningEffort).optional(),
    useMessagesApi: z.boolean().optional(),
    useResponsesApiWebSocket: z.boolean().optional(),
    useCopilotChatImageUploads: z.boolean().optional(),
    useCopilotResponsesImageUploads: z.boolean().optional(),
    responsesImageSoftLimit: positiveInteger.optional(),
    codexMultiAgentV1: z.boolean().optional(),
    noEncryptedOutputModels: z.array(nonEmptyString).optional(),
    upstreamTransport: z
      .looseObject({
        codexCatalogTimeoutMs: positiveInteger.optional(),
        headersTimeoutMs: positiveInteger.optional(),
        streamInactivityTimeoutMs: positiveInteger.optional(),
        websocketMaxBufferedBytes: positiveInteger.optional(),
        websocketMaxBufferedMessages: positiveInteger.optional(),
        websocketOpenTimeoutMs: positiveInteger.optional(),
        websocketPoolIdleTimeoutMs: positiveInteger.optional(),
        zstdMaxOutputBytes: positiveInteger.optional(),
      })
      .optional(),
    anthropicApiKey: z.string().optional(),
    useResponsesApiWebSearch: z.boolean().optional(),
    alphaSearchCodexPriority: z.boolean().optional(),
    alphaSearchModel: z.string().optional(),
    messageApiWebSearchModel: z.string().optional(),
    claudeAutoModel: z.string().optional(),
    claudeSafeguardsModel: z.string().optional(),
    claudeTokenMultiplier: z.number().positive().optional(),
    exchangeRates: z
      .record(z.string(), z.number())
      .superRefine((rates, ctx) => {
        const seen = new Set<string>()
        for (const [rawCode, rate] of Object.entries(rates)) {
          const code = normalizeCurrencyCode(rawCode)
          if (!code || code === "USD") {
            ctx.addIssue({
              code: "custom",
              path: [rawCode],
              message:
                "Exchange rate currency must be a 3-letter ISO code other than USD",
            })
            continue
          }
          if (seen.has(code)) {
            ctx.addIssue({
              code: "custom",
              path: [rawCode],
              message: `Duplicate exchange rate currency '${code}'`,
            })
            continue
          }
          seen.add(code)
          if (!isValidExchangeRate(rate)) {
            ctx.addIssue({
              code: "custom",
              path: [rawCode],
              message: `Exchange rate must be between ${MIN_EXCHANGE_RATE} and ${MAX_EXCHANGE_RATE}`,
            })
          }
        }
      })
      .optional(),
    requestTrace: z
      .strictObject({
        mode: z.enum(["off", "errors", "all"]).optional(),
        retentionDays: positiveInteger.optional(),
      })
      .optional(),
    tokenUsageRetentionDays: positiveInteger.optional(),
  })
  .superRefine((config, ctx) => {
    const keys = config.auth?.apiKeyConfigs
    if (!keys?.length) return
    const effectiveRates = normalizeExchangeRates(config.exchangeRates)
    for (let index = 0; index < keys.length; index++) {
      const rawCurrency = keys[index]?.quota?.currency
      if (!rawCurrency) continue
      const currency = normalizeCurrencyCode(rawCurrency)
      if (
        currency
        && getExchangeRatePerUsd(currency, effectiveRates) === undefined
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["auth", "apiKeyConfigs", index, "quota", "currency"],
          message: `API key quota currency '${currency}' requires an entry in exchangeRates`,
        })
      }
    }
  })

export function isConfigObject(value: unknown): value is ConfigObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function parseConfigContent(content: string): ConfigObject {
  let config: unknown
  try {
    config = JSON.parse(content) as unknown
  } catch {
    // JSON.parse messages can contain pieces of a secret-bearing source line.
    throw new ConfigEditorError(
      "validation",
      "Invalid JSON. Check commas, quotes and brackets.",
    )
  }
  if (!isConfigObject(config)) {
    throw new ConfigEditorError("validation", "Config must be a JSON object.")
  }
  return config
}

// These fields are normalized defensively by the runtime. Only unchanged
// legacy values may bypass strict validation; newly entered values still fail.
function legacyField(path: Array<PropertyKey>): Array<string> | undefined {
  const keys = path.map(String)
  if (keys[0] === "opencodeModelContextWindow") return keys.slice(0, 1)
  if (keys[0] === "contextManagement") return keys.slice(0, 1)
  if (
    keys[0] === "upstreamTransport"
    && [
      "codexCatalogTimeoutMs",
      "headersTimeoutMs",
      "streamInactivityTimeoutMs",
      "websocketMaxBufferedBytes",
      "websocketMaxBufferedMessages",
      "websocketOpenTimeoutMs",
      "websocketPoolIdleTimeoutMs",
      "zstdMaxOutputBytes",
    ].includes(keys[1])
  ) {
    return keys.slice(0, 2)
  }
  return undefined
}

function valueAt(value: unknown, keys: Array<string>): unknown {
  for (const key of keys) {
    if (!isConfigObject(value) || !Object.hasOwn(value, key)) return undefined
    value = value[key]
  }
  return value
}

export function getConfigValidation(
  content: string,
  baselineContent?: string,
): { config: ConfigObject; warnings: Array<string> } {
  const config = parseConfigContent(content)
  const rejectMasks = (value: unknown, path: Array<string>) => {
    if (value === "••••••" && path.some((key) => sensitiveKey.test(key))) {
      throw new ConfigEditorError(
        "validation",
        "Masked credential placeholders cannot be saved.",
      )
    }
    if (Array.isArray(value)) {
      for (const [index, entry] of value.entries()) {
        rejectMasks(
          entry,
          index === 1 && isSensitiveHeaderPair(value) ?
            [...path, "authorization"]
          : path,
        )
      }
    } else if (isConfigObject(value)) {
      for (const [key, entry] of Object.entries(value)) {
        rejectMasks(
          entry,
          key === "value" && isSensitiveNamedHeader(value) ?
            [...path, "authorization"]
          : [...path, key],
        )
      }
    }
  }
  rejectMasks(config, [])
  const result = appConfigSchema.safeParse(config)
  const warnings = new Set<string>()
  if (!result.success) {
    let baseline: ConfigObject | undefined
    try {
      if (baselineContent !== undefined) {
        baseline = parseConfigContent(baselineContent)
      }
    } catch {
      // A corrupt baseline must still be repairable with a valid draft.
    }
    for (const issue of result.error.issues) {
      const path = legacyField(issue.path)
      if (
        path
        && baseline
        && equalConfigValue(valueAt(config, path), valueAt(baseline, path))
      ) {
        warnings.add(path.join("."))
        continue
      }
      throw new ConfigEditorError(
        "validation",
        `${issue.path.map(String).join(".") || "config"}: ${issue.message}`,
      )
    }
  }
  return { config, warnings: [...warnings] }
}

export function validateConfigContent(
  content: string,
  baselineContent?: string,
): ConfigObject {
  return getConfigValidation(content, baselineContent).config
}

export function getConfigValue(config: ConfigObject, path: string): unknown {
  let value: unknown = config
  for (const key of path.split(".")) {
    if (!isConfigObject(value) || !Object.hasOwn(value, key)) return undefined
    value = value[key]
  }
  return value
}

// Only static field paths use dot notation. Model/provider names remain keys
// of an entire record, so dots in their names are never treated as paths.
export function setConfigValue(
  config: ConfigObject,
  path: string,
  value: unknown,
): ConfigObject {
  const next = structuredClone(config)
  const keys = path.split(".")
  const leaf = keys.pop()!
  const parents: Array<[ConfigObject, string]> = []
  let target = next
  for (const key of keys) {
    const existing: unknown =
      Object.hasOwn(target, key) ? target[key] : undefined
    if (value === undefined && !isConfigObject(existing)) return config
    const child = isConfigObject(existing) ? existing : {}
    Object.defineProperty(target, key, {
      value: child,
      writable: true,
      enumerable: true,
      configurable: true,
    })
    parents.push([target, key])
    target = child
  }
  if (value === undefined) {
    if (!Object.hasOwn(target, leaf)) return config
    delete target[leaf]
    // Removing the last override must not leave empty parent objects behind.
    for (const [parent, key] of parents.reverse()) {
      if (Object.keys(target).length) break
      delete parent[key]
      target = parent
    }
  } else {
    Object.defineProperty(target, leaf, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }
  return next
}

// JSONB can reorder nested keys. Both editor revisions and storage authentication
// need stable object ordering while preserving arrays such as failover targets.
export function canonicalConfigJson(config: ConfigObject): string {
  return JSON.stringify(config, (_, value: unknown) =>
    isConfigObject(value) ?
      Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      )
    : value,
  )
}

export function serializeConfig(config: ConfigObject): string {
  return `${JSON.stringify(config, null, 2)}\n`
}

const sensitiveKey =
  /(?:api[-_]?keys?|private[-_]?key|credentials?|token|^tokens|password|secret|^auth|authorization|cookies?)$/i

function isSensitiveNamedHeader(value: ConfigObject): boolean {
  const name = value.name ?? value.key
  return typeof name === "string" && sensitiveKey.test(name)
}

function isSensitiveHeaderPair(value: Array<unknown>): boolean {
  return (
    value.length === 2
    && typeof value[0] === "string"
    && sensitiveKey.test(value[0])
  )
}

export function maskConfigValue(
  value: unknown,
  path: Array<string> = [],
): unknown {
  if (path.some((key) => sensitiveKey.test(key))) {
    return value === undefined ? undefined : "••••••"
  }
  if (Array.isArray(value)) {
    if (isSensitiveHeaderPair(value)) return [value[0], "••••••"]
    return value.map((entry) => maskConfigValue(entry, path))
  }
  if (!isConfigObject(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      maskConfigValue(
        entry,
        key === "value" && isSensitiveNamedHeader(value) ?
          [...path, "authorization"]
        : [...path, key],
      ),
    ]),
  )
}

export interface ConfigChange {
  path: string
  before: unknown
  after: unknown
}

export function getConfigChanges(
  before: ConfigObject,
  after: ConfigObject,
): Array<ConfigChange> {
  const changes: Array<ConfigChange> = []
  const visit = (
    left: unknown,
    right: unknown,
    path: Array<string>,
    sensitive = false,
  ) => {
    if (isConfigObject(left) && isConfigObject(right)) {
      for (const key of new Set([
        ...Object.keys(left),
        ...Object.keys(right),
      ])) {
        visit(
          Object.hasOwn(left, key) ? left[key] : undefined,
          Object.hasOwn(right, key) ? right[key] : undefined,
          [...path, key],
          sensitive
            || (key === "value"
              && (isSensitiveNamedHeader(left)
                || isSensitiveNamedHeader(right))),
        )
      }
    } else if (!equalConfigValue(left, right)) {
      const maskPath = sensitive ? [...path, "authorization"] : path
      changes.push({
        path: path.join("."),
        before: maskConfigValue(left, maskPath),
        after: maskConfigValue(right, maskPath),
      })
    }
  }
  visit(before, after, [])
  return changes
}

export function equalConfigValue(left: unknown, right: unknown): boolean {
  if (isConfigObject(left) && isConfigObject(right)) {
    const keys = Object.keys(left)
    return (
      keys.length === Object.keys(right).length
      && keys.every(
        (key) =>
          Object.hasOwn(right, key) && equalConfigValue(left[key], right[key]),
      )
    )
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length
      && left.every((value, index) => equalConfigValue(value, right[index]))
    )
  }
  return left === right
}

// Merge raw values, never the redacted, dot-separated preview changes. Arrays
// are atomic and model/provider names containing dots remain literal keys.
export function mergeConfigDraft(
  baseline: ConfigObject,
  draft: ConfigObject,
  disk: ConfigObject,
  prefer: "draft" | "disk" = "draft",
): { config: ConfigObject; conflicts: Array<string> } {
  const conflicts: Array<string> = []
  const merge = (
    before: unknown,
    mine: unknown,
    latest: unknown,
    path: Array<string>,
  ): unknown => {
    if (equalConfigValue(mine, before)) return latest
    if (equalConfigValue(latest, before) || equalConfigValue(mine, latest)) {
      return mine
    }
    if (
      isConfigObject(mine)
      && isConfigObject(latest)
      && (before === undefined || isConfigObject(before))
    ) {
      const keys = new Set([...Object.keys(mine), ...Object.keys(latest)])
      const entries: Array<[string, unknown]> = []
      for (const key of keys) {
        const value = merge(
          valueAt(before, [key]),
          valueAt(mine, [key]),
          valueAt(latest, [key]),
          [...path, key],
        )
        if (value !== undefined) entries.push([key, value])
      }
      return Object.fromEntries(entries)
    }
    conflicts.push(path.join("."))
    return prefer === "draft" ? mine : latest
  }
  return {
    config: structuredClone(merge(baseline, draft, disk, []) as ConfigObject),
    conflicts,
  }
}
