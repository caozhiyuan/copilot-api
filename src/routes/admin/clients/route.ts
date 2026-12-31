import { Hono, type Context } from "hono"

import { fromClaudeDiscoveryModelId } from "~/lib/catalog/claude-models"
import { isRecord } from "~/lib/type-guards"
import { findEndpointModel } from "~/lib/catalog/models"
import { parseProviderModelAlias } from "~/lib/catalog/provider-model"
import {
  getConfig,
  getRawProviderConfig,
  resolveMappedModel,
} from "@copilot-api/runtime/config"
import {
  isApiKeyActive,
  isApiKeyModelAllowed,
  normalizeApiKeyRecords,
} from "@copilot-api/runtime/config/api-key-config"
import {
  findActiveSharedClientKey,
  usesSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import { forwardError } from "~/lib/http/error"
import { requestContext } from "~/lib/http/request-context"
import type { AdminClientModelOption } from "@copilot-api/core/types/admin"
import type { GatewayApiKeyConfig } from "@copilot-api/core/types/api-key"
import { handleClaudeModels } from "~/routes/models/claude-models"
import { handleCodexModels } from "~/routes/models/codex-models"

export type { AdminClientModelOption }

const VALID_CODEX_REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
])

const CLIENT_VERSION_PATTERN =
  /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/iu

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

export function createSanitizedClientModelsRequest(
  client: "claude" | "codex",
  rawClientVersion: string | undefined,
): Request {
  const url = new URL("http://localhost/v1/models")
  const trimmedVersion = rawClientVersion?.trim()
  if (
    client === "codex"
    && trimmedVersion
    && CLIENT_VERSION_PATTERN.test(trimmedVersion)
  ) {
    url.searchParams.set("client_version", trimmedVersion)
  }

  return new Request(url.toString(), {
    method: "GET",
    headers: {
      accept: "application/json",
      "user-agent":
        client === "claude" ?
          "claude-code/copilot-api-web"
        : "codex-cli/0.166.0 (copilot-api-web)",
    },
  })
}

interface InternalClientModelsEnv {
  selectedApiKey?: GatewayApiKeyConfig | null
}

const internalClientModelsApp = new Hono<{
  Bindings: InternalClientModelsEnv
}>()
internalClientModelsApp.onError((error, c) => forwardError(c, error))
internalClientModelsApp.get("/v1/models", async (c) => {
  const userAgent = c.req.header("user-agent") ?? ""
  if (!userAgent.startsWith("claude-code/")) {
    return await handleCodexModels(c)
  }
  const selectedApiKey = c.env.selectedApiKey
  return selectedApiKey?.allowedModels !== undefined ?
      await handleClaudeModels(c, {
        filterModel: (modelId) =>
          isClientModelAllowedForApiKey("claude", modelId, selectedApiKey),
      })
    : await handleClaudeModels(c)
})

/**
 * Evaluate whether a catalog model ID advertised to Claude Code or Codex is
 * permitted by the selected gateway API key's `allowedModels` policy using the
 * same discovery-ID unwrapping, model-mapping, and provider-alias rules used at
 * request dispatch time.
 */
export function isClientModelAllowedForApiKey(
  client: "claude" | "codex",
  modelId: string,
  apiKey: GatewayApiKeyConfig,
): boolean {
  if (apiKey.allowedModels === undefined) return true
  const unwrapped =
    client === "claude" ? fromClaudeDiscoveryModelId(modelId) : modelId
  const mapped = resolveMappedModel(unwrapped)
  const alias = parseProviderModelAlias(mapped)
  if (alias) {
    const providerConfig = getRawProviderConfig(alias.provider)
    if (providerConfig && providerConfig.enabled !== false) {
      return isApiKeyModelAllowed(apiKey, alias.model, alias.provider)
    }
    if (alias.provider === "github-copilot") {
      const endpointModel = findEndpointModel(alias.model)
      return isApiKeyModelAllowed(
        apiKey,
        endpointModel?.id ?? alias.model,
        "github-copilot",
      )
    }
  }
  const endpointModel = findEndpointModel(mapped)
  return isApiKeyModelAllowed(
    apiKey,
    endpointModel?.id ?? mapped,
    "github-copilot",
  )
}

async function findActiveApiKeyById(
  id: string,
): Promise<GatewayApiKeyConfig | null> {
  if (usesSharedConfig()) return findActiveSharedClientKey(id)
  const keys = normalizeApiKeyRecords(getConfig().auth?.apiKeyConfigs)
  const found = keys.find((entry) => entry.id === id)
  if (!found || !isApiKeyActive(found)) return null
  return found
}

export function extractAdminClientModels(
  client: "claude" | "codex",
  payload: unknown,
): Array<AdminClientModelOption> | null {
  if (!isRecord(payload)) return null
  const list = client === "codex" ? payload.models : payload.data
  if (!Array.isArray(list)) return null

  const seen = new Map<string, AdminClientModelOption>()
  for (const item of list) {
    if (!isRecord(item)) continue
    const id = readString(client === "codex" ? item.slug : item.id)
    if (!id) continue

    const name = readString(item.display_name) || id
    const reasoningEfforts =
      client === "codex" && Array.isArray(item.supported_reasoning_levels) ?
        [
          ...new Set(
            item.supported_reasoning_levels.flatMap((level) => {
              if (!isRecord(level)) return []
              const effort = readString(level.effort)
              return VALID_CODEX_REASONING_EFFORTS.has(effort) ? [effort] : []
            }),
          ),
        ]
      : []

    seen.set(id, {
      id,
      name,
      ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
    })
  }

  return [...seen.values()]
}

export const clientsAdminRoutes = new Hono()
export const clientRoutes = new Hono()

clientsAdminRoutes.get("/models", (c) => handleClientModels(c, "admin"))
clientRoutes.get("/models", (c) => {
  c.header("Cache-Control", "no-store")
  return handleClientModels(c, "usage")
})

async function handleClientModels(c: Context, scope: "admin" | "usage") {
  const client = c.req.query("client")
  if (client !== "claude" && client !== "codex") {
    return c.json(
      {
        error: {
          message: "Query parameter 'client' must be 'claude' or 'codex'",
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  try {
    const apiKeyId =
      scope === "admin" ? c.req.query("apiKeyId")?.trim() : undefined
    const selectedApiKey =
      scope === "usage" ? requestContext.getStore()?.apiKey
      : apiKeyId ? await findActiveApiKeyById(apiKeyId)
      : null
    if (apiKeyId && !selectedApiKey) return c.json([])

    // Dispatch through an isolated synthetic request so browser headers
    // (Cookie, Origin, Referer, Sec-Fetch-*, browser UA) and admin query
    // parameters (client=...) are never forwarded upstream.
    const response = await internalClientModelsApp.fetch(
      createSanitizedClientModelsRequest(client, c.req.query("client_version")),
      { selectedApiKey },
    )
    if (!response.ok) {
      return response
    }

    const payload: unknown = await response.json()
    const models = extractAdminClientModels(client, payload)
    if (!models) {
      return c.json(
        {
          error: {
            message: "Invalid client model catalog response",
            type: "api_error",
          },
        },
        502,
      )
    }

    if (selectedApiKey) {
      return c.json(
        models.filter((model) =>
          isClientModelAllowedForApiKey(client, model.id, selectedApiKey),
        ),
      )
    }

    return c.json(models)
  } catch (error) {
    return await forwardError(c, error)
  }
}
