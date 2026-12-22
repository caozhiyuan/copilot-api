import {
  ConfigUnavailableError,
  lookupSharedClientKey,
  usesSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import type { Context, MiddlewareHandler } from "hono"
import { createHash, timingSafeEqual } from "node:crypto"

import { getConfig } from "@copilot-api/runtime/config"
import {
  isApiKeyActive,
  normalizeApiKeyRecords,
  normalizeApiKeys,
} from "@copilot-api/runtime/config/api-key-config"
import { requestContext } from "../http/request-context"

export { normalizeApiKeys }

interface AuthMiddlewareOptions {
  getApiKeys?: () => Array<string>
  allowUnauthenticatedPaths?: Array<string>
  allowOptionsBypass?: boolean
  allowWhenNoApiKeys?: boolean
  shouldSkipPath?: (path: string, method: string) => boolean
}

export function getConfiguredApiKeys(): Array<string> {
  const config = getConfig()
  return normalizeApiKeyRecords(config.auth?.apiKeyConfigs).map(
    (entry) => entry.key,
  )
}

export function getMissingApiKeysMessage(): string | null {
  const apiKeys = getConfiguredApiKeys()
  if (apiKeys.length > 0) {
    return null
  }

  if (usesSharedConfig())
    return "No Client API Keys configured. Protected requests are denied. Add a key in the Web Console."
  return [
    "Requests currently bypass authentication.",
    "Run `npx @jeffreycao/copilot-api@latest auth keys --add <key>` to enable API key auth.",
  ].join(" ")
}

function normalizeApiKey(apiKey: unknown): string | null {
  if (typeof apiKey !== "string") {
    return null
  }

  const normalizedApiKey = apiKey.trim()
  return normalizedApiKey || null
}

export function getConfiguredAdminApiKeys(): Array<string> {
  const config = getConfig()
  const adminApiKey = normalizeApiKey(config.auth?.adminApiKey)
  return adminApiKey ? [adminApiKey] : []
}

export function getIsolatedApiKeyId(): string | undefined {
  const id = requestContext.getStore()?.apiKey?.id
  return id !== undefined && getConfig().auth?.isolateApiKeyUsage === true ?
      id
    : undefined
}

export function extractRequestApiKey(c: Context): string | null {
  const xApiKey = c.req.header("x-api-key")?.trim()
  if (xApiKey) {
    return xApiKey
  }

  const xGoogApiKey = c.req.header("x-goog-api-key")?.trim()
  if (xGoogApiKey) {
    return xGoogApiKey
  }

  const authorization = c.req.header("authorization")
  if (!authorization) {
    return null
  }

  const [scheme, ...rest] = authorization.trim().split(/\s+/)
  if (scheme.toLowerCase() !== "bearer") {
    return null
  }

  const bearerToken = rest.join(" ").trim()
  return bearerToken || null
}

function createUnauthorizedResponse(c: Context): Response {
  c.header("WWW-Authenticate", 'Bearer realm="copilot-api"')
  return c.json(
    {
      error: {
        message: "Unauthorized",
        type: "authentication_error",
      },
    },
    401,
  )
}

export function constantTimeEqual(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest()
  const rightDigest = createHash("sha256").update(right, "utf8").digest()
  return timingSafeEqual(leftDigest, rightDigest)
}

export function createAuthMiddleware(
  options: AuthMiddlewareOptions = {},
): MiddlewareHandler {
  // The configured-key reader uses managed policies even when passed explicitly.
  const getApiKeys =
    options.getApiKeys === getConfiguredApiKeys ? undefined : options.getApiKeys
  const allowUnauthenticatedPaths = options.allowUnauthenticatedPaths ?? ["/"]
  const allowOptionsBypass = options.allowOptionsBypass ?? true
  const allowWhenNoApiKeys = options.allowWhenNoApiKeys ?? true
  const shouldSkipPath = options.shouldSkipPath ?? (() => false)

  return async (c, next) => {
    if (
      (allowOptionsBypass && c.req.method === "OPTIONS")
      || shouldSkipPath(c.req.path, c.req.method)
      || allowUnauthenticatedPaths.includes(c.req.path)
    ) {
      return next()
    }

    const auth = getApiKeys ? undefined : getConfig().auth
    if (!getApiKeys && usesSharedConfig()) {
      const bearer = extractRequestApiKey(c)
      if (!bearer) return createUnauthorizedResponse(c)
      let key: Awaited<ReturnType<typeof lookupSharedClientKey>>
      try {
        key = await lookupSharedClientKey(bearer)
      } catch (error) {
        if (!(error instanceof ConfigUnavailableError)) throw error
        return c.json(
          { error: { type: "config_unavailable", message: error.message } },
          503,
        )
      }
      if (!key || !isApiKeyActive(key)) return createUnauthorizedResponse(c)
      const context = requestContext.getStore()
      if (context) context.apiKey = key
      c.header(
        "X-API-Key-Usage-Isolated",
        String(auth?.isolateApiKeyUsage === true),
      )
      return next()
    }
    const apiKeys =
      getApiKeys ? getApiKeys() : normalizeApiKeyRecords(auth?.apiKeyConfigs)
    if (apiKeys.length === 0) {
      return allowWhenNoApiKeys ? next() : createUnauthorizedResponse(c)
    }

    const requestApiKey = extractRequestApiKey(c)
    if (!requestApiKey) return createUnauthorizedResponse(c)

    let matchedKey: (typeof apiKeys)[number] | undefined
    for (const entry of apiKeys) {
      const candidate = typeof entry === "string" ? entry : entry.key
      if (
        constantTimeEqual(candidate, requestApiKey)
        && matchedKey === undefined
      ) {
        matchedKey = entry
      }
    }
    if (matchedKey === undefined) return createUnauthorizedResponse(c)
    if (typeof matchedKey === "string") return next()
    if (!isApiKeyActive(matchedKey)) return createUnauthorizedResponse(c)

    const context = requestContext.getStore()
    if (context) context.apiKey = matchedKey
    c.header(
      "X-API-Key-Usage-Isolated",
      String(auth?.isolateApiKeyUsage === true),
    )
    return next()
  }
}
