import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { Window as HappyDomWindow } from 'happy-dom'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'
import { createTestDom } from './helpers/dom'

import {
  formatCooldownRemaining,
  formatDiagnosticDuration,
  RuntimeDiagnosticsCard,
} from '../src/components/dashboard/RuntimeDiagnosticsCard'
import { LanguageProvider, useLanguage } from '../src/contexts/LanguageContext'
import type { LangPreference } from '../shared/locales'
import { createWebElectronAPI, setStoredAdminKey } from '../src/lib/web-api'
import DashboardPage from '../src/pages/DashboardPage'
import type {
  AdminDiagnosticsResponse,
  AppUpdateStatus,
  ProviderManagementConfig,
  ServerStatus,
} from '../shared/types/ipc'

let win: HappyDomWindow
let root: Root
let container: HTMLDivElement
let cleanupDom: () => Promise<void>
const originalFetch = globalThis.fetch

function makeDiagnostics(
  overrides: Partial<AdminDiagnosticsResponse> = {},
): AdminDiagnosticsResponse {
  return {
    status: 'ok',
    timestamp: '2026-12-07T12:00:00.000Z',
    uptimeSeconds: 3_725,
    startedAt: '2026-12-07T10:57:55.000Z',
    usageStore: { enabled: true, status: 'ok' },
    websocketPool: {
      idleConnections: 2,
      activeRequests: 1,
      maxIdleConnections: 64,
      totalPooledRequests: 9,
    },
    cooldowns: {
      activeCount: 0,
      sessionPinCount: 0,
      entries: [],
    },
    providers: [],
    ...overrides,
  }
}

function CardHarness({
  diagnostics,
  language,
}: {
  diagnostics: AdminDiagnosticsResponse
  language: LangPreference
}) {
  window.localStorage.setItem('copilot-api-lang-pref', language)
  function Inner() {
    const { t } = useLanguage()
    return createElement(RuntimeDiagnosticsCard, { diagnostics, t })
  }
  return createElement(LanguageProvider, {
    key: language,
    children: createElement(Inner),
  })
}

beforeEach(async () => {
  ;({ win, root, container, cleanup: cleanupDom } = await createTestDom())
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  await cleanupDom()
})

describe('RuntimeDiagnosticsCard formatting and rendering', () => {
  test('formats durations and cooldown remaining times cleanly', () => {
    expect(formatDiagnosticDuration(0)).toBe('0s')
    expect(formatDiagnosticDuration(45)).toBe('45s')
    expect(formatDiagnosticDuration(60)).toBe('1m')
    expect(formatDiagnosticDuration(125)).toBe('2m 5s')
    expect(formatDiagnosticDuration(3_600)).toBe('1h')
    expect(formatDiagnosticDuration(3_725)).toBe('1h 2m')
    expect(formatDiagnosticDuration(86_400)).toBe('1d')
    expect(formatDiagnosticDuration(90_000)).toBe('1d 1h')
    expect(formatCooldownRemaining(150)).toBe('1s')
    expect(formatCooldownRemaining(42_500)).toBe('43s')
  })

  test('renders healthy runtime diagnostics in English and Chinese', async () => {
    const diagnostics = makeDiagnostics()

    await act(async () => {
      root.render(createElement(CardHarness, { diagnostics, language: 'en' }))
    })
    expect(container.textContent).toContain('Runtime health')
    expect(container.textContent).toContain('Healthy')
    expect(container.textContent).toContain('Uptime 1h 2m')
    expect(container.textContent).toContain('1 active · 2 idle')
    expect(container.textContent).toContain('None')

    await act(async () => {
      root.render(createElement(CardHarness, { diagnostics, language: 'zh' }))
    })
    expect(container.textContent).toContain('运行健康度')
    expect(container.textContent).toContain('健康')
    expect(container.textContent).toContain('运行 1h 2m')
    expect(container.textContent).toContain('1 活跃 · 2 空闲')
    expect(container.textContent).toContain('无')
  })

  test('renders degraded usage store states and active cooldown details', async () => {
    const diagnostics = makeDiagnostics({
      status: 'degraded',
      usageStore: { enabled: true, status: 'degraded' },
      cooldowns: {
        activeCount: 3,
        sessionPinCount: 1,
        entries: [
          {
            scope: 'provider:dashscope',
            provider: 'dashscope',
            candidateId: 'key:aaaa',
            reason: 'rate_limit',
            status: 429,
            strikes: 2,
            until: Date.now() + 45_000,
            remainingMs: 45_000,
          },
          {
            scope: 'provider:deepseek',
            provider: 'deepseek',
            candidateId: 'key:bbbb',
            reason: 'auth',
            status: 401,
            strikes: 1,
            until: Date.now() + 120_000,
            remainingMs: 120_000,
          },
          {
            scope: 'route:gpt-5',
            candidateId: 'gpt-5-fallback',
            reason: 'transient',
            strikes: 1,
            until: Date.now() + 20_000,
            remainingMs: 20_000,
          },
        ],
      },
    })

    await act(async () => {
      root.render(createElement(CardHarness, { diagnostics, language: 'en' }))
    })

    expect(container.textContent).toContain('Degraded')
    expect(container.textContent).toContain('dashscope')
    expect(container.textContent).toContain('Rate limit 429')
    expect(container.textContent).toContain('×2')
    expect(container.textContent).toContain('45s')
    expect(container.textContent).toContain('deepseek')
    expect(container.textContent).toContain('Auth error 401')
    expect(container.textContent).toContain('route:gpt-5')
    expect(container.textContent).toContain('Transient')

    // Closing & disabled usage store labels
    await act(async () => {
      root.render(
        createElement(CardHarness, {
          diagnostics: makeDiagnostics({
            status: 'degraded',
            usageStore: { enabled: true, status: 'closing' },
          }),
          language: 'en',
        }),
      )
    })
    expect(container.textContent).toContain('Closing')

    await act(async () => {
      root.render(
        createElement(CardHarness, {
          diagnostics: makeDiagnostics({
            usageStore: { enabled: false, status: 'disabled' },
          }),
          language: 'en',
        }),
      )
    })
    expect(container.textContent).toContain('Disabled')
  })

  test('DashboardPage opens diagnostics from the status tile and shows provider cooling badges', async () => {
    const providerConfig: ProviderManagementConfig = {
      configPath: 'config.json',
      providers: [
        { name: 'dashscope', type: 'openai-compatible', enabled: true },
        { name: 'deepseek', type: 'anthropic', enabled: true },
        { name: 'codex', type: 'openai-responses', enabled: true },
      ],
    }
    const diagnostics = makeDiagnostics({
      cooldowns: {
        activeCount: 2,
        sessionPinCount: 1,
        entries: [
          {
            scope: 'provider:dashscope',
            provider: 'dashscope',
            candidateId: 'key:1111',
            reason: 'rate_limit',
            status: 429,
            strikes: 1,
            until: Date.now() + 45_000,
            remainingMs: 45_000,
          },
          {
            scope: 'provider:deepseek',
            provider: 'deepseek',
            candidateId: 'key:2222',
            reason: 'auth',
            status: 401,
            strikes: 1,
            until: Date.now() + 60_000,
            remainingMs: 60_000,
          },
        ],
      },
      providers: [
        {
          name: 'dashscope',
          type: 'openai-compatible',
          enabled: true,
          status: 'degraded',
          credentialCount: 2,
          coolingCredentials: 1,
          nextRecoveryMs: 45_000,
          activeCooldowns: [],
        },
        {
          name: 'deepseek',
          type: 'anthropic',
          enabled: true,
          status: 'cooling',
          credentialCount: 1,
          coolingCredentials: 1,
          nextRecoveryMs: 60_000,
          activeCooldowns: [],
        },
        {
          name: 'codex',
          type: 'openai-responses',
          enabled: true,
          status: 'degraded',
          credentialCount: 1,
          coolingCredentials: 0,
          nextRecoveryMs: 20_000,
          activeCooldowns: [],
        },
      ],
    })

    const updateStatus: AppUpdateStatus = {
      phase: 'disabled',
      currentVersion: '2.10.10',
      manualInstall: true,
      releaseUrl: 'https://github.com/caozhiyuan/copilot-api/releases',
    }
    const status: ServerStatus = {
      running: true,
      port: 4141,
      host: '127.0.0.1',
    }
    const fetchDiagnostics = mock(async () => diagnostics)

    const electronApiMock = {
      getSettings: mock(async () => ({
        serverRuntime: 'node',
        apiHome: '',
        sqliteDbPath: '',
        oauthApp: 'default',
        enterpriseUrl: '',
        host: '127.0.0.1',
        lastPort: 4141,
        launchAtLogin: false,
        autoStartServer: false,
        minimizeToTray: false,
        accountType: 'individual',
        verbose: false,
        showToken: false,
        showCreate: false,
        language: 'en',
        theme: 'light',
        proxy: {
          mode: 'system',
          http_proxy: '',
          https_proxy: '',
          no_proxy: '',
        },
      })),
      getServerStatus: mock(async () => status),
      getServerAuthInfo: mock(async () => ({ enabled: false })),
      getAppUpdateStatus: mock(async () => updateStatus),
      onAppUpdateStatus: mock(() => () => {}),
      onServerStatus: mock(() => () => {}),
      onServerLog: mock(() => () => {}),
      fetchModels: mock(async () => ({ data: [{ id: 'gpt-5' }] })),
      fetchDiagnostics,
      getProviderManagementConfig: mock(async () => providerConfig),
      fetchTokenUsage: mock(async () => null),
      fetchTokenUsageDaily: mock(async () => null),
      fetchTokenUsageEvents: mock(async () => null),
      fetchTokenUsageSessions: mock(async () => null),
      getLogs: mock(async () => []),
      clearLogs: mock(async () => 0),
      platform: 'linux',
      windowIsMaximized: mock(async () => false),
      onWindowMaximizeChange: mock(() => () => {}),
    } as unknown as Window['electronAPI']
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      writable: true,
      value: electronApiMock,
    })
    window.localStorage.setItem('copilot-api-lang-pref', 'en')

    await act(async () => {
      root.render(
        createElement(
          LanguageProvider,
          null,
          createElement(DashboardPage, {
            authMode: 'provider',
            defaultHost: '127.0.0.1',
            defaultPort: 4141,
            initialServerStatus: status,
            onChangeAuth: mock(() => {}),
          }),
        ),
      )
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(fetchDiagnostics).toHaveBeenCalledTimes(1)
    const dialog = container.querySelector('dialog')
    const statusButton = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="dialog"]',
    )
    expect(dialog?.open).toBe(false)
    expect(statusButton?.textContent).toContain('Running')
    expect(container.textContent).toContain('1/2 cooling')
    expect(container.textContent).toContain('Cooling · 1m')
    expect(container.textContent).toContain('Cooling · 20s')

    await act(async () => {
      statusButton?.click()
    })
    expect(dialog?.open).toBe(true)
    expect(dialog?.textContent).toContain('Runtime health')

    await act(async () => {
      dialog
        ?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')
        ?.click()
    })
    expect(dialog?.open).toBe(false)
  })

  test('web-api fetchDiagnostics queries /admin/diagnostics and handles failure gracefully', async () => {
    setStoredAdminKey('admin-key', false)
    const sample = makeDiagnostics()
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input
        : input instanceof URL ? input.href
        : input.url
      if (url === '/admin/diagnostics') {
        return new Response(JSON.stringify(sample), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const api = createWebElectronAPI()
    expect(await api.fetchDiagnostics?.()).toEqual(sample)

    globalThis.fetch = mock(
      async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ) as unknown as typeof fetch
    expect(await api.fetchDiagnostics?.()).toBeNull()

    globalThis.fetch = mock(
      async () => new Response('error', { status: 503 }),
    ) as unknown as typeof fetch
    expect(await api.fetchDiagnostics?.()).toBeNull()
  })
})
