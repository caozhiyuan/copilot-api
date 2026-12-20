import { Hono } from "hono"
import { z } from "zod"

import {
  getExchangeRatePerUsd,
  normalizeExchangeRates,
  parseConfiguredExchangeRates,
  sanitizeConfiguredExchangeRates,
  type ExchangeRatesConfig,
} from "@copilot-api/core/currency"
import { createApiKeyQuotaUsageReader } from "~/lib/auth/api-key-quota-runtime"
import { getApiKeyRateLimitUsage } from "~/lib/auth/api-key-rate-limit"
import {
  getConfig,
  getExchangeRates,
  readEditableConfigFromDisk,
  removeConfiguredApiKey,
  upsertConfiguredApiKey,
  writeConfigToDisk,
} from "@copilot-api/runtime/config"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import { usesSharedConfig } from "@copilot-api/runtime/config/shared-config-context"
import { adminKeyRotationRoutes } from "./admin-key-rotation"
import {
  isApiKeyActive,
  normalizeApiKeyRecord,
  normalizeApiKeyRecords,
  normalizeApiKeys,
} from "@copilot-api/runtime/config/api-key-config"
import { reloadServerConfig } from "~/services/config-reload"
import { forwardError } from "~/lib/http/error"
import type {
  ServerKeysConfig,
  ServerKeysConfigUpdate,
} from "@copilot-api/core/types/admin"
import type { AppConfig } from "@copilot-api/core/types/config"
import type {
  ApiKeyQuotaUsage,
  GatewayApiKeyConfig,
} from "@copilot-api/core/types/api-key"

const serverKeysUpdateSchema: z.ZodType<ServerKeysConfigUpdate> = z
  .object({
    apiKeys: z.array(z.string()).optional(),
    adminApiKey: z.string().nullable().optional(),
    isolateApiKeyUsage: z.boolean().optional(),
    exchangeRates: z.record(z.string(), z.number()).nullable().optional(),
  })
  .strict()

function buildServerKeysConfig(): ServerKeysConfig {
  const config = readEditableConfigFromDisk()
  const auth = config.auth
  const adminApiKey =
    !usesSharedConfig() && typeof auth?.adminApiKey === "string" ?
      auth.adminApiKey.trim()
    : ""
  const exchangeRates = sanitizeConfiguredExchangeRates(config.exchangeRates)
  return {
    apiKeys: normalizeApiKeyRecords(auth?.apiKeyConfigs)
      .filter((key) => isApiKeyActive(key))
      .map((key) => key.key),
    adminApiKey,
    ...(auth?.isolateApiKeyUsage === undefined ?
      {}
    : { isolateApiKeyUsage: auth.isolateApiKeyUsage === true }),
    ...(Object.keys(exchangeRates).length > 0 ? { exchangeRates } : {}),
  }
}

function readManagedKeys(): Array<GatewayApiKeyConfig> {
  return normalizeApiKeyRecords(
    readEditableConfigFromDisk().auth?.apiKeyConfigs,
  )
}

export const apiKeyUsageRoutes = new Hono()
apiKeyUsageRoutes.get("/", async (c) => {
  const keys = normalizeApiKeyRecords(getConfig().auth?.apiKeyConfigs)
  const readUsage = createApiKeyQuotaUsageReader()
  const usage: Array<ApiKeyQuotaUsage> = await Promise.all(
    keys.map(async (key) => {
      let quotaUsage: Omit<ApiKeyQuotaUsage, "id">
      try {
        quotaUsage = await readUsage(key)
      } catch (error) {
        if (key.quota) throw error
        quotaUsage = {
          currency: "USD",
          usedAmount: 0,
          remainingAmount: null,
          resetsAt: null,
        }
      }
      return {
        id: key.id,
        ...quotaUsage,
        ...(key.rateLimit ?
          { rateLimit: await getApiKeyRateLimitUsage(key) }
        : {}),
      }
    }),
  )
  return c.json(usage)
})

export const apiKeyAdminRoutes = new Hono()

apiKeyAdminRoutes.route("/usage", apiKeyUsageRoutes)
apiKeyAdminRoutes.route("/admin-key-rotation", adminKeyRotationRoutes)

apiKeyAdminRoutes.get("/", (c) => {
  try {
    return c.json(readManagedKeys())
  } catch (error) {
    return forwardError(c, error)
  }
})

apiKeyAdminRoutes.put("/", async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json(
      {
        error: {
          message: "Invalid JSON request body.",
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  let record: GatewayApiKeyConfig
  try {
    record = normalizeApiKeyRecord(body)
  } catch (error) {
    return c.json(
      {
        error: {
          message: error instanceof Error ? error.message : String(error),
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  try {
    const mutationError = await withConfigMutation(() => {
      if (
        readManagedKeys().some(
          (entry) => entry.id !== record.id && entry.key === record.key,
        )
      ) {
        return "API key is already configured"
      }
      if (
        record.quota?.currency
        && getExchangeRatePerUsd(
          record.quota.currency,
          getExchangeRates(readEditableConfigFromDisk()),
        ) === undefined
      ) {
        return `Exchange rate for currency '${record.quota.currency}' is not configured`
      }
      upsertConfiguredApiKey(record)
      return null
    })
    if (mutationError) {
      return c.json(
        {
          error: {
            message: mutationError,
            type: "invalid_request_error",
          },
        },
        400,
      )
    }
    await reloadServerConfig()
    return c.json(readManagedKeys())
  } catch (error) {
    return forwardError(c, error)
  }
})

apiKeyAdminRoutes.delete("/:id", async (c) => {
  const id = c.req.param("id").trim()
  if (!id) {
    return c.json(
      {
        error: {
          message: "API key id is required.",
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  try {
    await withConfigMutation(() => removeConfiguredApiKey(id))
    await reloadServerConfig()
    return c.json(readManagedKeys())
  } catch (error) {
    return forwardError(c, error)
  }
})

apiKeyAdminRoutes.get("/server-keys", (c) => {
  try {
    return c.json(buildServerKeysConfig())
  } catch (error) {
    return forwardError(c, error)
  }
})

apiKeyAdminRoutes.put("/server-keys", async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json(
      {
        error: {
          message: "Invalid JSON request body.",
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  const parsed = serverKeysUpdateSchema.safeParse(body)
  if (!parsed.success) {
    return c.json(
      {
        error: {
          message:
            parsed.error.issues[0]?.message ?? "Invalid server keys update.",
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  if (usesSharedConfig() && parsed.data.adminApiKey !== undefined)
    return c.json({ error: { type: "use_admin_key_rotation" } }, 409)

  let parsedExchangeRates: ExchangeRatesConfig | null | undefined
  if (parsed.data.exchangeRates === null) {
    parsedExchangeRates = null
  } else if (parsed.data.exchangeRates !== undefined) {
    try {
      parsedExchangeRates = parseConfiguredExchangeRates(
        parsed.data.exchangeRates,
      )
    } catch (error) {
      return c.json(
        {
          error: {
            message:
              error instanceof Error ?
                error.message
              : "Invalid exchange rates.",
            type: "invalid_request_error",
          },
        },
        400,
      )
    }
  }

  try {
    const mutationError = await withConfigMutation(() => {
      const editableConfig = readEditableConfigFromDisk()
      const auth = { ...editableConfig.auth }
      const update = parsed.data

      if (update.isolateApiKeyUsage !== undefined) {
        auth.isolateApiKeyUsage = update.isolateApiKeyUsage
      }
      if (update.apiKeys !== undefined) {
        const existing = normalizeApiKeyRecords(auth.apiKeyConfigs)
        auth.apiKeyConfigs = normalizeApiKeys(update.apiKeys).map(
          (key) =>
            existing.find((entry) => entry.key === key)
            ?? normalizeApiKeyRecord(key),
        )
      }
      if (update.adminApiKey !== undefined) {
        const adminApiKey =
          typeof update.adminApiKey === "string" ?
            update.adminApiKey.trim()
          : ""
        if (adminApiKey) {
          auth.adminApiKey = adminApiKey
        } else {
          delete auth.adminApiKey
        }
      }

      const nextConfig: AppConfig = { ...editableConfig, auth }
      if (parsedExchangeRates !== undefined) {
        const effectiveNextRates = normalizeExchangeRates(
          parsedExchangeRates ?? undefined,
        )
        const referencedKey = normalizeApiKeyRecords(auth.apiKeyConfigs).find(
          (entry) =>
            entry.quota?.currency
            && getExchangeRatePerUsd(entry.quota.currency, effectiveNextRates)
              === undefined,
        )
        if (referencedKey?.quota?.currency) {
          return `Cannot remove currency '${referencedKey.quota.currency}' while it is used by an API key spending limit`
        }
        if (
          parsedExchangeRates === null
          || Object.keys(parsedExchangeRates).length === 0
        ) {
          delete nextConfig.exchangeRates
        } else {
          nextConfig.exchangeRates = parsedExchangeRates
        }
      }

      writeConfigToDisk(nextConfig)
      return null
    })
    if (mutationError) {
      return c.json(
        {
          error: {
            message: mutationError,
            type: "invalid_request_error",
          },
        },
        400,
      )
    }
    await reloadServerConfig()
    return c.json(buildServerKeysConfig())
  } catch (error) {
    return forwardError(c, error)
  }
})
