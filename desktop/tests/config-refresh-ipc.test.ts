import {
  beforeEach,
  afterEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test'
import type { ClientIntegrationsState } from '../shared/client-integrations'
import type { BrowserWindow } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PATHS } from '@copilot-api/runtime/storage/paths'
import { VIDEO_IMAGE_MAX_BYTES } from '../electron/compress-video-image'

import * as serverAuth from '../electron/server-auth-config'
import * as settingsStore from '../electron/settings-store'
import * as configStore from '@copilot-api/runtime/config/config-store'
import * as providerPricing from '@copilot-api/runtime/catalog/provider-pricing'
import * as providerManagement from '@copilot-api/runtime/config/provider-management'
import { CodexOAuthError } from '@copilot-api/runtime/auth/oauth/codex'
import { XaiOAuthError } from '@copilot-api/runtime/auth/oauth/xai'
import * as xaiToken from '@copilot-api/runtime/auth/xai-token'
import * as copilotAccounts from '@copilot-api/runtime/auth/copilot-accounts'
import type {
  AppConfigDocument,
  AppConfigSaveResult,
  DesktopSettings,
  ServerKeysConfigUpdate,
  XaiAuthInfo,
} from '../shared/types/ipc'

type IpcHandler = (event: unknown, ...parameters: unknown[]) => unknown
const handlers = new Map<string, IpcHandler>()
const ipcListeners = new Map<string, () => void>()
const openExternal = mock(() => Promise.resolve())
const openPath = mock(() => Promise.resolve(''))
let saveDialogResult: { canceled: boolean; filePath?: string } = {
  canceled: true,
}
const showSaveDialog = mock(() => Promise.resolve(saveDialogResult))
let preloadApi: Window['electronAPI'] | undefined
type RendererListener = (event: unknown, payload: unknown) => void
const rendererListeners = new Map<string, Set<RendererListener>>()
const rendererOff = mock((channel: string, listener: RendererListener) => {
  const listeners = rendererListeners.get(channel)
  listeners?.delete(listener)
  if (listeners?.size === 0) rendererListeners.delete(channel)
})
const rendererInvoke = mock(
  (_channel: string, ..._args: unknown[]): Promise<unknown> =>
    Promise.resolve(),
)
let running = true
let activeAdminApiKey = 'old-admin'
let keys = { apiKeys: ['old-api'], adminApiKey: 'old-admin' }
let settings: DesktopSettings
let restartError: string | undefined
const startServer = mock((port: number, options?: { host?: string }) => {
  if (restartError) {
    return Promise.resolve({ running: false, error: restartError })
  }
  running = true
  activeAdminApiKey = keys.adminApiKey
  return Promise.resolve({ running: true, port, host: options?.host })
})

await mock.module('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: Window['electronAPI']) => {
      preloadApi = api
    },
  },
  ipcRenderer: {
    invoke: rendererInvoke,
    on: (channel: string, listener: RendererListener) => {
      const listeners =
        rendererListeners.get(channel) ?? new Set<RendererListener>()
      listeners.add(listener)
      rendererListeners.set(channel, listeners)
    },
    off: rendererOff,
  },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) =>
      handlers.set(channel, handler),
    on: (channel: string, listener: () => void) =>
      ipcListeners.set(channel, listener),
  },
  shell: { openExternal, openPath },
  dialog: { showSaveDialog },
  BrowserWindow: class {},
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 8, height: 8 }),
      resize: () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 8, height: 8 }),
        toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      }),
      toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    }),
  },
  app: {
    getAppPath: () => process.cwd(),
    getPath: () => process.cwd(),
    isReady: () => true,
    getLocale: () => 'en',
  },
  utilityProcess: {},
}))
await mock.module('../electron/server-manager', () => ({
  isRunning: () => running,
  startServer,
  stopServer: () => {
    running = false
    return Promise.resolve()
  },
  getPort: () => 4141,
  getHost: () => '127.0.0.1',
  getServerBaseUrl: () => 'http://127.0.0.1:4141',
  getLogs: () => [],
  clearLogs: () => 0,
}))

const { registerIpcHandlers } = await import('../electron/ipc-handlers')
const auth = await import('../electron/auth')
const providerAuth = await import('../electron/provider-auth')

async function invoke(
  channel: string,
  ...parameters: unknown[]
): Promise<unknown> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`Unknown IPC channel: ${channel}`)
  return await handler(undefined, ...parameters)
}

beforeEach(async () => {
  handlers.clear()
  ipcListeners.clear()
  openExternal.mockClear()
  openPath.mockClear()
  showSaveDialog.mockClear()
  saveDialogResult = { canceled: true }
  rendererListeners.clear()
  rendererOff.mockClear()
  rendererInvoke.mockClear()
  keys = { apiKeys: ['old-api'], adminApiKey: 'old-admin' }
  activeAdminApiKey = keys.adminApiKey
  settings = settingsStore.normalizeSettings({})
  restartError = undefined
  startServer.mockClear()
  spyOn(serverAuth, 'readServerKeysConfig').mockImplementation(() =>
    Promise.resolve(structuredClone(keys)),
  )
  spyOn(serverAuth, 'writeServerKeysConfig').mockImplementation(
    (update: ServerKeysConfigUpdate) => {
      keys = {
        apiKeys: update.apiKeys ?? keys.apiKeys,
        adminApiKey:
          update.adminApiKey === undefined ?
            keys.adminApiKey
          : (update.adminApiKey ?? ''),
      }
      return structuredClone(keys)
    },
  )
  spyOn(settingsStore, 'readSettings').mockImplementation(() =>
    Promise.resolve(structuredClone(settings)),
  )
  spyOn(settingsStore, 'writeSettings').mockImplementation((update) => {
    settings = structuredClone(update)
    return Promise.resolve()
  })
  spyOn(providerManagement, 'saveProviderManagementConfig').mockReturnValue({
    configPath: 'test-config.json',
    providers: [],
  })
  spyOn(providerManagement, 'deleteProviderManagementConfig').mockResolvedValue(
    {
      configPath: 'test-config.json',
      providers: [],
    },
  )
  const result = {
    success: true,
    mode: 'provider' as const,
    providers: ['codex'],
  }
  spyOn(providerAuth, 'configureProviderWithAuthStatus').mockResolvedValue(
    result,
  )
  spyOn(providerAuth, 'selectCodexAccountForDesktop').mockResolvedValue(result)
  spyOn(providerAuth, 'removeCodexAccountForDesktop').mockResolvedValue(result)
  spyOn(providerAuth, 'loginCodexForDesktop').mockResolvedValue(result)
  spyOn(providerAuth, 'loginXaiForDesktop').mockResolvedValue({
    ...result,
    providers: ['xai'],
  })
  spyOn(xaiToken, 'getXaiAccounts').mockResolvedValue([])
  spyOn(xaiToken, 'selectXaiAccount').mockResolvedValue({
    accountId: 'account-id',
    active: true,
  })
  spyOn(xaiToken, 'removeXaiAccount').mockResolvedValue({
    accountId: 'account-id',
    active: false,
  })
  spyOn(auth, 'getGitHubUser').mockResolvedValue('test-user')
  spyOn(auth, 'getCopilotAccountType').mockResolvedValue('individual')
  spyOn(auth, 'saveToken').mockResolvedValue(undefined)
  spyOn(copilotAccounts, 'saveCopilotAccount').mockResolvedValue({
    accountId: '1',
    login: 'test-user',
    active: true,
    accountType: 'individual',
  })
  spyOn(auth, 'clearToken').mockResolvedValue(undefined)
  spyOn(auth, 'readToken').mockResolvedValue(null)
  spyOn(providerAuth, 'getEnabledDesktopProviders').mockReturnValue(['codex'])
  const fetchResponse = Object.assign(
    (_input: Parameters<typeof fetch>[0], options?: RequestInit) => {
      const adminApiKey = new Headers(options?.headers).get('x-api-key')
      if (adminApiKey !== activeAdminApiKey) {
        return Promise.resolve(
          Response.json(
            { error: { message: 'Unauthorized' } },
            { status: 401 },
          ),
        )
      }
      keys.adminApiKey ||= 'regenerated-admin'
      activeAdminApiKey = keys.adminApiKey
      return Promise.resolve(Response.json({ reloaded: true }))
    },
    { preconnect: () => {} },
  )
  spyOn(globalThis, 'fetch').mockImplementation(fetchResponse)
  registerIpcHandlers({ once: () => {} } as unknown as BrowserWindow)
  running = false
  await invoke('config:save-provider-management', {})
  running = true
})

afterEach(() => mock.restore())

describe('desktop provider management IPC', () => {
  const config = {
    configPath: 'config.json',
    providers: [
      { name: 'github-copilot', type: 'github-copilot', enabled: true },
      { name: 'codex', type: 'openai-responses', enabled: true },
    ],
  }

  test.each([
    ['without GitHub credentials', null, ['codex']],
    [
      'with GitHub credentials',
      'github-test-token',
      ['github-copilot', 'codex'],
    ],
  ] satisfies Array<[string, string | null, string[]]>)(
    'returns the same provider list on read and save %s',
    async (_label, token, names) => {
      spyOn(auth, 'readToken').mockResolvedValue(token)
      spyOn(providerManagement, 'getProviderManagementConfig').mockReturnValue(
        config,
      )
      spyOn(providerManagement, 'saveProviderManagementConfig').mockReturnValue(
        config,
      )
      spyOn(
        providerManagement,
        'deleteProviderManagementConfig',
      ).mockResolvedValue(config)

      const expected = {
        ...config,
        providers: config.providers.filter((provider) =>
          names.includes(provider.name),
        ),
      }
      expect(await invoke('config:get-provider-management')).toEqual(expected)
      expect(await invoke('config:save-provider-management', {})).toEqual(
        expected,
      )
      expect(
        await invoke('config:delete-provider-management', 'codex'),
      ).toEqual(expected)
      expect(fetch).toHaveBeenCalledTimes(2)
    },
  )
  test('rejects non-string provider name on delete', async () => {
    await expect(
      invoke('config:delete-provider-management', 123),
    ).rejects.toThrow('Provider name must be a string')
  })
})

describe('desktop model discovery IPC', () => {
  test('requests image models for the Dashboard with gateway auth and preserves the catalog', async () => {
    keys.apiKeys = ['models-key']
    const catalog = {
      object: 'list',
      data: [
        { id: 'codex/gpt-image-2', type: 'image' },
        { id: 'xai/grok-imagine-image-2.0', type: 'image' },
      ],
    }
    const fetcher = spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json(catalog),
    )
    expect(await invoke('server:fetch-models')).toEqual(catalog)
    expect(fetcher).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4141/models',
      expect.objectContaining({
        headers: { 'x-api-key': 'models-key' },
      }),
    )
    expect(fetcher.mock.calls.at(-1)?.[1]?.signal).toBeInstanceOf(AbortSignal)

    keys.apiKeys = ['rotated-key']
    fetcher.mockResolvedValueOnce(Response.json(catalog))
    expect(await invoke('server:fetch-models')).toEqual(catalog)
    expect(fetcher.mock.calls.at(-1)?.[1]?.headers).toEqual({
      'x-api-key': 'rotated-key',
    })
  })
})

describe('desktop subscription quota IPC', () => {
  test('requests server quotas with admin auth', async () => {
    keys.adminApiKey = 'quota-admin-key'
    const usage = {
      provider: 'codex',
      planType: 'business',
      windows: [],
      limitReached: false,
    }
    const fetcher = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(() => Promise.resolve(Response.json(usage)), {
        preconnect: () => {},
      }),
    )
    expect(await invoke('server:fetch-subscription-usage', 'codex')).toEqual(
      usage,
    )
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4141/admin/usage/codex',
      expect.objectContaining({
        headers: { 'x-api-key': 'quota-admin-key' },
      }),
    )
    expect(fetcher.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
    await invoke('server:fetch-subscription-usage', 'codex', 'work&team')
    expect(fetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4141/admin/usage/codex/account?accountId=work%26team',
      expect.objectContaining({ headers: { 'x-api-key': 'quota-admin-key' } }),
    )
    expect(await invoke('server:fetch-subscription-usage', 'xai')).toEqual(
      usage,
    )
    expect(fetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4141/admin/usage/xai',
      expect.anything(),
    )
    expect(
      await invoke('server:fetch-subscription-usage', 'opencode-go'),
    ).toEqual(usage)
    expect(fetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4141/admin/usage/opencode-go',
      expect.objectContaining({ headers: { 'x-api-key': 'quota-admin-key' } }),
    )
  })

  test('distinguishes unavailable accounts from failed requests and validates the provider', async () => {
    spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, { status: 404 }),
    )
    expect(await invoke('server:fetch-subscription-usage', 'codex')).toBeNull()
    spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('private-upstream-error', { status: 502 }),
    )
    await expect(
      invoke('server:fetch-subscription-usage', 'xai'),
    ).rejects.toThrow('Failed to fetch subscription usage')
    await expect(
      invoke('server:fetch-subscription-usage', '../admin/config'),
    ).rejects.toThrow('Unsupported subscription provider')
    spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'))
    await expect(
      invoke('server:fetch-subscription-usage', 'codex'),
    ).rejects.toThrow('offline')
  })

  test('exposes typed quota queries through preload', async () => {
    await import('../electron/preload')
    if (!preloadApi) throw new Error('Preload bridge was not exposed')
    await preloadApi.fetchSubscriptionUsage('codex', 'secondary')
    expect(rendererInvoke).toHaveBeenCalledWith(
      'server:fetch-subscription-usage',
      'codex',
      'secondary',
    )
    await preloadApi.fetchSubscriptionUsage('xai')
    expect(rendererInvoke).toHaveBeenLastCalledWith(
      'server:fetch-subscription-usage',
      'xai',
      undefined,
    )
    await preloadApi.fetchSubscriptionUsage('opencode-go')
    expect(rendererInvoke).toHaveBeenLastCalledWith(
      'server:fetch-subscription-usage',
      'opencode-go',
      undefined,
    )
  })
})

describe('desktop media IPC', () => {
  const imageInput = {
    mode: 'generate',
    provider: 'default',
    model: 'gpt-image-2',
    prompt: 'A boat',
    size: 'auto',
    quality: 'auto',
    n: 1,
    images: [],
  }
  test('exposes image, video, cancel and save calls through the preload', async () => {
    await import('../electron/preload')
    if (!preloadApi) throw new Error('Preload bridge was not exposed')
    await preloadApi.createImages('image-call', {
      ...imageInput,
      mode: 'generate',
      provider: 'default',
      size: 'auto',
      quality: 'auto',
    })
    await preloadApi.createVideo('video-call', {
      prompt: 'A boat',
      duration: 8,
      aspectRatio: '16:9',
      resolution: '720p',
      generateAudio: true,
    })
    await preloadApi.getVideo('poll-call', 'video-job')
    await preloadApi.cancelMediaRequest('image-call')
    await preloadApi.saveMedia({
      kind: 'image',
      url: 'data:image/png;base64,iVBORw==',
    })
    expect(rendererInvoke.mock.calls.map((call) => call[0])).toEqual([
      'media:create-images',
      'media:create-video',
      'media:get-video',
      'media:cancel',
      'media:save',
    ])
  })
  test('runs image and video requests through the main-process client', async () => {
    const fetchMock = spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(
      Response.json({ data: [{ b64_json: 'iVBORw==' }] }),
    )
    expect(
      await invoke('media:create-images', 'image-call', imageInput),
    ).toEqual([{ url: 'data:image/png;base64,iVBORw==' }])
    fetchMock.mockResolvedValueOnce(Response.json({ request_id: 'video-job' }))
    expect(
      await invoke('media:create-video', 'video-call', {
        prompt: 'A boat',
        duration: 8,
        aspectRatio: '16:9',
        resolution: '720p',
        generateAudio: true,
      }),
    ).toMatchObject({ requestId: 'video-job', status: 'pending' })
    fetchMock.mockResolvedValueOnce(Response.json({ request_id: 'compressed' }))
    await invoke('media:create-video', 'large-video', {
      prompt: 'A boat',
      duration: 8,
      aspectRatio: '16:9',
      resolution: '720p',
      generateAudio: true,
      image: {
        name: 'frame.png',
        type: 'image/png',
        bytes: new Uint8Array(VIDEO_IMAGE_MAX_BYTES + 1),
      },
    })
    expect(
      JSON.parse(fetchMock.mock.calls.at(-1)?.[1]?.body as string),
    ).toHaveProperty('image.url', 'data:image/jpeg;base64,/9j/2Q==')
    fetchMock.mockResolvedValueOnce(
      Response.json({
        status: 'done',
        video: { url: 'https://vidgen.x.ai/a.mp4' },
      }),
    )
    expect(
      await invoke('media:get-video', 'poll-call', 'video-job'),
    ).toMatchObject({ status: 'done' })
    await invoke('media:cancel', 'already-finished')
    running = false
    await expect(
      invoke('media:create-images', 'stopped-call', imageInput),
    ).rejects.toThrow('Start the server')
  })
  test('honors cancelled save dialogs and saves base64 images without a network fetch', async () => {
    const input = { kind: 'image', url: 'data:image/png;base64,iVBORw==' }
    expect(await invoke('media:save', input)).toBe(false)
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'media-ipc-'))
    try {
      saveDialogResult = {
        canceled: false,
        filePath: path.join(directory, 'image.png'),
      }
      expect(await invoke('media:save', input)).toBe(true)
      expect(Array.from(fs.readFileSync(saveDialogResult.filePath!))).toEqual([
        137, 80, 78, 71,
      ])
      expect(showSaveDialog).toHaveBeenCalledTimes(2)
      await expect(
        invoke('media:save', { kind: 'image', url: 'file:///etc/passwd' }),
      ).rejects.toThrow()
      expect(showSaveDialog).toHaveBeenCalledTimes(2)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('desktop Codex login controls', () => {
  test('exposes cancellation and URL subscription through the preload bridge', async () => {
    await import('../electron/preload')
    if (!preloadApi) throw new Error('Preload bridge was not exposed')
    const callback = mock((_url: string) => {})
    const unsubscribe = preloadApi.onCodexAuthUrl(callback)
    const handler = [...rendererListeners.get('auth:codex-url')!][0]
    const otherCallback = mock((_url: string) => {})
    const unsubscribeOther = preloadApi.onCodexAuthUrl(otherCallback)
    for (const listener of rendererListeners.get('auth:codex-url')!) {
      listener(undefined, 'https://auth.example/login')
    }
    expect(callback).toHaveBeenCalledWith('https://auth.example/login')
    unsubscribe()
    expect(rendererOff).toHaveBeenCalledWith('auth:codex-url', handler)
    expect(rendererListeners.get('auth:codex-url')?.size).toBe(1)
    for (const listener of rendererListeners.get('auth:codex-url')!) {
      listener(undefined, 'https://auth.example/second')
    }
    expect(callback).toHaveBeenCalledTimes(1)
    expect(otherCallback).toHaveBeenCalledTimes(2)
    unsubscribeOther()
    expect(rendererListeners.has('auth:codex-url')).toBe(false)
    const onSaving = mock(() => {})
    const unsubscribeSaving = preloadApi.onCodexLoginSaving(onSaving)
    const savingHandler = [...rendererListeners.get('auth:codex-saving')!][0]
    savingHandler(undefined, '')
    expect(onSaving).toHaveBeenCalledTimes(1)
    unsubscribeSaving()
    expect(rendererOff).toHaveBeenCalledWith('auth:codex-saving', savingHandler)
    await preloadApi.cancelCodexLogin()
    expect(rendererInvoke).toHaveBeenCalledWith('auth:cancel-codex-login')
    await preloadApi.startCodexLogin({ alias: 'Work' })
    expect(rendererInvoke).toHaveBeenCalledWith('auth:start-codex-login', {
      alias: 'Work',
    })
  })

  test('publishes the URL without opening the browser and cancels the active login', async () => {
    const notifications = mock((_channel: string, _url: string) => {})
    registerIpcHandlers({
      once: () => {},
      isDestroyed: () => false,
      webContents: { send: notifications },
    } as unknown as BrowserWindow)
    const started = Promise.withResolvers<AbortSignal>()
    spyOn(providerAuth, 'loginCodexForDesktop').mockImplementation(
      (options) => {
        options.onAuthUrl?.('https://auth.example/login')
        const signal = options.signal!
        started.resolve(signal)
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(signal.reason as Error),
            {
              once: true,
            },
          )
        })
      },
    )
    const pending = invoke('auth:start-codex-login')
    const signal = await started.promise
    expect(notifications).toHaveBeenCalledWith(
      'auth:codex-url',
      'https://auth.example/login',
    )
    expect(openExternal).not.toHaveBeenCalled()
    expect(await invoke('auth:start-codex-login')).toMatchObject({
      success: false,
      error: 'Codex sign-in is already in progress.',
    })
    await invoke('auth:cancel-codex-login')
    expect(signal.aborted).toBe(true)
    expect(await pending).toEqual({
      success: false,
      mode: 'none',
      cancelled: true,
    })
    expect(fetch).not.toHaveBeenCalled()

    spyOn(providerAuth, 'loginCodexForDesktop').mockResolvedValue({
      success: true,
      mode: 'provider',
    })
    expect(await invoke('auth:start-codex-login')).toMatchObject({
      success: true,
    })
    await invoke('auth:cancel-codex-login')
  })

  test('reports login failures and allows another attempt', async () => {
    spyOn(providerAuth, 'loginCodexForDesktop').mockRejectedValueOnce(
      new Error('Missing Codex authorization code'),
    )
    expect(await invoke('auth:start-codex-login')).toMatchObject({
      success: false,
      error: 'Missing Codex authorization code',
    })
    expect(await invoke('auth:start-codex-login')).toMatchObject({
      success: true,
    })
  })

  test('waits for cancelled callback cleanup before starting a new login', async () => {
    const first =
      Promise.withResolvers<
        Awaited<ReturnType<typeof providerAuth.loginCodexForDesktop>>
      >()
    const started = Promise.withResolvers<AbortSignal>()
    const login = spyOn(
      providerAuth,
      'loginCodexForDesktop',
    ).mockImplementationOnce((options) => {
      started.resolve(options.signal)
      return first.promise
    })
    const pending = invoke('auth:start-codex-login')
    const signal = await started.promise
    const cancellation = invoke('auth:cancel-codex-login')
    const next = invoke('auth:start-codex-login', { alias: 'Next' })
    expect(signal.aborted).toBe(true)
    expect(login).toHaveBeenCalledTimes(1)
    first.reject(signal.reason as Error)
    expect(await pending).toMatchObject({ cancelled: true })
    expect(await cancellation).toBe(true)
    expect(await next).toMatchObject({ success: true })
    expect(login).toHaveBeenCalledTimes(2)
    expect(login).toHaveBeenLastCalledWith(
      expect.objectContaining({ alias: 'Next' }),
    )
  })

  test.each([false, true])(
    'finishes persistence and preserves the refresh outcome (fails: %s)',
    async (fails) => {
      const refresh = Promise.withResolvers<Response>()
      const refreshing = Promise.withResolvers<void>()
      const notifications = mock((_channel: string) => {})
      registerIpcHandlers({
        once: () => {},
        isDestroyed: () => false,
        webContents: { send: notifications },
      } as unknown as BrowserWindow)
      let signal: AbortSignal | undefined
      const login = spyOn(
        providerAuth,
        'loginCodexForDesktop',
      ).mockImplementationOnce((options) => {
        signal = options.signal
        options.onSaving?.()
        return Promise.resolve({
          success: true,
          mode: 'provider',
          providers: ['codex'],
        })
      })
      spyOn(globalThis, 'fetch').mockImplementationOnce(
        Object.assign(
          () => {
            refreshing.resolve()
            return refresh.promise
          },
          { preconnect: () => {} },
        ),
      )
      const pending = invoke('auth:start-codex-login')
      await refreshing.promise
      expect(notifications).toHaveBeenCalledWith('auth:codex-saving')
      expect(await invoke('auth:cancel-codex-login')).toBe(false)
      expect(signal?.aborted).toBe(false)
      const next = invoke('auth:start-codex-login')
      expect(login).toHaveBeenCalledTimes(1)
      if (fails) refresh.reject(new Error('connection failed'))
      else refresh.resolve(Response.json({ reloaded: true }))
      if (fails) {
        expect(await pending).toEqual({
          success: false,
          mode: 'none',
          error: 'Configuration saved, but refresh failed: connection failed',
        })
      } else {
        expect(await pending).toMatchObject({ success: true })
      }
      expect(await next).toMatchObject({ success: true })
      expect(login).toHaveBeenCalledTimes(2)
    },
  )

  test('does not hide an unrelated failure when cancellation races with it', async () => {
    const failure =
      Promise.withResolvers<
        Awaited<ReturnType<typeof providerAuth.loginCodexForDesktop>>
      >()
    const started = Promise.withResolvers<void>()
    spyOn(providerAuth, 'loginCodexForDesktop').mockImplementationOnce(() => {
      started.resolve()
      return failure.promise
    })
    const pending = invoke('auth:start-codex-login')
    await started.promise
    const cancellation = invoke('auth:cancel-codex-login')
    failure.reject(new Error('Persistence failed'))
    expect(await pending).toEqual({
      success: false,
      mode: 'none',
      error: 'Persistence failed',
    })
    await cancellation
  })

  test('can cancel a queued login without cancelling the previous saved login', async () => {
    const refresh = Promise.withResolvers<Response>()
    const refreshing = Promise.withResolvers<void>()
    registerIpcHandlers({
      once: () => {},
      isDestroyed: () => false,
      webContents: { send: () => {} },
    } as unknown as BrowserWindow)
    const login = spyOn(
      providerAuth,
      'loginCodexForDesktop',
    ).mockImplementationOnce((options) => {
      options.onSaving?.()
      return Promise.resolve({ success: true, mode: 'provider' })
    })
    spyOn(globalThis, 'fetch').mockImplementationOnce(
      Object.assign(
        () => {
          refreshing.resolve()
          return refresh.promise
        },
        { preconnect: () => {} },
      ),
    )
    const previous = invoke('auth:start-codex-login')
    await refreshing.promise
    const queued = invoke('auth:start-codex-login', { alias: 'Cancelled' })
    expect(await invoke('auth:cancel-codex-login')).toBe(true)
    const next = invoke('auth:start-codex-login', { alias: 'Next' })
    expect(login).toHaveBeenCalledTimes(1)
    refresh.resolve(Response.json({ reloaded: true }))
    expect(await previous).toMatchObject({ success: true })
    expect(await queued).toMatchObject({ cancelled: true })
    expect(await next).toMatchObject({ success: true })
    expect(login).toHaveBeenCalledTimes(2)
    expect(login).toHaveBeenLastCalledWith(
      expect.objectContaining({ alias: 'Next' }),
    )
  })

  test('recognizes a fetch AbortError as cancellation before saving', async () => {
    const failure =
      Promise.withResolvers<
        Awaited<ReturnType<typeof providerAuth.loginCodexForDesktop>>
      >()
    const started = Promise.withResolvers<void>()
    spyOn(providerAuth, 'loginCodexForDesktop').mockImplementationOnce(() => {
      started.resolve()
      return failure.promise
    })
    const pending = invoke('auth:start-codex-login')
    await started.promise
    expect(await invoke('auth:cancel-codex-login')).toBe(true)
    failure.reject(new DOMException('The operation was aborted', 'AbortError'))
    expect(await pending).toMatchObject({ cancelled: true })
  })

  test.each([
    ['callback_timeout', '授权已超过 2 分钟'],
    ['callback_unavailable', '端口 1455'],
  ] as const)(
    'localizes %s and keeps retry available',
    async (reason, message) => {
      settings.language = 'zh'
      spyOn(providerAuth, 'loginCodexForDesktop').mockRejectedValueOnce(
        new CodexOAuthError(reason),
      )
      expect(await invoke('auth:start-codex-login')).toMatchObject({
        success: false,
        error: expect.stringContaining(message) as string,
      })
      expect(await invoke('auth:start-codex-login')).toMatchObject({
        success: true,
      })
    },
  )

  test('localizes duplicate active logins', async () => {
    settings.language = 'zh'
    const first =
      Promise.withResolvers<
        Awaited<ReturnType<typeof providerAuth.loginCodexForDesktop>>
      >()
    const started = Promise.withResolvers<void>()
    spyOn(providerAuth, 'loginCodexForDesktop').mockImplementationOnce(() => {
      started.resolve()
      return first.promise
    })
    const pending = invoke('auth:start-codex-login')
    await started.promise
    expect(await invoke('auth:start-codex-login')).toMatchObject({
      success: false,
      error: 'Codex 登录正在进行中。',
    })
    first.resolve({ success: true, mode: 'provider' })
    await pending
  })
})

describe('desktop xAI login controls', () => {
  const authInfo: XaiAuthInfo = {
    url: 'https://auth.x.ai/device?user_code=CODE',
    verificationUri: 'https://auth.x.ai/device',
    userCode: 'CODE',
    expiresAt: 123,
  }

  test('passes device codes, saving events and account actions through preload', async () => {
    await import('../electron/preload')
    if (!preloadApi) throw new Error('Preload bridge was not exposed')
    const code = mock((_info: XaiAuthInfo) => {})
    const saving = mock(() => {})
    const unsubscribeCode = preloadApi.onXaiAuth(code)
    const unsubscribeSaving = preloadApi.onXaiLoginSaving(saving)
    for (const listener of rendererListeners.get('auth:xai-code')!) {
      listener(undefined, authInfo)
    }
    for (const listener of rendererListeners.get('auth:xai-saving')!) {
      listener(undefined, undefined)
    }
    expect(code).toHaveBeenCalledWith(authInfo)
    expect(saving).toHaveBeenCalledTimes(1)
    unsubscribeCode()
    unsubscribeSaving()
    expect(rendererListeners.size).toBe(0)
    await preloadApi.getXaiAccounts()
    await preloadApi.switchXaiAccount('work')
    await preloadApi.removeXaiAccount('personal')
    await preloadApi.startXaiLogin({ alias: 'Work' })
    await preloadApi.cancelXaiLogin()
    expect(rendererInvoke.mock.calls).toEqual([
      ['auth:get-xai-accounts'],
      ['auth:switch-xai-account', 'work'],
      ['auth:remove-xai-account', 'personal'],
      ['auth:start-xai-login', { alias: 'Work' }],
      ['auth:cancel-xai-login'],
    ])
  })

  test('publishes codes, rejects duplicate login and cancels when the window closes', async () => {
    const notifications = mock((_channel: string, _payload?: unknown) => {})
    let closed: (() => void) | undefined
    registerIpcHandlers({
      once: (_event: string, callback: () => void) => {
        closed = callback
      },
      isDestroyed: () => false,
      webContents: { send: notifications },
    } as unknown as BrowserWindow)
    const started = Promise.withResolvers<AbortSignal>()
    spyOn(providerAuth, 'loginXaiForDesktop').mockImplementation((options) => {
      options.onAuth?.(authInfo)
      started.resolve(options.signal)
      return new Promise((_resolve, reject) => {
        options.signal!.addEventListener(
          'abort',
          () => reject(options.signal!.reason as Error),
          { once: true },
        )
      })
    })
    const login = invoke('auth:start-xai-login', { alias: 'Work' })
    const signal = await started.promise
    expect(notifications).toHaveBeenCalledWith('auth:xai-code', authInfo)
    expect(openExternal).not.toHaveBeenCalled()
    expect(await invoke('auth:start-xai-login')).toMatchObject({
      success: false,
      error: 'xAI sign-in is already in progress.',
    })
    closed!()
    expect(signal.aborted).toBe(true)
    expect(await login).toMatchObject({ cancelled: true })
    expect(await invoke('auth:cancel-xai-login')).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  test('publishes saving and keeps persistence uncancellable', async () => {
    const notifications = mock((_channel: string, _payload?: unknown) => {})
    registerIpcHandlers({
      once: () => {},
      isDestroyed: () => false,
      webContents: { send: notifications },
    } as unknown as BrowserWindow)
    const saving = Promise.withResolvers<void>()
    const persisted =
      Promise.withResolvers<
        Awaited<ReturnType<typeof providerAuth.loginXaiForDesktop>>
      >()
    spyOn(providerAuth, 'loginXaiForDesktop').mockImplementation((options) => {
      options.onSaving?.()
      saving.resolve()
      return persisted.promise
    })
    const login = invoke('auth:start-xai-login')
    await saving.promise
    expect(notifications).toHaveBeenCalledWith('auth:xai-saving')
    expect(await invoke('auth:cancel-xai-login')).toBe(false)
    persisted.resolve({ success: true, mode: 'provider', providers: ['xai'] })
    expect(await login).toMatchObject({ success: true, providers: ['xai'] })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  test.each([
    [
      'authorization_expired',
      'xAI authorization expired. Please sign in again.',
    ],
    [
      'authorization_denied',
      'xAI authorization was denied. Please sign in again.',
    ],
  ] as const)('reports %s in the selected locale', async (reason, error) => {
    spyOn(providerAuth, 'loginXaiForDesktop').mockRejectedValueOnce(
      new XaiOAuthError(reason),
    )
    expect(await invoke('auth:start-xai-login')).toMatchObject({
      success: false,
      error,
    })
    settings.language = 'zh'
    spyOn(providerAuth, 'loginXaiForDesktop').mockRejectedValueOnce(
      new XaiOAuthError(reason),
    )
    const result = await invoke('auth:start-xai-login')
    expect(result).toMatchObject({ success: false })
    expect(result).not.toMatchObject({ error })
  })

  test('returns account summaries and mutation failures without refreshing', async () => {
    const accounts = [{ accountId: 'account-id', alias: 'Work', active: true }]
    spyOn(xaiToken, 'getXaiAccounts').mockResolvedValueOnce(accounts)
    expect(await invoke('auth:get-xai-accounts')).toEqual(accounts)
    spyOn(xaiToken, 'selectXaiAccount').mockRejectedValueOnce(
      new Error('Unknown account'),
    )
    expect(await invoke('auth:switch-xai-account', 'unknown')).toMatchObject({
      success: false,
      error: 'Unknown account',
    })
    spyOn(xaiToken, 'removeXaiAccount').mockRejectedValueOnce(
      new Error('Active account'),
    )
    expect(await invoke('auth:remove-xai-account', 'account-id')).toMatchObject(
      { success: false, error: 'Active account' },
    )
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('desktop saves automatically refresh the running gateway', () => {
  test('remembers the startup key before the first save after an external rotation', async () => {
    await invoke('server:start', 4141, 'provider')
    keys.adminApiKey = 'external-admin'
    await invoke('config:save-provider-management', {})
    expect(activeAdminApiKey).toBe('external-admin')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4141/admin/config/reload',
      expect.objectContaining({ headers: { 'x-api-key': 'old-admin' } }),
    )
  })

  test('remembers the restarted key before another external rotation', async () => {
    await invoke('server:start', 4141, 'provider')
    await invoke('server:stop')
    keys.adminApiKey = 'restarted-admin'
    await invoke('server:start', 4141, 'provider')
    keys.adminApiKey = 'external-admin'
    await invoke('config:save-provider-management', {})
    expect(activeAdminApiKey).toBe('external-admin')
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4141/admin/config/reload',
      expect.objectContaining({ headers: { 'x-api-key': 'restarted-admin' } }),
    )
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  test('keeps the automatically restarted key when its follow-up refresh fails', async () => {
    await invoke('server:start', 4141, 'provider')
    keys.adminApiKey = 'restarted-admin'
    spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new Error('connection failed'),
    )
    await expect(
      invoke('settings:save', { ...settings, host: '0.0.0.0' }),
    ).rejects.toThrow('refresh failed: connection failed')
    expect(activeAdminApiKey).toBe('restarted-admin')
    keys.adminApiKey = 'external-admin'
    await invoke('config:save-provider-management', {})
    expect(activeAdminApiKey).toBe('external-admin')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  test('keeps the previous running key when starting another server fails', async () => {
    await invoke('server:start', 4141, 'provider')
    keys.adminApiKey = 'external-admin'
    restartError = 'address unavailable'
    expect(await invoke('server:start', 4142, 'provider')).toEqual({
      running: false,
      error: 'address unavailable',
    })
    await invoke('config:save-provider-management', {})
    expect(activeAdminApiKey).toBe('external-admin')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  const updates: Array<[string, unknown]> = [
    ['config:save-provider-management', {}],
    ['config:delete-provider-management', 'codex'],
    ['auth:configure-provider', {}],
    ['auth:switch-codex-account', 'account-id'],
    ['auth:remove-codex-account', 'account-id'],
    ['auth:start-codex-login', {}],
    ['auth:switch-xai-account', 'account-id'],
    ['auth:remove-xai-account', 'account-id'],
    ['auth:start-xai-login', {}],
    ['auth:save-token', 'github-token'],
    ['auth:logout', undefined],
  ]
  test.each(updates)('refreshes after %s', async (channel, input) => {
    await invoke(channel, input)
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4141/admin/config/reload',
      expect.objectContaining({
        method: 'POST',
        headers: { 'x-api-key': 'old-admin' },
      }),
    )
  })

  test('completes GitHub sign-in when the running service cannot refresh', async () => {
    spyOn(copilotAccounts, 'saveCopilotAccount').mockResolvedValue({
      accountId: '1',
      active: true,
      accountType: 'business',
    })
    spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new Error('connection failed'),
    )
    expect(await invoke('auth:save-token', 'github-token')).toEqual({
      success: true,
      mode: 'copilot',
    })
    // The account type is written after the token, so it is only persisted
    // when a failed refresh no longer aborts the sign-in flow.
    expect(settings.accountType).toBe('business')
    expect(activeAdminApiKey).toBe('old-admin')
  })

  test('lets the running gateway validate a Copilot account before selecting it', async () => {
    await invoke('server:start', 4141, 'provider')
    keys.adminApiKey = 'external-admin'
    const select = spyOn(
      copilotAccounts,
      'selectCopilotAccount',
    ).mockResolvedValue({ accountId: '2', active: true })
    spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json(
        { error: { message: 'Copilot access expired' } },
        { status: 401 },
      ),
    )
    expect(await invoke('auth:switch-copilot-account', '2')).toEqual({
      success: false,
      error: 'Copilot access expired',
    })
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4141/admin/config/reload',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'x-api-key': 'old-admin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ copilotAccountId: '2' }),
      }),
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(select).not.toHaveBeenCalled()
    running = false
    expect(await invoke('auth:switch-copilot-account', '2')).toEqual({
      success: true,
      mode: 'copilot',
    })
    expect(select).toHaveBeenCalledWith('2')
  })

  test('keeps the running account when an inactive Copilot credential is saved', async () => {
    spyOn(copilotAccounts, 'saveCopilotAccount').mockResolvedValue({
      accountId: '2',
      active: false,
      accountType: 'individual',
    })
    expect(await invoke('auth:save-token', 'other-github-token')).toEqual({
      success: true,
      mode: 'none',
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  test('uses the running admin key for a Copilot switch while a disk key rotation is pending', async () => {
    await invoke('server:start', 4141, 'provider')
    keys.adminApiKey = 'external-admin'
    const reload = Object.assign(
      (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const key = new Headers(init?.headers).get('x-api-key')
        return Promise.resolve(
          key === 'old-admin' ?
            Response.json({ reloaded: true })
          : Response.json(
              { error: { message: 'Unauthorized' } },
              {
                status: 401,
                headers: { 'www-authenticate': 'Bearer realm="copilot-api"' },
              },
            ),
        )
      },
      { preconnect: () => {} },
    )
    spyOn(globalThis, 'fetch').mockImplementationOnce(reload)

    expect(await invoke('auth:switch-copilot-account', '2')).toEqual({
      success: true,
      mode: 'copilot',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(activeAdminApiKey).toBe('old-admin')
    await invoke('config:save-provider-management', {})
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(activeAdminApiKey).toBe('external-admin')
  })

  test('does not save a cancelled device token waiting behind another credential update', async () => {
    const login =
      Promise.withResolvers<
        Awaited<ReturnType<typeof providerAuth.loginCodexForDesktop>>
      >()
    const loginStarted = Promise.withResolvers<void>()
    const settingsRead = Promise.withResolvers<void>()
    const nextToken = Promise.withResolvers<string>()
    const notifications: string[] = []
    spyOn(providerAuth, 'loginCodexForDesktop').mockImplementation(() => {
      loginStarted.resolve()
      return login.promise
    })
    spyOn(settingsStore, 'readSettings').mockImplementation(() => {
      settingsRead.resolve()
      return Promise.resolve(structuredClone(settings))
    })
    spyOn(auth, 'getDeviceCode').mockResolvedValue({
      device_code: 'device-code',
      user_code: 'CODE',
      verification_uri: 'https://github.com/login/device',
      interval: 5,
      expires_in: 900,
    })
    let polls = 0
    spyOn(auth, 'pollAccessToken').mockImplementation(() =>
      ++polls === 1 ? Promise.resolve('cancelled-token') : nextToken.promise,
    )
    registerIpcHandlers({
      once: () => {},
      isDestroyed: () => false,
      webContents: { send: (channel: string) => notifications.push(channel) },
    } as unknown as BrowserWindow)
    const pendingLogin = invoke('auth:start-codex-login', {})
    await loginStarted.promise
    await invoke('auth:get-device-code')
    await settingsRead.promise
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(auth.saveToken).not.toHaveBeenCalled()
    await invoke('auth:get-device-code')
    login.resolve({ success: true, mode: 'provider', providers: ['codex'] })
    await pendingLogin
    await invoke('config:save-provider-management', {})
    expect(auth.saveToken).not.toHaveBeenCalled()
    expect(settingsStore.writeSettings).not.toHaveBeenCalled()
    expect(notifications).toEqual([])
    expect(fetch).toHaveBeenCalledTimes(2)

    nextToken.resolve('current-token')
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    await invoke('config:save-provider-management', {})
    expect(auth.saveToken).toHaveBeenCalledTimes(1)
    expect(auth.saveToken).toHaveBeenCalledWith('current-token')
    expect(notifications).toEqual(['auth:success'])
  })

  test('rotates keys using the active old admin key', async () => {
    const saved = await invoke('auth:save-server-keys', {
      apiKeys: ['new-api'],
      adminApiKey: 'new-admin',
    })
    expect(saved).toEqual({ apiKeys: ['new-api'], adminApiKey: 'new-admin' })
    expect(activeAdminApiKey).toBe('new-admin')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  test('returns a regenerated admin key after the user clears it', async () => {
    const saved = await invoke('auth:save-server-keys', { adminApiKey: '' })
    expect(saved).toEqual({
      apiKeys: ['old-api'],
      adminApiKey: 'regenerated-admin',
    })
    expect(activeAdminApiKey).toBe('regenerated-admin')
  })

  test('recovers after a saved key rotation could not refresh the service', async () => {
    spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new Error('connection failed'),
    )
    await expect(
      invoke('auth:save-server-keys', { adminApiKey: 'new-admin' }),
    ).rejects.toThrow(
      'Configuration saved, but refresh failed: connection failed',
    )
    expect(keys.adminApiKey).toBe('new-admin')
    expect(activeAdminApiKey).toBe('old-admin')
    await invoke('auth:save-server-keys', { adminApiKey: 'new-admin' })
    expect(activeAdminApiKey).toBe('new-admin')
  })

  test('retries a saved key when the server has already loaded it', async () => {
    await invoke('config:save-provider-management', {})
    keys.adminApiKey = 'restarted-admin'
    activeAdminApiKey = keys.adminApiKey
    await invoke('config:save-provider-management', {})
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  test('only saves while the service is stopped', async () => {
    running = false
    await invoke('auth:save-server-keys', { adminApiKey: 'new-admin' })
    expect(keys.adminApiKey).toBe('new-admin')
    expect(fetch).not.toHaveBeenCalled()
  })

  test('restarts automatically when a server startup setting changes', async () => {
    startServer.mockImplementationOnce((port, options) => {
      expect(settings.host).not.toBe('0.0.0.0')
      return Promise.resolve({ running: true, port, host: options?.host })
    })
    await invoke('settings:save', { ...settings, host: '0.0.0.0' })
    expect(startServer).toHaveBeenCalledWith(
      4141,
      expect.objectContaining({ host: '0.0.0.0' }),
    )
    expect(settings.host).toBe('0.0.0.0')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  test('keeps the running service for desktop-only settings', async () => {
    await invoke('settings:save', { ...settings, theme: 'dark' })
    expect(startServer).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  test('uses the replacement admin key after a settings callback fails', async () => {
    registerIpcHandlers({ once: () => {} } as unknown as BrowserWindow, {
      onSettingsChange: () => Promise.reject(new Error('Tray refresh failed')),
    })
    await invoke('config:save-provider-management', {})
    keys.adminApiKey = 'restarted-admin'

    await expect(
      invoke('settings:save', { ...settings, host: '0.0.0.0' }),
    ).rejects.toThrow('Tray refresh failed')
    expect(settings.host).toBe('0.0.0.0')
    expect(startServer).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(1)

    await invoke('config:save-provider-management', {})
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  test('does not start a stopped service after saving startup settings', async () => {
    running = false
    await invoke('settings:save', { ...settings, host: '0.0.0.0' })
    expect(startServer).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  test('keeps the old settings and service when the restart preflight fails', async () => {
    const previous = settings
    restartError = 'address unavailable'
    await expect(
      invoke('settings:save', { ...settings, host: '0.0.0.0' }),
    ).rejects.toThrow('address unavailable')
    expect(settings).toEqual(previous)
    expect(settingsStore.writeSettings).not.toHaveBeenCalled()
    expect(startServer).toHaveBeenCalledTimes(1)
    expect(running).toBe(true)
  })

  test('restores the old listener when the replacement process fails', async () => {
    const previous = settings
    startServer.mockImplementationOnce(() => {
      running = false
      return Promise.resolve({ running: false, error: 'replacement failed' })
    })
    await expect(
      invoke('settings:save', { ...settings, host: '0.0.0.0' }),
    ).rejects.toThrow('replacement failed')
    expect(startServer).toHaveBeenCalledTimes(2)
    expect(startServer).toHaveBeenLastCalledWith(
      4141,
      expect.objectContaining({
        host: '127.0.0.1',
        runtime: previous.serverRuntime,
      }),
    )
    expect(settingsStore.writeSettings).not.toHaveBeenCalled()
    expect(running).toBe(true)
  })

  test('restores the old listener when saving the new settings fails', async () => {
    spyOn(settingsStore, 'writeSettings').mockRejectedValueOnce(
      new Error('write failed'),
    )
    await expect(
      invoke('settings:save', { ...settings, host: '0.0.0.0' }),
    ).rejects.toThrow('write failed')
    expect(startServer).toHaveBeenCalledTimes(2)
    expect(startServer).toHaveBeenLastCalledWith(
      4141,
      expect.objectContaining({ host: '127.0.0.1' }),
    )
    expect(running).toBe(true)
  })
})

describe('desktop token usage sessions', () => {
  function fetchInputUrl(input: Parameters<typeof fetch>[0]): string {
    if (typeof input === 'string') return input
    if (input instanceof URL) return input.toString()
    return input.url
  }

  test('requests five sessions per page and normalizes invalid paging', async () => {
    const payload = {
      items: [],
      page: 1,
      page_size: 5,
      total: 0,
      total_pages: 1,
    }
    const fetchSessions = Object.assign(
      (input: Parameters<typeof fetch>[0]) => {
        if (
          fetchInputUrl(input)
          === 'http://127.0.0.1:4141/admin/token-usage/sessions?page=1&page_size=5&period=this_week'
        ) {
          return Promise.resolve(Response.json(payload))
        }
        return Promise.resolve(new Response(null, { status: 500 }))
      },
      { preconnect: () => {} },
    )
    spyOn(globalThis, 'fetch').mockImplementation(fetchSessions)
    await expect(
      invoke('server:fetch-token-usage-sessions', 'this_week', 0, Number.NaN),
    ).resolves.toEqual(payload)
  })

  test('returns null when session usage cannot be loaded', async () => {
    const fetchSessions = Object.assign(
      (input: Parameters<typeof fetch>[0]) => {
        expect(fetchInputUrl(input)).toBe(
          'http://127.0.0.1:4141/admin/token-usage/sessions?page=2&page_size=5&period=today',
        )
        return Promise.resolve(new Response(null, { status: 500 }))
      },
      { preconnect: () => {} },
    )
    spyOn(globalThis, 'fetch').mockImplementation(fetchSessions)
    await expect(
      invoke('server:fetch-token-usage-sessions', 'nope', 2, 5),
    ).resolves.toBeNull()

    spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    await expect(
      invoke('server:fetch-token-usage-sessions', 'today', 2, 5),
    ).resolves.toBeNull()
  })

  test('exposes session usage through the preload bridge', async () => {
    await import('../electron/preload')
    if (!preloadApi) throw new Error('Preload bridge was not exposed')
    await preloadApi.fetchRequestTraces({ traceId: 'example' })
    expect(rendererInvoke).toHaveBeenCalledWith('server:fetch-request-traces', {
      traceId: 'example',
    })
    await preloadApi.fetchTokenUsageSessions('today', 2, 5)
    expect(rendererInvoke).toHaveBeenCalledWith(
      'server:fetch-token-usage-sessions',
      'today',
      2,
      5,
    )
    const upstream = { provider: 'xai', credential: 'oauth2:subject' }
    await preloadApi.fetchTokenUsage('today', undefined, upstream)
    await preloadApi.fetchTokenUsageDaily('today', 'client', upstream)
    await preloadApi.fetchTokenUsageEvents('today', 1, 10, 'client', upstream)
    await preloadApi.fetchTokenUsageSessions('today', 2, 5, 'client', upstream)
    expect(rendererInvoke).toHaveBeenCalledWith(
      'server:fetch-token-usage',
      'today',
      undefined,
      upstream,
    )
    expect(rendererInvoke).toHaveBeenCalledWith(
      'server:fetch-token-usage-daily',
      'today',
      'client',
      upstream,
    )
    expect(rendererInvoke).toHaveBeenCalledWith(
      'server:fetch-token-usage-events',
      'today',
      1,
      10,
      'client',
      upstream,
    )
    expect(rendererInvoke).toHaveBeenLastCalledWith(
      'server:fetch-token-usage-sessions',
      'today',
      2,
      5,
      'client',
      upstream,
    )
  })
})

describe('desktop configuration editor bridge', () => {
  test('returns structured conflict, validation and read errors from the main process', async () => {
    const originalPath = PATHS.CONFIG_PATH
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'desktop-config-errors-'),
    )
    PATHS.CONFIG_PATH = path.join(directory, 'config.json')
    try {
      running = false
      const document = (await invoke(
        'config:get-document',
      )) as AppConfigDocument
      fs.writeFileSync(PATHS.CONFIG_PATH, '{}')
      expect(
        await invoke('config:save-document', {
          revision: document.revision,
          content: '{}',
        }),
      ).toEqual({ error: { code: 'conflict' } })
      const current = (await invoke('config:get-document')) as AppConfigDocument
      expect(
        await invoke('config:save-document', {
          revision: current.revision,
          content: '[]',
        }),
      ).toEqual({
        error: { code: 'validation', message: 'Config must be a JSON object.' },
      })
      fs.rmSync(PATHS.CONFIG_PATH)
      fs.mkdirSync(PATHS.CONFIG_PATH)
      expect(await invoke('config:get-document')).toEqual({
        error: { code: 'readFailed' },
      })
    } finally {
      PATHS.CONFIG_PATH = originalPath
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  test('passes error codes through the preload as plain data', async () => {
    await import('../electron/preload')
    if (!preloadApi) throw new Error('Preload bridge was not exposed')
    const failure = { error: { code: 'conflict' as const } }
    rendererInvoke.mockResolvedValueOnce(failure)
    expect(
      await preloadApi.saveAppConfig({ revision: 'old', content: '{}' }),
    ).toEqual(failure)
  })
  test('reads, saves offline, and applies the document through main-process handlers', async () => {
    const originalPath = PATHS.CONFIG_PATH
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'desktop-config-ipc-'),
    )
    PATHS.CONFIG_PATH = path.join(directory, 'config.json')
    try {
      running = false
      const document = (await invoke(
        'config:get-document',
      )) as AppConfigDocument
      const saved = (await invoke('config:save-document', {
        revision: document.revision,
        content: JSON.stringify({
          auth: { adminApiKey: 'old-admin' },
          useMessagesApi: false,
        }),
      })) as AppConfigSaveResult
      expect(saved.saved).toBe(true)
      expect(saved.applied).toBe(false)
      expect(saved.configPath).toBe(PATHS.CONFIG_PATH)
      running = true
      const applied = (await invoke(
        'config:apply-document',
        saved.revision,
      )) as AppConfigSaveResult
      expect(applied.applied).toBe(true)
      expect(JSON.parse(applied.content)).toEqual({
        auth: { adminApiKey: 'old-admin' },
        useMessagesApi: false,
      })
    } finally {
      PATHS.CONFIG_PATH = originalPath
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
  test('exposes document read, save and apply through the typed preload bridge', async () => {
    await import('../electron/preload')
    if (!preloadApi) throw new Error('Preload bridge was not exposed')
    const update = { revision: 'revision', content: '{}' }
    await preloadApi.getAppConfig()
    await preloadApi.saveAppConfig(update)
    await preloadApi.applyAppConfig('revision')
    expect(rendererInvoke).toHaveBeenCalledWith('config:get-document')
    expect(rendererInvoke).toHaveBeenCalledWith('config:save-document', update)
    expect(rendererInvoke).toHaveBeenCalledWith(
      'config:apply-document',
      'revision',
    )
    expect(handlers.has('config:get-document')).toBe(true)
    expect(handlers.has('config:save-document')).toBe(true)
    expect(handlers.has('config:apply-document')).toBe(true)
  })
})

describe('desktop client integration IPC', () => {
  test('exposes client configuration and plugin operations through preload', async () => {
    await import('../electron/preload')
    if (!preloadApi) throw new Error('Preload bridge was not exposed')
    await preloadApi.getClientIntegrations('claude')
    await preloadApi.getClientModels('claude')
    await preloadApi.getClientModels('codex', 'team-key-id')
    const input = {
      client: 'claude' as const,
      revision: 'revision',
      apiKey: 'test-key',
      model: 'gpt',
      fableModel: '',
      opusModel: '',
      sonnetModel: '',
      smallModel: '',
      reviewModel: '',
      nativeToolSearch: false,
      agentContext: false,
      plugins: [],
    }
    await preloadApi.setupClient(input)
    await preloadApi.restoreClient('claude', 'revision')
    await preloadApi.openClientConfig('claude')
    const harnessInput = {
      ...input,
      client: 'harness' as const,
      model: '',
      profile: 'desktop',
    }
    await preloadApi.setupClient(harnessInput)
    expect(rendererInvoke).toHaveBeenCalledWith('clients:get-state', 'claude')
    expect(rendererInvoke).toHaveBeenCalledWith('clients:get-models', 'claude')
    expect(rendererInvoke).toHaveBeenCalledWith(
      'clients:get-models',
      'codex',
      'team-key-id',
    )
    expect(rendererInvoke).toHaveBeenCalledWith('clients:setup', input)
    expect(rendererInvoke).toHaveBeenCalledWith(
      'clients:restore',
      'claude',
      'revision',
    )
    expect(rendererInvoke).toHaveBeenCalledWith('clients:open-config', 'claude')
    expect(rendererInvoke).toHaveBeenCalledWith('clients:setup', harnessInput)
  })
  test('uses the actual running or saved gateway address and omits API keys from the integration state', async () => {
    spyOn(serverAuth, 'readManagedApiKeys').mockReturnValue([
      {
        id: 'model-restricted',
        key: 'old-api',
        name: 'Team Key',
        allowedModels: ['codex/mini'],
      },
      { id: 'disabled', key: 'disabled-key', name: 'Disabled', enabled: false },
    ])
    const runningState = (await invoke('clients:get-state', 'opencode')) as {
      data: ClientIntegrationsState
    }
    expect(runningState.data).toEqual({
      baseUrl: 'http://127.0.0.1:4141',
      clients: runningState.data.clients,
      harnessProfiles: [],
    })
    expect(runningState.data.clients.map((item) => item.client)).toEqual([
      'opencode',
    ])
    expect(await invoke('clients:get-state', 'agy')).toEqual({
      data: {
        baseUrl: 'http://127.0.0.1:4141',
        clients: [],
        harnessProfiles: [],
      },
    })
    running = false
    settings.lastPort = 6161
    settings.host = '0.0.0.0'
    const stoppedState = (await invoke('clients:get-state')) as {
      data: { baseUrl: string }
    }
    expect(stoppedState.data.baseUrl).toBe('http://localhost:6161')
    expect(await invoke('clients:setup', {})).toEqual({ error: 'invalidInput' })
    expect(await invoke('clients:get-state', 'invalid-agent')).toEqual({
      error: 'invalidInput',
    })
    expect(await invoke('clients:restore', 'bad-client', '')).toHaveProperty(
      'error',
    )
    expect(await invoke('clients:get-models', 'opencode')).toHaveProperty(
      'error',
    )
    expect(
      await invoke('clients:setup', {
        client: 'harness',
        profile: '../invalid-profile',
      }),
    ).toHaveProperty('error')
    expect(await invoke('clients:open-config', 'bad-client')).toHaveProperty(
      'error',
    )
    expect(await invoke('clients:open-config', 'claude')).toEqual({
      data: undefined,
    })
    expect(openPath).toHaveBeenCalledTimes(1)
    openPath.mockResolvedValueOnce('could not open')
    expect(await invoke('clients:open-config', 'claude')).toEqual({
      error: 'operationFailed',
    })
  })
})

describe('IPC submodules: shared, server-usage and window-shell', () => {
  test('handles window controls, zoom levels and shell external links', async () => {
    let maximized = false
    let zoomLevel = 1
    const reload = mock(() => {})
    const minimize = mock(() => {})
    const maximize = mock(() => {
      maximized = true
    })
    const unmaximize = mock(() => {
      maximized = false
    })
    const close = mock(() => {})
    const setZoomLevel = mock((level: number) => {
      zoomLevel = level
    })
    const onQuit = mock(() => {})

    handlers.clear()
    ipcListeners.clear()
    registerIpcHandlers(
      {
        once: () => {},
        reload,
        minimize,
        maximize,
        unmaximize,
        close,
        isMaximized: () => maximized,
        webContents: {
          getZoomLevel: () => zoomLevel,
          setZoomLevel,
        },
      } as unknown as BrowserWindow,
      { onQuit },
    )

    await invoke('shell:open-url', 'https://example.com')
    expect(openExternal).toHaveBeenCalledWith('https://example.com/')
    openExternal.mockClear()

    await expect(
      invoke('shell:open-url', 'file:///etc/passwd'),
    ).rejects.toThrow('Blocked disallowed external URL')
    await expect(
      invoke('shell:open-url', 'javascript:alert(1)'),
    ).rejects.toThrow('Blocked disallowed external URL')
    await expect(
      invoke('shell:open-url', 'https://user:pass@example.com'),
    ).rejects.toThrow('Blocked disallowed external URL')
    await expect(invoke('shell:open-url', 123)).rejects.toThrow(
      'Blocked disallowed external URL',
    )
    expect(openExternal).not.toHaveBeenCalled()

    ipcListeners.get('window:reload')?.()
    ipcListeners.get('window:minimize')?.()
    expect(await invoke('window:is-maximized')).toBe(false)
    ipcListeners.get('window:maximize-toggle')?.()
    expect(maximize).toHaveBeenCalledTimes(1)
    expect(await invoke('window:is-maximized')).toBe(true)
    ipcListeners.get('window:maximize-toggle')?.()
    expect(unmaximize).toHaveBeenCalledTimes(1)
    ipcListeners.get('window:close')?.()
    ipcListeners.get('window:quit')?.()
    ipcListeners.get('window:zoom-in')?.()
    ipcListeners.get('window:zoom-out')?.()
    ipcListeners.get('window:zoom-reset')?.()

    expect(reload).toHaveBeenCalledTimes(1)
    expect(minimize).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(onQuit).toHaveBeenCalledTimes(1)
    expect(setZoomLevel).toHaveBeenNthCalledWith(1, 1.5)
    expect(setZoomLevel).toHaveBeenNthCalledWith(2, 1)
    expect(setZoomLevel).toHaveBeenNthCalledWith(3, 0)
  })

  test('covers model-mappings API proxy, error parsing and server auth info fallbacks', async () => {
    const requestUrl = (input: Parameters<typeof fetch>[0]): string =>
      typeof input === 'string' ? input
      : input instanceof URL ? input.href
      : input.url
    const urls: string[] = []
    spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const url = requestUrl(input)
          urls.push(url)
          if (url.endsWith('/admin/config/model-mappings')) {
            if (init?.method === 'POST') {
              return Promise.resolve(Response.json({ ok: true }))
            }
            return Promise.resolve(Response.json({ modelMappings: { a: 'b' } }))
          }
          return Promise.resolve(Response.json({ reloaded: true }))
        },
        { preconnect: () => {} },
      ),
    )

    expect(await invoke('config:get-model-mappings')).toEqual({
      modelMappings: { a: 'b' },
    })
    await invoke('config:save-model-mappings', { a: 'c' })
    expect(urls.some((u) => u.endsWith('/admin/config/model-mappings'))).toBe(
      true,
    )

    // Structured JSON error and plain-text fallback error
    spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ error: { message: 'Bad mapping' } }, { status: 400 }),
    )
    await expect(invoke('config:get-model-mappings')).rejects.toThrow(
      'Bad mapping',
    )

    spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('plain failure', { status: 502, statusText: 'Bad Gateway' }),
    )
    await expect(
      invoke('config:save-model-mappings', { a: 'bad' }),
    ).rejects.toThrow('Bad Gateway')

    running = false
    await expect(invoke('config:get-model-mappings')).rejects.toThrow(
      'Server is not running',
    )
    running = true

    // server:get-auth-info branches: active key, missing key, read failure
    expect(await invoke('server:get-auth-info')).toEqual({
      enabled: true,
      headerName: 'x-api-key',
      headerValue: 'old-api',
    })
    keys = { apiKeys: [], adminApiKey: '' }
    expect(await invoke('server:get-auth-info')).toEqual({ enabled: false })
    spyOn(serverAuth, 'readServerKeysConfig').mockRejectedValueOnce(
      new Error('disk error'),
    )
    expect(await invoke('server:get-auth-info')).toEqual({ enabled: false })
  })

  test('covers server usage, models, token-usage queries, logs and start guards', async () => {
    const requestUrl = (input: Parameters<typeof fetch>[0]): string =>
      typeof input === 'string' ? input
      : input instanceof URL ? input.href
      : input.url
    const requestedUrls: string[] = []
    spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        (input: Parameters<typeof fetch>[0]) => {
          const url = requestUrl(input)
          requestedUrls.push(url)
          return Promise.resolve(Response.json({ ok: true, url }))
        },
        { preconnect: () => {} },
      ),
    )

    expect(await invoke('server:get-status')).toEqual({
      running: true,
      port: 4141,
      host: '127.0.0.1',
    })
    expect(await invoke('server:get-logs')).toEqual([])
    expect(await invoke('server:clear-logs')).toBe(0)

    expect(await invoke('server:fetch-usage')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:4141/admin/usage',
    })
    expect(await invoke('server:fetch-models')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:4141/models',
    })
    await invoke('server:fetch-request-traces', {
      traceId: 'example',
      apiKeyId: 'k/1',
    })
    expect(requestedUrls).toContain(
      'http://127.0.0.1:4141/admin/token-usage/traces?api_key_id=k%2F1&period=today&page=1&trace_id=example',
    )
    await invoke('server:fetch-token-usage', 'invalid_period', 'k/1')
    await invoke('server:fetch-token-usage-daily', 'last_7_days', 'k1')
    await invoke('server:fetch-token-usage-events', 'today', 0, -5, 'k1')
    await invoke('server:fetch-token-usage-sessions', 'this_month', 2, 10, 'k1')
    await invoke('server:fetch-token-usage', 'today', undefined, {
      provider: 'custom/foundry',
      credential: 'azure-entra:tenant/object',
    })

    expect(requestedUrls).toContain(
      'http://127.0.0.1:4141/admin/token-usage?period=today&api_key_id=k%2F1',
    )
    expect(requestedUrls).toContain(
      'http://127.0.0.1:4141/admin/token-usage?period=today&upstream_provider=custom%2Ffoundry&upstream_credential=azure-entra%3Atenant%2Fobject',
    )
    expect(requestedUrls).toContain(
      'http://127.0.0.1:4141/admin/token-usage/daily?period=last_7_days&api_key_id=k1',
    )
    expect(requestedUrls).toContain(
      'http://127.0.0.1:4141/admin/token-usage/events?page=1&page_size=20&period=today&api_key_id=k1',
    )
    expect(requestedUrls).toContain(
      'http://127.0.0.1:4141/admin/token-usage/sessions?page=2&page_size=10&period=this_month&api_key_id=k1',
    )

    // Non-OK and network failure return null
    spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('', { status: 500 }),
    )
    expect(await invoke('server:fetch-usage')).toBeNull()
    spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network'))
    expect(await invoke('server:fetch-models')).toBeNull()
    spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('', { status: 500 }),
    )
    expect(await invoke('server:fetch-models')).toBeNull()
    spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network'))
    expect(await invoke('server:fetch-token-usage', 'today')).toBeNull()

    // server:start authRequired, invalidHost, and thrown Invalid server host
    spyOn(providerAuth, 'getEnabledDesktopProviders').mockReturnValueOnce([])
    expect(await invoke('server:start', 4141)).toMatchObject({ running: false })

    expect(
      await invoke('server:start', 4141, undefined, 'bad host!'),
    ).toMatchObject({
      running: false,
    })

    startServer.mockRejectedValueOnce(new Error('Invalid server host: bad'))
    expect(
      await invoke('server:start', 4141, undefined, '127.0.0.1'),
    ).toMatchObject({
      running: false,
    })
  })

  test('validates settings:preview-theme IPC payloads and wires preload previewTheme', async () => {
    const onPreviewTheme = mock(
      (theme: 'light' | 'dark' | 'auto') => theme === 'dark',
    )
    handlers.clear()
    ipcListeners.clear()
    registerIpcHandlers({ once: () => {} } as unknown as BrowserWindow, {
      onPreviewTheme,
    })

    expect(await invoke('settings:preview-theme', 'dark')).toBe(true)
    expect(await invoke('settings:preview-theme', 'auto')).toBe(false)
    expect(await invoke('settings:preview-theme', 'light')).toBe(false)
    expect(await invoke('settings:preview-theme', 'invalid')).toBeUndefined()
    expect(await invoke('settings:preview-theme', 123)).toBeUndefined()
    expect(onPreviewTheme).toHaveBeenCalledTimes(3)

    if (!preloadApi) await import('../electron/preload')
    if (!preloadApi?.previewTheme) {
      throw new Error('Preload previewTheme bridge was not exposed')
    }
    await preloadApi.previewTheme('auto')
    expect(rendererInvoke).toHaveBeenCalledWith(
      'settings:preview-theme',
      'auto',
    )
  })

  test('wires provider pricing snapshot and template IPC handlers and preload methods', async () => {
    const pricingSnapshot = {
      catalogLoaded: true,
      providers: {
        codex: {
          name: 'codex',
          editable: true,
          defaultCurrency: 'USD',
          catalogSource: { kind: 'builtin' as const, providerId: 'codex' },
          models: [],
        },
      },
    }
    const templateResponse = {
      catalogLoaded: true,
      providers: [{ id: 'openai', name: 'OpenAI', modelCount: 1 }],
    }
    const invalidateSpy = spyOn(configStore, 'invalidateConfigCache')
    const snapshotSpy = spyOn(
      providerPricing,
      'loadProviderPricingSnapshot',
    ).mockResolvedValue(pricingSnapshot)
    const templateSpy = spyOn(
      providerPricing,
      'loadModelsDevPricingTemplates',
    ).mockResolvedValue(templateResponse)

    expect(await invoke('config:get-provider-pricing')).toEqual(pricingSnapshot)
    expect(await invoke('config:get-provider-pricing', 'codex')).toEqual(
      pricingSnapshot,
    )
    expect(await invoke('config:get-provider-pricing', 123)).toEqual(
      pricingSnapshot,
    )
    expect(invalidateSpy).toHaveBeenCalledTimes(3)
    expect(snapshotSpy.mock.calls).toEqual([
      [undefined],
      ['codex'],
      [undefined],
    ])

    expect(await invoke('config:get-models-dev-pricing-templates')).toEqual(
      templateResponse,
    )
    expect(
      await invoke('config:get-models-dev-pricing-templates', 'openai'),
    ).toEqual(templateResponse)
    expect(await invoke('config:get-models-dev-pricing-templates', 42)).toEqual(
      templateResponse,
    )
    expect(templateSpy.mock.calls).toEqual([
      [undefined],
      ['openai'],
      [undefined],
    ])

    if (!preloadApi) await import('../electron/preload')
    if (
      !preloadApi?.getProviderPricing
      || !preloadApi?.getModelsDevPricingTemplates
    ) {
      throw new Error('Preload pricing bridge methods were not exposed')
    }
    rendererInvoke.mockClear()
    await preloadApi.getProviderPricing()
    await preloadApi.getProviderPricing('codex')
    await preloadApi.getModelsDevPricingTemplates()
    await preloadApi.getModelsDevPricingTemplates('openai')
    expect(rendererInvoke.mock.calls).toEqual([
      ['config:get-provider-pricing', undefined],
      ['config:get-provider-pricing', 'codex'],
      ['config:get-models-dev-pricing-templates', undefined],
      ['config:get-models-dev-pricing-templates', 'openai'],
    ])
  })
})
