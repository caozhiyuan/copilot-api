import consola from "consola"

import { syncApiKeyRateLimitKeys } from "~/lib/auth/api-key-rate-limit"
import { normalizeApiKeyRecords } from "@copilot-api/runtime/config/api-key-config"
import {
  listSharedClientKeys,
  usesSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import {
  getConfig,
  reloadConfig,
} from "@copilot-api/runtime/config/config-store"
import {
  applyCopilotRuntime,
  prepareCopilotRuntime,
  setupCopilotRuntime,
  setupSharedCopilotModels,
} from "~/services/copilot/runtime"
import {
  readCopilotAccount,
  readSelectedGitHubToken,
  selectCopilotAccount,
} from "@copilot-api/runtime/auth/copilot-accounts"
import {
  GITHUB_TOKEN_ENV,
  readGitHubTokenFromEnv,
} from "@copilot-api/runtime/auth/credential-store"
import { isGitHubCopilotEnabled } from "@copilot-api/runtime/providers/github-copilot-provider"
import { upstreamCooldownTracker } from "@copilot-api/runtime/providers/upstream-cooldown"
import { usesSharedOAuth } from "@copilot-api/runtime/auth/shared-oauth"
import { state } from "@copilot-api/runtime/state"
import {
  invalidateCodexRuntime,
  stopCopilotRefreshLoop,
} from "@copilot-api/runtime/auth/token"
import { stopModelsRefreshLoop } from "~/services/copilot/models-cache"

let pendingReload: Promise<void> = Promise.resolve()

async function applyConfigReload(): Promise<void> {
  const { config, wasCopilotEnabled } = await withConfigMutation(() => {
    const wasCopilotEnabled = isGitHubCopilotEnabled(getConfig())
    return { config: reloadConfig(), wasCopilotEnabled }
  })
  upstreamCooldownTracker.clear()
  try {
    // Redis tracks rate limit state independently. Only the local limiter
    // needs to forget deleted keys.
    if (process.env.COPILOT_API_REDIS_URL === undefined) {
      const keys =
        usesSharedConfig() ?
          await listSharedClientKeys()
        : normalizeApiKeyRecords(config.auth?.apiKeyConfigs)
      syncApiKeyRateLimitKeys(keys.map((key) => key.id))
    }
  } catch (error) {
    consola.warn(
      "Config reload: failed to sync API key rate limit states",
      error,
    )
  }

  // Credentials can change without changing accountId (signing in again).
  // The next Codex request reads the saved credentials and starts a fresh loop.
  invalidateCodexRuntime()
  if (!isGitHubCopilotEnabled(config)) {
    consola.debug(
      "Config reload: Copilot is disabled; stopping its refresh loop",
    )
    stopCopilotRefreshLoop()
    stopModelsRefreshLoop()
    state.copilotToken = undefined
    state.models = undefined
    return
  }

  if (usesSharedOAuth()) {
    stopModelsRefreshLoop()
    state.models = undefined
    await setupSharedCopilotModels()
    return
  }

  const envToken = readGitHubTokenFromEnv()
  const source =
    state.githubTokenSource === "cli" ? "cli"
    : envToken ? "env"
    : "file"
  const githubToken =
    source === "cli" ?
      state.githubToken
    : (envToken ?? (await readSelectedGitHubToken()))

  if (!githubToken) {
    consola.debug(
      "Config reload: no GitHub token is available; clearing Copilot credentials",
    )
    stopCopilotRefreshLoop()
    // cacheModels() schedules its own timer that no AbortController owns.
    // Leaving it running would keep polling the Copilot models endpoint with
    // the credentials this branch just cleared, once per refresh interval.
    stopModelsRefreshLoop()
    state.githubToken = undefined
    state.copilotToken = undefined
    state.models = undefined
    state.userName = undefined
    state.copilotApiUrl = undefined
    state.tokenBasedBilling = undefined
    state.accountType = "individual"
    return
  }

  if (
    wasCopilotEnabled
    && githubToken === state.githubToken
    && state.copilotToken
    && state.models
  ) {
    state.githubTokenSource = source
    consola.debug(
      "Config reload: GitHub token unchanged and Copilot runtime ready; keeping current credentials",
    )
    return
  }

  consola.debug(
    `Config reload: initializing Copilot runtime with the ${source} GitHub token`,
  )
  await setupCopilotRuntime(githubToken, source)
  consola.debug("Config reload: Copilot runtime initialized")
}

async function switchRunningCopilotAccount(accountId: string): Promise<void> {
  if (usesSharedOAuth()) {
    throw new Error(
      "Set the shared GitHub Copilot account ID in the PostgreSQL configuration.",
    )
  }
  const override =
    state.githubTokenSource === "cli" ? "--github-token"
    : readGitHubTokenFromEnv() ? GITHUB_TOKEN_ENV
    : undefined
  if (override) {
    throw new Error(
      `This server uses a GitHub token from ${override}. Remove the override before switching accounts.`,
    )
  }
  if (!isGitHubCopilotEnabled()) {
    await selectCopilotAccount(accountId)
    return
  }
  const account = await readCopilotAccount(accountId)
  const runtime = await prepareCopilotRuntime(account.token, "file")
  await selectCopilotAccount(account.accountId, account.token)
  await applyCopilotRuntime(runtime)
}

export function reloadServerConfig(copilotAccountId?: string): Promise<void> {
  const reload = pendingReload.then(() =>
    copilotAccountId ?
      switchRunningCopilotAccount(copilotAccountId)
    : applyConfigReload(),
  )
  pendingReload = reload.catch(() => {})
  return reload
}
