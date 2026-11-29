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

describe('WebConsoleLogin and Web Console shell', () => {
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

    // Toggle theme and language controls on login page.
    const topButtons = Array.from(container.querySelectorAll('button'))
    const themeBtn = topButtons.find((btn) =>
      /Dark|Light|深色|浅色/i.test(btn.textContent ?? ''),
    )
    const langBtn = topButtons.find(
      (btn) => btn.textContent === '中文' || btn.textContent === 'English',
    )
    await act(async () => {
      themeBtn?.click()
      langBtn?.click()
    })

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

  test('toggles both .dark and .light classes on root element and handles zh-CN auto locale toggle on first click', async () => {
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

    // Under zh-CN with default auto locale, UI is Chinese so the button offers "English".
    const langBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'English',
    )
    expect(langBtn).toBeDefined()
    await act(async () => {
      langBtn!.click()
    })
    expect(container.textContent).toContain('Copilot API Web Console')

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
    await flush()
    expect(container.textContent).toContain('config.toml')

    // Clicking Reload config triggers POST /admin/config/reload.
    const buttons = Array.from(container.querySelectorAll('button'))
    const reloadBtn = buttons.find((btn) =>
      /Reload config|重载配置/i.test(btn.textContent ?? ''),
    )
    const themeBtn = buttons.find((btn) =>
      /Dark|Light|深色|浅色/i.test(btn.textContent ?? ''),
    )
    const langBtn = buttons.find(
      (btn) => btn.textContent === '中文' || btn.textContent === 'English',
    )
    expect(reloadBtn).toBeDefined()
    await act(async () => {
      reloadBtn!.click()
      themeBtn?.click()
      langBtn?.click()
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
})
