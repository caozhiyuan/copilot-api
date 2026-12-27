import { z } from "zod"
import consola from "consola"
import { createHash } from "node:crypto"

import {
  isValidCostAmount,
  normalizeCurrencyCode,
} from "@copilot-api/core/currency"
import type {
  ClientKeyOptions,
  ClientKeyOptionsQuery,
  ApiKeyQuotaCurrency,
  ApiKeyRateLimitConfig,
  GatewayApiKeyConfig,
} from "@copilot-api/core/types/api-key"
export type {
  ApiKeyQuotaCurrency,
  ApiKeyQuotaPeriod,
  ApiKeyRateLimitConfig,
  GatewayApiKeyConfig,
} from "@copilot-api/core/types/api-key"

export function normalizeApiKeys(apiKeys: unknown): Array<string> {
  if (!Array.isArray(apiKeys)) {
    if (apiKeys !== undefined) {
      consola.warn("Invalid auth.apiKeys config. Expected an array of strings.")
    }
    return []
  }

  const normalizedKeys = apiKeys
    .filter((key): key is string => typeof key === "string")
    .map((key) => key.trim())
    .filter((key) => key.length > 0)

  if (normalizedKeys.length !== apiKeys.length) {
    consola.warn(
      "Invalid auth.apiKeys entries found. Only non-empty strings are allowed.",
    )
  }

  return [...new Set(normalizedKeys)]
}

export function legacyApiKeyId(key: string): string {
  return (
    "key_"
    + createHash("sha256")
      .update("copilot-api:key:v1\0" + key)
      .digest("hex")
      .slice(0, 32)
  )
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      "Each API key must be a non-empty string or a key configuration",
    )
  }
  return value as Record<string, unknown>
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(field + " must be a non-empty string")
  }
  return value.trim()
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(field + " must be a positive integer")
  }
  return value
}

export function normalizeApiKeyRecord(value: unknown): GatewayApiKeyConfig {
  if (typeof value === "string") {
    const key = nonEmptyString(value, "API key")
    return { id: legacyApiKeyId(key), key }
  }
  const input = record(value)
  const key = nonEmptyString(input.key, "API key")
  const id =
    input.id === undefined ?
      legacyApiKeyId(key)
    : nonEmptyString(input.id, "API key id")
  if (!/^[\w-]{1,128}$/.test(id))
    throw new Error(
      "API key id must contain only letters, digits, underscores, or hyphens",
    )
  const result: GatewayApiKeyConfig = { id, key }
  if (input.name !== undefined)
    result.name = nonEmptyString(input.name, "API key name")
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== "boolean")
      throw new Error("API key enabled must be a boolean")
    result.enabled = input.enabled
  }
  if (input.expiresAt !== undefined) {
    const expiresAt = nonEmptyString(input.expiresAt, "API key expiry")
    if (!Number.isFinite(Date.parse(expiresAt)))
      throw new Error("API key expiry must be a valid date")
    result.expiresAt = new Date(expiresAt).toISOString()
  }
  if (input.allowedModels !== undefined) {
    if (!Array.isArray(input.allowedModels))
      throw new Error("API key allowedModels must be an array")
    result.allowedModels = [
      ...new Set(
        input.allowedModels.map((model: unknown) =>
          nonEmptyString(model, "Allowed model"),
        ),
      ),
    ]
  }
  if (input.quota !== undefined) {
    const quota = record(input.quota)
    if (
      quota.period !== "day"
      && quota.period !== "month"
      && quota.period !== "lifetime"
    ) {
      throw new Error("API key quota period must be day, month, or lifetime")
    }
    if (!isValidCostAmount(quota.amount)) {
      throw new Error(
        "API key amount must be non-negative and fit in cost nanos",
      )
    }
    let currency: ApiKeyQuotaCurrency | undefined
    if (quota.currency !== undefined) {
      const normalizedCurrency = normalizeCurrencyCode(quota.currency)
      if (!normalizedCurrency) {
        throw new Error(
          "API key quota currency must be a 3-letter ISO currency code",
        )
      }
      currency = normalizedCurrency
    }
    result.quota = {
      period: quota.period,
      amount: quota.amount,
      ...(currency ? { currency } : {}),
    }
  }
  if (input.rateLimit !== undefined) {
    const rateLimit = record(input.rateLimit)
    const normalizedRateLimit: ApiKeyRateLimitConfig = {}
    if (rateLimit.rpm !== undefined) {
      normalizedRateLimit.rpm = positiveInteger(
        rateLimit.rpm,
        "API key rateLimit.rpm",
      )
    }
    if (rateLimit.tpm !== undefined) {
      normalizedRateLimit.tpm = positiveInteger(
        rateLimit.tpm,
        "API key rateLimit.tpm",
      )
    }
    if (rateLimit.maxConcurrency !== undefined) {
      normalizedRateLimit.maxConcurrency = positiveInteger(
        rateLimit.maxConcurrency,
        "API key rateLimit.maxConcurrency",
      )
    }
    if (Object.keys(normalizedRateLimit).length > 0) {
      result.rateLimit = normalizedRateLimit
    }
  }
  return result
}

export function normalizeApiKeyRecords(
  value: unknown,
): Array<GatewayApiKeyConfig> {
  if (value === undefined) return []
  if (!Array.isArray(value))
    throw new Error("auth.apiKeyConfigs must be an array")
  const result: Array<GatewayApiKeyConfig> = []
  const keys = new Set<string>()
  const ids = new Set<string>()
  for (const entry of value) {
    if (typeof entry === "string" && !entry.trim()) continue
    const normalized = normalizeApiKeyRecord(entry)
    if (keys.has(normalized.key)) continue
    if (ids.has(normalized.id)) throw new Error("API key ids must be unique")
    keys.add(normalized.key)
    ids.add(normalized.id)
    result.push(normalized)
  }
  return result
}

/** Keep the policies of retained keys when replacing the plain key list. */
export function reconcileApiKeyRecords(
  existing: GatewayApiKeyConfig[] | undefined,
  apiKeys: string[],
): GatewayApiKeyConfig[] {
  const existingByKey = new Map(
    normalizeApiKeyRecords(existing).map((entry) => [entry.key, entry]),
  )
  return normalizeApiKeys(apiKeys).map(
    (key) => existingByKey.get(key) ?? normalizeApiKeyRecord(key),
  )
}

export function isApiKeyActive(
  key: GatewayApiKeyConfig,
  now = Date.now(),
): boolean {
  return (
    key.enabled !== false
    && (key.expiresAt === undefined || Date.parse(key.expiresAt) > now)
  )
}

export const clientKeyOptionsSchema = z.object({
  name: z.string().trim().max(512).default(""),
  limit: z.number().int().min(1).max(100).default(20),
  after: z
    .string()
    .regex(/^[\w-]{1,128}$/)
    .optional(),
  activeOnly: z.boolean().default(false),
})

export function localClientKeyOptions(
  keys: GatewayApiKeyConfig[],
  { name, limit, after = "", activeOnly }: ClientKeyOptionsQuery,
): ClientKeyOptions {
  const needle = name.toLowerCase()
  const now = Date.now()
  const matches = keys.filter(
    (key) =>
      key.id > after
      && (!activeOnly || isApiKeyActive(key, now))
      && (!needle || key.name?.toLowerCase().includes(needle)),
  )
  matches.sort((a, b) =>
    a.id < b.id ? -1
    : a.id > b.id ? 1
    : 0,
  )
  return {
    items: matches.slice(0, limit).map(({ id, name }) => ({ id, name })),
    hasMore: matches.length > limit,
  }
}

export function isApiKeyModelAllowed(
  key: GatewayApiKeyConfig,
  model: string,
  provider = "github-copilot",
): boolean {
  if (key.allowedModels === undefined) return true
  const target = provider + "/" + model
  return key.allowedModels.some((pattern) => {
    const expression =
      "^"
      + pattern
        .split("*")
        .map((part) => part.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"))
        .join(".*")
      + "$"
    const match = new RegExp(expression)
    return match.test(target) || (!pattern.includes("/") && match.test(model))
  })
}
