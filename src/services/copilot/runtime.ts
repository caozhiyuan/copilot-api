import { getCopilotUsage } from "@copilot-api/runtime/auth/github/get-copilot-usage"
import consola from "consola"

import {
  copilotSharedScope,
  getCopilotAccounts,
  getSelectedSharedCopilotAccountId,
  readCopilotAccountById,
} from "@copilot-api/runtime/auth/copilot-accounts"
import {
  getOAuthRequestCacheKey,
  getRequestOAuthSessionAccount,
  resolveOAuthSessionAccount,
  unavailableOAuthSessionAccount,
} from "~/lib/auth/oauth-session-account"
import {
  sharedOAuth,
  usesSharedOAuth,
} from "@copilot-api/runtime/auth/shared-oauth"
import {
  getCopilotToken,
  type GetCopilotTokenResponse,
} from "@copilot-api/runtime/auth/github/get-copilot-token"
import { isOpencodeOauthApp } from "@copilot-api/runtime/providers/api-config"
import {
  isGitHubCopilotAvailable,
  isGitHubCopilotEnabled,
} from "@copilot-api/runtime/providers/github-copilot-provider"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import {
  getRequestUpstreamQuotaTarget,
  observeHttpQuota,
  oauthQuotaCredential,
} from "~/lib/providers/upstream-quota-cooldown"
import {
  requestContext,
  type RequestContext,
} from "@copilot-api/runtime/http/request-context-store"
import { state, type State } from "@copilot-api/runtime/state"
import {
  applyCopilotTokenResponse,
  getRefreshDeadlineMs,
  logUser,
  setupCopilotToken,
  startCopilotRefreshLoop,
} from "@copilot-api/runtime/auth/token"
import { getModels } from "~/services/copilot/get-models"
import {
  cacheModels,
  filterCopilotModels,
} from "~/services/copilot/models-cache"
import {
  cacheMacMachineId,
  cacheVSCodeVersion,
  cacheVsCodeSessionId,
  cacheVsCodeDeviceId,
} from "~/services/vscode-env"

const requestRuntimes = new WeakMap<
  RequestContext,
  { targetKey: string | undefined; pending: Promise<State> }
>()
const accountRuntimes = new Map<
  string,
  {
    token: string
    githubToken?: string
    refreshAt: number
    ready: Promise<State>
  }
>()

export async function getCopilotQuotaCredential(model?: string) {
  const accountId = await getRequestOAuthSessionAccount("github-copilot")
  if (accountId) {
    const target = getRequestUpstreamQuotaTarget()
    return oauthQuotaCredential("github-copilot", accountId, {
      ...target,
      model: model ?? target.model,
    })
  }
}

export async function observeCopilotHttpQuota(
  response: Response,
  model?: string,
): Promise<void> {
  if (response.status !== 429 && response.status !== 402) return
  const credential = await getCopilotQuotaCredential(model)
  if (credential) await observeHttpQuota(credential, response)
}

export async function getCopilotSessionAccount(options?: {
  persist?: boolean
}): Promise<string | undefined> {
  if (
    !usesSharedOAuth()
    && (!state.githubToken || state.githubTokenSource !== "file")
  )
    return
  return await resolveOAuthSessionAccount(
    "github-copilot",
    async () => {
      if (usesSharedOAuth())
        return await sharedOAuth().list("github-copilot", copilotSharedScope())
      const accountIds = (await getCopilotAccounts()).map(
        ({ accountId }) => accountId,
      )
      for (const cachedId of accountRuntimes.keys()) {
        if (!accountIds.includes(cachedId)) accountRuntimes.delete(cachedId)
      }
      return accountIds
    },
    options,
  )
}

export async function isCopilotAvailableForDefaultRouting(): Promise<boolean> {
  if (!usesSharedOAuth()) return isGitHubCopilotAvailable()
  if (!isGitHubCopilotEnabled()) return false
  const id =
    (await getCopilotSessionAccount())
    ?? (await getSelectedSharedCopilotAccountId())
  return Boolean(
    id
    && (await sharedOAuth().status("github-copilot", id, copilotSharedScope())),
  )
}

// Some routing paths probe Copilot even when no account is configured. Give
// them a credential-free runtime, never the legacy process-global bearer.
function emptySharedCopilotRuntime(): State {
  return {
    accountType: "individual",
    vsCodeDeviceId: state.vsCodeDeviceId,
    verbose: state.verbose,
    showToken: false,
  }
}

export async function resolveCopilotRequestRuntime(): Promise<State> {
  const request = requestContext.getStore()
  if (!request)
    return usesSharedOAuth() ?
        ((await loadSharedCopilotRuntime()) ?? emptySharedCopilotRuntime())
      : state
  const targetKey = getOAuthRequestCacheKey()
  const existing = requestRuntimes.get(request)
  if (existing && existing.targetKey === targetKey)
    return await existing.pending

  const pending = (async () => {
    if (usesSharedOAuth()) {
      const accountId = await getCopilotSessionAccount()
      try {
        const runtime = await loadSharedCopilotRuntime(accountId)
        if (accountId && !runtime)
          throw unavailableOAuthSessionAccount("github-copilot")
        request.copilotRuntime = runtime ?? emptySharedCopilotRuntime()
        return request.copilotRuntime
      } catch (error) {
        if (error instanceof HTTPError)
          await observeCopilotHttpQuota(error.response)
        throw error
      }
    }
    const accountId = await getCopilotSessionAccount()
    if (!accountId) {
      request.copilotRuntime = undefined
      return state
    }
    try {
      const runtime = await loadCopilotAccountRuntime(accountId)
      request.copilotRuntime = runtime
      return runtime
    } catch (error) {
      if (error instanceof HTTPError)
        await observeCopilotHttpQuota(error.response)
      throw error
    }
  })()
  const entry = { targetKey, pending }
  requestRuntimes.set(request, entry)
  try {
    return await pending
  } catch (error) {
    if (requestRuntimes.get(request) === entry) {
      requestRuntimes.delete(request)
    }
    throw error
  }
}

async function loadCopilotAccountRuntime(accountId: string): Promise<State> {
  const account = await readCopilotAccountById(accountId)
  if (!account) throw unavailableOAuthSessionAccount("github-copilot")
  const { token } = account
  if (token === state.githubToken && state.copilotToken && state.models) {
    return { ...state }
  }
  const existing = accountRuntimes.get(accountId)
  if (existing?.token === token && existing.refreshAt > Date.now()) {
    return await existing.ready
  }

  const entry = {
    token,
    refreshAt: Infinity,
    ready: prepareCopilotRuntime(token, "file").then(
      ({ runtime, refreshIn, models }) => {
        runtime.models = models
        const modelsRefreshAt = Date.now() + 30 * 60_000
        entry.refreshAt =
          refreshIn === undefined ? modelsRefreshAt : (
            Math.min(getRefreshDeadlineMs(refreshIn), modelsRefreshAt)
          )
        return runtime
      },
      (error: unknown) => {
        if (accountRuntimes.get(accountId) === entry)
          accountRuntimes.delete(accountId)
        throw error
      },
    ),
  }
  accountRuntimes.set(accountId, entry)
  return await entry.ready
}

// Check PG on each request before selecting a local model metadata cache. Never
// use a process-global exchange token or the legacy file as a fallback.
export async function loadSharedCopilotRuntime(
  accountId?: string,
): Promise<State | undefined> {
  if (!isGitHubCopilotEnabled()) return
  const id = accountId ?? (await getSelectedSharedCopilotAccountId())
  if (!id) return
  const scope = copilotSharedScope()
  const passthrough = isOpencodeOauthApp()
  const account =
    passthrough ?
      await sharedOAuth().read("github-copilot", id, scope)
    : await sharedOAuth().resolve(
        "github-copilot",
        id,
        (current) =>
          Boolean(current.exchange && current.exchange.refreshAt > Date.now()),
        async (current) => {
          const now = Date.now()
          const exchange = await getCopilotToken({
            githubToken: current.token,
            omitErrorBodyLog: true,
          })
          if (
            !exchange.token
            || !Number.isFinite(exchange.refresh_in)
            || exchange.refresh_in <= 0
          ) {
            throw new Error(
              "GitHub Copilot token exchange returned invalid credentials.",
            )
          }
          const refreshAt = Math.min(
            getRefreshDeadlineMs(exchange.refresh_in, now),
            exchange.expires_at > 0 ? exchange.expires_at * 1000 : Infinity,
          )
          return { ...current, exchange: { ...exchange, refreshAt } }
        },
        scope,
      )
  if (!account) return
  const credential = passthrough ? undefined : account.exchange
  if (!passthrough && !credential)
    throw new Error("GitHub Copilot token exchange is unavailable.")
  const token = credential?.token ?? account.token
  const cacheId = `${scope}:${id}`
  const cached = accountRuntimes.get(cacheId)
  if (
    cached?.token === token
    && cached.githubToken === account.token
    && cached.refreshAt > Date.now()
  ) {
    return await cached.ready
  }
  const entry = {
    token,
    githubToken: account.token,
    refreshAt: Date.now() + 30 * 60_000,
    ready: prepareCopilotRuntime(account.token, "file", {
      exchange: credential,
    }).then(({ runtime, models }) => ({ ...runtime, models })),
  }
  accountRuntimes.set(cacheId, entry)
  try {
    return await entry.ready
  } catch (error) {
    if (accountRuntimes.get(cacheId) === entry) accountRuntimes.delete(cacheId)
    throw error
  }
}

export async function setupSharedCopilotModels(): Promise<boolean> {
  const runtime = await loadSharedCopilotRuntime()
  if (!runtime?.models) return false
  await cacheModels(
    async () => {
      const current = await loadSharedCopilotRuntime()
      return current?.models ?? { object: "list", data: [] }
    },
    undefined,
    runtime.models,
  )
  return true
}

export async function prepareCopilotRuntime(
  githubToken: string,
  source: NonNullable<State["githubTokenSource"]>,
  shared?: { exchange?: GetCopilotTokenResponse },
) {
  if (!state.vsCodeVersion) await cacheVSCodeVersion()
  if (!state.macMachineId) {
    await cacheVsCodeDeviceId()
    cacheMacMachineId()
  }
  if (!state.vsCodeSessionId) cacheVsCodeSessionId()

  const runtime: State = {
    accountType: state.accountType,
    macMachineId: state.macMachineId,
    showToken: !shared && state.showToken,
    verbose: state.verbose,
    vsCodeDeviceId: state.vsCodeDeviceId,
    vsCodeSessionId: state.vsCodeSessionId,
    agentHostSessionId: state.agentHostSessionId,
    vsCodeVersion: state.vsCodeVersion,
    githubToken,
    githubTokenSource: shared ? undefined : source,
  }
  await logUser(
    shared ?
      {
        getCopilotUsage: (token, signal) =>
          getCopilotUsage(token, signal, true),
      }
    : undefined,
    runtime,
  )
  let refreshIn: number | undefined
  if (shared) {
    if (shared.exchange) applyCopilotTokenResponse(shared.exchange, runtime)
    else runtime.copilotToken = githubToken
  } else {
    refreshIn = await setupCopilotToken(undefined, runtime)
  }
  const models = filterCopilotModels(
    await getModels(runtime, AbortSignal.timeout(15_000), Boolean(shared)),
  )
  return { runtime, refreshIn, models }
}

export async function applyCopilotRuntime({
  runtime,
  refreshIn,
  models,
}: Awaited<ReturnType<typeof prepareCopilotRuntime>>): Promise<void> {
  // No async work between publishing credentials and replacing the cache.
  Object.assign(state, {
    githubToken: runtime.githubToken,
    githubTokenSource: runtime.githubTokenSource,
    copilotToken: runtime.copilotToken,
    userName: runtime.userName,
    copilotApiUrl: runtime.copilotApiUrl,
    tokenBasedBilling: runtime.tokenBasedBilling,
    accountType: runtime.accountType,
  })
  startCopilotRefreshLoop(refreshIn)
  await cacheModels(undefined, undefined, models)
  consola.info(`Logged in as ${state.userName}`)
}

export async function setupCopilotRuntime(
  githubToken: string,
  source: NonNullable<State["githubTokenSource"]>,
): Promise<void> {
  await applyCopilotRuntime(await prepareCopilotRuntime(githubToken, source))
}
