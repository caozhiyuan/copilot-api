import consola from "consola"

import {
  getCopilotAccounts,
  readCopilotAccountById,
} from "~/lib/auth/copilot-accounts"
import {
  resolveOAuthSessionAccount,
  unavailableOAuthSessionAccount,
} from "~/lib/auth/oauth-session-account"
import {
  requestContext,
  type RequestContext,
} from "~/lib/http/request-context-store"
import { state, type State } from "~/lib/state"
import {
  getRefreshDeadlineMs,
  logUser,
  setupCopilotToken,
  startCopilotRefreshLoop,
} from "~/lib/auth/token"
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

const requestRuntimes = new WeakMap<RequestContext, Promise<State>>()
const accountRuntimes = new Map<
  string,
  { token: string; refreshAt: number; ready: Promise<State> }
>()

export async function getCopilotSessionAccount(): Promise<string | undefined> {
  if (!state.githubToken || state.githubTokenSource !== "file") return
  return await resolveOAuthSessionAccount("github-copilot", async () => {
    const accountIds = (await getCopilotAccounts()).map(
      ({ accountId }) => accountId,
    )
    for (const cachedId of accountRuntimes.keys()) {
      if (!accountIds.includes(cachedId)) accountRuntimes.delete(cachedId)
    }
    return accountIds
  })
}

export async function resolveCopilotRequestRuntime(): Promise<State> {
  const request = requestContext.getStore()
  if (!request) return state
  const existing = requestRuntimes.get(request)
  if (existing) return await existing

  const pending = (async () => {
    const accountId = await getCopilotSessionAccount()
    if (!accountId) return state
    const runtime = await loadCopilotAccountRuntime(accountId)
    request.copilotRuntime = runtime
    return runtime
  })()
  requestRuntimes.set(request, pending)
  return await pending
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

export async function prepareCopilotRuntime(
  githubToken: string,
  source: NonNullable<State["githubTokenSource"]>,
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
    showToken: state.showToken,
    verbose: state.verbose,
    vsCodeDeviceId: state.vsCodeDeviceId,
    vsCodeSessionId: state.vsCodeSessionId,
    vsCodeVersion: state.vsCodeVersion,
    githubToken,
    githubTokenSource: source,
  }
  await logUser(undefined, runtime)
  const refreshIn = await setupCopilotToken(undefined, runtime)
  const models = filterCopilotModels(
    await getModels(runtime, AbortSignal.timeout(15_000)),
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
