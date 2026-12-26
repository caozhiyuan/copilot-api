import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { Window } from 'happy-dom'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'
import { createTestDom } from './helpers/dom'

import App from '../src/App'
import WebConsoleLogin from '../src/components/WebConsoleLogin'
import { LanguageProvider } from '../src/contexts/LanguageContext'
import { ThemeProvider } from '../src/contexts/ThemeContext'
import { setWebConsoleMode } from '../src/lib/runtime-mode'
import type { AppConfigUpdate } from '../shared/types/ipc'
import {
  clearStoredAdminKey,
  createWebElectronAPI,
  getStoredAdminKey,
  setStoredAdminKey,
} from '../src/lib/web-api'

let win: Window
let container: HTMLDivElement
let root: Root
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

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    win.HTMLInputElement.prototype,
    'value',
  )
  descriptor?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    win.HTMLSelectElement.prototype,
    'value',
  )
  descriptor?.set?.call(select, value)
  select.dispatchEvent(new Event('input', { bubbles: true }))
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

function findLanguageSelect() {
  return Array.from(
    container.querySelectorAll<HTMLSelectElement>('select'),
  ).find((select) =>
    /Language|语言/.test(select.getAttribute('aria-label') ?? ''),
  )
}

beforeEach(async () => {
  ;({ win, root, container, cleanup: cleanupDom } = await createTestDom())
  setWebConsoleMode(true)
  clearStoredAdminKey()
  Object.defineProperty(win, 'electronAPI', {
    configurable: true,
    writable: true,
    value: createWebElectronAPI(),
  })
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  globalThis.fetch = originalFetch
  setWebConsoleMode(false)
  clearStoredAdminKey()
  await cleanupDom()
})

describe('read-only Console', () => {
  const calls: { path: string; headers: Headers }[] = []
  let isolated = false
  let offline = false
  let allowAnonymous = false
  let hasQuota = true
  let models: unknown
  let clientModels: unknown
  let events: unknown[]

  beforeEach(() => {
    calls.length = 0
    isolated = false
    offline = false
    allowAnonymous = false
    hasQuota = true
    events = []
    clientModels = [
      { id: 'team-model', name: 'Team model', reasoningEfforts: ['high'] },
    ]
    models = [
      {
        id: 'alpha-1',
        display_name: 'Alpha',
        owned_by: 'Acme',
        limits: { context: 8192 },
      },
      { id: 'beta-2', name: 'Second', vendor: 'Example' },
      { id: 'other-3' },
      null,
      { id: 5 },
    ]
    setStoredAdminKey('admin-fixture')
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = requestUrl(input)
        const headers = new Headers(init?.headers)
        calls.push({ path, headers })
        if (offline) throw new Error('offline')
        if (
          !allowAnonymous
          && headers.get('x-api-key') !== 'regular'
          && headers.get('authorization') !== 'Bearer regular'
        )
          return jsonResponse({}, 401)
        if (path === '/models') {
          const response = jsonResponse({ data: models })
          response.headers.set('x-api-key-usage-isolated', String(isolated))
          return response
        }
        if (path.startsWith('/clients/models?')) {
          const response = jsonResponse(clientModels)
          response.headers.set('x-api-key-usage-isolated', String(isolated))
          return response
        }
        if (path.startsWith('/usage/')) {
          return hasQuota && path === '/usage/codex' ?
              jsonResponse({
                provider: 'codex',
                planType: 'Business',
                windows: [],
              })
            : jsonResponse({}, 404)
        }
        const result = jsonResponse({
          totals: {
            input_tokens: 10,
            output_tokens: 15,
            total_tokens: 25,
            request_count: 2,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            costs: ['USD', 'CNY', 'EUR'].map((currency) => ({
              currency,
              amount: 1,
              total_cost_nanos: 1_000_000_000,
            })),
          },
          byModel: [],
          items: path.startsWith('/token-usage/events?') ? events : [],
          days: [],
          page: 1,
          total: 11,
          total_pages: 2,
        })
        result.headers.set('x-api-key-usage-isolated', String(isolated))
        return result
      },
    ) as unknown as typeof fetch
  })

  async function openReport(query = '') {
    win.happyDOM.setURL('http://127.0.0.1:4141/console/usage' + query)
    await act(async () => {
      root.render(
        createElement(ThemeProvider, {
          children: createElement(LanguageProvider, {
            children: createElement(App),
          }),
        }),
      )
    })
    const deadline = Date.now() + 3000
    while (!container.querySelector('main') && Date.now() < deadline)
      await flush()
    await flush()
  }
  async function submitKey(value: string) {
    await act(async () =>
      setInputValue(
        container.querySelector<HTMLInputElement>(
          'input[aria-label="API Key"]',
        )!,
        value,
      ),
    )
    await act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()
  }
  async function click(label: string) {
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === label,
    )
    if (!button) throw new Error('Button missing: ' + label)
    await act(async () => button.click())
    await flush()
  }

  test('shows the logo and client portal badge without a console link', async () => {
    await openReport()
    const header = container.querySelector('header')!
    expect(header.querySelector('a')).toBeNull()
    expect(header.textContent).toContain('CA')
    expect(header.textContent).toContain('Copilot API')
    expect(header.textContent).not.toContain('Web Console')
    expect(header.textContent).toContain('Client Portal')
    expect(header.textContent).not.toContain('View usage only')

    const wasDark = document.documentElement.classList.contains('dark')
    await act(async () => {
      header.querySelector('button')!.click()
      setSelectValue(findLanguageSelect()!, 'zh')
    })
    expect(document.documentElement.classList.contains('dark')).toBe(!wasDark)
    expect(header.textContent).toContain('用户中心')
  })

  test('hides Copilot logins in event rows and tooltips from older gateways', async () => {
    allowAnonymous = true
    const event = {
      created_at_ms: Date.now(),
      model: 'test-model',
      total_tokens: 1,
    }
    events = [
      {
        ...event,
        id: 1,
        source: 'copilot',
        user_id: 'private-login',
        upstream_credential: 'github:private-login',
      },
      { ...event, id: 2, source: 'provider', user_id: 'anthropic' },
    ]
    await openReport()
    expect(container.querySelector('td[title="GitHub"]')?.textContent).toBe(
      'GitHub',
    )
    expect(container.innerHTML).not.toContain('private-login')
    expect(container.querySelector('td[title="anthropic"]')?.textContent).toBe(
      'anthropic',
    )
  })

  test('keeps ordinary credentials separate and scopes isolated links to usage', async () => {
    isolated = true
    await openReport(
      '?tab=subscriptions&period=week&endpoint=https://example.org',
    )
    expect(container.textContent).toContain('Use a regular API key')
    await submitKey('wrong')
    expect(container.querySelector('[role=alert]')?.textContent).toContain(
      'valid regular',
    )
    await submitKey('x-api-key: regular')
    expect(container.textContent).toContain(
      'Showing usage for this API key only',
    )
    expect(container.textContent).toContain('Event details')
    const metrics = container.querySelector('main .grid')!
    expect(metrics.childElementCount).toBe(10)
    expect(metrics.children[8].textContent).toContain('Cost (CNY)')
    expect(metrics.children[9].textContent).toContain('Cost (EUR)')
    expect(container.textContent).toContain('Request history')
    await click('Request history')
    expect(calls.at(-1)?.path).toBe(
      '/token-usage/traces?period=last_7_days&page=1',
    )
    expect(calls.at(-1)?.headers.get('x-api-key')).toBe('regular')
    expect(container.textContent).toContain(
      'Request history follows the same API key settings as event details.',
    )
    await click('Event details')
    expect(container.textContent).not.toContain('Subscriptions')
    expect(
      container.querySelectorAll('select[aria-label="Upstream credential"]'),
    ).toHaveLength(0)
    expect(win.location.search).toBe('?period=last_7_days')
    expect(getStoredAdminKey()).toBe('admin-fixture')
    expect(
      calls.every(
        ({ path, headers }) =>
          path.startsWith('/token-usage')
          && headers.get('x-api-key') !== 'admin-fixture',
      ),
    ).toBe(true)
    expect(win.sessionStorage.getItem('copilot-api.console.usage-key')).toBe(
      'x-api-key: regular',
    )
    await act(async () =>
      setSelectValue(
        container.querySelector<HTMLSelectElement>(
          'select[aria-label="Time range"]',
        )!,
        'this_month',
      ),
    )
    expect(win.location.search).toBe('?period=this_month')
    await click('Next')
    expect(calls.at(-1)?.path).toContain('/token-usage/events?page=2')
    await click('Switch API key')
    expect(container.textContent).not.toContain('Event details')
    expect(
      win.sessionStorage.getItem('copilot-api.console.usage-key'),
    ).toBeNull()
    await submitKey('Authorization: Bearer regular')
    expect(calls.at(-1)?.headers.get('authorization')).toBe('Bearer regular')
    expect(calls.at(-1)?.headers.has('x-api-key')).toBe(false)
    expect(win.location.href).not.toContain('regular')
  })

  test('keeps the portal header and tab controls above the scrolling content', async () => {
    allowAnonymous = true
    await openReport()
    const content = container.querySelector('main')!
    expect(content.parentElement?.classList.contains('h-dvh')).toBe(true)
    expect(content.classList.contains('relative')).toBe(true)
    expect(content.classList.contains('overflow-auto')).toBe(true)
    expect(content.textContent).toContain('Event details')
    expect(content.querySelector('header')).toBeNull()
    const toolbar = content.previousElementSibling!
    expect(toolbar.textContent).toContain('Token usage')
    expect(toolbar.textContent).toContain('Refresh')
    await click('Available models')
    expect(container.querySelector('main')).not.toBe(content)
    expect(container.querySelector('main')?.previousElementSibling).toBe(
      toolbar,
    )
  })

  test('opens a bookmarked quota tab, refreshes and returns to token usage', async () => {
    win.sessionStorage.setItem('copilot-api.console.usage-key', 'regular')
    await openReport('/?period=month&tab=subscriptions')
    expect(win.location.search).toBe('?period=last_30_days&tab=subscriptions')
    expect(container.textContent).toContain('Business')
    expect(calls.filter(({ path }) => path.startsWith('/usage/'))).toHaveLength(
      4,
    )
    expect(container.querySelectorAll('.quota-provider-card')).toHaveLength(1)
    await click('Refresh all')
    expect(calls.filter(({ path }) => path.startsWith('/usage/'))).toHaveLength(
      8,
    )
    expect(
      calls.every(
        ({ path, headers }) =>
          !path.startsWith('/admin') && headers.get('x-api-key') === 'regular',
      ),
    ).toBe(true)
    await click('Token usage')
    expect(win.location.search).toBe('?period=last_30_days')
    await click('Subscriptions')
    expect(container.textContent).toContain('Business')
  })

  test('offers a refresh without management controls when all accounts are unavailable', async () => {
    allowAnonymous = true
    hasQuota = false
    await openReport('?tab=subscriptions')
    expect(container.textContent).toContain(
      'No subscription account available.',
    )
    expect(container.querySelector('.subscriptions-action')).toBeNull()
    hasQuota = true
    await click('Refresh all')
    expect(container.textContent).toContain('Business')
  })

  test('opens the model list with an isolated key, filters, copies, and inspects the original JSON', async () => {
    isolated = true
    const writeText = mock((_value: string) => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    await openReport('?period=this_week&tab=models')
    await submitKey('regular')
    expect(calls.map(({ path }) => path)).toEqual(['/models', '/models'])
    expect(calls.at(-1)?.headers.get('x-api-key')).toBe('regular')
    expect(container.textContent).not.toContain('Subscriptions')
    expect(container.textContent).toContain('3 models')
    expect(container.textContent).toContain('Second')
    expect(container.textContent).toContain('Example')
    const search = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!
    for (const term of [' ALPHA-1 ', 'Alpha', 'acME']) {
      await act(async () => setInputValue(search, term))
      expect(container.textContent).toContain('1 of 3 models')
      expect(container.textContent).not.toContain('beta-2')
    }
    await click('View details')
    const dialog = container.querySelector<HTMLDialogElement>('dialog[open]')!
    expect(dialog.textContent).toContain('1 of 3 models')
    const modalSearch =
      dialog.querySelector<HTMLInputElement>('input[type=search]')!
    await act(async () => setInputValue(modalSearch, 'beta'))
    expect(dialog.textContent).toContain('beta-2')
    await act(async () => dialog.click())
    expect(dialog.open).toBe(false)
    expect(search.value).toBe('acME')
    expect(calls.map(({ path }) => path)).toEqual(['/models', '/models'])
    await click('Copy')
    expect(writeText).toHaveBeenCalledWith('alpha-1')
    await click('View JSON')
    expect(container.querySelector('pre')?.textContent).toContain(
      '"context": 8192',
    )
    await click('Hide JSON')
    expect(container.querySelector('pre')).toBeNull()
    await act(async () => setInputValue(search, 'missing'))
    expect(container.textContent).toContain('No matching models')
    await click('Token usage')
    expect(win.location.search).toBe('?period=this_week')
    expect(container.textContent).toContain('Event details')
    expect(calls.some(({ path }) => path.startsWith('/admin/'))).toBe(false)
  })

  test('loads models on demand, handles invalid and empty results, and refreshes usage after isolation changes', async () => {
    win.sessionStorage.setItem('copilot-api.console.usage-key', 'regular')
    await openReport()
    expect(calls.some(({ path }) => path === '/models')).toBe(false)
    expect(container.textContent).toContain('Subscriptions')
    isolated = true
    models = {}
    await click('Available models')
    expect(win.location.search).toBe('?period=today&tab=models')
    expect(container.textContent).toContain('Could not load models')
    expect(container.textContent).not.toContain('Subscriptions')
    models = []
    await click('Refresh')
    expect(container.textContent).toContain('No models available')
    expect(container.textContent).not.toContain('View details')
    models = [{ id: 'new-model' }]
    await click('Refresh')
    expect(container.textContent).toContain('new-model')
    await click('Token usage')
    expect(
      calls.filter(({ path }) => path.startsWith('/token-usage?')),
    ).toHaveLength(2)
    expect(container.textContent).toContain(
      'Showing usage for this API key only',
    )
  })

  test('includes the current isolated key by default and lets users replace it with a placeholder', async () => {
    isolated = true
    await openReport('?tab=clients&period=week')
    await submitKey('Authorization: Bearer regular')
    expect(win.location.search).toBe('?period=last_7_days&tab=clients')
    expect(container.textContent).not.toContain('Subscriptions')
    expect(calls.at(-1)?.path).toBe(
      '/clients/models?client=codex&client_version=0.166.0',
    )
    expect(calls.at(-1)?.headers.get('authorization')).toBe('Bearer regular')
    const config = () =>
      [...container.querySelectorAll('code')]
        .map((node) => node.textContent)
        .join('\n')
    expect(config()).toContain('team-model')
    expect(config()).toContain('http://127.0.0.1:4141')
    const includeKey = container.querySelector<HTMLInputElement>(
      'input[aria-label^="Include the current API key"]',
    )!
    expect(includeKey.checked).toBe(true)
    expect(config()).toContain('regular')
    expect(config()).not.toContain('YOUR_API_KEY')
    await act(async () => includeKey.click())
    expect(config()).toContain('YOUR_API_KEY')
    expect(config()).not.toContain('regular')
    await click('Claude Code')
    expect(calls.at(-1)?.path).toBe('/clients/models?client=claude')
    expect(config()).toContain('"ANTHROPIC_AUTH_TOKEN": "YOUR_API_KEY"')
    await act(async () => includeKey.click())
    expect(config()).toContain('"ANTHROPIC_AUTH_TOKEN": "regular"')
    expect(config()).not.toContain('Bearer')
    expect(container.textContent).not.toContain('admin-fixture')
    expect(calls.some(({ path }) => path.startsWith('/admin'))).toBe(false)
    await act(async () => includeKey.click())
    await click('Token usage')
    await click('Client integrations')
    expect(config()).toContain('"ANTHROPIC_AUTH_TOKEN": "regular"')
    await click('Switch API key')
    expect(config()).toBe('')
    expect(getStoredAdminKey()).toBe('admin-fixture')
  })

  test('blocks unavailable client models and signs out if the key expires', async () => {
    await openReport()
    await submitKey('x-api-key: regular')
    clientModels = []
    await click('Client integrations')
    expect(container.textContent).toContain(
      'No models are available for this API key',
    )
    expect(container.querySelector('code')).toBeNull()
    clientModels = {}
    await click('Refresh')
    expect(container.textContent).toContain('Could not load the models')
    expect(container.querySelector('code')).toBeNull()
    clientModels = [{ id: 'new-model', name: 'New model' }]
    await click('Refresh')
    expect(container.textContent).toContain('new-model')
    expect(calls.at(-1)?.headers.get('x-api-key')).toBe('regular')
    globalThis.fetch = mock(async () =>
      jsonResponse({}, 401),
    ) as unknown as typeof fetch
    await click('Refresh')
    expect(container.textContent).toContain('valid regular')
    expect(
      win.sessionStorage.getItem('copilot-api.console.usage-key'),
    ).toBeNull()
  })

  test('offers anonymous client setup in Chinese dark mode without admin requests', async () => {
    allowAnonymous = true
    win.localStorage.setItem('copilot-api-lang-pref', 'zh')
    win.localStorage.setItem('copilot-api-theme-pref', 'dark')
    win.localStorage.setItem('copilot-api-web-client-agent', 'opencode')
    await openReport('?tab=clients')
    expect(win.document.documentElement.classList.contains('dark')).toBe(true)
    expect(container.textContent).toContain('客户端接入')
    expect(container.textContent).toContain('未启用鉴权')
    expect(
      [...container.querySelectorAll('pre')].some((block) =>
        block.textContent?.includes('dummy'),
      ),
    ).toBe(true)
    expect(calls.every(({ path }) => path.startsWith('/token-usage'))).toBe(
      true,
    )
  })

  test('supports anonymous gateways, retries and Chinese dark mode', async () => {
    allowAnonymous = true
    offline = true
    win.localStorage.setItem('copilot-api-lang-pref', 'zh')
    win.localStorage.setItem('copilot-api-theme-pref', 'dark')
    await openReport('?period=invalid')
    expect(container.querySelector('[role=alert]')?.textContent).toContain(
      '用量加载失败',
    )
    expect(win.document.documentElement.classList.contains('dark')).toBe(true)
    offline = false
    await click('刷新')
    expect(container.textContent).toContain('订阅额度')
    expect(container.textContent).not.toContain('请求记录')
    expect(win.location.search).toBe('?period=today')
    expect(
      calls.every(
        ({ path, headers }) =>
          path.startsWith('/token-usage') && !headers.has('x-api-key'),
      ),
    ).toBe(true)
  })
})

describe('WebConsoleLogin and Web Console shell', () => {
  for (const lostAcknowledgment of [false, true]) {
    test(`rotates the shared admin key and signs out (lost acknowledgment: ${lostAcknowledgment})`, async () => {
      const path = '/admin/api-keys/admin-key-rotation'
      const oldKey = 'fixture-old-admin-key'
      const newKey = 'fixture-new-admin-YfK71Z0xmX3AaJ25QbW9'
      let activeKey = oldKey
      let conflict = true
      const writes: Array<{ currentKey: string; newKey: string }> = []
      const probes: string[] = []
      setStoredAdminKey(oldKey, true)
      globalThis.fetch = mock(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = requestUrl(input)
          const key = new Headers(init?.headers).get('x-api-key')
          if (url === path && init?.method !== 'POST') probes.push(key ?? '')
          if (key !== activeKey)
            return Promise.resolve(new Response(null, { status: 401 }))
          if (url === path) {
            expect(init?.cache).toBe('no-store')
            expect(init?.redirect).toBe('error')
            if (init?.method !== 'POST') {
              return Promise.resolve(new Response(null, { status: 204 }))
            }
            const body = JSON.parse(
              typeof init.body === 'string' ? init.body : '',
            ) as {
              currentKey: string
              newKey: string
            }
            writes.push(body)
            if (body.currentKey !== oldKey)
              return Promise.resolve(
                jsonResponse({ error: { type: 'incorrect_current_key' } }, 403),
              )
            if (conflict) {
              conflict = false
              return Promise.resolve(
                jsonResponse({ error: { type: 'config_conflict' } }, 409),
              )
            }
            activeKey = body.newKey
            return lostAcknowledgment ?
                Promise.reject(
                  new Error('simulated connection loss after commit'),
                )
              : Promise.resolve(new Response(null, { status: 204 }))
          }
          if (url === '/admin/status') {
            return Promise.resolve(
              jsonResponse({
                ok: true,
                running: true,
                port: 4141,
                networkExposed: false,
                auth: { enabled: false },
              }),
            )
          }
          if (url === '/admin/auth/status')
            return Promise.resolve(
              jsonResponse({
                success: true,
                mode: 'provider',
                providers: ['deepseek'],
              }),
            )
          if (url === '/admin/models')
            return Promise.resolve(jsonResponse({ data: [] }))
          if (url === '/admin/providers')
            return Promise.resolve(
              jsonResponse({ configPath: 'config.json', providers: [] }),
            )
          if (url === '/admin/api-keys')
            return Promise.resolve(jsonResponse([]))
          return Promise.resolve(jsonResponse({}, 404))
        },
      ) as unknown as typeof fetch

      await act(async () => {
        root.render(
          createElement(ThemeProvider, {
            children: createElement(LanguageProvider, {
              children: createElement(App),
            }),
          }),
        )
      })
      await flush()
      const settings = container.querySelector<HTMLButtonElement>(
        'button[title="Settings"]',
      )
      expect(settings).not.toBeNull()
      await act(async () => settings!.click())
      for (
        let i = 0;
        !container.querySelector('[role="dialog"]') && i < 20;
        i++
      )
        await flush()
      const dialog = container.querySelector('[role="dialog"]')!
      expect(dialog.textContent).toContain('at least 12 distinct characters')
      const inputs = [...dialog.querySelectorAll<HTMLInputElement>('input')]
      expect(inputs.map((input) => [input.type, input.value])).toEqual([
        ['password', ''],
        ['password', ''],
        ['password', ''],
      ])
      const [current, replacement, confirmation] = inputs
      const form = dialog.querySelector('form')!
      const submit = async () => {
        await act(async () => {
          form.dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          )
        })
        await flush()
      }

      await act(async () => {
        setInputValue(current, 'incorrect')
        setInputValue(replacement, newKey)
        setInputValue(confirmation, 'mismatch')
      })
      await submit()
      expect(writes).toEqual([])
      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
        'do not match',
      )

      await act(async () => setInputValue(confirmation, newKey))
      await submit()
      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
        'incorrect',
      )
      expect(getStoredAdminKey()).toBe(oldKey)

      await act(async () => setInputValue(current, oldKey))
      await submit()
      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
        'Configuration changed',
      )
      expect(activeKey).toBe(oldKey)
      expect(getStoredAdminKey()).toBe(oldKey)

      await submit()
      expect(writes).toEqual([
        { currentKey: 'incorrect', newKey },
        { currentKey: oldKey, newKey },
        { currentKey: oldKey, newKey },
      ])
      expect(probes).toEqual(lostAcknowledgment ? [oldKey, newKey] : [oldKey])
      expect(
        window.sessionStorage.getItem('copilot-api.console.admin-key'),
      ).toBeNull()
      expect(
        window.localStorage.getItem('copilot-api.console.admin-key'),
      ).toBeNull()
      expect(container.textContent).toContain('Sign in with your new key')
      expect(container.textContent).not.toContain('config.json')
      expect(container.textContent).not.toContain(newKey)

      const login = container.querySelector<HTMLInputElement>(
        '#web-console-admin-key',
      )!
      expect(login.value).toBe('')
      expect(login.placeholder).not.toContain('config.json')
      await act(async () => {
        setInputValue(login, newKey)
        login.form?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        )
      })
      await flush()
      expect(getStoredAdminKey()).toBe(newKey)
      expect(container.querySelector('[role="tablist"]')).not.toBeNull()
    })
  }

  test('validates empty key, handles 401, toggles theme/language, and signs in with valid Admin Key', async () => {
    const onAuthenticated = mock(() => {})
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const key = new Headers(init?.headers).get('x-api-key')
        if (url === '/admin/status' && key === 'valid-admin') {
          return jsonResponse({
            ok: true,
            running: true,
            port: 4141,
            networkExposed: false,
            auth: { enabled: false },
          })
        }
        return jsonResponse({ error: { message: 'Unauthorized' } }, 401)
      },
    ) as unknown as typeof fetch

    await act(async () => {
      root.render(
        createElement(ThemeProvider, {
          children: createElement(LanguageProvider, {
            children: createElement(WebConsoleLogin, { onAuthenticated }),
          }),
        }),
      )
    })
    await flush()

    expect(container.textContent).toContain('PostgreSQL')
    expect(container.textContent).toContain('/data/config.json')

    expect(
      container.querySelector('a[href="/console/usage"]')?.textContent,
    ).toBe('View usage only')
    // Toggle theme and switch language via dropdown on login page.
    const topButtons = Array.from(container.querySelectorAll('button'))
    const themeBtn = topButtons.find((btn) =>
      /Dark|Light|深色|浅色/i.test(btn.textContent ?? ''),
    )
    const langSelect = findLanguageSelect()
    expect(langSelect).toBeDefined()
    expect([...langSelect!.options].map((option) => option.value)).toEqual([
      'auto',
      'en',
      'zh',
    ])
    await act(async () => {
      themeBtn?.click()
      setSelectValue(langSelect!, 'zh')
    })
    expect(container.textContent).toContain('集群当前的管理员密钥')
    expect(container.textContent).toContain('/data/config.json')

    const form = container.querySelector('form')!
    const input = container.querySelector<HTMLInputElement>(
      '#web-console-admin-key',
    )!

    // Submitting blank key shows required error.
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      )
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy()

    // Invalid key shows unauthorized error.
    await act(async () => {
      setInputValue(input, 'wrong-key')
    })
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      )
    })
    await flush()
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    expect(onAuthenticated).not.toHaveBeenCalled()

    // Toggle password visibility.
    const toggleButtons = Array.from(container.querySelectorAll('button'))
    const showBtn = toggleButtons.find(
      (btn) => btn.textContent === 'Show' || btn.textContent === '显示',
    )
    expect(showBtn).toBeDefined()
    await act(async () => {
      showBtn!.click()
    })
    expect(input.type).toBe('text')

    // Toggle remember switch by clicking its label and sign in with valid key -> persists to localStorage.
    const rememberSwitch = container.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    )
    expect(rememberSwitch).not.toBeNull()
    expect(rememberSwitch?.getAttribute('aria-label')).toBeTruthy()
    await act(async () => {
      rememberSwitch!.closest('label')!.click()
    })
    expect(rememberSwitch?.checked).toBe(true)

    await act(async () => {
      setInputValue(input, 'valid-admin')
    })
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      )
    })
    await flush()
    expect(onAuthenticated).toHaveBeenCalledTimes(1)
    expect(getStoredAdminKey()).toBe('valid-admin')
    expect(window.localStorage.getItem('copilot-api.console.admin-key')).toBe(
      'valid-admin',
    )
  })

  test('toggles both .dark and .light classes on root element and handles zh-CN auto locale dropdown selection on first change', async () => {
    Object.defineProperty(navigator, 'language', {
      configurable: true,
      value: 'zh-CN',
    })
    await act(async () => {
      root.render(
        createElement(ThemeProvider, {
          children: createElement(LanguageProvider, {
            children: createElement(WebConsoleLogin, {
              onAuthenticated: () => {},
            }),
          }),
        }),
      )
    })
    await flush()

    // Under zh-CN with default auto locale, UI is Chinese and the dropdown starts on "auto".
    const langSelect = findLanguageSelect()
    expect(langSelect).toBeDefined()
    expect(langSelect!.value).toBe('auto')
    await act(async () => {
      setSelectValue(langSelect!, 'en')
    })
    expect(container.textContent).toContain('Copilot API Web Console')
    expect(findLanguageSelect()!.value).toBe('en')

    // Theme switching toggles both .dark and .light classes.
    const themeBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => /Dark|Light/i.test(btn.textContent ?? ''),
    )
    expect(themeBtn).toBeDefined()
    const wasDark = document.documentElement.classList.contains('dark')
    await act(async () => {
      themeBtn!.click()
    })
    expect(document.documentElement.classList.contains('dark')).toBe(!wasDark)
    expect(document.documentElement.classList.contains('light')).toBe(wasDark)
  })

  test('preserves remembered Admin Key on transient 503 during startup verification', async () => {
    setStoredAdminKey('remembered-key', true)
    globalThis.fetch = mock(async () =>
      jsonResponse({ error: { message: 'Gateway restarting' } }, 503),
    ) as unknown as typeof fetch

    await act(async () => {
      root.render(
        createElement(ThemeProvider, {
          children: createElement(LanguageProvider, {
            children: createElement(App),
          }),
        }),
      )
    })
    await flush()

    expect(getStoredAdminKey()).toBe('remembered-key')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Gateway restarting',
    )
  })

  test('warns on remote HTTP and still allows login after rejecting a stale key', async () => {
    win.happyDOM.setURL('http://nas.local:4141/console')
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const key = new Headers(init?.headers).get('x-api-key')
        if (key !== 'fresh-admin') {
          return jsonResponse({ error: { message: 'Unauthorized' } }, 401)
        }
        if (url === '/admin/status') {
          return jsonResponse({
            ok: true,
            running: true,
            port: 4141,
            networkExposed: false,
            auth: { enabled: false },
          })
        }
        if (url === '/admin/models') return jsonResponse({ data: [] })
        if (url === '/admin/providers') {
          return jsonResponse({ configPath: 'config.json', providers: [] })
        }
        if (url === '/admin/api-keys') return jsonResponse([])
        if (url.startsWith('/admin/clients/models')) {
          return jsonResponse([
            {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              reasoningEfforts: ['high', 'max'],
            },
          ])
        }
        if (url.startsWith('/admin/token-usage')) {
          return jsonResponse({
            period: 'today',
            range: { start_ms: 0, end_ms: 1, start_utc: '', end_utc: '' },
            totals: {
              request_count: 0,
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              costs: [],
              total_tokens: 0,
            },
            byModel: [],
            items: [],
            total: 0,
            page: 1,
            pageSize: 20,
          })
        }
        return jsonResponse({})
      },
    ) as unknown as typeof fetch

    // Start with an invalid stored key -> should clear it and render login.
    setStoredAdminKey('stale-admin')
    await act(async () => {
      root.render(
        createElement(ThemeProvider, {
          children: createElement(LanguageProvider, {
            children: createElement(App),
          }),
        }),
      )
    })
    await flush()

    expect(getStoredAdminKey()).toBe('')
    const input = container.querySelector<HTMLInputElement>(
      '#web-console-admin-key',
    )
    expect(input).not.toBeNull()
    expect(container.textContent).toContain('Admin API Key in plaintext')

    // Sign in with valid key -> enters dashboard.
    await act(async () => {
      setInputValue(input!, 'fresh-admin')
    })
    await act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()
    expect(container.textContent).toContain('Web Console')
    expect(getStoredAdminKey()).toBe('fresh-admin')
    expect(container.textContent).toContain('Admin API Key in plaintext')
  })

  test('boots into Dashboard when Admin Key is stored, hides desktop-only controls, and supports reload + theme/lang + sign out', async () => {
    setStoredAdminKey('valid-admin')
    const reloadCalled = mock(() => {})
    const saveConfig = mock((input: AppConfigUpdate) => input)
    const configDocument = {
      configPath: 'config.json',
      content: '{}',
      defaultContent: '{}',
      revision: 'initial',
    }

    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const key = new Headers(init?.headers).get('x-api-key')
        if (key !== 'valid-admin') {
          return jsonResponse({ error: { message: 'Unauthorized' } }, 401)
        }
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
          reloadCalled()
          return jsonResponse({ reloaded: true })
        }
        if (url === '/admin/config/editor') {
          if (init?.method !== 'POST') return jsonResponse(configDocument)
          if (typeof init.body !== 'string') return jsonResponse({}, 400)
          const input = JSON.parse(init.body) as AppConfigUpdate
          return jsonResponse({
            ...configDocument,
            ...saveConfig(input),
            revision: 'updated',
            saved: true,
            applied: true,
          })
        }
        if (url === '/admin/models') return jsonResponse({ data: [] })
        if (url === '/admin/providers') {
          return jsonResponse({ configPath: 'config.json', providers: [] })
        }
        if (url === '/admin/api-keys/options?limit=1&name=&activeOnly=true')
          return jsonResponse({ items: [], hasMore: false })
        if (url.startsWith('/admin/clients/models')) {
          return jsonResponse([
            {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              reasoningEfforts: ['high', 'max'],
            },
          ])
        }
        if (url.startsWith('/admin/token-usage')) {
          return jsonResponse({
            period: 'today',
            range: { start_ms: 0, end_ms: 1, start_utc: '', end_utc: '' },
            totals: {
              request_count: 0,
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              costs: [],
              total_tokens: 0,
            },
            byModel: [],
            items: [],
            total: 0,
            page: 1,
            pageSize: 20,
          })
        }
        return jsonResponse({})
      },
    ) as unknown as typeof fetch

    await act(async () => {
      root.render(
        createElement(ThemeProvider, {
          children: createElement(LanguageProvider, {
            children: createElement(App),
          }),
        }),
      )
    })
    await flush()

    // Dashboard renders in Web Console mode with Web Console badge.
    expect(container.textContent).toContain('Web Console')

    // Clients (config generator), Providers, API Keys, and Logs are visible in Web Console mode.
    const tabs = Array.from(container.querySelectorAll('[role="tab"]')).map(
      (node) => node.textContent ?? '',
    )
    expect(tabs.some((label) => /Client|客户端/i.test(label))).toBe(true)
    expect(tabs.some((label) => /Providers|服务商/i.test(label))).toBe(true)
    expect(tabs.some((label) => /API Keys|API 密钥/i.test(label))).toBe(true)
    expect(tabs.some((label) => /Logs|日志/i.test(label))).toBe(true)

    // Clicking the Clients tab mounts the Web Console config generator.
    const clientsTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((node) => /Client|客户端/i.test(node.textContent ?? ''))
    await act(async () => {
      clientsTab!.click()
    })
    for (
      let attempt = 0;
      attempt < 50 && !container.textContent?.includes('config.toml');
      attempt++
    ) {
      await flush()
    }
    expect(container.textContent).toContain('config.toml')

    const advancedConfigTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((node) => node.textContent === 'Advanced config')!
    await act(async () => advancedConfigTab.click())
    for (
      let attempt = 0;
      attempt < 50 && !container.textContent?.includes('Model rules');
      attempt++
    ) {
      await flush()
    }
    const modelRules = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((node) => node.textContent === 'Model rules')!
    await act(async () => modelRules.click())
    const reviewer = container.querySelector<HTMLInputElement>(
      '#config-claudeSafeguardsModel',
    )!
    await act(async () => setInputValue(reviewer, 'custom/reviewer'))
    const saveAndApply = Array.from(container.querySelectorAll('button')).find(
      (node) => node.textContent === 'Save and apply',
    )!
    await act(async () => saveAndApply.click())
    expect(saveConfig).toHaveBeenCalledTimes(1)
    expect(saveConfig.mock.calls[0][0].revision).toBe('initial')
    expect(JSON.parse(saveConfig.mock.calls[0][0].content)).toHaveProperty(
      'claudeSafeguardsModel',
      'custom/reviewer',
    )

    // Clicking Reload config triggers POST /admin/config/reload.
    const buttons = Array.from(container.querySelectorAll('button'))
    const reloadBtn = buttons.find((btn) =>
      /Reload config|重载配置/i.test(btn.textContent ?? ''),
    )
    const themeBtn = buttons.find((btn) =>
      /Dark|Light|深色|浅色/i.test(btn.textContent ?? ''),
    )
    const langSelect = findLanguageSelect()
    expect(langSelect).toBeDefined()
    expect([...langSelect!.options].map((option) => option.value)).toEqual([
      'auto',
      'en',
      'zh',
    ])
    expect(reloadBtn).toBeDefined()
    await act(async () => {
      reloadBtn!.click()
      themeBtn?.click()
      setSelectValue(langSelect!, langSelect!.value === 'zh' ? 'en' : 'zh')
    })
    await flush()
    expect(reloadCalled).toHaveBeenCalledTimes(1)

    // Clicking Sign out returns to the login form and clears stored Admin Key.
    const signOutBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => /Sign out|退出登录/i.test(btn.textContent ?? ''),
    )
    expect(signOutBtn).toBeDefined()
    await act(async () => {
      signOutBtn!.click()
    })
    await flush()
    expect(getStoredAdminKey()).toBe('')
    expect(container.querySelector('#web-console-admin-key')).not.toBeNull()
  })

  test('opens Auth Config from Web Console, configures providers, shows external Copilot warning, and submits Codex remote callback', async () => {
    setStoredAdminKey('valid-admin')
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      writable: true,
      value: createWebElectronAPI({ oauthPollIntervalMs: 5 }),
    })

    let codexCompleted = false
    let configuredProviderBody: Record<string, unknown> | null = null

    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const method = init?.method ?? 'GET'
        if (url === '/admin/status') {
          return jsonResponse({
            ok: true,
            running: true,
            port: 4141,
            networkExposed: false,
            auth: { enabled: false },
          })
        }
        if (url === '/admin/auth/status') {
          return jsonResponse({
            success: true,
            mode: 'copilot',
            providers: ['deepseek'],
            copilotExternalSource: 'env',
          })
        }
        if (url === '/admin/auth/oauth/copilot/accounts') {
          return jsonResponse([
            { accountId: '1', login: 'octocat', active: true },
          ])
        }
        if (url === '/admin/auth/oauth/codex/accounts') {
          return jsonResponse(
            codexCompleted ? [{ accountId: 'acct_remote', active: true }] : [],
          )
        }
        if (url === '/admin/auth/oauth/codex/sessions' && method === 'POST') {
          return jsonResponse({
            id: 'codex-web-1',
            provider: 'codex',
            status: 'pending',
            codexAuth: {
              url: 'https://auth.openai.com/oauth/authorize?state=webstate',
              callbackMode: 'local-or-manual',
            },
          })
        }
        if (
          url === '/admin/auth/oauth/codex/sessions/codex-web-1/callback'
          && method === 'POST'
        ) {
          const payload = JSON.parse(
            typeof init?.body === 'string' ? init.body : '{}',
          ) as {
            callbackUrlOrCode?: string
          }
          if (payload.callbackUrlOrCode?.includes('bad')) {
            return jsonResponse(
              { error: { message: 'Codex OAuth state mismatch' } },
              400,
            )
          }
          codexCompleted = true
          return jsonResponse({
            id: 'codex-web-1',
            provider: 'codex',
            status: 'pending',
          })
        }
        if (
          url === '/admin/auth/oauth/codex/sessions/codex-web-1'
          && method === 'GET'
        ) {
          return jsonResponse(
            codexCompleted ?
              {
                id: 'codex-web-1',
                provider: 'codex',
                status: 'succeeded',
                result: {
                  success: true,
                  mode: 'provider',
                  providers: ['codex'],
                },
              }
            : {
                id: 'codex-web-1',
                provider: 'codex',
                status: 'pending',
              },
          )
        }
        if (url === '/admin/auth/providers' && method === 'POST') {
          configuredProviderBody = JSON.parse(
            typeof init?.body === 'string' ? init.body : '{}',
          ) as Record<string, unknown>
          return jsonResponse({
            success: true,
            mode: 'provider',
            providers: ['deepseek'],
          })
        }
        if (url === '/admin/models') return jsonResponse({ data: [] })
        if (url === '/admin/providers') {
          return jsonResponse({ configPath: 'config.json', providers: [] })
        }
        if (url === '/admin/api-keys') return jsonResponse([])
        if (url.startsWith('/admin/token-usage')) {
          return jsonResponse({
            period: 'today',
            range: { start_ms: 0, end_ms: 1, start_utc: '', end_utc: '' },
            totals: {
              request_count: 0,
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              costs: [],
              total_tokens: 0,
            },
            byModel: [],
            items: [],
            total: 0,
            page: 1,
            pageSize: 20,
          })
        }
        return jsonResponse({})
      },
    ) as unknown as typeof fetch

    await act(async () => {
      root.render(
        createElement(ThemeProvider, {
          children: createElement(LanguageProvider, {
            children: createElement(App),
          }),
        }),
      )
    })
    await flush()

    const findButton = (pattern: RegExp) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => pattern.test(btn.textContent ?? ''),
      )

    // Open Auth Config from Web Console header
    const authConfigBtn = findButton(/Auth config|授权配置/i)
    expect(authConfigBtn).toBeDefined()
    await act(async () => {
      authConfigBtn!.click()
    })
    await flush()

    // Copilot account card shows external override notice when env/CLI token is active
    const githubBtn = findButton(/Sign in with GitHub|使用 GitHub 授权/i)
    expect(githubBtn).toBeDefined()
    await act(async () => {
      githubBtn!.click()
    })
    await flush()
    expect(container.textContent).toMatch(/environment variable|环境变量/i)

    // Back to Auth Config root, open Codex OAuth and submit remote callback URL
    await act(async () => {
      findButton(/← Back|← 返回/i)!.click()
    })
    await flush()
    await act(async () => {
      findButton(/OpenAI Codex/i)!.click()
    })
    await flush()
    await act(async () => {
      findButton(/Add or sign in again|添加或重新登录/i)!.click()
    })
    await flush()

    const callbackInput =
      container.querySelector<HTMLInputElement>('input[type="text"]')
    expect(callbackInput).not.toBeNull()

    // Submitting invalid callback shows error while keeping pending card open
    await act(async () => {
      setInputValue(
        callbackInput!,
        'http://localhost:1455/auth/callback?code=x&state=bad',
      )
    })
    await act(async () => {
      findButton(/Submit callback|提交回调/i)!.click()
    })
    await flush()
    expect(container.textContent).toContain('Codex OAuth state mismatch')
    expect(container.querySelector('input[type="text"]')).not.toBeNull()

    // Submitting valid callback completes sign-in and returns to account list
    await act(async () => {
      setInputValue(
        callbackInput!,
        'http://localhost:1455/auth/callback?code=ok&state=webstate',
      )
    })
    await act(async () => {
      findButton(/Submit callback|提交回调/i)!.click()
    })
    await flush()
    expect(container.textContent).toContain('1/3')

    // Go back and configure DeepSeek quick provider -> returns to Dashboard
    await act(async () => {
      findButton(/← Back|← 返回/i)!.click()
    })
    await flush()
    await act(async () => {
      findButton(/DeepSeek/i)!.click()
    })
    await flush()
    const keyArea = container.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        win.HTMLTextAreaElement.prototype,
        'value',
      )
      descriptor?.set?.call(keyArea, 'sk-ds-web')
      keyArea.dispatchEvent(new Event('input', { bubbles: true }))
      keyArea.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => {
      findButton(/Confirm|确认添加/i)!.click()
    })
    await flush()
    expect(configuredProviderBody).toMatchObject({
      provider: 'deepseek',
      apiKey: 'sk-ds-web',
    })
    expect(container.textContent).toContain('Web Console')
  })

  test('routes directly to AuthPage on cold start when no provider is configured yet', async () => {
    setStoredAdminKey('cold-admin')
    let configured = false

    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const method = init?.method ?? 'GET'
        if (url === '/admin/status') {
          return jsonResponse({
            ok: true,
            running: true,
            port: 4141,
            networkExposed: false,
            auth: { enabled: false },
          })
        }
        if (url === '/admin/auth/status') {
          return jsonResponse(
            configured ?
              { success: true, mode: 'provider', providers: ['deepseek'] }
            : { success: false, mode: 'none', providers: [] },
          )
        }
        if (url === '/admin/auth/providers' && method === 'POST') {
          configured = true
          return jsonResponse({
            success: true,
            mode: 'provider',
            providers: ['deepseek'],
          })
        }
        if (url === '/admin/models') return jsonResponse({ data: [] })
        if (url === '/admin/providers') {
          return jsonResponse({ configPath: 'config.json', providers: [] })
        }
        if (url === '/admin/api-keys') return jsonResponse([])
        if (url.startsWith('/admin/token-usage')) {
          return jsonResponse({
            period: 'today',
            range: { start_ms: 0, end_ms: 1, start_utc: '', end_utc: '' },
            totals: {
              request_count: 0,
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              costs: [],
              total_tokens: 0,
            },
            byModel: [],
            items: [],
            total: 0,
            page: 1,
            pageSize: 20,
          })
        }
        return jsonResponse({})
      },
    ) as unknown as typeof fetch

    await act(async () => {
      root.render(
        createElement(ThemeProvider, {
          children: createElement(LanguageProvider, {
            children: createElement(App),
          }),
        }),
      )
    })
    await flush()

    // Cold start lands directly on AuthPage so initial setup works in the browser.
    expect(container.textContent).toMatch(
      /Sign in with GitHub|使用 GitHub 授权/i,
    )

    const findButton = (pattern: RegExp) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => pattern.test(btn.textContent ?? ''),
      )
    await act(async () => {
      findButton(/DeepSeek/i)!.click()
    })
    await flush()

    const keyArea = container.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        win.HTMLTextAreaElement.prototype,
        'value',
      )
      descriptor?.set?.call(keyArea, 'sk-first-provider')
      keyArea.dispatchEvent(new Event('input', { bubbles: true }))
      keyArea.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => {
      findButton(/Confirm|确认添加/i)!.click()
    })
    await flush()

    // After saving the first provider, transitions straight to the Dashboard.
    expect(container.textContent).toContain('Web Console')
    expect(container.querySelector('[role="tablist"]')).not.toBeNull()
  })

  test('routes directly to AuthPage after fresh WebConsoleLogin on cold start and sends authenticated DELETE on sign out during OAuth', async () => {
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      writable: true,
      value: createWebElectronAPI({ oauthPollIntervalMs: 5 }),
    })

    const serverDeletes: Array<{ url: string; key: string | null }> = []
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input)
        const method = init?.method ?? 'GET'
        const key = new Headers(init?.headers).get('x-api-key')
        if (key !== 'fresh-cold-admin') {
          return jsonResponse({ error: { message: 'Unauthorized' } }, 401)
        }
        if (url === '/admin/status') {
          return jsonResponse({
            ok: true,
            running: true,
            port: 4141,
            networkExposed: false,
            auth: { enabled: false },
          })
        }
        if (url === '/admin/auth/status') {
          return jsonResponse({ success: false, mode: 'none', providers: [] })
        }
        if (url === '/admin/auth/oauth/codex/accounts') {
          return jsonResponse([])
        }
        if (url === '/admin/auth/oauth/codex/sessions' && method === 'POST') {
          return jsonResponse({
            id: 'codex-signout-1',
            provider: 'codex',
            status: 'pending',
            codexAuth: {
              url: 'https://auth.openai.com/oauth/authorize?state=so1',
              callbackMode: 'local-or-manual',
            },
          })
        }
        if (
          url === '/admin/auth/oauth/codex/sessions/codex-signout-1'
          && method === 'DELETE'
        ) {
          serverDeletes.push({ url, key })
          return jsonResponse({ cancelled: true })
        }
        if (url === '/admin/auth/oauth/codex/sessions/codex-signout-1') {
          return jsonResponse({
            id: 'codex-signout-1',
            provider: 'codex',
            status: 'pending',
          })
        }
        return jsonResponse({})
      },
    ) as unknown as typeof fetch

    await act(async () => {
      root.render(
        createElement(ThemeProvider, {
          children: createElement(LanguageProvider, {
            children: createElement(App),
          }),
        }),
      )
    })
    await flush()

    // Sign in from WebConsoleLogin -> cold start lands directly on AuthPage
    const keyInput = container.querySelector<HTMLInputElement>(
      '#web-console-admin-key',
    )!
    await act(async () => {
      setInputValue(keyInput, 'fresh-cold-admin')
    })
    await act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()

    const findButton = (pattern: RegExp) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => pattern.test(btn.textContent ?? ''),
      )
    expect(findButton(/OpenAI Codex/i)).toBeDefined()

    // Start Codex OAuth and then click Sign out in header
    await act(async () => {
      findButton(/OpenAI Codex/i)!.click()
    })
    await flush()
    await act(async () => {
      findButton(/Add or sign in again|添加或重新登录/i)!.click()
    })
    await flush()

    await act(async () => {
      findButton(/Sign out|退出登录/i)!.click()
    })
    await flush()

    expect(serverDeletes).toEqual([
      {
        url: '/admin/auth/oauth/codex/sessions/codex-signout-1',
        key: 'fresh-cold-admin',
      },
    ])
    expect(container.querySelector('#web-console-admin-key')).not.toBeNull()
  })
})
