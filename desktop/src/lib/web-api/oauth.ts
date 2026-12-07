import type {
  AuthResult,
  AuthStatus,
  CodexAccountSummary,
  CodexLoginInput,
  CopilotDeviceCodeInfo,
  CopilotLoginInput,
  ModelsDevProviderOption,
  OAuthLoginProvider,
  OAuthLoginSessionSnapshot,
  ProviderAuthInput,
  XaiLoginInput,
} from '@copilot-api/core/types/admin'
import type { XaiAuthInfo } from '@copilot-api/core/types/oauth'
import {
  AdminAuthError,
  adminFetch,
  adminJson,
  clearStoredAdminKey,
  getAuthGeneration,
  getStoredAdminKey,
  readApiError,
  requireAdminResponse,
} from './client'
import { unsupportedInWeb } from './settings'

interface ActiveOAuthSession {
  sessionId: string | null
  cancelled: boolean
  wake: () => void
  cancel: () => void
}

function snapshotToAuthResult(snapshot: OAuthLoginSessionSnapshot): AuthResult {
  if (snapshot.result) return snapshot.result
  if (snapshot.status === 'cancelled') {
    return { success: false, mode: 'none', cancelled: true }
  }
  if (snapshot.status === 'succeeded') {
    return {
      success: true,
      mode: snapshot.provider === 'copilot' ? 'copilot' : 'provider',
    }
  }
  return {
    success: false,
    mode: 'none',
    error: snapshot.error ?? 'Authorization failed',
  }
}

function cancelServerOAuthBestEffort(
  provider: OAuthLoginProvider,
  sessionId: string,
  adminKey: string,
): Promise<void> {
  if (!adminKey) return Promise.resolve()
  return adminFetch(
    `/admin/auth/oauth/${provider}/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
    { adminKey, notifyOn401: false },
  ).then(
    () => {},
    () => {},
  )
}

async function runAuthMutation(
  path: string,
  init: RequestInit,
): Promise<AuthResult> {
  try {
    return await adminJson<AuthResult>(path, init)
  } catch (error) {
    if (error instanceof AdminAuthError) throw error
    return {
      success: false,
      mode: 'none',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export function createWebAuthAPI(options: {
  oauthPollIntervalMs: number
  onLogoutReset: () => void
}) {
  const { oauthPollIntervalMs, onLogoutReset } = options
  const copilotAuthListeners = new Set<(info: CopilotDeviceCodeInfo) => void>()
  const copilotSavingListeners = new Set<() => void>()
  const codexAuthUrlListeners = new Set<(url: string) => void>()
  const codexSavingListeners = new Set<() => void>()
  const xaiAuthListeners = new Set<(info: XaiAuthInfo) => void>()
  const xaiSavingListeners = new Set<() => void>()
  const activeOAuthSessions = new Map<OAuthLoginProvider, ActiveOAuthSession>()

  const cancelAllOAuthPollers = () => {
    for (const active of activeOAuthSessions.values()) {
      active.cancel()
    }
    activeOAuthSessions.clear()
  }

  const startOAuthSession = async (
    provider: OAuthLoginProvider,
    input?: { alias?: string },
  ): Promise<AuthResult> => {
    const generation = getAuthGeneration()
    const startAdminKey = getStoredAdminKey()
    let wakeWaiter: (() => void) | undefined
    const activeEntry: ActiveOAuthSession = {
      sessionId: null,
      cancelled: false,
      wake: () => {
        wakeWaiter?.()
      },
      cancel: () => {
        activeEntry.cancelled = true
        wakeWaiter?.()
      },
    }
    activeOAuthSessions.set(provider, activeEntry)

    let initial: OAuthLoginSessionSnapshot
    try {
      // Keep the response even after local cancellation so we can cancel
      // the specific server session created by this request.
      initial = await adminJson<OAuthLoginSessionSnapshot>(
        `/admin/auth/oauth/${provider}/sessions`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input?.alias ? { alias: input.alias } : {}),
        },
      )
    } catch (error) {
      if (activeOAuthSessions.get(provider) === activeEntry) {
        activeOAuthSessions.delete(provider)
      }
      if (activeEntry.cancelled || generation !== getAuthGeneration()) {
        return { success: false, mode: 'none', cancelled: true }
      }
      if (error instanceof AdminAuthError) throw error
      return {
        success: false,
        mode: 'none',
        error: error instanceof Error ? error.message : String(error),
      }
    }

    if (activeEntry.cancelled || generation !== getAuthGeneration()) {
      if (activeOAuthSessions.get(provider) === activeEntry) {
        activeOAuthSessions.delete(provider)
      }
      void cancelServerOAuthBestEffort(provider, initial.id, startAdminKey)
      return { success: false, mode: 'none', cancelled: true }
    }

    activeEntry.sessionId = initial.id

    let authPublished = false
    let savingPublished = false
    const emitFromSnapshot = (snapshot: OAuthLoginSessionSnapshot) => {
      if (!authPublished) {
        if (provider === 'copilot' && snapshot.copilotAuth) {
          authPublished = true
          for (const listener of copilotAuthListeners) {
            listener(snapshot.copilotAuth)
          }
        } else if (provider === 'codex' && snapshot.codexAuth?.url) {
          authPublished = true
          for (const listener of codexAuthUrlListeners) {
            listener(snapshot.codexAuth.url)
          }
        } else if (provider === 'xai' && snapshot.xaiAuth) {
          authPublished = true
          for (const listener of xaiAuthListeners) {
            listener(snapshot.xaiAuth)
          }
        }
      }
      if (!savingPublished && snapshot.status === 'saving') {
        savingPublished = true
        const listeners =
          provider === 'copilot' ? copilotSavingListeners
          : provider === 'codex' ? codexSavingListeners
          : xaiSavingListeners
        for (const listener of listeners) {
          listener()
        }
      }
    }

    emitFromSnapshot(initial)
    if (
      initial.status === 'succeeded'
      || initial.status === 'failed'
      || initial.status === 'cancelled'
    ) {
      if (activeOAuthSessions.get(provider) === activeEntry) {
        activeOAuthSessions.delete(provider)
      }
      return snapshotToAuthResult(initial)
    }

    const waitNextPoll = () =>
      new Promise<void>((resolve) => {
        if (activeEntry.cancelled) {
          resolve()
          return
        }
        const finish = () => {
          clearTimeout(timer)
          wakeWaiter = undefined
          resolve()
        }
        const timer = setTimeout(finish, oauthPollIntervalMs)
        wakeWaiter = finish
      })

    let consecutiveErrors = 0
    try {
      for (;;) {
        await waitNextPoll()
        if (activeEntry.cancelled || generation !== getAuthGeneration()) {
          return { success: false, mode: 'none', cancelled: true }
        }
        try {
          const response = await adminFetch(
            `/admin/auth/oauth/${provider}/sessions/${encodeURIComponent(initial.id)}`,
          )
          if (response.status === 401) {
            return { success: false, mode: 'none', cancelled: true }
          }
          if (response.status === 404) {
            return {
              success: false,
              mode: 'none',
              error: await readApiError(response),
            }
          }
          if (!response.ok) {
            throw new Error(await readApiError(response))
          }
          consecutiveErrors = 0
          const snapshot = (await response.json()) as OAuthLoginSessionSnapshot
          if (activeEntry.cancelled || generation !== getAuthGeneration()) {
            return { success: false, mode: 'none', cancelled: true }
          }
          emitFromSnapshot(snapshot)
          if (
            snapshot.status === 'succeeded'
            || snapshot.status === 'failed'
            || snapshot.status === 'cancelled'
          ) {
            return snapshotToAuthResult(snapshot)
          }
        } catch (error) {
          if (error instanceof AdminAuthError) {
            return { success: false, mode: 'none', cancelled: true }
          }
          consecutiveErrors += 1
          if (consecutiveErrors >= 3) {
            return {
              success: false,
              mode: 'none',
              error: error instanceof Error ? error.message : String(error),
            }
          }
        }
      }
    } finally {
      if (activeOAuthSessions.get(provider) === activeEntry) {
        activeOAuthSessions.delete(provider)
      }
    }
  }

  const cancelOAuthSession = async (
    provider: OAuthLoginProvider,
  ): Promise<boolean> => {
    const active = activeOAuthSessions.get(provider)
    if (!active) return false
    const key = getStoredAdminKey()
    if (!active.sessionId || !key) {
      active.cancel()
      activeOAuthSessions.delete(provider)
      return true
    }
    const response = await adminFetch(
      `/admin/auth/oauth/${provider}/sessions/${encodeURIComponent(active.sessionId)}`,
      { method: 'DELETE' },
    )
    if (response.status === 404) {
      active.cancel()
      return true
    }
    const payload = (await (await requireAdminResponse(response)).json()) as {
      cancelled: boolean
    }
    if (payload.cancelled) {
      active.cancel()
    } else {
      active.wake()
    }
    return payload.cancelled
  }

  return {
    getAuthStatus: () => adminJson<AuthStatus>('/admin/auth/status'),
    getDeviceCode: () => unsupportedInWeb('GitHub sign-in'),
    saveToken: (token: string) =>
      runAuthMutation('/admin/auth/copilot/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      }),
    checkSavedToken: () => adminJson<AuthStatus>('/admin/auth/status'),
    configureProvider: (input: ProviderAuthInput) =>
      runAuthMutation('/admin/auth/providers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),
    getModelsDevProviders: () =>
      adminJson<Array<ModelsDevProviderOption>>(
        '/admin/auth/models-dev-providers',
      ),
    getCopilotAccounts: () =>
      adminJson<Array<CodexAccountSummary>>(
        '/admin/auth/oauth/copilot/accounts',
      ),
    switchCopilotAccount: (accountId: string) =>
      runAuthMutation('/admin/auth/oauth/copilot/accounts/select', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId }),
      }),
    removeCopilotAccount: (accountId: string) =>
      runAuthMutation(
        `/admin/auth/oauth/copilot/accounts/${encodeURIComponent(accountId)}`,
        { method: 'DELETE' },
      ),
    startCopilotLogin: (input?: CopilotLoginInput) =>
      startOAuthSession('copilot', input),
    cancelCopilotLogin: () => cancelOAuthSession('copilot'),
    onCopilotAuth: (callback: (info: CopilotDeviceCodeInfo) => void) => {
      copilotAuthListeners.add(callback)
      return () => {
        copilotAuthListeners.delete(callback)
      }
    },
    onCopilotLoginSaving: (callback: () => void) => {
      copilotSavingListeners.add(callback)
      return () => {
        copilotSavingListeners.delete(callback)
      }
    },
    getCodexAccounts: () =>
      adminJson<Array<CodexAccountSummary>>('/admin/auth/oauth/codex/accounts'),
    switchCodexAccount: (accountId: string) =>
      runAuthMutation('/admin/auth/oauth/codex/accounts/select', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId }),
      }),
    removeCodexAccount: (accountId: string) =>
      runAuthMutation(
        `/admin/auth/oauth/codex/accounts/${encodeURIComponent(accountId)}`,
        { method: 'DELETE' },
      ),
    startCodexLogin: (input?: CodexLoginInput) =>
      startOAuthSession('codex', input),
    cancelCodexLogin: () => cancelOAuthSession('codex'),
    submitCodexCallback: async (callbackUrlOrCode: string) => {
      const active = activeOAuthSessions.get('codex')
      if (!active?.sessionId) {
        throw new Error('No Codex authorization is currently in progress.')
      }
      await adminJson(
        `/admin/auth/oauth/codex/sessions/${encodeURIComponent(active.sessionId)}/callback`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ callbackUrlOrCode }),
        },
      )
      active.wake()
    },
    onCodexAuthUrl: (callback: (url: string) => void) => {
      codexAuthUrlListeners.add(callback)
      return () => {
        codexAuthUrlListeners.delete(callback)
      }
    },
    onCodexLoginSaving: (callback: () => void) => {
      codexSavingListeners.add(callback)
      return () => {
        codexSavingListeners.delete(callback)
      }
    },
    getXaiAccounts: () =>
      adminJson<Array<CodexAccountSummary>>('/admin/auth/oauth/xai/accounts'),
    switchXaiAccount: (accountId: string) =>
      runAuthMutation('/admin/auth/oauth/xai/accounts/select', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId }),
      }),
    removeXaiAccount: (accountId: string) =>
      runAuthMutation(
        `/admin/auth/oauth/xai/accounts/${encodeURIComponent(accountId)}`,
        { method: 'DELETE' },
      ),
    startXaiLogin: (input?: XaiLoginInput) => startOAuthSession('xai', input),
    cancelXaiLogin: () => cancelOAuthSession('xai'),
    onXaiAuth: (callback: (info: XaiAuthInfo) => void) => {
      xaiAuthListeners.add(callback)
      return () => {
        xaiAuthListeners.delete(callback)
      }
    },
    onXaiLoginSaving: (callback: () => void) => {
      xaiSavingListeners.add(callback)
      return () => {
        xaiSavingListeners.delete(callback)
      }
    },
    logout: async () => {
      const adminKey = getStoredAdminKey()
      const activeEntries = [...activeOAuthSessions.entries()].flatMap(
        ([provider, { sessionId }]) =>
          sessionId ? [{ provider, sessionId }] : [],
      )
      cancelAllOAuthPollers()
      clearStoredAdminKey()
      onLogoutReset()
      if (adminKey && activeEntries.length > 0) {
        await Promise.all(
          activeEntries.map(({ provider, sessionId }) =>
            cancelServerOAuthBestEffort(provider, sessionId, adminKey),
          ),
        )
      }
    },
  }
}
