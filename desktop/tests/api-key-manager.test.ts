import {
  pageLocalClientKeys,
  type ClientKeyPageQuery,
} from '@copilot-api/core/types/api-key'
import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { act, createElement, useEffect } from 'react'
import { createTestDom } from './helpers/dom'
import ApiKeyManager from '../src/components/ApiKeyManager'
import { LanguageProvider, useLanguage } from '../src/contexts/LanguageContext'
import type { LangPreference } from '../shared/locales'
import type {
  GatewayApiKeyConfig,
  ServerKeysConfig,
  ServerKeysConfigUpdate,
} from '../shared/types/ipc'

let dom: Awaited<ReturnType<typeof createTestDom>>
let keys: GatewayApiKeyConfig[]
let auth: ServerKeysConfig
function mockPage(query: ClientKeyPageQuery) {
  return Promise.resolve({
    ...pageLocalClientKeys(keys, query),
    isolateApiKeyUsage: auth.isolateApiKeyUsage,
    exchangeRates: auth.exchangeRates,
  })
}
let saveAuth: ReturnType<
  typeof mock<(update: ServerKeysConfigUpdate) => Promise<ServerKeysConfig>>
>
let save: ReturnType<
  typeof mock<(key: GatewayApiKeyConfig) => Promise<GatewayApiKeyConfig[]>>
>
let remove: ReturnType<
  typeof mock<(id: string) => Promise<GatewayApiKeyConfig[]>>
>
beforeEach(async () => {
  dom = await createTestDom()
  keys = [
    {
      id: 'stable',
      key: 'sk-original-secret',
      name: 'Alice',
      allowedModels: ['codex/*'],
      quota: { period: 'month', amount: 1000 },
    },
  ]
  save = mock((key: GatewayApiKeyConfig) => {
    keys = [key]
    return Promise.resolve(keys)
  })
  remove = mock((_id: string) => {
    keys = []
    return Promise.resolve(keys)
  })
  auth = { apiKeys: ['sk-original-secret'], adminApiKey: 'fixture-admin' }
  saveAuth = mock((update: ServerKeysConfigUpdate) => {
    const { exchangeRates, ...rest } = update
    const next: ServerKeysConfig = {
      ...auth,
      ...rest,
      adminApiKey: auth.adminApiKey,
    }
    if (exchangeRates === null) {
      delete next.exchangeRates
    } else if (exchangeRates !== undefined) {
      next.exchangeRates = exchangeRates
    }
    auth = next
    return Promise.resolve(auth)
  })
  Object.defineProperty(dom.win, 'electronAPI', {
    configurable: true,
    value: {
      getManagedApiKeys: () =>
        Promise.reject(new Error('Must not fetch all keys')),
      getManagedApiKeyPage: mockPage,
      getManagedApiKey: (id: string) =>
        Promise.resolve(keys.find((key) => key.id === id)!),

      getServerKeys: () => Promise.resolve(auth),
      saveServerKeys: saveAuth,
      getApiKeyQuotaUsage: () =>
        Promise.resolve([
          {
            id: 'stable',
            usedAmount: 250,
            remainingAmount: 750,
            resetsAt: null,
          },
        ]),
      saveManagedApiKey: save,
      removeManagedApiKey: remove,
    },
  })
  Object.defineProperty(dom.win, 'confirm', {
    configurable: true,
    value: () => true,
  })
})
afterEach(async () => {
  await act(async () => dom.root.unmount())
  await dom.cleanup()
})
function LocalizedApiKeys({ language }: { language: LangPreference }) {
  const { setLangPref } = useLanguage()
  useEffect(() => setLangPref(language), [language, setLangPref])
  return createElement(ApiKeyManager)
}
async function render(language: LangPreference = 'auto') {
  await act(async () => {
    dom.root.render(
      createElement(LanguageProvider, {
        children: createElement(LocalizedApiKeys, { language }),
      }),
    )
  })
}
async function click(text: string) {
  const button = [...dom.container.querySelectorAll('button')].find(
    (button) => button.textContent === text,
  )
  if (!button) throw new Error('Missing button: ' + text)
  await act(async () => button.click())
}
async function clickLabel(label: string) {
  const button = dom.container.querySelector<HTMLButtonElement>(
    'button[aria-label="' + label + '"]',
  )
  if (!button) throw new Error('Missing button: ' + label)
  await act(async () => button.click())
}
async function type(label: string, text: string) {
  const input = dom.container.querySelector<
    HTMLInputElement | HTMLTextAreaElement
  >('[aria-label="' + label + '"]')
  if (!input) throw new Error('Missing field: ' + label)
  await act(async () => {
    const prototype =
      input instanceof HTMLInputElement ?
        HTMLInputElement.prototype
      : HTMLTextAreaElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
test('shows masked keys and current quota and preserves identity during rotation', async () => {
  await render()
  expect(dom.container.textContent).toContain('Alice')
  expect(dom.container.textContent).toContain('250')
  expect(dom.container.textContent).toContain('750')
  expect(dom.container.textContent).not.toContain('sk-original-secret')
  await click('Edit')
  await type('Name', 'Renamed')
  await click('Rotate key')
  const secret =
    dom.container.querySelector<HTMLInputElement>('[aria-label="Key"]')?.value
  expect(secret).toMatch(/^sk-[0-9a-f]{64}$/)
  await click('Save key')
  expect(save).toHaveBeenCalledTimes(1)
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    id: 'stable',
    key: secret,
    name: 'Renamed',
    allowedModels: ['codex/*'],
    quota: { period: 'month', amount: 1000 },
  })
})
test('matches usage by ID, keeps the first match and leaves missing usage blank', async () => {
  keys.push({ id: 'other', key: 'sk-other', name: 'Bob' })
  window.electronAPI.getApiKeyQuotaUsage = () =>
    Promise.resolve([
      { id: 'other', usedAmount: 123, remainingAmount: null, resetsAt: null },
      { id: 'other', usedAmount: 456, remainingAmount: null, resetsAt: null },
    ])
  await render('en')
  const text = dom.container.textContent ?? ''
  expect(text).toContain('$123.000000 / Unlimited')
  expect(text).toContain('— / $1000.000000')
  expect(text).not.toContain('456')
})
test('creates an unrestricted unlimited key and deletes only the selected identity', async () => {
  await render()
  await click('Add key')
  await click('Save key')
  expect(save.mock.calls[0]?.[0].quota).toBeUndefined()
  expect(save.mock.calls[0]?.[0].allowedModels).toBeUndefined()
  expect(save.mock.calls[0]?.[0].id).toMatch(/^key_/)
  await click('Delete')
  expect(remove).toHaveBeenCalledWith(keys[0]?.id ?? save.mock.calls[0]?.[0].id)
  expect(dom.container.textContent).toContain('No API keys configured.')
})
test('retains an explicit empty model allowlist and zero quota', async () => {
  keys = [
    {
      id: 'stable',
      key: 'secret',
      allowedModels: [],
      quota: { period: 'lifetime', amount: 0 },
    },
  ]
  await render()
  await click('Edit')
  await click('Save key')
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    allowedModels: [],
    quota: { period: 'lifetime', amount: 0 },
  })
})
test('keeps an editable draft after a save or refresh failure', async () => {
  save.mockRejectedValueOnce(new Error('refresh failed'))
  await render()
  await click('Edit')
  await click('Save key')
  expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
    'refresh failed',
  )
  expect(dom.container.querySelector('form[aria-label="Edit"]')).not.toBeNull()
  await click('Cancel')
  expect(dom.container.querySelector('form[aria-label="Edit"]')).toBeNull()
})

test('edits model restrictions, expiration, enablement and quota fields', async () => {
  keys[0].expiresAt = '2030-01-01T00:00:00.000Z'
  await render()
  await click('Edit')
  expect(
    dom.container.querySelector<HTMLInputElement>(
      '[aria-label="Expiration date"]',
    )?.value,
  ).toHaveLength(10)
  await type('Allowed models', 'custom/model\ncustom/model')
  await type('Expiration date', '2031-01-02')
  await type('Expiration time (local)', '12:30')
  const checkbox = dom.container.querySelector<HTMLInputElement>(
    'input[type="checkbox"]:not([role="switch"])',
  )
  if (!checkbox) throw new Error('Missing enabled checkbox')
  const select = dom.container.querySelector<HTMLSelectElement>(
    '[aria-label="Spending limit"]',
  )
  if (!select) throw new Error('Missing quota period')
  await act(async () => {
    checkbox.click()
    select.value = 'day'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await type('Amount', '0.125')
  await click('Save key')
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    id: 'stable',
    enabled: false,
    allowedModels: ['custom/model'],
    quota: { period: 'day', amount: 0.125 },
  })
  expect(save.mock.calls[0]?.[0].expiresAt).toBe(
    new Date('2031-01-02T12:30').toISOString(),
  )
})
test('switches expiration calendar language with the app on a Chinese system', async () => {
  Object.defineProperty(dom.win.navigator, 'language', {
    configurable: true,
    value: 'zh-CN',
  })
  keys[0].expiresAt = new Date('2030-01-20T12:30').toISOString()
  await render('zh')
  await click('编辑')
  await clickLabel('选择过期日期')
  const calendar = () => dom.container.querySelector('[role="dialog"]')
  expect(calendar()?.textContent).toContain('2030年1月')
  await render('en')
  expect(calendar()?.textContent).toContain('January 2030')
  expect(calendar()?.textContent).toContain('Sun')
  expect(calendar()?.textContent).not.toContain('周')
  await clickLabel('Previous month')
  expect(calendar()?.textContent).toContain('December 2029')
  await clickLabel('Next month')
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    )
  })
  expect(document.activeElement?.getAttribute('aria-label')).toBe(
    'January 2, 2030',
  )
  await clickLabel('January 2, 2030')
  expect(calendar()).toBeNull()
  await click('Save key')
  expect(save.mock.calls[0]?.[0].expiresAt).toBe(
    new Date('2030-01-02T12:30').toISOString(),
  )
})
test('preserves an untouched expiration and rejects invalid dates before saving', async () => {
  const expiresAt = new Date('2030-01-20T12:30:42').toISOString()
  keys[0].expiresAt = expiresAt
  await render()
  await click('Edit')
  await click('Save key')
  expect(save.mock.calls[0]?.[0].expiresAt).toBe(expiresAt)
  await click('Edit')
  await type('Expiration date', '2030-02-30')
  await click('Save key')
  expect(save).toHaveBeenCalledTimes(1)
  expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
    'Enter a valid date and time',
  )
  await click('Clear expiry')
  await click('Save key')
  expect(save.mock.calls[1]?.[0].expiresAt).toBeUndefined()
})
test('handles copy failure, cancelled deletion and deletion failure', async () => {
  Object.defineProperty(dom.win.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: () => Promise.reject(new Error('unavailable')) },
  })
  await render()
  await click('Copy')
  expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not save',
  )
  Object.defineProperty(dom.win, 'confirm', {
    configurable: true,
    value: () => false,
  })
  await click('Delete')
  expect(remove).not.toHaveBeenCalled()
  Object.defineProperty(dom.win, 'confirm', {
    configurable: true,
    value: () => true,
  })
  remove.mockRejectedValueOnce(new Error('refresh failed'))
  await click('Delete')
  expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
    'refresh failed',
  )
})
test('reports a key loading failure without displaying a secret', async () => {
  window.electronAPI.getManagedApiKeyPage = () =>
    Promise.reject(new Error('disk error'))
  window.electronAPI.getApiKeyQuotaUsage = () =>
    Promise.reject(new Error('offline'))
  await render()
  expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not load API keys',
  )
  expect(dom.container.textContent).toContain('Start the service')
  expect(dom.container.textContent).not.toContain('sk-original-secret')
})

test('defaults to shared history and saves only the usage isolation switch', async () => {
  await render()
  const toggle =
    dom.container.querySelector<HTMLInputElement>('[role="switch"]')!
  expect(toggle.checked).toBe(false)
  expect(toggle.disabled).toBe(false)
  await act(async () => toggle.click())
  expect(saveAuth).toHaveBeenCalledWith({ isolateApiKeyUsage: true })
  expect(toggle.checked).toBe(true)
  expect(auth.apiKeys).toEqual(['sk-original-secret'])
  expect(auth.adminApiKey).toBe('fixture-admin')
  await act(async () => toggle.click())
  expect(saveAuth).toHaveBeenLastCalledWith({ isolateApiKeyUsage: false })
  expect(toggle.checked).toBe(false)
  expect(save).not.toHaveBeenCalled()
})

test('locks usage isolation on in cluster mode without saving settings', async () => {
  window.electronAPI.getManagedApiKeyPage = async (query) => ({
    ...(await mockPage(query)),
    isolateApiKeyUsage: true,
    usageIsolationLocked: true,
  })
  await render('en')
  const toggle =
    dom.container.querySelector<HTMLInputElement>('[role="switch"]')!
  expect(toggle.checked).toBe(true)
  expect(toggle.disabled).toBe(true)
  expect(dom.container.textContent).toContain('Required in cluster mode')
  await act(async () => toggle.click())
  expect(saveAuth).not.toHaveBeenCalled()
  await render('zh')
  expect(dom.container.textContent).toContain('集群模式下必须启用')
  expect(toggle.checked).toBe(true)
  expect(toggle.disabled).toBe(true)
})

test('loads persisted isolation and preserves it on a save failure', async () => {
  auth.isolateApiKeyUsage = true
  saveAuth.mockRejectedValueOnce(new Error('refresh failed'))
  await render()
  const toggle =
    dom.container.querySelector<HTMLInputElement>('[role="switch"]')!
  expect(toggle.checked).toBe(true)
  await act(async () => toggle.click())
  expect(toggle.checked).toBe(true)
  expect(toggle.disabled).toBe(false)
  expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
    'refresh failed',
  )
})

test('does not refetch API keys when switching language', async () => {
  const getManagedApiKeys = mock(mockPage)
  window.electronAPI.getManagedApiKeyPage = getManagedApiKeys
  await render('en')
  expect(getManagedApiKeys).toHaveBeenCalledTimes(1)
  await render('zh')
  expect(getManagedApiKeys).toHaveBeenCalledTimes(1)
})

test('displays, edits, validates, and clears API key rate limits', async () => {
  keys[0].rateLimit = { rpm: 60, tpm: 100_000, maxConcurrency: 4 }
  window.electronAPI.getApiKeyQuotaUsage = () =>
    Promise.resolve([
      {
        id: 'stable',
        usedAmount: 0,
        remainingAmount: 1000,
        resetsAt: null,
        rateLimit: {
          requestsInWindow: 3,
          tokensInWindow: 2500,
          activeRequests: 1,
          remainingRequests: 57,
          remainingTokens: 97_500,
          remainingConcurrency: 3,
          requestsResetAt: null,
          tokensResetAt: null,
        },
      },
    ])

  await render('en')
  expect(dom.container.textContent).toContain('Rate limit:')
  expect(dom.container.textContent).toContain('RPM 3/60')
  expect(dom.container.textContent).toContain('TPM 2,500/100,000')
  expect(dom.container.textContent).toContain('Concurrency 1/4')

  await click('Edit')
  await type('RPM (requests/min)', '0')
  await click('Save key')
  expect(save).not.toHaveBeenCalled()
  expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
    'positive integers',
  )

  await type('RPM (requests/min)', '30')
  await type('TPM (tokens/min)', '50000')
  await type('Max concurrency', '2')
  await click('Save key')
  expect(save).toHaveBeenCalledTimes(1)
  expect(save.mock.calls[0]?.[0].rateLimit).toEqual({
    rpm: 30,
    tpm: 50_000,
    maxConcurrency: 2,
  })

  await click('Edit')
  await type('RPM (requests/min)', '')
  await type('TPM (tokens/min)', '')
  await type('Max concurrency', '')
  await click('Save key')
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[1]?.[0].rateLimit).toBeUndefined()
})

test('supports CNY, EUR, JPY and custom currency spending limits and symbols', async () => {
  auth.exchangeRates = { GBP: 0.79 }
  keys = [
    {
      id: 'cny-key',
      key: 'sk-cny-secret',
      name: 'CNY Team',
      quota: { period: 'month', amount: 100, currency: 'CNY' },
    },
    {
      id: 'eur-key',
      key: 'sk-eur-secret',
      name: 'EUR Team',
      quota: { period: 'month', amount: 50, currency: 'EUR' },
    },
    {
      id: 'jpy-key',
      key: 'sk-jpy-secret',
      name: 'JPY Team',
      quota: { period: 'month', amount: 5000, currency: 'JPY' },
    },
  ]
  window.electronAPI.getApiKeyQuotaUsage = () =>
    Promise.resolve([
      {
        id: 'cny-key',
        currency: 'CNY',
        usedAmount: 25,
        remainingAmount: 75,
        resetsAt: null,
      },
      {
        id: 'eur-key',
        currency: 'EUR',
        usedAmount: 10,
        remainingAmount: 40,
        resetsAt: null,
      },
      {
        id: 'jpy-key',
        currency: 'JPY',
        usedAmount: 1000,
        remainingAmount: 4000,
        resetsAt: null,
      },
    ])

  await render('en')
  expect(dom.container.textContent).toContain('¥25.000000 / ¥100.000000')
  expect(dom.container.textContent).toContain('€10.000000 / €50.000000')
  expect(dom.container.textContent).toContain('JP¥1000.000000 / JP¥5000.000000')

  await click('Edit')
  const currencySelect = dom.container.querySelector<HTMLSelectElement>(
    '[aria-label="Currency"]',
  )!
  expect(currencySelect.value).toBe('CNY')
  expect([...currencySelect.options].map((option) => option.value)).toEqual([
    'USD',
    'CNY',
    'EUR',
    'JPY',
    'GBP',
  ])
  await act(async () => {
    currencySelect.value = 'GBP'
    currencySelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await type('Amount', '200')
  await click('Save key')
  expect(save).toHaveBeenCalledTimes(1)
  expect(save.mock.calls[0]?.[0].quota).toEqual({
    period: 'month',
    amount: 200,
    currency: 'GBP',
  })

  await click('Edit')
  const nextCurrencySelect = dom.container.querySelector<HTMLSelectElement>(
    '[aria-label="Currency"]',
  )!
  await act(async () => {
    nextCurrencySelect.value = 'USD'
    nextCurrencySelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  // Stale CNY usage response still present when switching limit back to USD:
  // limit renders in USD ($200.000000) while usage keeps its own reported currency (¥25.000000).
  await click('Save key')
  expect(save.mock.calls[1]?.[0].quota).toEqual({
    period: 'month',
    amount: 200,
  })
  expect(dom.container.textContent).toContain('¥25.000000 / $200.000000')
})

test('edits built-ins, adds/removes custom currencies, validates, and resets in ExchangeRatesModal', async () => {
  auth.exchangeRates = { CNY: 7.1, HKD: 7.8 }
  keys = [
    {
      id: 'hkd-key',
      key: 'sk-hkd-secret',
      name: 'HKD Team',
      quota: { period: 'month', amount: 100, currency: 'HKD' },
    },
  ]
  await render('en')
  expect(dom.container.querySelector('[role="dialog"]')).toBeNull()

  await click('Exchange rates')
  const dialog = () => dom.container.querySelector('[role="dialog"]')
  expect(dialog()).not.toBeNull()
  expect(
    dialog()?.querySelector<HTMLInputElement>('[aria-label="CNY / USD"]')
      ?.value,
  ).toBe('7.1')
  expect(
    dialog()?.querySelector<HTMLInputElement>('[aria-label="EUR / USD"]')
      ?.placeholder,
  ).toBe('0.92')
  expect(
    dialog()?.querySelector<HTMLInputElement>('[aria-label="JPY / USD"]')
      ?.placeholder,
  ).toBe('150')
  // HKD is in use by an API key, so its Delete button is disabled.
  expect(
    dialog()?.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete HKD"]',
    )?.disabled,
  ).toBe(true)

  // Validate custom currency code & duplicates & bounds.
  await type('Currency code', 'USD')
  await type('Exchange rate', '1')
  await click('Add')
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
    '3-letter ISO',
  )

  await type('Currency code', 'EUR')
  await type('Exchange rate', '0.9')
  await click('Add')
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
    'already in the list',
  )

  await type('Currency code', 'GBP')
  await type('Exchange rate', '0')
  await click('Add')
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
    '0.01 and 100000',
  )

  // Add valid custom currency GBP via Enter key and edit an existing custom row.
  await type('Currency code', 'GBP')
  await type('Exchange rate', '0.79')
  const rateField = dialog()?.querySelector<HTMLInputElement>(
    '[aria-label="Exchange rate"]',
  )
  expect(rateField).not.toBeNull()
  await act(async () => {
    rateField?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
  })
  expect(
    dialog()?.querySelector<HTMLInputElement>('[aria-label="GBP / USD"]')
      ?.value,
  ).toBe('0.79')
  await type('HKD / USD', '7.82')

  await type('CNY / USD', '0')
  await click('Save')
  expect(saveAuth).not.toHaveBeenCalled()
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
    '0.01 and 100000',
  )

  saveAuth.mockRejectedValueOnce(new Error('reload failed'))
  await type('CNY / USD', '7.3')
  await click('Save')
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
    'reload failed',
  )
  expect(dialog()).not.toBeNull()
  // Draft stays editable (GBP is preserved) after a save failure.
  expect(
    dialog()?.querySelector<HTMLInputElement>('[aria-label="GBP / USD"]')
      ?.value,
  ).toBe('0.79')

  await type('CNY / USD', '7.25')
  await type('EUR / USD', '0.9')
  // Typing a pending custom currency without clicking Add includes it on Save.
  await type('Currency code', 'SGD')
  await type('Exchange rate', '1.34')
  await click('Save')
  expect(saveAuth).toHaveBeenCalledWith({
    exchangeRates: { CNY: 7.25, EUR: 0.9, GBP: 0.79, HKD: 7.82, SGD: 1.34 },
  })
  expect(dialog()).toBeNull()

  // Reopen, remove unused GBP & SGD and reset CNY/EUR defaults.
  await click('Exchange rates')
  await clickLabel('Delete GBP')
  await clickLabel('Delete SGD')
  await clickLabel('Reset CNY')
  await clickLabel('Reset EUR')
  await click('Save')
  expect(saveAuth).toHaveBeenLastCalledWith({
    exchangeRates: { HKD: 7.82 },
  })
  expect(dialog()).toBeNull()

  // Reopen and close via Escape.
  await click('Exchange rates')
  expect(dialog()).not.toBeNull()
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    )
  })
  expect(dialog()).toBeNull()
})

test('paginates by name, polls only visible IDs, and loads a secret only for editing', async () => {
  keys = Array.from({ length: 21 }, (_, index) => ({
    id: String(index + 1).padStart(2, '0'),
    name: 'Team ' + String(index + 1).padStart(2, '0'),
    key: 'sk-fixture-' + String(index + 1),
  }))
  const load = mock(mockPage)
  const quota = mock((_ids?: string[]) => Promise.resolve([]))
  const loadItem = mock((id: string) =>
    Promise.resolve(keys.find((key) => key.id === id)!),
  )
  window.electronAPI.getManagedApiKeyPage = load
  window.electronAPI.getApiKeyQuotaUsage = quota
  window.electronAPI.getManagedApiKey = loadItem
  remove.mockImplementation(async (id) => {
    keys = keys.filter((key) => key.id !== id)
    return []
  })
  await render('en')
  expect(load).toHaveBeenLastCalledWith({ page: 1, pageSize: 20, name: '' })
  expect(dom.container.textContent).toContain('Page 1 of 2 · 21 keys')
  expect(dom.container.textContent).not.toContain('Team 21')
  expect(quota).toHaveBeenLastCalledWith(keys.slice(0, 20).map((key) => key.id))
  expect(loadItem).not.toHaveBeenCalled()
  await click('Next')
  expect(dom.container.textContent).toContain('Team 21')
  expect(quota).toHaveBeenLastCalledWith(['21'])
  await click('Edit')
  expect(loadItem).toHaveBeenLastCalledWith('21')
  expect(
    dom.container.querySelector<HTMLInputElement>('[aria-label="Key"]')?.value,
  ).toBe('sk-fixture-21')
  await click('Cancel')
  await click('Delete')
  expect(dom.container.textContent).toContain('Page 1 of 1 · 20 keys')
  await type('Search by name', 'tEaM 02')
  await click('Search')
  expect(load).toHaveBeenLastCalledWith({
    page: 1,
    pageSize: 20,
    name: 'tEaM 02',
  })
  expect(dom.container.textContent).toContain('Team 02')
  expect(dom.container.textContent).not.toContain('Team 03')
  await type('Search by name', 'sk-fixture')
  await click('Search')
  expect(dom.container.textContent).toContain('No matching API keys.')
  const pageSize = dom.container.querySelector<HTMLSelectElement>(
    '[aria-label="Per page"]',
  )!
  await act(async () => {
    pageSize.value = '50'
    pageSize.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(load).toHaveBeenLastCalledWith({
    page: 1,
    pageSize: 50,
    name: 'sk-fixture',
  })
})

test('ignores late page data after a replacement search', async () => {
  const stale = Promise.withResolvers<Awaited<ReturnType<typeof mockPage>>>()
  const staleValue = await mockPage({ page: 1, pageSize: 20, name: '' })
  window.electronAPI.getManagedApiKeyPage = (query) =>
    query.name === '' ? stale.promise : mockPage(query)
  await render('en')
  expect(dom.container.textContent).toContain('Loading API keys')
  await type('Search by name', 'missing')
  await click('Search')
  expect(dom.container.textContent).toContain('No matching API keys.')
  await act(async () => stale.resolve(staleValue))
  expect(dom.container.textContent).toContain('No matching API keys.')
  expect(dom.container.textContent).not.toContain('Alice')
})

test('retries the unchanged search after a page load error', async () => {
  const load = mock(mockPage)
  load.mockRejectedValueOnce(new Error('offline'))
  window.electronAPI.getManagedApiKeyPage = load
  await render('en')
  expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not load API keys',
  )
  await click('Search')
  expect(load).toHaveBeenCalledTimes(2)
  expect(load).toHaveBeenLastCalledWith({ page: 1, pageSize: 20, name: '' })
  expect(dom.container.querySelector('[role="alert"]')).toBeNull()
  expect(dom.container.textContent).toContain('Alice')
})
