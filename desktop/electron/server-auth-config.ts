import { z } from 'zod'
import {
  pageLocalClientKeys,
  type ClientKeyPageQuery,
} from '@copilot-api/core/types/api-key'
import {
  CURRENCY_CODE_PATTERN,
  getExchangeRatePerUsd,
  normalizeExchangeRates,
  parseConfiguredExchangeRates,
  sanitizeConfiguredExchangeRates,
} from '@copilot-api/core/currency'
import {
  clientKeyOptionsSchema,
  localClientKeyOptions,
  isApiKeyActive,
  normalizeApiKeyRecord,
  normalizeApiKeyRecords,
  normalizeApiKeys,
} from '@copilot-api/runtime/config/api-key-config'

import {
  readEditableConfigFromDisk,
  writeConfigToDisk,
  type AppConfig,
} from '@copilot-api/runtime/config'
import type {
  ApiKeyQuotaUsage,
  ServerKeysConfig,
  ServerKeysConfigUpdate,
} from '../shared/types/ipc'

const apiKeyRateLimitUsageSchema = z.looseObject({
  requestsInWindow: z.number(),
  tokensInWindow: z.number(),
  activeRequests: z.number(),
  remainingRequests: z.number().nullable(),
  remainingTokens: z.number().nullable(),
  remainingConcurrency: z.number().nullable(),
  requestsResetAt: z.number().nullable(),
  tokensResetAt: z.number().nullable(),
})

const apiKeyQuotaUsageSchema = z.array(
  z.looseObject({
    id: z.string(),
    currency: z.string().regex(CURRENCY_CODE_PATTERN).optional(),
    usedAmount: z.number(),
    remainingAmount: z.number().nullable(),
    resetsAt: z.number().nullable(),
    rateLimit: apiKeyRateLimitUsageSchema.optional(),
  }),
)

export function parseApiKeyQuotaUsage(value: unknown): ApiKeyQuotaUsage[] {
  const usage = apiKeyQuotaUsageSchema.safeParse(value)
  if (!usage.success) throw new Error('Failed to load API key quotas')
  return usage.data
}

export function normalizeAdminApiKey(adminApiKey: unknown): string {
  if (typeof adminApiKey !== 'string') return ''
  return adminApiKey.trim()
}

function serverKeysFromConfig(config: AppConfig): ServerKeysConfig {
  const auth = config.auth
  const exchangeRates = sanitizeConfiguredExchangeRates(config.exchangeRates)
  return {
    apiKeys: normalizeApiKeyRecords(auth?.apiKeyConfigs)
      .filter((key) => isApiKeyActive(key))
      .map((key) => key.key),
    adminApiKey: normalizeAdminApiKey(auth?.adminApiKey),
    ...(auth?.isolateApiKeyUsage === undefined ?
      {}
    : { isolateApiKeyUsage: auth.isolateApiKeyUsage === true }),
    ...(Object.keys(exchangeRates).length > 0 ? { exchangeRates } : {}),
  }
}

export function readServerKeysConfig(): Promise<ServerKeysConfig> {
  return Promise.resolve(serverKeysFromConfig(readEditableConfigFromDisk()))
}

// Merges only the provided auth fields into the latest config on disk, so a
// save does not clobber external updates (CLI auth keys, or a server startup
// regenerating a cleared admin key).
export function writeServerKeysConfig(
  keys: ServerKeysConfigUpdate,
): ServerKeysConfig {
  const editableConfig = readEditableConfigFromDisk()
  const auth = { ...editableConfig.auth }

  if (keys.isolateApiKeyUsage !== undefined) {
    if (typeof keys.isolateApiKeyUsage !== 'boolean')
      throw new Error('Usage isolation must be a boolean')
    auth.isolateApiKeyUsage = keys.isolateApiKeyUsage
  }

  if (keys.apiKeys !== undefined) {
    auth.apiKeyConfigs = normalizeApiKeys(keys.apiKeys).map(
      (key) =>
        normalizeApiKeyRecords(auth.apiKeyConfigs).find(
          (entry) => entry.key === key,
        ) ?? normalizeApiKeyRecord(key),
    )
  }
  if (keys.adminApiKey !== undefined) {
    const adminApiKey = normalizeAdminApiKey(keys.adminApiKey)
    if (adminApiKey) {
      auth.adminApiKey = adminApiKey
    } else {
      delete auth.adminApiKey
    }
  }

  const nextConfig: AppConfig = { ...editableConfig, auth }
  if (keys.exchangeRates !== undefined) {
    const parsedRates =
      keys.exchangeRates === null ?
        null
      : parseConfiguredExchangeRates(keys.exchangeRates)
    const effectiveNextRates = normalizeExchangeRates(parsedRates ?? undefined)
    const referencedKey = normalizeApiKeyRecords(auth.apiKeyConfigs).find(
      (entry) =>
        entry.quota?.currency
        && getExchangeRatePerUsd(entry.quota.currency, effectiveNextRates)
          === undefined,
    )
    if (referencedKey?.quota?.currency) {
      throw new Error(
        `Cannot remove currency '${referencedKey.quota.currency}' while it is used by an API key spending limit`,
      )
    }
    if (parsedRates === null || Object.keys(parsedRates).length === 0) {
      delete nextConfig.exchangeRates
    } else {
      nextConfig.exchangeRates = parsedRates
    }
  }

  writeConfigToDisk(nextConfig)
  return serverKeysFromConfig(nextConfig)
}

export function readManagedApiKeys() {
  return normalizeApiKeyRecords(
    readEditableConfigFromDisk().auth?.apiKeyConfigs,
  )
}

export function readManagedApiKeyOptions(query: unknown) {
  const parsed = clientKeyOptionsSchema.parse(query)
  return localClientKeyOptions(readManagedApiKeys(), parsed)
}

export function readManagedApiKeyPage(query: ClientKeyPageQuery) {
  const config = readEditableConfigFromDisk()
  return {
    ...pageLocalClientKeys(
      normalizeApiKeyRecords(config.auth?.apiKeyConfigs),
      query,
    ),
    isolateApiKeyUsage: config.auth?.isolateApiKeyUsage === true,
    exchangeRates: sanitizeConfiguredExchangeRates(config.exchangeRates),
  }
}
