import type { ClientModelOption } from '../../shared/client-integrations'
import { createDefaultSettings } from '../../shared/default-settings'
import { setTokenUsageQueryFilters } from '../../shared/token-usage-filters'
import type {
  ApiKeyQuotaUsage,
  AppConfigDocument,
  AppConfigSaveResult,
  AppUpdateStatus,
  DesktopSettings,
  GatewayApiKeyConfig,
  ModelMappingsConfig,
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
} from '../types/ipc'
import type { SaveMediaInput } from '../types/media'
import type { ConfigEditorReply } from './config-editor-errors'
import { setWebConsoleMode } from './runtime-mode'

const ADMIN_KEY_STORAGE_KEY = 'copilot-api.console.admin-key'
const WEB_SETTINGS_STORAGE_KEY = 'copilot-api.console.settings'
const THEME_STORAGE_KEY = 'copilot-api-theme-pref'
const LANG_STORAGE_KEY = 'copilot-api-lang-pref'
const LOG_POLL_INTERVAL_MS = 3000
const GATEWAY_LOG_TIMESTAMP =
  /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\]/u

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

export function createWebElectronAPI(): Window['electronAPI'] {
  const logListeners = new Set<(log: ServerLogRecord) => void>()
  let logPollTimer: ReturnType<typeof setInterval> | null = null
  let logPollInFlight = false
  let lastLogSequence = 0
  let lastLogInstanceId: string | null = null
  let logSequenceOffset = 0
  let pendingLogRequest: Promise<void> = Promise.resolve()
  let seenAuthGeneration = authGeneration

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
    getAuthStatus: () => Promise.resolve({ success: true, mode: 'provider' }),
    getDeviceCode: () => unsupportedInWeb('GitHub sign-in'),
    saveToken: () => unsupportedInWeb('GitHub sign-in'),
    checkSavedToken: () => Promise.resolve({ success: true, mode: 'provider' }),
    configureProvider: () => unsupportedInWeb('Provider auth setup'),
    getModelsDevProviders: () => Promise.resolve([]),
    getCopilotAccounts: () => Promise.resolve([]),
    switchCopilotAccount: () =>
      unsupportedInWeb('GitHub Copilot account switching'),
    removeCopilotAccount: () =>
      unsupportedInWeb('GitHub Copilot account removal'),
    startCopilotLogin: () => unsupportedInWeb('GitHub sign-in'),
    cancelCopilotLogin: () => Promise.resolve(false),
    onCopilotAuth: () => () => {},
    onCopilotLoginSaving: () => () => {},
    getCodexAccounts: () => Promise.resolve([]),
    switchCodexAccount: () => unsupportedInWeb('Codex account switching'),
    removeCodexAccount: () => unsupportedInWeb('Codex account removal'),
    startCodexLogin: () => unsupportedInWeb('Codex OAuth login'),
    cancelCodexLogin: () => Promise.resolve(false),
    onCodexAuthUrl: () => () => {},
    onCodexLoginSaving: () => () => {},
    getXaiAccounts: () => Promise.resolve([]),
    switchXaiAccount: () => unsupportedInWeb('xAI account switching'),
    removeXaiAccount: () => unsupportedInWeb('xAI account removal'),
    startXaiLogin: () => unsupportedInWeb('xAI OAuth login'),
    cancelXaiLogin: () => Promise.resolve(false),
    onXaiAuth: () => () => {},
    onXaiLoginSaving: () => () => {},
    logout: () => {
      clearStoredAdminKey()
      resetLogCursor()
      return Promise.resolve()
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
