import { Hono } from "hono"
import { z } from "zod"

import { getApiKeyQuotaUsage } from "~/lib/auth/api-key-quota-runtime"
import { getApiKeyRateLimitUsage } from "~/lib/auth/api-key-rate-limit"
import {
  getConfig,
  readEditableConfigFromDisk,
  removeConfiguredApiKey,
  upsertConfiguredApiKey,
  writeConfigToDisk,
} from "@copilot-api/runtime/config"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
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
import type {
  ApiKeyQuotaUsage,
  GatewayApiKeyConfig,
} from "@copilot-api/core/types/api-key"

const serverKeysUpdateSchema: z.ZodType<ServerKeysConfigUpdate> = z
  .object({
    apiKeys: z.array(z.string()).optional(),
    adminApiKey: z.string().nullable().optional(),
    isolateApiKeyUsage: z.boolean().optional(),
  })
  .strict()

function buildServerKeysConfig(): ServerKeysConfig {
  const auth = readEditableConfigFromDisk().auth
  const adminApiKey =
    typeof auth?.adminApiKey === "string" ? auth.adminApiKey.trim() : ""
  return {
    apiKeys: normalizeApiKeyRecords(auth?.apiKeyConfigs)
      .filter((key) => isApiKeyActive(key))
      .map((key) => key.key),
    adminApiKey,
    ...(auth?.isolateApiKeyUsage === undefined ?
      {}
    : { isolateApiKeyUsage: auth.isolateApiKeyUsage === true }),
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
  const usage: Array<ApiKeyQuotaUsage> = await Promise.all(
    keys.map(async (key) => {
      let quotaUsage: Omit<ApiKeyQuotaUsage, "id">
      try {
        quotaUsage = await getApiKeyQuotaUsage(key)
      } catch (error) {
        if (key.quota) throw error
        quotaUsage = {
          usedAmount: 0,
          remainingAmount: null,
          resetsAt: null,
        }
      }
      return {
        id: key.id,
        ...quotaUsage,
        ...(key.rateLimit ? { rateLimit: getApiKeyRateLimitUsage(key) } : {}),
      }
    }),
  )
  return c.json(usage)
})

export const apiKeyAdminRoutes = new Hono()

apiKeyAdminRoutes.route("/usage", apiKeyUsageRoutes)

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
    const saved = await withConfigMutation(() => {
      if (
        readManagedKeys().some(
          (entry) => entry.id !== record.id && entry.key === record.key,
        )
      ) {
        return false
      }
      upsertConfiguredApiKey(record)
      return true
    })
    if (!saved) {
      return c.json(
        {
          error: {
            message: "API key is already configured",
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

  try {
    await withConfigMutation(() => {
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

      writeConfigToDisk({ ...editableConfig, auth })
    })
    await reloadServerConfig()
    return c.json(buildServerKeysConfig())
  } catch (error) {
    return forwardError(c, error)
  }
})
