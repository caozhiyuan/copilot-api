import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test'
import { createTestDom } from './helpers/dom'

import { createDefaultSettings } from '../shared/default-settings'
import {
  copyTextToClipboard,
  generateRandomId,
} from '../src/lib/browser-compat'
import {
  getRuntimeCapabilities,
  isWebConsoleMode,
  setWebConsoleMode,
} from '../src/lib/runtime-mode'
import {
  AdminAuthError,
  clearStoredAdminKey,
  createWebElectronAPI,
  getStoredAdminKey,
  installWebElectronAPI,
  isRemoteHttpConsole,
  onWebUnauthorized,
  reloadGatewayConfig,
  setStoredAdminKey,
  verifyAdminKey,
} from '../src/lib/web-api'
import type { ServerLogRecord } from '../shared/types/ipc'

let cleanupDom: () => Promise<void>
const originalFetch = globalThis.fetch

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(async () => {
  ;({ cleanup: cleanupDom } = await createTestDom())
  setWebConsoleMode(false)
  clearStoredAdminKey()
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  setWebConsoleMode(false)
  clearStoredAdminKey()
  await cleanupDom()
})

describe('runtime-mode and web-api bridge', () => {
  test('warns only for non-loopback HTTP console URLs', () => {
    for (const url of [
      'http://nas.local/console',
      'http://192.168.1.5/console',
    ]) {
      expect(isRemoteHttpConsole(new URL(url))).toBe(true)
    }
    for (const url of [
      'https://nas.local/console',
      'http://localhost/console',
      'http://localhost./console',
      'http://127.2.0.1/console',
      'http://[::1]/console',
      'http://[::ffff:127.0.0.1]/console',
    ]) {
      expect(isRemoteHttpConsole(new URL(url))).toBe(false)
    }
  })

  test('reports desktop vs web runtime capabilities', () => {
    expect(isWebConsoleMode()).toBe(false)
    expect(getRuntimeCapabilities()).toEqual({
      isWeb: false,
      isDesktop: true,
      canManageServerLifecycle: true,
      canManageClients: true,
      canGenerateClientConfigs: false,
      canManageDesktopSettings: true,
      canCheckAppUpdates: true,
      canChangeAuth: true,
      canViewLogs: true,
    })

    setWebConsoleMode(true)
    expect(isWebConsoleMode()).toBe(true)
    expect(getRuntimeCapabilities()).toEqual({
      isWeb: true,
      isDesktop: false,
      canManageServerLifecycle: false,
      canManageClients: false,
      canGenerateClientConfigs: true,
      canManageDesktopSettings: false,
      canCheckAppUpdates: false,
      canChangeAuth: true,
      canViewLogs: true,
    })
  })

  test('manages admin key storage in sessionStorage and optional localStorage', () => {
    expect(getStoredAdminKey()).toBe('')

    setStoredAdminKey('  admin-1  ', false)
    expect(getStoredAdminKey()).toBe('admin-1')
    expect(window.sessionStorage.getItem('copilot-api.console.admin-key')).toBe(
      'admin-1',
    )
    expect(
      window.localStorage.getItem('copilot-api.console.admin-key'),
    ).toBeNull()

    setStoredAdminKey('admin-2', true)
    expect(window.localStorage.getItem('copilot-api.console.admin-key')).toBe(
      'admin-2',
    )

    setStoredAdminKey('   ')
    expect(getStoredAdminKey()).toBe('')
  })

  test('verifies admin key, reloads config, and notifies listeners on 401', async () => {
    const fetchMock = mock(async (input: string | URL | Request) => {
      const url = requestUrl(input)
      if (url === '/admin/status') {
        return jsonResponse({
          ok: true,
          running: true,
          port: 4141,
          networkExposed: false,
          auth: { enabled: false },
        })
      }
      if (url === '/admin/config/reload') {
        return jsonResponse({ reloaded: true })
      }
      return jsonResponse({ error: { message: 'Unauthorized' } }, 401)
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const status = await verifyAdminKey('secret-key')
    expect(status.running).toBe(true)
    expect(status.port).toBe(4141)

    setStoredAdminKey('secret-key')
    await reloadGatewayConfig()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const onUnauth = mock(() => {})
    const unsubscribe = onWebUnauthorized(onUnauth)
    const api = createWebElectronAPI()
    await expect(api.getManagedApiKeys()).rejects.toThrow('Unauthorized')
    expect(onUnauth).toHaveBeenCalledTimes(1)
    expect(getStoredAdminKey()).toBe('')
    unsubscribe()
  })

  test('forwards gateway admin calls, settings, logs, and browser helpers', async () => {
    setStoredAdminKey('admin-token')
    const calls: Array<{ url: string; method: string; key: string | null }> = []

    const fetchMock = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const headers = new Headers(init?.headers)
        calls.push({
          url,
          method: init?.method ?? 'GET',
          key: headers.get('x-api-key'),
        })

        if (url === '/admin/auth/status') {
          return jsonResponse({
            success: true,
            mode: 'provider',
            providers: ['dashscope'],
          })
        }
        if (url === '/admin/auth/models-dev-providers') {
          return jsonResponse([
            {
              id: 'openai',
              name: 'OpenAI',
              api: 'https://api.openai.com/v1',
              type: 'openai-responses',
            },
          ])
        }
        if (url === '/admin/auth/providers' && init?.method === 'POST') {
          return jsonResponse({
            success: true,
            mode: 'provider',
            providers: ['deepseek'],
          })
        }
        if (url === '/admin/auth/copilot/token' && init?.method === 'POST') {
          return jsonResponse({ success: true, mode: 'copilot' })
        }
        if (url === '/admin/auth/oauth/copilot/accounts') {
          return jsonResponse([
            { accountId: '1', login: 'octocat', active: true },
          ])
        }
        if (url === '/admin/auth/oauth/copilot/accounts/select') {
          return jsonResponse({ success: true, mode: 'copilot' })
        }
        if (
          url === '/admin/auth/oauth/copilot/accounts/2'
          && init?.method === 'DELETE'
        ) {
          return jsonResponse({ success: true, mode: 'copilot' })
        }
        if (url === '/admin/auth/oauth/codex/accounts') {
          return jsonResponse([{ accountId: 'c1', active: true }])
        }
        if (url === '/admin/auth/oauth/codex/accounts/select') {
          return jsonResponse({
            success: true,
            mode: 'provider',
            providers: ['codex'],
          })
        }
        if (
          url === '/admin/auth/oauth/codex/accounts/c2'
          && init?.method === 'DELETE'
        ) {
          return jsonResponse({
            success: true,
            mode: 'provider',
            providers: ['codex'],
          })
        }
        if (url === '/admin/auth/oauth/xai/accounts') {
          return jsonResponse([{ accountId: 'x1', active: true }])
        }
        if (url === '/admin/auth/oauth/xai/accounts/select') {
          return jsonResponse({
            success: true,
            mode: 'provider',
            providers: ['xai'],
          })
        }
        if (
          url === '/admin/auth/oauth/xai/accounts/x2'
          && init?.method === 'DELETE'
        ) {
          return jsonResponse({
            success: true,
            mode: 'provider',
            providers: ['xai'],
          })
        }
        if (url === '/admin/status') {
          return jsonResponse({
            ok: true,
            running: true,
            port: 5050,
            networkExposed: true,
            auth: {
              enabled: true,
              headerName: 'x-api-key',
              headerValue: 'sk-client',
            },
          })
        }
        if (url === '/admin/models') return jsonResponse({ data: [] })
        if (url === '/admin/usage') return jsonResponse({ ok: true })
        if (url === '/admin/usage/codex') return jsonResponse({ ok: true })
        if (url === '/admin/usage/codex/account?accountId=a%26b')
          return jsonResponse({ ok: true })
        if (url === '/admin/usage/xai') return jsonResponse({}, 404)
        if (url.startsWith('/admin/token-usage')) return jsonResponse({})
        if (url === '/admin/providers') {
          return jsonResponse({ configPath: 'config.json', providers: [] })
        }
        if (url === '/admin/providers/model-options') {
          return jsonResponse({ dashscope: ['qwen-plus'] })
        }
        if (url === '/admin/providers/pricing') {
          return jsonResponse({ catalogLoaded: true, providers: {} })
        }
        if (url === '/admin/providers/pricing?provider=codex') {
          return jsonResponse({ catalogLoaded: true, providers: {} })
        }
        if (url === '/admin/providers/pricing/templates') {
          return jsonResponse({ catalogLoaded: true, providers: [] })
        }
        if (url === '/admin/providers/pricing/templates?provider=openai') {
          return jsonResponse({ catalogLoaded: true, providers: [] })
        }
        if (
          new URL(url, 'http://localhost').pathname
            === '/admin/providers/dashscope'
          && init?.method === 'DELETE'
        ) {
          return jsonResponse({ configPath: 'config.json', providers: [] })
        }
        if (
          url
          === '/admin/api-keys/options?limit=20&name=QA+%26+release&activeOnly=true&after=k1'
        )
          return jsonResponse({ items: [{ id: 'k2' }], hasMore: false })
        if (url.startsWith('/admin/api-keys/page?'))
          return jsonResponse({ items: [], total: 0, usedCurrencies: [] })
        if (url === '/admin/api-keys/item/k1')
          return jsonResponse({ id: 'k1', key: 'sk-1' })
        if (url === '/admin/api-keys') return jsonResponse([])
        if (url === '/admin/api-keys/k1') return jsonResponse([])
        if (url === '/admin/api-keys/usage') return jsonResponse([])
        if (url === '/admin/api-keys/server-keys') {
          return jsonResponse({ apiKeys: [], adminApiKey: 'admin-token' })
        }
        if (url === '/admin/config/model-mappings') {
          return jsonResponse({ configPath: 'config.json', modelMappings: {} })
        }
        if (url === '/admin/config/editor') {
          return jsonResponse({
            configPath: 'config.json',
            content: '{}\n',
            revision: 'a'.repeat(64),
            defaultContent: '{}',
            saved: true,
            applied: true,
          })
        }
        if (url === '/admin/config/document/apply') {
          return jsonResponse({
            configPath: 'config.json',
            content: '{}\n',
            revision: 'a'.repeat(64),
            defaultContent: '{}',
            saved: true,
            applied: true,
          })
        }
        if (url === '/admin/logs' && init?.method === 'DELETE') {
          return jsonResponse({ watermark: 5 })
        }
        if (url.startsWith('/admin/logs')) {
          return jsonResponse([{ sequence: 1, text: 'ready\n' }])
        }
        if (url === '/admin/clients/models?client=claude') {
          return jsonResponse([
            { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
          ])
        }
        if (
          url
          === '/admin/clients/models?client=codex&client_version=0.166.0&apiKeyId=k1'
        ) {
          return jsonResponse([
            {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              reasoningEfforts: ['high', 'max'],
            },
          ])
        }
        return jsonResponse({}, 404)
      },
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const api = createWebElectronAPI()

    expect(await api.getAuthStatus()).toEqual({
      success: true,
      mode: 'provider',
      providers: ['dashscope'],
    })
    expect(await api.checkSavedToken()).toEqual({
      success: true,
      mode: 'provider',
      providers: ['dashscope'],
    })
    expect(await api.getModelsDevProviders()).toHaveLength(1)
    expect(
      await api.configureProvider({ provider: 'deepseek', apiKey: 'sk-ds' }),
    ).toEqual({
      success: true,
      mode: 'provider',
      providers: ['deepseek'],
    })
    expect(await api.saveToken('gho_test')).toEqual({
      success: true,
      mode: 'copilot',
    })
    expect(await api.getCopilotAccounts()).toEqual([
      { accountId: '1', login: 'octocat', active: true },
    ])
    expect(await api.switchCopilotAccount('1')).toEqual({
      success: true,
      mode: 'copilot',
    })
    expect(await api.removeCopilotAccount('2')).toEqual({
      success: true,
      mode: 'copilot',
    })
    expect(await api.getCodexAccounts()).toEqual([
      { accountId: 'c1', active: true },
    ])
    expect(await api.switchCodexAccount('c1')).toEqual({
      success: true,
      mode: 'provider',
      providers: ['codex'],
    })
    expect(await api.removeCodexAccount('c2')).toEqual({
      success: true,
      mode: 'provider',
      providers: ['codex'],
    })
    expect(await api.getXaiAccounts()).toEqual([
      { accountId: 'x1', active: true },
    ])
    expect(await api.switchXaiAccount('x1')).toEqual({
      success: true,
      mode: 'provider',
      providers: ['xai'],
    })
    expect(await api.removeXaiAccount('x2')).toEqual({
      success: true,
      mode: 'provider',
      providers: ['xai'],
    })
    expect(await api.getServerStatus()).toEqual({
      running: true,
      port: 5050,
      host: '',
    })
    expect(await api.startServer(5050)).toEqual({
      running: true,
      port: 5050,
      host: '',
    })
    expect(await api.getServerAuthInfo()).toEqual({
      enabled: true,
      headerName: 'x-api-key',
      headerValue: 'sk-client',
    })

    const nextSettings = {
      ...createDefaultSettings(),
      language: 'zh' as const,
      theme: 'dark' as const,
    }
    await api.saveSettings(nextSettings)
    const loadedSettings = await api.getSettings()
    expect(loadedSettings.language).toBe('zh')
    expect(loadedSettings.theme).toBe('dark')

    expect(await api.fetchModels()).toEqual({ data: [] })
    expect(await api.fetchUsage()).toEqual({ ok: true })
    expect(await api.fetchSubscriptionUsage('codex')).toEqual({
      ok: true,
    } as unknown as Awaited<ReturnType<typeof api.fetchSubscriptionUsage>>)
    expect(await api.fetchSubscriptionUsage('xai')).toBeNull()
    await api.fetchSubscriptionUsage('codex', 'a&b')
    expect(calls.at(-1)?.url).toBe('/admin/usage/codex/account?accountId=a%26b')

    await api.fetchRequestTraces({ traceId: 'example', apiKeyId: 'k1' })
    expect(calls.at(-1)?.url).toBe(
      '/admin/token-usage/traces?api_key_id=k1&period=today&page=1&trace_id=example',
    )
    await api.fetchTokenUsage('today', 'k1')
    await api.fetchTokenUsageDaily('last_7_days', 'k1')
    await api.fetchTokenUsageEvents('this_month', 2, 10, 'k1')
    await api.fetchTokenUsageSessions('lifetime', 1, 5, 'k1')
    const upstream = {
      provider: 'azure/foundry',
      credential: "azure-entra:foo'bar",
    }
    await api.fetchTokenUsage('today', 'k1', upstream)
    await api.fetchTokenUsageDaily('today', 'k1', upstream)
    await api.fetchTokenUsageEvents('today', 1, 10, 'k1', upstream)
    await api.fetchTokenUsageSessions('today', 1, 5, 'k1', upstream)
    const scopedUsageCalls = calls
      .map(({ url }) => new URL(url, 'http://localhost'))
      .filter((url) => url.searchParams.has('upstream_credential'))
    expect(scopedUsageCalls.map((url) => url.pathname)).toEqual([
      '/admin/token-usage',
      '/admin/token-usage/daily',
      '/admin/token-usage/events',
      '/admin/token-usage/sessions',
    ])
    for (const url of scopedUsageCalls) {
      expect(url.searchParams.get('upstream_provider')).toBe(upstream.provider)
      expect(url.searchParams.get('upstream_credential')).toBe(
        upstream.credential,
      )
      expect(url.searchParams.get('api_key_id')).toBe('k1')
    }

    await api.getProviderManagementConfig()
    await api.saveProviderManagementConfig({ providers: {} })
    const providerRevision = 'a'.repeat(64)
    await api.deleteProviderManagementConfig('dashscope', providerRevision)
    expect(
      calls.find(
        ({ url }) =>
          url === `/admin/providers/dashscope?revision=${providerRevision}`,
      ),
    ).toMatchObject({ method: 'DELETE' })
    expect(await api.getProviderModelOptions()).toEqual({
      dashscope: ['qwen-plus'],
    })
    expect(await api.getProviderPricing()).toEqual({
      catalogLoaded: true,
      providers: {},
    })
    expect(await api.getProviderPricing('codex')).toEqual({
      catalogLoaded: true,
      providers: {},
    })
    expect(await api.getModelsDevPricingTemplates()).toEqual({
      catalogLoaded: true,
      providers: [],
    })
    expect(await api.getModelsDevPricingTemplates('openai')).toEqual({
      catalogLoaded: true,
      providers: [],
    })

    expect(
      await api.getManagedApiKeyOptions({
        limit: 20,
        name: 'QA & release',
        activeOnly: true,
        after: 'k1',
      }),
    ).toEqual({ items: [{ id: 'k2' }], hasMore: false })
    await api.getManagedApiKeys()
    expect(
      await api.getManagedApiKeyPage({
        page: 2,
        pageSize: 20,
        name: 'QA & release',
      }),
    ).toEqual({ items: [], total: 0, usedCurrencies: [] })
    expect(await api.getManagedApiKey('k1')).toEqual({ id: 'k1', key: 'sk-1' })
    expect(await api.getApiKeyQuotaUsage(['k1'])).toEqual([])
    expect(
      calls.some(
        ({ url, method }) =>
          url === '/admin/api-keys/page?page=2&pageSize=20&name=QA+%26+release'
          && method === 'GET',
      ),
    ).toBe(true)
    expect(
      calls.some(
        ({ url, method }) =>
          url === '/admin/api-keys/usage' && method === 'POST',
      ),
    ).toBe(true)
    await api.saveManagedApiKey({ id: 'k1', key: 'sk-1' })
    await api.removeManagedApiKey('k1')
    expect(await api.getApiKeyQuotaUsage()).toEqual([])
    await api.getServerKeys()
    await api.saveServerKeys({ isolateApiKeyUsage: true })

    await api.getModelMappingsConfig()
    await api.saveModelMappings({ a: 'b' })
    await api.getAppConfig()
    await api.saveAppConfig({ content: '{}\n', revision: 'a'.repeat(64) })
    await api.applyAppConfig('a'.repeat(64))

    expect(await api.getLogs()).toEqual([{ sequence: 1, text: 'ready\n' }])
    expect(await api.clearLogs()).toBe(5)
    const stopLogs = api.onServerLog(() => {})
    stopLogs()

    const openSpy = mock(() => null)
    Object.defineProperty(window, 'open', {
      configurable: true,
      writable: true,
      value: openSpy,
    })
    await api.openUrl('https://example.com')
    await api.openUrl('javascript:alert(1)')
    expect(openSpy).toHaveBeenCalledTimes(1)

    expect(
      await api.saveMedia({ url: 'data:image/png;base64,AA==', kind: 'image' }),
    ).toBe(true)
    expect(await api.saveMedia({ url: '', kind: 'video' })).toBe(false)

    expect(await api.getAppUpdateStatus()).toMatchObject({ phase: 'disabled' })
    expect(await api.getClientIntegrations()).toHaveProperty('error')
    expect(await api.getClientModels('claude')).toEqual({
      data: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
    })
    expect(await api.getClientModels('codex', ' k1 ')).toEqual({
      data: [
        { id: 'gpt-5.4', name: 'GPT-5.4', reasoningEfforts: ['high', 'max'] },
      ],
    })
    const prevFetch = globalThis.fetch
    globalThis.fetch = mock(async () =>
      jsonResponse({ error: { message: 'Catalog failed' } }, 502),
    ) as unknown as typeof fetch
    expect(await api.getClientModels('claude')).toEqual({
      error: 'Catalog failed',
    })
    globalThis.fetch = prevFetch
    await expect(api.stopServer()).rejects.toThrow('desktop app')
    await api.logout()
    expect(getStoredAdminKey()).toBe('')

    expect(calls.every((entry) => entry.key === 'admin-token')).toBe(true)
  })

  test('bridges Copilot, Codex (with manual callback), and xAI OAuth login sessions over HTTP polling', async () => {
    setStoredAdminKey('admin-token')
    let copilotPolls = 0
    let codexSubmitted = false
    let xaiCancelCalled = false

    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const method = init?.method ?? 'GET'

        // Copilot: start -> poll(saving) -> poll(succeeded)
        if (url === '/admin/auth/oauth/copilot/sessions' && method === 'POST') {
          return jsonResponse({
            id: 'cop-1',
            provider: 'copilot',
            status: 'pending',
            copilotAuth: {
              user_code: 'CODE-1',
              verification_uri: 'https://github.com/login/device',
            },
          })
        }
        if (
          url === '/admin/auth/oauth/copilot/sessions/cop-1'
          && method === 'GET'
        ) {
          copilotPolls += 1
          if (copilotPolls === 1) {
            return jsonResponse({
              id: 'cop-1',
              provider: 'copilot',
              status: 'saving',
            })
          }
          return jsonResponse({
            id: 'cop-1',
            provider: 'copilot',
            status: 'succeeded',
            result: { success: true, mode: 'copilot' },
          })
        }
        if (
          url === '/admin/auth/oauth/copilot/sessions/cop-1'
          && method === 'DELETE'
        ) {
          return jsonResponse({ cancelled: false })
        }

        // Codex: start -> manual callback -> poll(succeeded)
        if (url === '/admin/auth/oauth/codex/sessions' && method === 'POST') {
          return jsonResponse({
            id: 'cod-1',
            provider: 'codex',
            status: 'pending',
            codexAuth: {
              url: 'https://auth.openai.com/oauth/authorize?state=s1',
              callbackMode: 'local-or-manual',
            },
          })
        }
        if (
          url === '/admin/auth/oauth/codex/sessions/cod-1/callback'
          && method === 'POST'
        ) {
          codexSubmitted = true
          return jsonResponse({
            id: 'cod-1',
            provider: 'codex',
            status: 'pending',
          })
        }
        if (
          url === '/admin/auth/oauth/codex/sessions/cod-1'
          && method === 'GET'
        ) {
          if (!codexSubmitted) {
            return jsonResponse({
              id: 'cod-1',
              provider: 'codex',
              status: 'pending',
            })
          }
          return jsonResponse({
            id: 'cod-1',
            provider: 'codex',
            status: 'succeeded',
            result: { success: true, mode: 'provider', providers: ['codex'] },
          })
        }

        // xAI: start -> cancel
        if (url === '/admin/auth/oauth/xai/sessions' && method === 'POST') {
          return jsonResponse({
            id: 'xai-1',
            provider: 'xai',
            status: 'pending',
            xaiAuth: {
              url: 'https://auth.x.ai/device?user_code=X1',
              verificationUri: 'https://auth.x.ai/device',
              userCode: 'X1',
              expiresAt: Date.now() + 60_000,
            },
          })
        }
        if (
          url === '/admin/auth/oauth/xai/sessions/xai-1'
          && method === 'GET'
        ) {
          return jsonResponse({
            id: 'xai-1',
            provider: 'xai',
            status: 'pending',
          })
        }
        if (
          url === '/admin/auth/oauth/xai/sessions/xai-1'
          && method === 'DELETE'
        ) {
          xaiCancelCalled = true
          return jsonResponse({ cancelled: true })
        }

        // Validation error on auth mutation
        if (url === '/admin/auth/providers' && method === 'POST') {
          return jsonResponse(
            { error: { message: 'apiKey must be a non-empty string' } },
            400,
          )
        }

        return jsonResponse({ error: { message: 'Not found' } }, 404)
      },
    ) as unknown as typeof fetch

    const api = createWebElectronAPI({ oauthPollIntervalMs: 5 })

    // Auth mutation returns error object instead of throwing on 400
    expect(
      await api.configureProvider({ provider: 'deepseek', apiKey: '' }),
    ).toEqual({
      success: false,
      mode: 'none',
      error: 'apiKey must be a non-empty string',
    })

    // Copilot full cycle
    const copilotAuthSpy = mock(() => {})
    const copilotSavingSpy = mock(() => {})
    const unsubCopAuth = api.onCopilotAuth(copilotAuthSpy)
    const unsubCopSaving = api.onCopilotLoginSaving(copilotSavingSpy)
    const copilotResult = await api.startCopilotLogin({ alias: 'Work' })
    expect(copilotResult).toEqual({ success: true, mode: 'copilot' })
    expect(copilotAuthSpy).toHaveBeenCalledWith({
      user_code: 'CODE-1',
      verification_uri: 'https://github.com/login/device',
    })
    expect(copilotSavingSpy).toHaveBeenCalledTimes(1)
    unsubCopAuth()
    unsubCopSaving()

    // Codex with manual callback submission
    const codexUrlSpy = mock(() => {})
    const unsubCodexUrl = api.onCodexAuthUrl(codexUrlSpy)
    await expect(api.submitCodexCallback!('code')).rejects.toThrow(
      'No Codex authorization',
    )
    const codexPromise = api.startCodexLogin({ alias: 'Remote' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(codexUrlSpy).toHaveBeenCalledWith(
      'https://auth.openai.com/oauth/authorize?state=s1',
    )
    await api.submitCodexCallback!(
      'http://localhost:1455/auth/callback?code=ok&state=s1',
    )
    expect(await codexPromise).toEqual({
      success: true,
      mode: 'provider',
      providers: ['codex'],
    })
    unsubCodexUrl()

    // xAI start + cancel
    const xaiAuthSpy = mock(() => {})
    const unsubXaiAuth = api.onXaiAuth(xaiAuthSpy)
    const xaiPromise = api.startXaiLogin()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(xaiAuthSpy).toHaveBeenCalledTimes(1)
    expect(await api.cancelXaiLogin()).toBe(true)
    expect(xaiCancelCalled).toBe(true)
    expect(await xaiPromise).toEqual({
      success: false,
      mode: 'none',
      cancelled: true,
    })
    unsubXaiAuth()

    // Session 404, non-cancellable saving cancel (false), and logout cancellation
    let savingPolls = 0
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const method = init?.method ?? 'GET'
        if (url === '/admin/auth/oauth/copilot/sessions' && method === 'POST') {
          return jsonResponse({
            id: 'cop-saving',
            provider: 'copilot',
            status: 'pending',
            copilotAuth: {
              user_code: 'SAV-1',
              verification_uri: 'https://github.com/login/device',
            },
          })
        }
        if (
          url === '/admin/auth/oauth/copilot/sessions/cop-saving'
          && method === 'DELETE'
        ) {
          return jsonResponse({ cancelled: false })
        }
        if (
          url === '/admin/auth/oauth/copilot/sessions/cop-saving'
          && method === 'GET'
        ) {
          savingPolls += 1
          return jsonResponse({
            id: 'cop-saving',
            provider: 'copilot',
            status: savingPolls === 1 ? 'saving' : 'succeeded',
            result:
              savingPolls === 1 ? undefined : (
                { success: true, mode: 'copilot' }
              ),
          })
        }
        if (url === '/admin/auth/oauth/xai/sessions' && method === 'POST') {
          return jsonResponse({
            id: 'xai-gone',
            provider: 'xai',
            status: 'pending',
          })
        }
        if (url === '/admin/auth/oauth/xai/sessions/xai-gone') {
          return jsonResponse({ error: { message: 'Session expired' } }, 404)
        }
        if (url === '/admin/auth/oauth/codex/sessions' && method === 'POST') {
          return jsonResponse({
            id: 'cod-logout',
            provider: 'codex',
            status: 'pending',
          })
        }
        return jsonResponse({
          id: 'cod-logout',
          provider: 'codex',
          status: 'pending',
        })
      },
    ) as unknown as typeof fetch

    const copSavingPromise = api.startCopilotLogin()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await api.cancelCopilotLogin()).toBe(false)
    expect(await copSavingPromise).toEqual({ success: true, mode: 'copilot' })

    expect(await api.startXaiLogin()).toEqual({
      success: false,
      mode: 'none',
      error: 'Session expired',
    })

    const codLogoutPromise = api.startCodexLogin()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await api.logout()
    expect(await codLogoutPromise).toEqual({
      success: false,
      mode: 'none',
      cancelled: true,
    })

    // Regression: cancel while POST /sessions is still in flight returns true and cleans up
    setStoredAdminKey('admin-token')
    const startGate = Promise.withResolvers<Response>()
    const deletedPaths: Array<{ url: string; key: string | null }> = []
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const method = init?.method ?? 'GET'
        const key = new Headers(init?.headers).get('x-api-key')
        if (url === '/admin/auth/oauth/copilot/sessions' && method === 'POST') {
          return await startGate.promise
        }
        if (method === 'DELETE') {
          deletedPaths.push({ url, key })
          return jsonResponse({ cancelled: true })
        }
        return jsonResponse({})
      },
    ) as unknown as typeof fetch

    const inFlightStart = api.startCopilotLogin()
    expect(await api.cancelCopilotLogin()).toBe(true)
    expect(deletedPaths).toEqual([])
    startGate.resolve(
      jsonResponse({
        id: 'late-cop-1',
        provider: 'copilot',
        status: 'pending',
        copilotAuth: {
          user_code: 'LATE',
          verification_uri: 'https://github.com/login/device',
        },
      }),
    )
    expect(await inFlightStart).toEqual({
      success: false,
      mode: 'none',
      cancelled: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(deletedPaths).toEqual([
      {
        url: '/admin/auth/oauth/copilot/sessions/late-cop-1',
        key: 'admin-token',
      },
    ])

    // Another console cannot cancel the current session by trying to start one.
    let startAttempts = 0
    const conflictDeletes: string[] = []
    const firstAuth = Promise.withResolvers<void>()
    const stopFirstAuth = api.onXaiAuth(() => firstAuth.resolve())
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const method = init?.method ?? 'GET'
        if (url === '/admin/auth/oauth/xai/sessions' && method === 'POST') {
          startAttempts += 1
          if (startAttempts > 1) {
            return jsonResponse(
              { error: { message: 'xAI sign-in is already in progress.' } },
              409,
            )
          }
          return jsonResponse({
            id: 'xai-first',
            provider: 'xai',
            status: 'pending',
            xaiAuth: { url: 'https://auth.x.ai/device', userCode: 'FIRST' },
          })
        }
        if (method === 'DELETE') {
          conflictDeletes.push(url)
          return jsonResponse({ cancelled: true })
        }
        return jsonResponse({
          id: 'xai-first',
          provider: 'xai',
          status: 'pending',
        })
      },
    ) as unknown as typeof fetch

    const firstLogin = api.startXaiLogin()
    await firstAuth.promise
    const otherConsole = createWebElectronAPI({ oauthPollIntervalMs: 1 })
    expect(await otherConsole.startXaiLogin()).toEqual({
      success: false,
      mode: 'none',
      error: 'xAI sign-in is already in progress.',
    })
    expect(await otherConsole.cancelXaiLogin()).toBe(false)
    expect(conflictDeletes).toEqual([])
    expect(startAttempts).toBe(2)
    expect(await api.cancelXaiLogin()).toBe(true)
    expect(await firstLogin).toMatchObject({ cancelled: true })
    expect(conflictDeletes).toEqual([
      '/admin/auth/oauth/xai/sessions/xai-first',
    ])
    stopFirstAuth()

    // Regression: logout sends authenticated DELETE before clearing key, and late 401 cannot clear a newly stored key
    const logoutDeletes: Array<{ url: string; key: string | null }> = []
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const method = init?.method ?? 'GET'
        const key = new Headers(init?.headers).get('x-api-key')
        if (url === '/admin/auth/oauth/codex/sessions' && method === 'POST') {
          return jsonResponse({
            id: 'cod-signout',
            provider: 'codex',
            status: 'pending',
          })
        }
        if (
          url === '/admin/auth/oauth/codex/sessions/cod-signout'
          && method === 'DELETE'
        ) {
          logoutDeletes.push({ url, key })
          return jsonResponse({ cancelled: true })
        }
        return jsonResponse({
          id: 'cod-signout',
          provider: 'codex',
          status: 'pending',
        })
      },
    ) as unknown as typeof fetch

    const activeBeforeLogout = api.startCodexLogin()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await api.logout()
    expect(await activeBeforeLogout).toEqual({
      success: false,
      mode: 'none',
      cancelled: true,
    })
    expect(logoutDeletes).toEqual([
      {
        url: '/admin/auth/oauth/codex/sessions/cod-signout',
        key: 'admin-token',
      },
    ])

    // setStoredAdminKey increments authGeneration so a late 401 from an older request does not clear the new key
    const stale401 = Promise.withResolvers<Response>()
    globalThis.fetch = mock(() => stale401.promise) as unknown as typeof fetch
    setStoredAdminKey('old-key')
    const staleReq = api.getManagedApiKeys().catch(() => null)
    setStoredAdminKey('new-key')
    stale401.resolve(jsonResponse({ error: { message: 'Unauthorized' } }, 401))
    await staleReq
    expect(getStoredAdminKey()).toBe('new-key')
  })

  test('resumes log polling after restart and keeps new logs above the previous clear watermark', async () => {
    setStoredAdminKey('admin-token')
    let instanceId = 'first-instance'
    let entries: ServerLogRecord[] = [
      {
        sequence: 6,
        text: '[2026-11-29T09:07:58.323Z] [DEBUG] before restart',
      },
    ]
    let watermark = 6
    const urls: string[] = []
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        urls.push(url)
        const since = Number(
          new URL(url, 'http://localhost').searchParams.get('since'),
        )
        const payload =
          init?.method === 'DELETE' ?
            { watermark }
          : entries.filter((entry) => entry.sequence > since)
        if (init?.method === 'DELETE') entries = []
        return Response.json(payload, {
          headers: { 'x-gateway-instance-id': instanceId },
        })
      },
    ) as unknown as typeof fetch

    let tick: (() => void) | undefined
    const timer = spyOn(globalThis, 'setInterval').mockImplementation(((
      callback: unknown,
    ) => {
      if (typeof callback === 'function') tick = callback as () => void
      return setTimeout(() => {}, 0)
    }) as typeof setInterval)
    const api = createWebElectronAPI()
    const startup = Promise.withResolvers<ServerLogRecord>()
    const unsubscribe = api.onServerLog(startup.resolve)
    const timezone = spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(
      -480,
    )
    try {
      expect(await api.getLogs()).toEqual([
        {
          sequence: 6,
          text: '[2026-11-29 17:07:58.323] [DEBUG] before restart',
        },
      ])
      expect(await api.clearLogs()).toBe(6)

      instanceId = 'second-instance'
      entries = [
        {
          sequence: 1,
          text: '[2026-11-29T17:07:58.323Z] [INFO] after restart',
        },
      ]
      watermark = 1
      tick?.()
      const firstLog = {
        sequence: 7,
        text: '[2026-11-30 01:07:58.323] [INFO] after restart',
      }
      expect(await startup.promise).toEqual(firstLog)
      expect(urls.slice(-2)).toEqual([
        '/admin/logs?since=6',
        '/admin/logs?since=0',
      ])
      expect(await api.getLogs()).toEqual([firstLog])
      expect(await api.clearLogs()).toBe(7)
    } finally {
      unsubscribe()
      timer.mockRestore()
      timezone.mockRestore()
    }
  })

  test('installWebElectronAPI populates window.electronAPI when absent', () => {
    installWebElectronAPI()
    expect(isWebConsoleMode()).toBe(true)
    expect(window.electronAPI).toBeDefined()
  })

  test('readWebSettings honors cached theme and language preferences across reloads', async () => {
    window.localStorage.setItem('copilot-api-theme-pref', 'light')
    window.localStorage.setItem('copilot-api-lang-pref', 'zh')
    const api = createWebElectronAPI()
    const settings = await api.getSettings()
    expect(settings.theme).toBe('light')
    expect(settings.language).toBe('zh')
  })

  test('verifyAdminKey throws AdminAuthError only on 401 and generic Error on 503', async () => {
    globalThis.fetch = mock(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const key = new Headers(init?.headers).get('x-api-key')
        if (key === 'bad') {
          return jsonResponse({ error: { message: 'Unauthorized' } }, 401)
        }
        return jsonResponse({ error: { message: 'Service Unavailable' } }, 503)
      },
    ) as unknown as typeof fetch

    await expect(verifyAdminKey('bad')).rejects.toBeInstanceOf(AdminAuthError)
    let caught: unknown
    try {
      await verifyAdminKey('server-down')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).not.toBeInstanceOf(AdminAuthError)
  })

  test('browser-compat provides non-HTTPS fallbacks for random IDs and clipboard copy', async () => {
    const id1 = generateRandomId()
    expect(id1).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    )

    const origDescriptor = Object.getOwnPropertyDescriptor(crypto, 'randomUUID')
    Object.defineProperty(crypto, 'randomUUID', {
      configurable: true,
      writable: true,
      value: undefined,
    })
    try {
      const fallbackId = generateRandomId()
      expect(fallbackId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      )
    } finally {
      if (origDescriptor) {
        Object.defineProperty(crypto, 'randomUUID', origDescriptor)
      } else {
        Reflect.deleteProperty(crypto, 'randomUUID')
      }
    }

    const writeText = mock(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      writable: true,
      value: { writeText },
    })
    await copyTextToClipboard('hello-clipboard')
    expect(writeText).toHaveBeenCalledWith('hello-clipboard')

    // Non-HTTPS fallback uses execCommand('copy').
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      writable: true,
      value: undefined,
    })
    const execSpy = mock(() => true)
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execSpy,
    })
    await copyTextToClipboard('fallback-copy')
    expect(execSpy).toHaveBeenCalledWith('copy')

    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: () => false,
    })
    await expect(copyTextToClipboard('fail-copy')).rejects.toThrow(
      'Clipboard copy failed',
    )
  })
})
