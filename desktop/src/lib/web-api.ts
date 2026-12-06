import type { ClientModelOption } from '../../shared/client-integrations'
import { createDefaultSettings } from '../../shared/default-settings'
import { setTokenUsageQueryFilters } from '../../shared/token-usage-filters'
import type {
  ApiKeyQuotaUsage,
  AppConfigDocument,
  AppConfigSaveResult,
  AppUpdateStatus,
  AuthResult,
  AuthStatus,
  CodexAccountSummary,
  CopilotDeviceCodeInfo,
  DesktopSettings,
  GatewayApiKeyConfig,
  ModelMappingsConfig,
  ModelsDevProviderOption,
  ProviderAuthInput,
  ProviderManagementConfig,
  ProviderModelOptions,
  ServerAuthInfo,
  ServerKeysConfig,
  ServerKeysConfigUpdate,
  ServerLogRecord,
  ServerStatus,
  SubscriptionProvider,
  SubscriptionUsage,
  TokenUsagePeriod,
  TokenUsageUpstreamCredential,
  XaiAuthInfo,
} from '../types/ipc'
import type { SaveMediaInput } from '../types/media'
import type { ConfigEditorReply } from './config-editor-errors'
import { setWebConsoleMode } from './runtime-mode'

const ADMIN_KEY_STORAGE_KEY = 'copilot-api.console.admin-key'
const WEB_SETTINGS_STORAGE_KEY = 'copilot-api.console.settings'
const THEME_STORAGE_KEY = 'copilot-api-theme-pref'
const LANG_STORAGE_KEY = 'copilot-api-lang-pref'
const LOG_POLL_INTERVAL_MS = 3000
const DEFAULT_OAUTH_POLL_INTERVAL_MS = 1000
const GATEWAY_LOG_TIMESTAMP =
  /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\]/u

type WebOAuthProvider = 'copilot' | 'codex' | 'xai'

interface OAuthSessionSnapshot {
  id: string
  provider: WebOAuthProvider
  status:
    'starting' | 'pending' | 'saving' | 'succeeded' | 'failed' | 'cancelled'
  copilotAuth?: CopilotDeviceCodeInfo
  codexAuth?: { url: string; callbackMode: 'local-or-manual' | 'manual-only' }
  xaiAuth?: XaiAuthInfo
  result?: AuthResult
  error?: string
}

export interface WebElectronAPIOptions {
  oauthPollIntervalMs?: number
}

export class AdminAuthError extends Error {
  readonly status: number

  constructor(message: string, status = 401) {
    super(message)
    this.name = 'AdminAuthError'
    this.status = status
  }
}

const TOKEN_USAGE_PERIODS = new Set([
  'today',
  'this_week',
  'last_7_days',
  'this_month',
  'last_30_days',
  'lifetime',
])

export interface AdminStatusResponse {
  ok: boolean
  running: boolean
  port: number
  networkExposed: boolean
  auth: ServerAuthInfo
}

type UnauthorizedListener = () => void
const unauthorizedListeners = new Set<UnauthorizedListener>()

function notifyUnauthorized(): void {
  clearStoredAdminKey()
  for (const listener of unauthorizedListeners) {
    listener()
  }
}

export function onWebUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener)
  return () => {
    unauthorizedListeners.delete(listener)
  }
}

export function getStoredAdminKey(): string {
  try {
    return (
      window.sessionStorage.getItem(ADMIN_KEY_STORAGE_KEY)?.trim()
      || window.localStorage.getItem(ADMIN_KEY_STORAGE_KEY)?.trim()
      || ''
    )
  } catch {
    return ''
  }
}

export function setStoredAdminKey(key: string, remember = false): void {
  authGeneration += 1
  const normalized = key.trim()
  try {
    if (!normalized) {
      window.sessionStorage.removeItem(ADMIN_KEY_STORAGE_KEY)
      window.localStorage.removeItem(ADMIN_KEY_STORAGE_KEY)
      return
    }
    window.sessionStorage.setItem(ADMIN_KEY_STORAGE_KEY, normalized)
    if (remember) {
      window.localStorage.setItem(ADMIN_KEY_STORAGE_KEY, normalized)
    } else {
      window.localStorage.removeItem(ADMIN_KEY_STORAGE_KEY)
    }
  } catch {
    // Ignore storage failures in restricted browser environments.
  }
}

let authGeneration = 0

export function clearStoredAdminKey(): void {
  authGeneration += 1
  try {
    window.sessionStorage.removeItem(ADMIN_KEY_STORAGE_KEY)
    window.localStorage.removeItem(ADMIN_KEY_STORAGE_KEY)
  } catch {
    // Ignore storage failures.
  }
}

function readWebSettings(): DesktopSettings {
  const defaults = createDefaultSettings()
  try {
    const raw = window.localStorage.getItem(WEB_SETTINGS_STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as Partial<DesktopSettings>) : {}
    const cachedTheme = window.localStorage.getItem(THEME_STORAGE_KEY)
    const cachedLang = window.localStorage.getItem(LANG_STORAGE_KEY)
    const theme =
      (
        cachedTheme === 'light'
        || cachedTheme === 'dark'
        || cachedTheme === 'auto'
      ) ?
        cachedTheme
      : (
        parsed.theme === 'light'
        || parsed.theme === 'dark'
        || parsed.theme === 'auto'
      ) ?
        parsed.theme
      : defaults.theme
    const language =
      cachedLang === 'en' || cachedLang === 'zh' || cachedLang === 'auto' ?
        cachedLang
      : (
        parsed.language === 'en'
        || parsed.language === 'zh'
        || parsed.language === 'auto'
      ) ?
        parsed.language
      : defaults.language
    return {
      ...defaults,
      theme,
      language,
    }
  } catch {
    return defaults
  }
}

function writeWebSettings(settings: DesktopSettings): void {
  try {
    window.localStorage.setItem(
      WEB_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        language: settings.language,
        theme: settings.theme,
      }),
    )
    window.localStorage.setItem(THEME_STORAGE_KEY, settings.theme)
    window.localStorage.setItem(LANG_STORAGE_KEY, settings.language)
  } catch {
    // Ignore storage failures.
  }
}

async function readApiError(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as {
      error?: { message?: string }
    }
    return payload.error?.message || response.statusText || 'Request failed'
  } catch {
    return response.statusText || 'Request failed'
  }
}

export function isRemoteHttpConsole(
  {
    protocol,
    hostname,
  }: Pick<Location, 'protocol' | 'hostname'> = window.location,
): boolean {
  // The browser canonicalizes IP literals before exposing location.hostname.
  return (
    protocol === 'http:'
    && hostname !== 'localhost'
    && hostname !== 'localhost.'
    && !/^127(?:\.\d{1,3}){3}$/u.test(hostname)
    && hostname !== '[::1]'
    && !/^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/u.test(hostname)
  )
}

async function adminFetch(
  path: string,
  init: RequestInit = {},
  options: { adminKey?: string; notifyOn401?: boolean } = {},
): Promise<Response> {
  const key = options.adminKey ?? getStoredAdminKey()
  const generation = authGeneration
  const headers = new Headers(init.headers)
  if (key) headers.set('x-api-key', key)

  const response = await fetch(path, {
    ...init,
    headers,
  })
  if (
    response.status === 401
    && options.notifyOn401 !== false
    && generation === authGeneration
  ) {
    notifyUnauthorized()
  }
  return response
}

async function requireAdminResponse(response: Response): Promise<Response> {
  if (!response.ok) {
    const message = await readApiError(response)
    if (response.status === 401) {
      throw new AdminAuthError(message, 401)
    }
    throw new Error(message)
  }
  return response
}

async function adminJson<T>(
  path: string,
  init?: RequestInit,
  options?: { adminKey?: string; notifyOn401?: boolean },
): Promise<T> {
  const response = await requireAdminResponse(
    await adminFetch(path, init, options),
  )
  return (await response.json()) as T
}

async function adminNullableJson(path: string): Promise<unknown> {
  try {
    const response = await adminFetch(path)
    if (!response.ok) return null
    return (await response.json()) as unknown
  } catch {
    return null
  }
}

export async function verifyAdminKey(
  adminKey: string,
): Promise<AdminStatusResponse> {
  return adminJson<AdminStatusResponse>('/admin/status', undefined, {
    adminKey: adminKey.trim(),
    notifyOn401: false,
  })
}

export async function reloadGatewayConfig(): Promise<void> {
  await adminJson('/admin/config/reload', { method: 'POST' })
}

function normalizePeriod(period: TokenUsagePeriod): string {
  return TOKEN_USAGE_PERIODS.has(period) ? period : 'today'
}

function unsupportedInWeb(feature: string): Promise<never> {
  return Promise.reject(
    new Error(`${feature} is only available in the desktop app.`),
  )
}

function disabledUpdateStatus(): AppUpdateStatus {
  return {
    phase: 'disabled',
    currentVersion: '',
    manualInstall: true,
    releaseUrl: 'https://github.com/caozhiyuan/copilot-api/releases',
  }
}

function formatLocalLogTime(text: string): string {
  return text.replace(GATEWAY_LOG_TIMESTAMP, (prefix, timestamp: string) => {
    const date = new Date(timestamp)
    const time = date.getTime()
    if (!Number.isFinite(time)) return prefix
    const localTime = new Date(time - date.getTimezoneOffset() * 60_000)
    return `[${localTime.toISOString().slice(0, -1).replace('T', ' ')}]`
  })
}

export function createWebElectronAPI(
  options: WebElectronAPIOptions = {},
): Window['electronAPI'] {
  const oauthPollIntervalMs =
    options.oauthPollIntervalMs ?? DEFAULT_OAUTH_POLL_INTERVAL_MS
  const logListeners = new Set<(log: ServerLogRecord) => void>()
  const copilotAuthListeners = new Set<(info: CopilotDeviceCodeInfo) => void>()
  const copilotSavingListeners = new Set<() => void>()
  const codexAuthUrlListeners = new Set<(url: string) => void>()
  const codexSavingListeners = new Set<() => void>()
  const xaiAuthListeners = new Set<(info: XaiAuthInfo) => void>()
  const xaiSavingListeners = new Set<() => void>()
  const activeOAuthSessions = new Map<
    WebOAuthProvider,
    {
      sessionId: string | null
      startAbort: AbortController
      cancelled: boolean
      wake: () => void
      abortCancelled: () => void
    }
  >()
  let logPollTimer: ReturnType<typeof setInterval> | null = null
  let logPollInFlight = false
  let lastLogSequence = 0
  let lastLogInstanceId: string | null = null
  let logSequenceOffset = 0
  let pendingLogRequest: Promise<void> = Promise.resolve()
  let seenAuthGeneration = authGeneration

  const cancelAllOAuthPollers = () => {
    for (const active of activeOAuthSessions.values()) {
      active.abortCancelled()
    }
    activeOAuthSessions.clear()
  }

  const cancelServerOAuthBestEffort = (
    provider: WebOAuthProvider,
    sessionId: string | null,
    adminKey: string,
  ) => {
    if (!adminKey) return Promise.resolve()
    const path =
      sessionId ?
        `/admin/auth/oauth/${provider}/sessions/${encodeURIComponent(sessionId)}`
      : `/admin/auth/oauth/${provider}/sessions/active`
    return adminFetch(
      path,
      { method: 'DELETE' },
      { adminKey, notifyOn401: false },
    ).then(
      () => {},
      () => {},
    )
  }

  const runAuthMutation = async (
    path: string,
    init: RequestInit,
  ): Promise<AuthResult> => {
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

  const snapshotToAuthResult = (snapshot: OAuthSessionSnapshot): AuthResult => {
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

  const startOAuthSession = async (
    provider: WebOAuthProvider,
    input?: { alias?: string },
  ): Promise<AuthResult> => {
    const generation = authGeneration
    const startAdminKey = getStoredAdminKey()
    let wakeWaiter: (() => void) | undefined
    const activeEntry = {
      sessionId: null as string | null,
      startAbort: new AbortController(),
      cancelled: false,
      wake: () => {
        wakeWaiter?.()
      },
      abortCancelled: () => {
        activeEntry.cancelled = true
        activeEntry.startAbort.abort()
        wakeWaiter?.()
      },
    }
    activeOAuthSessions.set(provider, activeEntry)

    const requestStart = async (): Promise<Response> =>
      await adminFetch(`/admin/auth/oauth/${provider}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input?.alias ? { alias: input.alias } : {}),
        signal: activeEntry.startAbort.signal,
      })

    let initial: OAuthSessionSnapshot
    try {
      let startResponse = await requestStart()
      // Recover automatically if a stale pending session from a previous page
      // load or tab is holding the provider slot, while never interrupting a
      // session that is already saving credentials.
      if (
        startResponse.status === 409
        && !activeEntry.cancelled
        && generation === authGeneration
      ) {
        const cancelResp = await adminFetch(
          `/admin/auth/oauth/${provider}/sessions/active`,
          { method: 'DELETE', signal: activeEntry.startAbort.signal },
        )
        if (cancelResp.ok) {
          const cancelData = (await cancelResp.json()) as {
            cancelled?: boolean
          }
          if (
            cancelData.cancelled
            && !activeEntry.cancelled
            && generation === authGeneration
          ) {
            startResponse = await requestStart()
          }
        }
      }

      if (activeEntry.cancelled || generation !== authGeneration) {
        if (startResponse.ok) {
          const late = (await startResponse.json().catch(() => null)) as {
            id?: string
          } | null
          if (late?.id) {
            void cancelServerOAuthBestEffort(provider, late.id, startAdminKey)
          }
        }
        return { success: false, mode: 'none', cancelled: true }
      }

      initial = (await (
        await requireAdminResponse(startResponse)
      ).json()) as OAuthSessionSnapshot
    } catch (error) {
      if (activeEntry.cancelled || generation !== authGeneration) {
        return { success: false, mode: 'none', cancelled: true }
      }
      if (error instanceof AdminAuthError) throw error
      return {
        success: false,
        mode: 'none',
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      if (
        (activeEntry.cancelled || generation !== authGeneration)
        && activeOAuthSessions.get(provider) === activeEntry
      ) {
        activeOAuthSessions.delete(provider)
      }
    }

    if (activeEntry.cancelled || generation !== authGeneration) {
      void cancelServerOAuthBestEffort(provider, initial.id, startAdminKey)
      return { success: false, mode: 'none', cancelled: true }
    }

    activeEntry.sessionId = initial.id

    let authPublished = false
    let savingPublished = false
    const emitFromSnapshot = (snapshot: OAuthSessionSnapshot) => {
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
        if (activeEntry.cancelled || generation !== authGeneration) {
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
          const snapshot = (await response.json()) as OAuthSessionSnapshot
          if (activeEntry.cancelled || generation !== authGeneration) {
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
    provider: WebOAuthProvider,
  ): Promise<boolean> => {
    const active = activeOAuthSessions.get(provider)
    if (!active) return false
    const key = getStoredAdminKey()
    if (!active.sessionId) {
      active.abortCancelled()
      if (activeOAuthSessions.get(provider) === active) {
        activeOAuthSessions.delete(provider)
      }
      if (key) {
        void cancelServerOAuthBestEffort(provider, null, key)
      }
      return true
    }
    if (!key) {
      active.abortCancelled()
      if (activeOAuthSessions.get(provider) === active) {
        activeOAuthSessions.delete(provider)
      }
      return true
    }
    const response = await adminFetch(
      `/admin/auth/oauth/${provider}/sessions/${encodeURIComponent(active.sessionId)}`,
      { method: 'DELETE' },
    )
    if (response.status === 404) {
      active.abortCancelled()
      return true
    }
    const payload = (await (await requireAdminResponse(response)).json()) as {
      cancelled: boolean
    }
    if (payload.cancelled) {
      active.abortCancelled()
    } else {
      active.wake()
    }
    return payload.cancelled
  }

  const resetLogCursor = () => {
    lastLogSequence = 0
    lastLogInstanceId = null
    logSequenceOffset = 0
    seenAuthGeneration = authGeneration
  }

  const assertLogSession = (generation: number) => {
    if (generation !== authGeneration) {
      throw new AdminAuthError('The Web Console session has changed.')
    }
  }

  const runLogRequest = <T>(
    operation: (generation: number) => Promise<T>,
  ): Promise<T> => {
    const generation = authGeneration
    const request = pendingLogRequest.then(() => {
      assertLogSession(generation)
      if (seenAuthGeneration !== generation) resetLogCursor()
      return operation(generation)
    })
    pendingLogRequest = request.then(
      () => {},
      () => {},
    )
    return request
  }

  const stopLogPollingIfIdle = () => {
    if (logListeners.size === 0 && logPollTimer !== null) {
      clearInterval(logPollTimer)
      logPollTimer = null
    }
  }

  const updateLogInstance = (response: Response): boolean => {
    const instanceId = response.headers.get('x-gateway-instance-id')
    if (!instanceId) return false

    const restarted =
      lastLogInstanceId !== null && instanceId !== lastLogInstanceId
    if (restarted) {
      // The panel uses one sequence to order logs and discard cleared entries.
      logSequenceOffset += lastLogSequence
      lastLogSequence = 0
    }
    lastLogInstanceId = instanceId
    return restarted
  }

  const translateLogRecords = (
    records: ServerLogRecord[],
  ): ServerLogRecord[] => {
    lastLogSequence = Math.max(lastLogSequence, records.at(-1)?.sequence ?? 0)
    return records.map((record) => ({
      ...record,
      sequence: logSequenceOffset + record.sequence,
      text: formatLocalLogTime(record.text),
    }))
  }

  const readLogHistory = async (path: string, generation: number) => {
    const response = await requireAdminResponse(await adminFetch(path))
    const records = (await response.json()) as ServerLogRecord[]
    assertLogSession(generation)
    return { records, restarted: updateLogInstance(response) }
  }

  const pollNewLogs = async () => {
    if (logPollInFlight || logListeners.size === 0 || !getStoredAdminKey()) {
      return
    }
    logPollInFlight = true
    try {
      await runLogRequest(async (generation) => {
        const result = await readLogHistory(
          `/admin/logs?since=${lastLogSequence}`,
          generation,
        )
        const records =
          result.restarted ?
            (await readLogHistory('/admin/logs?since=0', generation)).records
          : result.records
        for (const record of translateLogRecords(records)) {
          for (const listener of logListeners) {
            listener(record)
          }
        }
      })
    } catch {
      // Retry on the next interval.
    } finally {
      logPollInFlight = false
    }
  }

  const ensureLogPolling = () => {
    if (logPollTimer !== null) return
    logPollTimer = setInterval(() => {
      void pollNewLogs()
    }, LOG_POLL_INTERVAL_MS)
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
    startCopilotLogin: (input) => startOAuthSession('copilot', input),
    cancelCopilotLogin: () => cancelOAuthSession('copilot'),
    onCopilotAuth: (callback) => {
      copilotAuthListeners.add(callback)
      return () => {
        copilotAuthListeners.delete(callback)
      }
    },
    onCopilotLoginSaving: (callback) => {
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
    startCodexLogin: (input) => startOAuthSession('codex', input),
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
    onCodexAuthUrl: (callback) => {
      codexAuthUrlListeners.add(callback)
      return () => {
        codexAuthUrlListeners.delete(callback)
      }
    },
    onCodexLoginSaving: (callback) => {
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
    startXaiLogin: (input) => startOAuthSession('xai', input),
    cancelXaiLogin: () => cancelOAuthSession('xai'),
    onXaiAuth: (callback) => {
      xaiAuthListeners.add(callback)
      return () => {
        xaiAuthListeners.delete(callback)
      }
    },
    onXaiLoginSaving: (callback) => {
      xaiSavingListeners.add(callback)
      return () => {
        xaiSavingListeners.delete(callback)
      }
    },
    logout: async () => {
      const adminKey = getStoredAdminKey()
      const activeEntries = [...activeOAuthSessions.entries()].map(
        ([provider, entry]) => ({
          provider,
          sessionId: entry.sessionId,
        }),
      )
      cancelAllOAuthPollers()
      clearStoredAdminKey()
      resetLogCursor()
      if (adminKey && activeEntries.length > 0) {
        await Promise.all(
          activeEntries.map(({ provider, sessionId }) =>
            cancelServerOAuthBestEffort(provider, sessionId, adminKey),
          ),
        )
      }
    },

    startServer: async () => {
      const status = await adminJson<AdminStatusResponse>('/admin/status')
      return { running: status.running, port: status.port, host: '' }
    },
    stopServer: () => unsupportedInWeb('Stopping the server'),
    getServerStatus: async (): Promise<ServerStatus> => {
      try {
        const status = await adminJson<AdminStatusResponse>('/admin/status')
        return { running: status.running, port: status.port, host: '' }
      } catch {
        return { running: true, port: 4141, host: '' }
      }
    },

    getSettings: () => Promise.resolve(readWebSettings()),
    getBunRuntime: () => Promise.resolve({ available: false }),
    getAppUpdateStatus: () => Promise.resolve(disabledUpdateStatus()),
    checkAppUpdate: () => Promise.resolve(disabledUpdateStatus()),
    installAppUpdate: () => Promise.resolve(disabledUpdateStatus()),
    openAppUpdatePackage: () => unsupportedInWeb('App updates'),
    onAppUpdateStatus: () => () => {},
    saveSettings: (settings: DesktopSettings) => {
      writeWebSettings(settings)
      return Promise.resolve()
    },

    getModelMappingsConfig: () =>
      adminJson<ModelMappingsConfig>('/admin/config/model-mappings'),
    saveModelMappings: async (
      modelMappings: Record<string, string | string[]>,
    ) => {
      await adminJson('/admin/config/model-mappings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelMappings }),
      })
    },

    getAppConfig: () =>
      adminJson<ConfigEditorReply<AppConfigDocument>>('/admin/config/document'),
    saveAppConfig: (input) =>
      adminJson<ConfigEditorReply<AppConfigSaveResult>>(
        '/admin/config/document',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        },
      ),
    applyAppConfig: (revision: string) =>
      adminJson<ConfigEditorReply<AppConfigSaveResult>>(
        '/admin/config/document/apply',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ revision }),
        },
      ),

    getProviderManagementConfig: () =>
      adminJson<ProviderManagementConfig>('/admin/providers'),
    saveProviderManagementConfig: (input) =>
      adminJson<ProviderManagementConfig>('/admin/providers', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),
    deleteProviderManagementConfig: (name) =>
      adminJson<ProviderManagementConfig>(
        `/admin/providers/${encodeURIComponent(name)}`,
        { method: 'DELETE' },
      ),
    getProviderModelOptions: () =>
      adminJson<ProviderModelOptions>('/admin/providers/model-options'),

    openUrl: (url: string) => {
      if (/^https?:\/\//i.test(url)) {
        window.open(url, '_blank', 'noopener,noreferrer')
      }
      return Promise.resolve()
    },

    fetchUsage: () => adminNullableJson('/admin/usage'),
    fetchSubscriptionUsage: async (
      provider: SubscriptionProvider,
    ): Promise<SubscriptionUsage | null> => {
      const response = await adminFetch(`/admin/usage/${provider}`)
      if (response.status === 404) return null
      if (!response.ok) throw new Error('Failed to fetch subscription usage')
      return (await response.json()) as SubscriptionUsage
    },
    fetchModels: () => adminNullableJson('/admin/models'),

    getClientIntegrations: () =>
      Promise.resolve({
        error: 'Client integrations require the desktop app.',
      }),
    getClientModels: async (client, apiKeyId) => {
      try {
        const params = new URLSearchParams({ client })
        if (client === 'codex') {
          params.set('client_version', '0.166.0')
        }
        if (apiKeyId?.trim()) {
          params.set('apiKeyId', apiKeyId.trim())
        }
        const data = await adminJson<ClientModelOption[]>(
          `/admin/clients/models?${params.toString()}`,
        )
        return { data }
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : 'modelsFailed',
        }
      }
    },
    setupClient: () =>
      Promise.resolve({
        error: 'Client integrations require the desktop app.',
      }),
    restoreClient: () =>
      Promise.resolve({
        error: 'Client integrations require the desktop app.',
      }),
    openClientConfig: () =>
      Promise.resolve({
        error: 'Client integrations require the desktop app.',
      }),

    createImages: () => unsupportedInWeb('Media Studio'),
    createVideo: () => unsupportedInWeb('Media Studio'),
    getVideo: () => unsupportedInWeb('Media Studio'),
    cancelMediaRequest: () => Promise.resolve(),
    saveMedia: (input: SaveMediaInput) => {
      if (!input.url) return Promise.resolve(false)
      const link = document.createElement('a')
      link.href = input.url
      link.download = input.kind === 'video' ? 'video.mp4' : 'image.png'
      document.body.append(link)
      link.click()
      link.remove()
      return Promise.resolve(true)
    },

    fetchTokenUsage: (
      period: TokenUsagePeriod,
      apiKeyId?: string,
      upstreamCredential?: TokenUsageUpstreamCredential,
    ) => {
      const params = new URLSearchParams({ period: normalizePeriod(period) })
      setTokenUsageQueryFilters(params, apiKeyId, upstreamCredential)
      return adminNullableJson(`/admin/token-usage?${params.toString()}`)
    },
    fetchTokenUsageDaily: (
      period: TokenUsagePeriod,
      apiKeyId?: string,
      upstreamCredential?: TokenUsageUpstreamCredential,
    ) => {
      const params = new URLSearchParams({ period: normalizePeriod(period) })
      setTokenUsageQueryFilters(params, apiKeyId, upstreamCredential)
      return adminNullableJson(`/admin/token-usage/daily?${params.toString()}`)
    },
    fetchTokenUsageEvents: (
      period: TokenUsagePeriod,
      page: number,
      pageSize: number,
      apiKeyId?: string,
      upstreamCredential?: TokenUsageUpstreamCredential,
    ) => {
      const params = new URLSearchParams({
        page: String(Number.isFinite(page) && page > 0 ? Math.floor(page) : 1),
        page_size: String(
          Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 20,
        ),
        period: normalizePeriod(period),
      })
      setTokenUsageQueryFilters(params, apiKeyId, upstreamCredential)
      return adminNullableJson(`/admin/token-usage/events?${params.toString()}`)
    },
    fetchTokenUsageSessions: (
      period: TokenUsagePeriod,
      page: number,
      pageSize: number,
      apiKeyId?: string,
      upstreamCredential?: TokenUsageUpstreamCredential,
    ) => {
      const params = new URLSearchParams({
        page: String(Number.isFinite(page) && page > 0 ? Math.floor(page) : 1),
        page_size: String(
          Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 5,
        ),
        period: normalizePeriod(period),
      })
      setTokenUsageQueryFilters(params, apiKeyId, upstreamCredential)
      return adminNullableJson(
        `/admin/token-usage/sessions?${params.toString()}`,
      )
    },

    getServerAuthInfo: async (): Promise<ServerAuthInfo> => {
      try {
        const status = await adminJson<AdminStatusResponse>('/admin/status')
        return status.auth
      } catch {
        return { enabled: false }
      }
    },
    getManagedApiKeys: () =>
      adminJson<GatewayApiKeyConfig[]>('/admin/api-keys'),
    saveManagedApiKey: (key: GatewayApiKeyConfig) =>
      adminJson<GatewayApiKeyConfig[]>('/admin/api-keys', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(key),
      }),
    removeManagedApiKey: (id: string) =>
      adminJson<GatewayApiKeyConfig[]>(
        `/admin/api-keys/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      ),
    getApiKeyQuotaUsage: async (): Promise<ApiKeyQuotaUsage[] | null> => {
      const result = await adminNullableJson('/admin/api-keys/usage')
      return Array.isArray(result) ? (result as ApiKeyQuotaUsage[]) : null
    },
    getServerKeys: () =>
      adminJson<ServerKeysConfig>('/admin/api-keys/server-keys'),
    saveServerKeys: (keys: ServerKeysConfigUpdate) =>
      adminJson<ServerKeysConfig>('/admin/api-keys/server-keys', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(keys),
      }),

    getLogs: () =>
      runLogRequest(async (generation) => {
        const { records } = await readLogHistory('/admin/logs', generation)
        return translateLogRecords(records)
      }),
    clearLogs: () =>
      runLogRequest(async (generation) => {
        const response = await requireAdminResponse(
          await adminFetch('/admin/logs', { method: 'DELETE' }),
        )
        const result = (await response.json()) as { watermark: number }
        assertLogSession(generation)
        updateLogInstance(response)
        lastLogSequence = result.watermark
        return logSequenceOffset + result.watermark
      }),

    onAuthSuccess: () => () => {},
    onServerStatus: () => () => {},
    onServerLog: (callback: (log: ServerLogRecord) => void) => {
      logListeners.add(callback)
      ensureLogPolling()
      return () => {
        logListeners.delete(callback)
        stopLogPollingIfIdle()
      }
    },

    platform: 'linux',
    windowReload: () => window.location.reload(),
    windowMinimize: () => {},
    windowMaximizeToggle: () => {},
    windowClose: () => {},
    windowQuit: () => {},
    windowZoomIn: () => {},
    windowZoomOut: () => {},
    windowZoomReset: () => {},
    windowIsMaximized: () => Promise.resolve(false),
    onWindowMaximizeChange: () => () => {},
  }
}

export function installWebElectronAPI(): void {
  if (typeof window === 'undefined' || window.electronAPI) return
  setWebConsoleMode(true)
  window.electronAPI = createWebElectronAPI()
}
