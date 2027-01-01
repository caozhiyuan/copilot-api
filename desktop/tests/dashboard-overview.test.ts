import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { Window } from 'happy-dom'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'
import { createTestDom } from './helpers/dom'

import App from '../src/App'
import { LanguageProvider, useLanguage } from '../src/contexts/LanguageContext'
import type { LangPreference } from '../shared/locales'
import DashboardPage from '../src/pages/DashboardPage'
import type {
  AppUpdateStatus,
  DesktopAuthMode,
  ProviderManagementConfig,
  ServerLogRecord,
  ServerStatus,
  TokenUsageEventRecord,
  TokenUsageEventsPage,
  TokenUsagePeriod,
  TokenUsageSessionsPage,
  TokenUsageSummary,
} from '../shared/types/ipc'

const summary: TokenUsageSummary = {
  period: 'today',
  range: { start_ms: 0, end_ms: 1, start_utc: '', end_utc: '' },
  totals: {
    request_count: 10,
    input_tokens: 200,
    output_tokens: 9000,
    cache_read_input_tokens: 600,
    cache_creation_input_tokens: 200,
    costs: [{ currency: 'USD', amount: 1.25, total_cost_nanos: 1_250_000_000 }],
    total_tokens: 10000,
  },
  byModel: [],
}

const providerConfig: ProviderManagementConfig = {
  configPath: 'config.json',
  providers: [
    {
      name: 'dashscope',
      type: 'openai-compatible',
      enabled: true,
      agentsModels: ['qwen-plus', 'qwen-coder'],
    },
    { name: 'codex', type: 'openai-responses', enabled: false },
    { name: 'github-copilot', type: 'github-copilot', enabled: true },
  ],
}

const copilotUsage = {
  copilot_plan: 'individual',
  quota_reset_date: '2026-11-01',
  quota_snapshots: {
    premium_interactions: {
      entitlement: 1500,
      remaining: 1049,
      percent_remaining: 69.9,
    },
    chat: { entitlement: 1500, remaining: 1500, percent_remaining: 100 },
    completions: { unlimited: true },
  },
}

let win: Window
let root: Root
let container: HTMLDivElement
let getProviderConfig: ReturnType<
  typeof mock<() => Promise<ProviderManagementConfig>>
>
let fetchCopilotUsage: ReturnType<typeof mock<() => Promise<unknown>>>
let fetchUsageSummary: ReturnType<
  typeof mock<(period: TokenUsagePeriod) => Promise<unknown>>
>
let getLogs: ReturnType<typeof mock<() => Promise<Array<ServerLogRecord>>>>
let onServerLog: ReturnType<
  typeof mock<(callback: (log: ServerLogRecord) => void) => () => void>
>
let serverStatusListener: ((status: ServerStatus) => void) | null
let logListener: ((log: ServerLogRecord) => void) | null
let logUnsubscribeCount = 0
let openAuthConfig: ReturnType<
  typeof mock<(returnTab: 'dashboard' | 'providers') => void>
>
let currentAuthMode: DesktopAuthMode = 'provider'
let cleanupDom: () => Promise<void>

beforeEach(async () => {
  ;({ win, root, container, cleanup: cleanupDom } = await createTestDom())
  getProviderConfig = mock(() =>
    Promise.resolve(structuredClone(providerConfig)),
  )
  fetchCopilotUsage = mock(() => Promise.resolve(copilotUsage))
  fetchUsageSummary = mock((_period: TokenUsagePeriod) =>
    Promise.resolve(structuredClone(summary)),
  )
  getLogs = mock(() => Promise.resolve([]))
  logUnsubscribeCount = 0
  logListener = null
  onServerLog = mock((callback: (log: ServerLogRecord) => void) => {
    logListener = callback
    return () => {
      logUnsubscribeCount += 1
      if (logListener === callback) logListener = null
    }
  })
  serverStatusListener = null
  currentAuthMode = 'provider'
  openAuthConfig = mock((_returnTab: 'dashboard' | 'providers') => {})
  Object.defineProperty(win, 'electronAPI', {
    configurable: true,
    value: {
      getAuthStatus: () =>
        Promise.resolve({ success: true, mode: currentAuthMode }),
      getSettings: () =>
        Promise.resolve({
          autoStartServer: false,
          lastPort: 4141,
          host: '127.0.0.1',
          language: 'en',
        }),
      getServerStatus: (): Promise<ServerStatus> =>
        Promise.resolve({ running: true, port: 4141, host: '127.0.0.1' }),
      getServerAuthInfo: () => Promise.resolve({ enabled: false }),
      getProviderManagementConfig: getProviderConfig,
      getProviderModelOptions: () => Promise.resolve({}),
      fetchUsage: fetchCopilotUsage,
      getCodexAccounts: () => Promise.resolve([]),
      getCopilotAccounts: () => Promise.resolve([]),
      getXaiAccounts: () => Promise.resolve([]),
      fetchSubscriptionUsage: () => Promise.resolve(null),
      fetchModels: () => Promise.resolve({ data: [{ id: 'qwen-plus' }] }),
      fetchTokenUsage: fetchUsageSummary,
      fetchTokenUsageDaily: () =>
        Promise.resolve({ ...structuredClone(summary), days: [] }),
      fetchTokenUsageEvents: () => Promise.resolve(createEventsPage(6)),
      fetchTokenUsageSessions: () => Promise.resolve(emptySessionsPage()),
      getLogs,
      onServerStatus: (callback: (status: ServerStatus) => void) => {
        serverStatusListener = callback
        return () => {}
      },
      onServerLog,
      getAppUpdateStatus: (): Promise<AppUpdateStatus> =>
        Promise.resolve({
          phase: 'disabled',
          currentVersion: '2.7.18',
          manualInstall: false,
          releaseUrl: '',
        }),
      onAppUpdateStatus: () => () => {},
      windowIsMaximized: () => Promise.resolve(false),
      onWindowMaximizeChange: () => () => {},
    },
  })
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  await cleanupDom()
})

function createEventsPage(count: number): TokenUsageEventsPage {
  const items: TokenUsageEventRecord[] = Array.from(
    { length: count },
    (_, index) => ({
      request_id: null,
      first_token_ms: null,
      duration_ms: null,
      request_outcome: null,
      output_tokens_per_second: null,
      id: count - index,
      created_at_ms: Date.UTC(2026, 9, 16, 3, 4, index),
      created_at_utc: '2026-10-16T03:04:00Z',
      trace_id: `trace-${index}`,
      user_agent: '',
      session_id: 'session-1',
      user_id: 'user',
      source: 'provider',
      endpoint: '/v1/messages',
      provider_name: 'dashscope',
      model: `model-${index}`,
      input_tokens: 10,
      output_tokens: 20,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      cost: null,
      total_tokens: 30 + index,
    }),
  )
  return {
    items,
    page: 1,
    page_size: 10,
    period: 'today',
    range: summary.range,
    total: count,
    total_pages: 1,
  }
}

function emptySessionsPage(): TokenUsageSessionsPage {
  return {
    items: [],
    page: 1,
    page_size: 5,
    period: 'today',
    range: summary.range,
    total: 0,
    total_pages: 1,
  }
}

async function render(authMode: DesktopAuthMode = 'provider') {
  currentAuthMode = authMode
  await act(async () => {
    root.render(
      createElement(LanguageProvider, {
        children: createElement(DashboardPage, {
          authMode,
          defaultPort: 4141,
          defaultHost: '127.0.0.1',
          onChangeAuth: openAuthConfig,
        }),
      }),
    )
  })
  await act(async () => {})
}

function cardByTitle(title: string): HTMLElement {
  const heading = [...container.querySelectorAll('h3')].find(
    (node) => node.textContent === title,
  )
  const card = heading?.closest<HTMLElement>(
    '.bg-surface.border.border-line.rounded-xl',
  )
  if (!card) throw new Error(`Missing card: ${title}`)
  return card
}

function metricText(label: string): string | null | undefined {
  const node = [...container.querySelectorAll('div')].find(
    (item) => item.childElementCount === 0 && item.textContent === label,
  )
  return node?.parentElement?.textContent
}

function metricLabels(): string[] {
  const grid = cardByTitle('Token usage').querySelector('.grid')
  if (!grid) throw new Error('Missing token usage metrics')
  return [...grid.children].map(
    (node) => node.lastElementChild?.textContent ?? '',
  )
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
}

async function clickButton(label: string) {
  const button = [...container.querySelectorAll('button')].find(
    (node) => node.textContent === label,
  )
  if (!button) throw new Error(`Missing button: ${label}`)
  await act(async () => button.click())
  await waitFor(() => container.querySelector('[data-tab-loading]') === null)
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('dashboard overview', () => {
  test('streams logs during a restart and refreshes history when startup finishes', async () => {
    getLogs.mockResolvedValue([{ sequence: 1, text: 'initial log' }])
    await render('provider')

    expect(onServerLog).not.toHaveBeenCalled()
    expect(getLogs).not.toHaveBeenCalled()

    await clickButton('Logs')
    await act(async () => {})
    expect(onServerLog).toHaveBeenCalledTimes(1)
    expect(getLogs).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('initial log')

    await clickButton('Dashboard')
    expect(logUnsubscribeCount).toBe(1)

    getLogs.mockResolvedValue([{ sequence: 2, text: 'latest hidden log' }])
    await clickButton('Logs')
    await act(async () => {})
    expect(getLogs).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('latest hidden log')

    const emitLog = logListener
    await act(async () => {
      serverStatusListener?.({ running: false, restarting: true })
    })
    expect(container.textContent).toContain('Server logs')
    expect(container.textContent).toContain('latest hidden log')
    expect(logUnsubscribeCount).toBe(1)

    await act(async () => {
      emitLog?.({ sequence: 3, text: 'starting new server' })
    })
    expect(container.textContent).toContain('starting new server')

    getLogs.mockResolvedValue([{ sequence: 4, text: 'new server run' }])
    await act(async () => {
      serverStatusListener?.({ running: true, port: 4141 })
    })
    await act(async () => {})
    expect(getLogs).toHaveBeenCalledTimes(3)
    expect(logUnsubscribeCount).toBe(2)
    expect(container.textContent).toContain('new server run')
    expect(container.textContent).not.toContain('latest hidden log')
  })

  test('loads subscriptions on first open and preserves them across tab switches', async () => {
    getProviderConfig.mockResolvedValue({
      configPath: 'config.json',
      providers: [
        { name: 'github-copilot', type: 'github-copilot', enabled: true },
        { name: 'codex', type: 'openai-responses', enabled: true },
        { name: 'xai', type: 'openai-responses', enabled: true },
        { name: 'opencode-go', type: 'openai-compatible', enabled: true },
      ],
    })
    const fetchSubscriptions = mock(
      (provider: 'github-copilot' | 'codex' | 'xai' | 'opencode-go') =>
        provider === 'xai' ?
          Promise.reject(new Error('offline'))
        : Promise.resolve({
            provider,
            windows: [],
            planType: provider === 'codex' ? 'business' : 'individual',
            limitReached: false,
          }),
    )
    window.electronAPI.fetchSubscriptionUsage = fetchSubscriptions
    await render('provider')
    expect(fetchSubscriptions).not.toHaveBeenCalled()
    expect(fetchCopilotUsage).not.toHaveBeenCalled()
    expect(container.querySelector('.quota-provider-card')).toBeNull()
    await clickButton('Subscriptions')
    await waitFor(
      () => container.querySelectorAll('.quota-provider-card').length === 4,
    )
    expect(container.querySelectorAll('.quota-provider-card')).toHaveLength(4)
    expect(container.querySelectorAll('.quota-provider-logo img')).toHaveLength(
      4,
    )
    expect(container.textContent).toContain('GitHub Copilot')
    expect(container.textContent).toContain('OpenCode Go')
    expect(container.textContent).toContain('business')
    expect(container.textContent).toContain('Could not load quota')
    expect(fetchSubscriptions).toHaveBeenCalledTimes(4)
    await clickButton('Refresh all')
    expect(fetchSubscriptions).toHaveBeenCalledTimes(8)
    await clickButton('Dashboard')
    const hiddenSubscriptionsPage = container.querySelector(
      '.subscriptions-page',
    )
    expect(hiddenSubscriptionsPage).not.toBeNull()
    expect(hiddenSubscriptionsPage?.closest('.hidden')).not.toBeNull()
    await clickButton('Subscriptions')
    expect(fetchSubscriptions).toHaveBeenCalledTimes(8)
    expect(
      container.querySelector('.subscriptions-page')?.closest('.hidden'),
    ).toBeNull()
    expect(container.textContent).toContain('business')
    await clickButton('Dashboard')
    expect(cardByTitle('Available models').textContent).toContain('qwen-plus')
  })

  test('keeps providers and models in separate dashboard columns', async () => {
    await render('provider')
    expect(
      [...container.querySelectorAll('[role="tab"]')].map(
        (tab) => tab.textContent,
      ),
    ).not.toContain('Create')

    const providerCard = cardByTitle('Providers')
    expect(providerCard.textContent).toContain('2 / 3 enabled')
    expect(
      [...providerCard.querySelectorAll('span')]
        .map((node) => node.textContent)
        .filter(
          (text) =>
            text === 'dashscope'
            || text === 'codex'
            || text === 'github-copilot',
        ),
    ).toEqual(['dashscope', 'github-copilot', 'codex'])
    expect(providerCard.textContent).toContain('Chat Completions')
    expect(providerCard.textContent).toContain('2 models')
    expect(providerCard.textContent).toContain('Disabled')

    const modelsCard = cardByTitle('Available models')
    expect(providerCard.parentElement?.children[1]).toBe(providerCard)
    expect(modelsCard.parentElement?.firstElementChild).toBe(modelsCard)
    expect(providerCard.parentElement).not.toBe(modelsCard.parentElement)
    const grid = modelsCard.parentElement?.parentElement
    expect(grid?.classList.contains('flex-none')).toBe(true)
    expect(grid?.classList.contains('md:flex-1')).toBe(true)
    expect(
      [...container.querySelectorAll('h3')].map((node) => node.textContent),
    ).not.toContain('Token usage')
    expect(container.textContent).not.toContain('Recent requests')

    expect(container.textContent).not.toContain('GitHub Copilot Quota')
    expect(container.textContent).not.toContain('Premium used')
    expect(container.textContent).not.toContain('Quota reset')
  })

  test('shows the loaded model catalog and its JSON from the dashboard card', async () => {
    const fetchModels = mock(async () => ({
      data: [
        {
          id: 'qwen-plus',
          display_name: 'Qwen Plus',
          owned_by: 'Example',
          limits: { context: 8192 },
        },
        { id: 'second' },
      ],
    }))
    window.electronAPI.fetchModels = fetchModels
    await render()
    const card = cardByTitle('Available models')
    expect(card.textContent).toContain('2 models')
    await clickButton('View details')
    const dialog = card.querySelector<HTMLDialogElement>('dialog[open]')!
    expect(dialog.textContent).toContain('Qwen Plus')
    expect(dialog.textContent).toContain('Example')
    expect(dialog.textContent).toContain('second')
    await clickButton('View JSON')
    expect(dialog.querySelector('pre')?.textContent).toContain(
      '"context": 8192',
    )
    await clickButton('Close')
    expect(dialog.open).toBe(false)
    expect(fetchModels).toHaveBeenCalledTimes(1)
  })

  test('opens the running desktop gateway console without embedding credentials', async () => {
    const openUrl = mock(async (_url: string) => {})
    window.electronAPI.openUrl = openUrl
    await render()
    await clickButton('Open Web Console ↗')
    expect(openUrl).toHaveBeenCalledWith('http://127.0.0.1:4141/console')
  })

  test('places a usage snapshot above providers and service addresses', async () => {
    fetchUsageSummary.mockResolvedValue({
      ...summary,
      totals: {
        ...summary.totals,
        costs: [
          ...summary.totals.costs,
          {
            currency: 'CNY',
            amount: 9.5,
            total_cost_nanos: 9_500_000_000,
          },
        ],
      },
      byModel: [
        {
          ...summary.totals,
          average_first_token_ms: 250,
          output_tokens_per_second: 40,
          model: 'qwen-plus',
        },
      ],
    })
    await render()

    const providerCard = cardByTitle('Providers')
    const usageCard = cardByTitle('Usage snapshot')
    expect(
      [...providerCard.parentElement!.children].map(
        (node) => node.querySelector('h3')?.textContent,
      ),
    ).toEqual(['Usage snapshot', 'Providers', 'Service address'])
    expect(usageCard.textContent).toContain('Requests')
    expect(usageCard.textContent).toContain(
      new Intl.NumberFormat().format(summary.totals.total_tokens),
    )
    expect(usageCard.textContent).toContain('60.0%')
    expect(usageCard.textContent).toContain('$1.250000')
    expect(usageCard.textContent).toContain('¥9.500000')
    expect(
      usageCard.querySelector('[title="$1.250000 ¥9.500000"]')?.textContent,
    ).toBe('$1.250000 ¥9.500000')
    expect(usageCard.textContent).toContain('Top model')
    expect(usageCard.textContent).toContain('qwen-plus')
    expect(usageCard.firstElementChild?.textContent).toContain('Usage snapshot')
    expect(usageCard.firstElementChild?.textContent).toContain('qwen-plus')
    await clickButton('Token usage →')
    expect(
      container.querySelector('[role="tab"][aria-selected="true"]')
        ?.textContent,
    ).toBe('Token usage')
  })

  test('reserves the left dashboard cards while the first load is in flight', async () => {
    const usage = Promise.withResolvers<TokenUsageSummary>()
    const providers = Promise.withResolvers<ProviderManagementConfig>()
    fetchUsageSummary.mockImplementation(() => usage.promise)
    getProviderConfig.mockImplementation(() => providers.promise)

    await render()

    const usageCard = cardByTitle('Usage snapshot')
    expect(usageCard.textContent).not.toContain('No token usage recorded')
    expect(usageCard.querySelector('.grid')?.childElementCount).toBe(4)
    expect(usageCard.querySelector('.grid')?.getAttribute('aria-label')).toBe(
      'Loading…',
    )

    const providerCard = cardByTitle('Providers')
    expect(providerCard.textContent).not.toContain('dashscope')
    const list = providerCard.querySelector('[aria-label="Loading…"]')
    expect(list?.className).toContain('max-h-[140px]')
    expect(list?.className).toContain('min-h-[104px]')
    expect(list?.className).toContain('md:[@media(height<650px)]:min-h-8')
    expect(
      [...(usageCard.parentElement?.children ?? [])].map(
        (node) => node.querySelector('h3')?.textContent,
      ),
    ).toEqual(['Usage snapshot', 'Providers', 'Service address'])

    await act(async () => {
      usage.resolve(structuredClone(summary))
      providers.resolve(structuredClone(providerConfig))
    })

    expect(usageCard.textContent).toContain('Requests')
    expect(usageCard.querySelector('.grid')?.childElementCount).toBe(4)
    expect(usageCard.textContent).not.toContain('No token usage recorded')
    expect(providerCard.textContent).toContain('dashscope')
  })

  test('shows the empty usage snapshot only after the first load finds nothing', async () => {
    fetchUsageSummary.mockImplementation(() => Promise.resolve(null))

    await render()

    const usageCard = cardByTitle('Usage snapshot')
    expect(usageCard.textContent).toContain('No token usage recorded')
    expect(usageCard.querySelector('.grid')?.childElementCount).toBe(1)
  })

  test('hides the provider overview when the first config load fails', async () => {
    getProviderConfig.mockImplementation(() =>
      Promise.reject(new Error('no config')),
    )

    await render()

    expect(
      [...container.querySelectorAll('h3')].map((node) => node.textContent),
    ).not.toContain('Providers')
  })

  test('keeps the provider overview visible with Copilot as the only provider', async () => {
    getProviderConfig.mockResolvedValue({
      configPath: 'config.json',
      providers: [
        { name: 'github-copilot', type: 'github-copilot', enabled: true },
      ],
    })
    await render('copilot')
    expect(cardByTitle('Providers').textContent).toContain('1 / 1 enabled')
    expect(container.querySelector('.quota-provider-card')).toBeNull()
  })

  test('disables subscriptions until the server is running', async () => {
    window.electronAPI.getServerStatus = () =>
      Promise.resolve({ running: false })
    await render('provider')
    const tab = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Subscriptions',
    )
    expect(tab?.disabled).toBe(true)
    expect(container.querySelector('.subscriptions-page')).toBeNull()
  })

  test('refreshes provider status from the dashboard', async () => {
    await render('provider')
    getProviderConfig.mockResolvedValue({
      ...providerConfig,
      providers: providerConfig.providers.map((provider) => ({
        ...provider,
        enabled: provider.name === 'codex',
      })),
    })

    await clickButton('Refresh')

    const providerCard = cardByTitle('Providers')
    expect(providerCard.textContent).toContain('1 / 3 enabled')
    expect(providerCard.querySelector('div.bg-sunken')?.textContent).toContain(
      'codex',
    )
  })

  test('keeps the previous provider overview when refreshing its config fails', async () => {
    await render('provider')
    getProviderConfig.mockRejectedValueOnce(new Error('Config unavailable'))

    await clickButton('Refresh')

    const providerCard = cardByTitle('Providers')
    expect(providerCard.textContent).toContain('2 / 3 enabled')
    expect(providerCard.textContent).toContain('dashscope')
    expect(providerCard.textContent).toContain('codex')
  })

  test('reloads the provider overview after returning from provider management', async () => {
    await render('provider')
    await clickButton('Manage')
    getProviderConfig.mockResolvedValue({
      ...providerConfig,
      providers: [{ name: 'new-provider', type: 'anthropic', enabled: true }],
    })

    await clickButton('Dashboard')

    const providerCard = cardByTitle('Providers')
    expect(providerCard.textContent).toContain('1 / 1 enabled')
    expect(providerCard.textContent).toContain('new-provider')
    expect(providerCard.textContent).not.toContain('dashscope')
  })

  test('opens auth configuration from the Providers page', async () => {
    await render('provider')
    await clickButton('Manage')
    expect(openAuthConfig).not.toHaveBeenCalled()

    await clickButton('Auth config')

    expect(openAuthConfig).toHaveBeenCalledTimes(1)
    expect(openAuthConfig).toHaveBeenCalledWith('providers')
  })

  for (const source of ['dashboard', 'providers'] as const) {
    test(`returns from auth configuration to ${source}`, async () => {
      await act(async () => {
        root.render(
          createElement(LanguageProvider, {
            children: createElement(App),
          }),
        )
      })
      await act(async () => {})

      if (source === 'providers') {
        await clickButton('Manage')
      } else {
        await clickButton('File')
      }
      await clickButton('Auth config')

      const backLabel = source === 'providers' ? '← Providers' : '← Home'
      expect(
        [...container.querySelectorAll('button')].some(
          (node) => node.textContent === backLabel,
        ),
      ).toBe(true)
      expect(container.querySelector('[role="tab"]')).toBeNull()

      await clickButton(backLabel)

      expect(
        container.querySelector('[role="tab"][aria-selected="true"]')
          ?.textContent,
      ).toBe(source === 'providers' ? 'Providers' : 'Dashboard')
      if (source === 'providers') {
        expect(container.querySelector('h2')?.textContent).toBe('Providers')
      } else {
        expect(cardByTitle('Available models').textContent).toContain(
          'qwen-plus',
        )
      }
    })
  }

  const costScenarios: Array<{
    name: string
    costs: TokenUsageSummary['totals']['costs']
    expected: Array<{ label: string; value: string }>
  }> = [
    {
      name: 'CNY only',
      costs: [
        { currency: 'CNY', amount: 9.5, total_cost_nanos: 9_500_000_000 },
      ],
      expected: [{ label: 'Cost (CNY)', value: '¥9.500000' }],
    },
    {
      name: 'USD and CNY',
      costs: [
        ...summary.totals.costs,
        { currency: 'CNY', amount: 9.5, total_cost_nanos: 9_500_000_000 },
      ],
      expected: [
        { label: 'Cost (USD)', value: '$1.250000' },
        { label: 'Cost (CNY)', value: '¥9.500000' },
      ],
    },
    {
      name: 'EUR only',
      costs: [
        { currency: 'EUR', amount: 2.5, total_cost_nanos: 2_500_000_000 },
      ],
      expected: [{ label: 'Cost (EUR)', value: '€2.500000' }],
    },
    {
      name: 'JPY and custom currency',
      costs: [
        { currency: 'JPY', amount: 300, total_cost_nanos: 300_000_000_000 },
        { currency: 'GBP', amount: 1.5, total_cost_nanos: 1_500_000_000 },
      ],
      expected: [
        { label: 'Cost (JPY)', value: 'JP¥300.000000' },
        { label: 'Cost (GBP)', value: 'GBP 1.500000' },
      ],
    },
    {
      name: 'no recorded costs',
      costs: [],
      expected: [{ label: 'Cost', value: '—' }],
    },
  ]

  for (const { name, costs, expected } of costScenarios) {
    test(`renders detail metric ordering and currency labels for ${name}`, async () => {
      fetchUsageSummary.mockResolvedValue({
        ...summary,
        totals: { ...summary.totals, costs },
      })
      await render('provider')
      await clickButton('Token usage')

      const labels = metricLabels()
      expect(labels).toEqual([
        'Total',
        'Input',
        'Output',
        'Cache read',
        'Cache write',
        'Cache hit rate',
        'Requests',
        ...expected.map((cost) => cost.label),
      ])
      for (const { label, value } of expected) {
        expect(metricText(label)).toBe(`${value}${label}`)
      }
    })
  }
})

describe('usage timing display', () => {
  test.each([
    [
      'en',
      'light',
      'Token usage',
      'Main request 5.00 s\nSafeguard review 3.00 s\nTotal 8.00 s',
    ],
    [
      'zh',
      'dark',
      'Token 使用',
      '主请求耗时 5.00 s\nSafeguard 审核耗时 3.00 s\n总耗时 8.00 s',
    ],
  ])('splits safeguard wait in %s (%s)', async (lang, theme, label, title) => {
    window.localStorage.setItem('copilot-api-lang-pref', lang)
    document.documentElement.classList.toggle('dark', theme === 'dark')
    const events = createEventsPage(1)
    events.items[0].duration_ms = 8000
    events.items[0].safeguard_duration_ms = 3000
    window.electronAPI.fetchTokenUsageEvents = mock(() =>
      Promise.resolve(events),
    )
    await render()
    await clickButton(label)
    const trace = container.querySelector('td[title="trace-0"]')!
    const cell = trace.closest('tr')!.querySelectorAll('td')[9]
    expect(cell.textContent).toBe('5.00 s🛡 +3.00 s')
    expect(cell.title).toBe(title)
    expect(cell.querySelector('div')?.className).toContain('text-ink-faint')
  })

  test('shows model timing before Total Tokens and only duration in request events', async () => {
    fetchUsageSummary.mockResolvedValue({
      ...summary,
      byModel: [
        {
          ...summary.totals,
          model: 'timed-model',
          average_first_token_ms: 1250,
          output_tokens_per_second: 42.6,
        },
      ],
    })
    const events = createEventsPage(2)
    Object.assign(events.items[0], {
      first_token_ms: 250,
      duration_ms: 2250,
      output_tokens_per_second: 10,
    })
    window.electronAPI.fetchTokenUsageEvents = mock(() =>
      Promise.resolve(events),
    )
    await render()
    await clickButton('Token usage')
    const tables = [...container.querySelectorAll('table')]
    const models = tables.find((table) =>
      table.textContent?.includes('timed-model'),
    )!
    const details = tables.find((table) =>
      table.textContent?.includes('trace-0'),
    )!
    expect(details.className).toContain('min-w-[1140px]')
    expect(
      [...models.querySelectorAll('th')].map((cell) => cell.textContent),
    ).toEqual([
      'Model',
      'Requests',
      'Input',
      'Output',
      'Cache read',
      'Cache write',
      'Cache hit rate',
      'Avg. TTFT',
      'Output speed',
      'Total Tokens',
      'Total Cost',
    ])
    expect(models.querySelector('th')?.className).toContain('w-[220px]')
    expect(models.textContent).toContain('1.25 s')
    expect(models.textContent).toContain('42.6 tok/s')
    expect(
      [...details.querySelectorAll('th')].map((cell) => cell.textContent),
    ).toEqual([
      'Time',
      'User',
      'Model',
      'Session',
      'Trace',
      'Input',
      'Output',
      'Cache read',
      'Cache write',
      'Duration',
      'Total Tokens',
      'Total Cost',
    ])
    const rows = details.querySelectorAll('tbody tr')
    expect(rows[0].textContent).not.toContain('250 ms')
    expect(rows[0].textContent).not.toContain('10.0 tok/s')
    expect(rows[0].textContent).toContain('2.25 s')
    expect(rows[0].querySelectorAll('td')).toHaveLength(12)
  })

  test('uses latest translation on unexpected server stop after language switch', async () => {
    let setLang: ((pref: LangPreference) => void) | null = null
    function CaptureLang() {
      const { setLangPref } = useLanguage()
      setLang = setLangPref
      return null
    }
    const onServerStatus = mock((callback: (status: ServerStatus) => void) => {
      serverStatusListener = callback
      return () => {}
    })
    window.electronAPI.onServerStatus = onServerStatus

    await act(async () => {
      root.render(
        createElement(LanguageProvider, {
          children: [
            createElement(CaptureLang, { key: 'lang' }),
            createElement(DashboardPage, {
              key: 'page',
              authMode: 'provider',
              defaultPort: 4141,
              defaultHost: '',
              initialServerStatus: { running: true, port: 4141, host: '' },
              onChangeAuth: openAuthConfig,
            }),
          ],
        }),
      )
    })

    await act(async () => {
      setLang?.('zh')
    })
    expect(onServerStatus).toHaveBeenCalledTimes(1)

    await act(async () => {
      serverStatusListener?.({ running: false })
    })
    expect(container.textContent).toContain('服务已意外停止')
  })

  test('cancels previous copy feedback timer when copying rapidly and on unmount', async () => {
    const scheduled: Array<{ fn: () => void; cleared: boolean }> = []
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    Object.defineProperty(win.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: mock(() => Promise.resolve()) },
    })
    globalThis.setTimeout = ((fn: () => void) => {
      const entry = { fn, cleared: false }
      scheduled.push(entry)
      return entry as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
      const entry = handle as unknown as { cleared?: boolean }
      if (entry && 'cleared' in entry) entry.cleared = true
    }) as typeof clearTimeout

    try {
      await render()
      const copyButtons = [...container.querySelectorAll('button')].filter(
        (button) => button.textContent?.includes('Copy'),
      )
      expect(copyButtons.length).toBeGreaterThanOrEqual(2)

      await act(async () => copyButtons[0].click())
      await act(async () => copyButtons[1].click())

      expect(scheduled).toHaveLength(2)
      expect(scheduled[0].cleared).toBe(true)
      expect(scheduled[1].cleared).toBe(false)

      await act(async () => scheduled[1].fn())
      expect(container.textContent).not.toContain('Copied')

      await act(async () => copyButtons[0].click())
      expect(scheduled).toHaveLength(3)
      await act(async () => root.unmount())
      expect(scheduled[2].cleared).toBe(true)
    } finally {
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    }
  })
})
