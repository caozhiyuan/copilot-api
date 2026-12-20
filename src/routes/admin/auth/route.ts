import { usesSharedOAuth } from "@copilot-api/runtime/auth/shared-oauth"
import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import {
  ConfigUnavailableError,
  usesSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import { forwardError } from "~/lib/http/error"
import { Hono, type Context } from "hono"
import { z } from "zod"

import type { AuthResult, AuthStatus } from "@copilot-api/core/types/admin"
import {
  getCopilotAccounts,
  readSelectedGitHubToken,
  removeCopilotAccount,
  saveCopilotAccount,
} from "@copilot-api/runtime/auth/copilot-accounts"
import { readGitHubTokenFromEnv } from "@copilot-api/runtime/auth/credential-store"
import { readProviderOAuthRevision } from "@copilot-api/runtime/auth/provider-oauth-revision"
import {
  defaultOAuthLoginSessionManager,
  OAuthLoginSessionError,
  type OAuthLoginProvider,
} from "~/services/auth/oauth-login-session"
import {
  getCodexAccounts,
  removeCodexAccount,
  selectCodexAccount,
} from "@copilot-api/runtime/auth/token"
import {
  getXaiAccounts,
  removeXaiAccount,
  selectXaiAccount,
} from "@copilot-api/runtime/auth/xai-token"
import { loadModelsDevProviderOptions } from "@copilot-api/runtime/catalog/models-dev-cache"
import { listEnabledProviders } from "@copilot-api/runtime/config"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import { reloadServerConfig } from "~/services/config-reload"
import {
  configureProviderAuth,
  type ProviderAuthInput,
} from "@copilot-api/runtime/config/provider-auth"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import { isGitHubCopilotEnabled } from "@copilot-api/runtime/providers/github-copilot-provider"
import { state } from "@copilot-api/runtime/state"

const OAUTH_PROVIDERS = new Set<OAuthLoginProvider>(["copilot", "codex", "xai"])

const saveCopilotTokenSchema = z.object({
  token: z.string().trim().min(1, "GitHub token must be a non-empty string"),
  alias: z.string().optional(),
})

const selectAccountSchema = z.object({
  accountId: z.string().trim().min(1, "Select an account"),
})

const startSessionSchema = z.object({
  alias: z.string().optional(),
})

const codexCallbackSchema = z.object({
  callbackUrlOrCode: z
    .string()
    .trim()
    .min(1, "Paste the Codex callback URL or authorization code."),
})

function isOAuthProvider(value: string): value is OAuthLoginProvider {
  return OAUTH_PROVIDERS.has(value as OAuthLoginProvider)
}

function invalidRequest(
  c: Context,
  message: string,
  status: 400 | 404 | 409 = 400,
) {
  return c.json(
    {
      error: {
        message,
        type: "invalid_request_error",
      },
    },
    status,
  )
}

function formatRouteError(error: unknown, fallback: string): string {
  if (error instanceof HTTPError) {
    return error.message || fallback
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message
  }
  return fallback
}

function handleSessionError(c: Context, error: unknown) {
  if (error instanceof OAuthLoginSessionError) {
    const status =
      error.code === "not_found" ? 404
      : error.code === "in_progress" || error.code === "invalid_state" ? 409
      : 400
    return invalidRequest(c, error.message, status)
  }
  return invalidRequest(
    c,
    formatRouteError(error, "OAuth authorization failed."),
    400,
  )
}

async function readJsonBody(
  c: Context,
  options: { optional?: boolean } = {},
): Promise<{ ok: true; data: unknown } | { ok: false }> {
  const raw = await c.req.text()
  if (!raw.trim()) {
    return options.optional ? { ok: true, data: {} } : { ok: false }
  }
  try {
    return { ok: true, data: JSON.parse(raw) as unknown }
  } catch {
    return { ok: false }
  }
}

export interface AuthAdminRoutesDependencies {
  sessionManager?: typeof defaultOAuthLoginSessionManager
  configureProvider?: typeof configureProviderAuth
  loadModelsDevProviderOptions?: typeof loadModelsDevProviderOptions
  reloadServerConfig?: typeof reloadServerConfig
  saveCopilotAccount?: typeof saveCopilotAccount
  getCopilotAccounts?: typeof getCopilotAccounts
  removeCopilotAccount?: typeof removeCopilotAccount
  getCodexAccounts?: typeof getCodexAccounts
  selectCodexAccount?: typeof selectCodexAccount
  removeCodexAccount?: typeof removeCodexAccount
  getXaiAccounts?: typeof getXaiAccounts
  selectXaiAccount?: typeof selectXaiAccount
  removeXaiAccount?: typeof removeXaiAccount
  listEnabledProviders?: typeof listEnabledProviders
}

export function createAuthAdminRoutes(
  dependencies: AuthAdminRoutesDependencies = {},
): Hono {
  const routes = new Hono()
  const sessionManager =
    dependencies.sessionManager ?? defaultOAuthLoginSessionManager
  const configureProvider =
    dependencies.configureProvider ?? configureProviderAuth
  const getModelsDevProviders =
    dependencies.loadModelsDevProviderOptions ?? loadModelsDevProviderOptions
  const reloadConfig = dependencies.reloadServerConfig ?? reloadServerConfig
  const saveCopilot = dependencies.saveCopilotAccount ?? saveCopilotAccount
  const listCopilot = dependencies.getCopilotAccounts ?? getCopilotAccounts
  const deleteCopilot =
    dependencies.removeCopilotAccount ?? removeCopilotAccount
  const listCodex = dependencies.getCodexAccounts ?? getCodexAccounts
  const useCodex = dependencies.selectCodexAccount ?? selectCodexAccount
  const deleteCodex = dependencies.removeCodexAccount ?? removeCodexAccount
  const listXai = dependencies.getXaiAccounts ?? getXaiAccounts
  const useXai = dependencies.selectXaiAccount ?? selectXaiAccount
  const deleteXai = dependencies.removeXaiAccount ?? removeXaiAccount
  const getEnabledProviders =
    dependencies.listEnabledProviders ?? listEnabledProviders

  routes.get("/status", async (c) => {
    const providers = getEnabledProviders()
    const externalSource =
      usesSharedOAuth() ? undefined
      : state.githubTokenSource === "cli" ? "cli"
      : readGitHubTokenFromEnv() ? "env"
      : undefined
    const hasCopilotToken = Boolean(
      usesSharedOAuth() ?
        await readSelectedGitHubToken()
      : (state.githubToken
          ?? readGitHubTokenFromEnv()
          ?? (await readSelectedGitHubToken().catch(() => null))),
    )
    const mode =
      hasCopilotToken && isGitHubCopilotEnabled() ? "copilot"
      : providers.length > 0 ? "provider"
      : "none"

    const payload: AuthStatus = {
      success: mode !== "none",
      mode,
      providers,
      ...(externalSource ? { copilotExternalSource: externalSource } : {}),
    }
    return c.json(payload)
  })

  routes.get("/models-dev-providers", async (c) => {
    try {
      return c.json(await getModelsDevProviders())
    } catch (error) {
      return c.json(
        {
          error: {
            message: formatRouteError(
              error,
              "Failed to load models.dev providers.",
            ),
            type: "server_error",
          },
        },
        502,
      )
    }
  })

  routes.post("/providers", async (c) => {
    const parsedBody = await readJsonBody(c)
    if (
      !parsedBody.ok
      || typeof parsedBody.data !== "object"
      || parsedBody.data === null
      || Array.isArray(parsedBody.data)
    ) {
      return invalidRequest(c, "Invalid JSON request body.")
    }

    try {
      const result: AuthResult = await withConfigMutation(() =>
        configureProvider(parsedBody.data as ProviderAuthInput),
      )
      await reloadConfig()
      return c.json(result)
    } catch (error) {
      if (
        usesSharedConfig()
        && (error instanceof ConfigUnavailableError
          || (error instanceof ConfigEditorError && error.code === "conflict"))
      )
        return forwardError(c, error)
      return invalidRequest(
        c,
        formatRouteError(error, "Invalid provider configuration."),
      )
    }
  })

  routes.post("/copilot/token", async (c) => {
    const parsedBody = await readJsonBody(c)
    if (!parsedBody.ok) {
      return invalidRequest(c, "Invalid JSON request body.")
    }
    const parsed = saveCopilotTokenSchema.safeParse(parsedBody.data)
    if (!parsed.success) {
      return invalidRequest(
        c,
        parsed.error.issues[0]?.message ?? "Invalid GitHub token request.",
      )
    }

    try {
      const account = await saveCopilot(parsed.data.token, {
        alias: parsed.data.alias,
        providerRevision: readProviderOAuthRevision("github-copilot"),
      })
      if (account.active) {
        await reloadConfig()
      }
      const payload: AuthResult = {
        success: true,
        mode: account.active ? "copilot" : "none",
      }
      return c.json(payload)
    } catch (error) {
      // Never propagate an upstream GitHub 401 as an admin 401, which would
      // sign the user out of the Web Console.
      return invalidRequest(
        c,
        formatRouteError(error, "Failed to verify GitHub token."),
      )
    }
  })

  routes.get("/oauth/:provider/accounts", async (c) => {
    const provider = c.req.param("provider")
    if (!isOAuthProvider(provider)) {
      return invalidRequest(c, `Unsupported OAuth provider '${provider}'.`)
    }
    try {
      const accounts =
        provider === "copilot" ? await listCopilot()
        : provider === "codex" ? await listCodex()
        : await listXai()
      return c.json(accounts)
    } catch (error) {
      return invalidRequest(
        c,
        formatRouteError(error, "Failed to load OAuth accounts."),
      )
    }
  })

  routes.post("/oauth/:provider/accounts/select", async (c) => {
    const provider = c.req.param("provider")
    if (!isOAuthProvider(provider)) {
      return invalidRequest(c, `Unsupported OAuth provider '${provider}'.`)
    }
    const parsedBody = await readJsonBody(c)
    if (!parsedBody.ok) {
      return invalidRequest(c, "Invalid JSON request body.")
    }
    const parsed = selectAccountSchema.safeParse(parsedBody.data)
    if (!parsed.success) {
      return invalidRequest(
        c,
        parsed.error.issues[0]?.message ?? "Select an account.",
      )
    }

    try {
      if (provider === "copilot") {
        await reloadConfig(parsed.data.accountId)
        return c.json({ success: true, mode: "copilot" })
      }
      if (provider === "codex") {
        await useCodex(parsed.data.accountId)
      } else {
        await useXai(parsed.data.accountId)
      }
      await reloadConfig()
      return c.json({
        success: true,
        mode: "provider",
        providers: getEnabledProviders(),
      })
    } catch (error) {
      return invalidRequest(
        c,
        formatRouteError(error, "Failed to switch OAuth account."),
      )
    }
  })

  routes.delete("/oauth/:provider/accounts/:accountId", async (c) => {
    const provider = c.req.param("provider")
    if (!isOAuthProvider(provider)) {
      return invalidRequest(c, `Unsupported OAuth provider '${provider}'.`)
    }
    const accountId = c.req.param("accountId").trim()
    if (!accountId) {
      return invalidRequest(c, "Account ID is required.")
    }

    try {
      if (provider === "copilot") {
        await deleteCopilot(accountId)
        return c.json({ success: true, mode: "copilot" })
      }
      if (provider === "codex") {
        await deleteCodex(accountId)
      } else {
        await deleteXai(accountId)
      }
      await reloadConfig()
      return c.json({
        success: true,
        mode: "provider",
        providers: getEnabledProviders(),
      })
    } catch (error) {
      return invalidRequest(
        c,
        formatRouteError(error, "Failed to remove OAuth account."),
      )
    }
  })

  routes.post("/oauth/:provider/sessions", async (c) => {
    const provider = c.req.param("provider")
    if (!isOAuthProvider(provider)) {
      return invalidRequest(c, `Unsupported OAuth provider '${provider}'.`)
    }
    const parsedBody = await readJsonBody(c, { optional: true })
    if (!parsedBody.ok) {
      return invalidRequest(c, "Invalid JSON request body.")
    }
    const parsed = startSessionSchema.safeParse(parsedBody.data)
    if (!parsed.success) {
      return invalidRequest(
        c,
        parsed.error.issues[0]?.message ?? "Invalid OAuth login request.",
      )
    }

    try {
      const session = await sessionManager.start(provider, {
        alias: parsed.data.alias,
      })
      return c.json(session)
    } catch (error) {
      return handleSessionError(c, error)
    }
  })

  routes.get("/oauth/:provider/sessions/active", (c) => {
    const provider = c.req.param("provider")
    if (!isOAuthProvider(provider)) {
      return invalidRequest(c, `Unsupported OAuth provider '${provider}'.`)
    }
    const session = sessionManager.getActive(provider)
    if (!session) {
      return invalidRequest(c, "No active authorization session.", 404)
    }
    return c.json(session)
  })

  routes.delete("/oauth/:provider/sessions/active", (c) => {
    const provider = c.req.param("provider")
    if (!isOAuthProvider(provider)) {
      return invalidRequest(c, `Unsupported OAuth provider '${provider}'.`)
    }
    return c.json(sessionManager.cancelActive(provider))
  })

  routes.get("/oauth/:provider/sessions/:sessionId", (c) => {
    const provider = c.req.param("provider")
    if (!isOAuthProvider(provider)) {
      return invalidRequest(c, `Unsupported OAuth provider '${provider}'.`)
    }
    const session = sessionManager.get(provider, c.req.param("sessionId"))
    if (!session) {
      return invalidRequest(c, "Authorization session was not found.", 404)
    }
    return c.json(session)
  })

  routes.post("/oauth/codex/sessions/:sessionId/callback", async (c) => {
    const parsedBody = await readJsonBody(c)
    if (!parsedBody.ok) {
      return invalidRequest(c, "Invalid JSON request body.")
    }
    const parsed = codexCallbackSchema.safeParse(parsedBody.data)
    if (!parsed.success) {
      return invalidRequest(
        c,
        parsed.error.issues[0]?.message
          ?? "Paste the Codex callback URL or authorization code.",
      )
    }

    try {
      const session = sessionManager.submitCodexCallback(
        c.req.param("sessionId"),
        parsed.data.callbackUrlOrCode,
      )
      return c.json(session)
    } catch (error) {
      return handleSessionError(c, error)
    }
  })

  routes.delete("/oauth/:provider/sessions/:sessionId", (c) => {
    const provider = c.req.param("provider")
    if (!isOAuthProvider(provider)) {
      return invalidRequest(c, `Unsupported OAuth provider '${provider}'.`)
    }
    try {
      const result = sessionManager.cancel(provider, c.req.param("sessionId"))
      return c.json(result)
    } catch (error) {
      return handleSessionError(c, error)
    }
  })

  return routes
}

export const authAdminRoutes = createAuthAdminRoutes()
