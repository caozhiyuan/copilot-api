import { Hono, type Context } from "hono"
import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import { z } from "zod"

import {
  getExchangeRatePerUsd,
  parseConfiguredExchangeRates,
  sanitizeConfiguredExchangeRates,
  type ExchangeRatesConfig,
} from "@copilot-api/core/currency"
import { createApiKeyQuotaUsageReader } from "~/lib/auth/api-key-quota-runtime"
import {
  getApiKeyRateLimitUsage,
  removeApiKeyRateLimitKey,
} from "~/lib/auth/api-key-rate-limit"
import {
  getConfig,
  getExchangeRates,
  getQuotaCurrencyError,
  readEditableConfigFromDisk,
  removeConfiguredApiKey,
  upsertConfiguredApiKey,
  writeConfigToDisk,
} from "@copilot-api/runtime/config"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import {
  deleteSharedClientKey,
  listSharedClientKeys,
  listSharedClientKeyOptions,
  listSharedClientKeysPage,
  listSharedClientKeysByIds,
  upsertSharedClientKey,
  usesSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import { adminKeyRotationRoutes } from "./admin-key-rotation"
import {
  clientKeyOptionsSchema,
  localClientKeyOptions,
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
import { pageLocalClientKeys } from "@copilot-api/core/types/api-key"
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

function forwardKeyError(c: Context, error: unknown) {
  if (error instanceof ConfigEditorError && error.code === "validation") {
    return c.json(
      { error: { message: error.message, type: "invalid_request_error" } },
      400,
    )
  }
  return forwardError(c, error)
}

function buildServerKeysConfig(): ServerKeysConfig {
  const config = readEditableConfigFromDisk()
  const shared = usesSharedConfig()
  const auth = shared ? getConfig().auth : config.auth
  const adminApiKey =
    !shared && typeof auth?.adminApiKey === "string" ?
      auth.adminApiKey.trim()
    : ""
  const exchangeRates = sanitizeConfiguredExchangeRates(config.exchangeRates)
  return {
    apiKeys:
      shared ?
        []
      : normalizeApiKeyRecords(auth?.apiKeyConfigs)
          .filter((key) => isApiKeyActive(key))
          .map((key) => key.key),
    adminApiKey,
    ...(auth?.isolateApiKeyUsage === undefined ?
      {}
    : { isolateApiKeyUsage: auth.isolateApiKeyUsage === true }),
    ...(Object.keys(exchangeRates).length > 0 ? { exchangeRates } : {}),
  }
}

function readManagedKeys(): Promise<Array<GatewayApiKeyConfig>> {
  if (usesSharedConfig()) return listSharedClientKeys()
  return Promise.resolve(
    normalizeApiKeyRecords(readEditableConfigFromDisk().auth?.apiKeyConfigs),
  )
}

const pageSchema = z.object({
  page: z.coerce.number().int().min(1).max(2147483647).default(1),
  pageSize: z.coerce
    .number()
    .refine((size) => [20, 50, 100].includes(size))
    .default(20),
  name: z.string().trim().max(512).default(""),
})
const usageIdsSchema = z
  .object({ ids: z.array(z.string().regex(/^[\w-]{1,128}$/)).max(100) })
  .strict()

async function keyUsage(
  keys: Array<GatewayApiKeyConfig>,
  ids?: Array<string>,
): Promise<Array<ApiKeyQuotaUsage>> {
  const readUsage = createApiKeyQuotaUsageReader(ids)
  return Promise.all(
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
}

export const apiKeyUsageRoutes = new Hono()
apiKeyUsageRoutes.get("/", async (c) => {
  try {
    const keys =
      usesSharedConfig() ?
        await listSharedClientKeys()
      : normalizeApiKeyRecords(getConfig().auth?.apiKeyConfigs)
    return c.json(await keyUsage(keys))
  } catch (error) {
    return forwardError(c, error)
  }
})

apiKeyUsageRoutes.post("/", async (c) => {
  const parsed = usageIdsSchema.safeParse(
    await c.req.json<unknown>().catch(() => null),
  )
  if (!parsed.success)
    return c.json(
      {
        error: {
          type: "invalid_request_error",
          message: "Expected at most 100 client key IDs.",
        },
      },
      400,
    )
  const ids = new Set(parsed.data.ids)
  if (ids.size === 0) return c.json([])
  try {
    const keys =
      usesSharedConfig() ?
        await listSharedClientKeysByIds([...ids])
      : normalizeApiKeyRecords(getConfig().auth?.apiKeyConfigs).filter((key) =>
          ids.has(key.id),
        )
    return c.json(await keyUsage(keys, [...ids]))
  } catch (error) {
    return forwardError(c, error)
  }
})

export const apiKeyAdminRoutes = new Hono()

apiKeyAdminRoutes.route("/usage", apiKeyUsageRoutes)
apiKeyAdminRoutes.route("/admin-key-rotation", adminKeyRotationRoutes)

apiKeyAdminRoutes.get("/", async (c) => {
  try {
    return c.json(await readManagedKeys())
  } catch (error) {
    return forwardError(c, error)
  }
})

apiKeyAdminRoutes.get("/options", async (c) => {
  const { limit, activeOnly, ...params } = c.req.query()
  const query = clientKeyOptionsSchema.safeParse({
    ...params,
    limit: limit === undefined ? undefined : Number(limit),
    activeOnly:
      activeOnly === "true" ? true
      : activeOnly === "false" ? false
      : activeOnly,
  })
  if (!query.success)
    return c.json(
      {
        error: {
          type: "invalid_request_error",
          message: "Invalid client key options query.",
        },
      },
      400,
    )
  try {
    return c.json(
      usesSharedConfig() ?
        await listSharedClientKeyOptions(query.data)
      : localClientKeyOptions(
          normalizeApiKeyRecords(getConfig().auth?.apiKeyConfigs),
          query.data,
        ),
    )
  } catch (error) {
    return forwardError(c, error)
  }
})

apiKeyAdminRoutes.get("/page", async (c) => {
  const query = pageSchema.safeParse(c.req.query())
  if (!query.success)
    return c.json(
      {
        error: {
          type: "invalid_request_error",
          message: "Invalid client key page or search.",
        },
      },
      400,
    )
  try {
    const config = getConfig()
    const page =
      usesSharedConfig() ?
        await listSharedClientKeysPage(query.data)
      : pageLocalClientKeys(
          normalizeApiKeyRecords(config.auth?.apiKeyConfigs),
          query.data,
        )
    return c.json({
      ...page,
      ...(usesSharedConfig() && { usageIsolationLocked: true }),
      isolateApiKeyUsage: config.auth?.isolateApiKeyUsage,
      exchangeRates: sanitizeConfiguredExchangeRates(config.exchangeRates),
    })
  } catch (error) {
    return forwardError(c, error)
  }
})

apiKeyAdminRoutes.get("/item/:id", async (c) => {
  c.header("Cache-Control", "no-store")
  try {
    const id = c.req.param("id")
    const key =
      usesSharedConfig() ?
        (await listSharedClientKeysByIds([id]))[0]
      : normalizeApiKeyRecords(getConfig().auth?.apiKeyConfigs).find(
          (entry) => entry.id === id,
        )
    return key ?
        c.json(key)
      : c.json(
          { error: { type: "not_found", message: "Client key not found." } },
          404,
        )
  } catch (error) {
    return forwardError(c, error)
  }
})

function keysAfterMutation(c: Context) {
  return c.req.header("Prefer") === "return=minimal" ?
      Promise.resolve([])
    : readManagedKeys()
}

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
    if (usesSharedConfig()) {
      await upsertSharedClientKey(record)
      return c.json(await keysAfterMutation(c))
    }
    const mutationError = await withConfigMutation(() => {
      if (
        normalizeApiKeyRecords(
          readEditableConfigFromDisk().auth?.apiKeyConfigs,
        ).some((entry) => entry.id !== record.id && entry.key === record.key)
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
    return c.json(await keysAfterMutation(c))
  } catch (error) {
    return forwardKeyError(c, error)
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
    if (usesSharedConfig()) {
      await deleteSharedClientKey(id)
      if (process.env.COPILOT_API_REDIS_URL === undefined)
        removeApiKeyRateLimitKey(id)
      return c.json(await keysAfterMutation(c))
    }
    await withConfigMutation(() => removeConfiguredApiKey(id))
    await reloadServerConfig()
    return c.json(await keysAfterMutation(c))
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

  const shared = usesSharedConfig()
  if (shared && parsed.data.isolateApiKeyUsage === false)
    return c.json(
      {
        error: {
          type: "usage_isolation_required",
          message:
            "Client key usage isolation cannot be disabled in shared configuration mode.",
        },
      },
      409,
    )
  if (shared && parsed.data.adminApiKey !== undefined)
    return c.json({ error: { type: "use_admin_key_rotation" } }, 409)
  if (shared && parsed.data.apiKeys !== undefined)
    return c.json({ error: { type: "use_managed_api_keys" } }, 409)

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
        const existingByKey = new Map(
          normalizeApiKeyRecords(auth.apiKeyConfigs).map((entry) => [
            entry.key,
            entry,
          ]),
        )
        auth.apiKeyConfigs = normalizeApiKeys(update.apiKeys).map(
          (key) => existingByKey.get(key) ?? normalizeApiKeyRecord(key),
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
        if (!shared) {
          const error = getQuotaCurrencyError(
            auth.apiKeyConfigs,
            parsedExchangeRates,
          )
          if (error) return error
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
    if (!shared) await reloadServerConfig()
    return c.json(buildServerKeysConfig())
  } catch (error) {
    return forwardKeyError(c, error)
  }
})
