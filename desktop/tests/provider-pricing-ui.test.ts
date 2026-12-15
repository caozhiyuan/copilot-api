import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { CustomModelDetails } from '@copilot-api/core/types/provider-management'
import type { Window } from 'happy-dom'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'
import ProviderManagementPanel from '../src/components/ProviderManagementPanel'
import { LanguageProvider } from '../src/contexts/LanguageContext'
import type {
  ModelsDevPricingTemplatesResponse,
  ProviderManagementConfig,
  ProviderManagementUpdate,
  ProviderModelOptions,
  ProviderPricingSnapshot,
} from '../shared/types/ipc'
import { createTestDom } from './helpers/dom'

const configFixture: ProviderManagementConfig = {
  configPath: 'config.json',
  revision: 'rev-pricing-1',
  providers: [
    { name: 'github-copilot', type: 'github-copilot', enabled: true },
    { name: 'openrouter', type: 'anthropic', enabled: true },
    { name: 'xai', type: 'openai-responses', enabled: true },
    { name: 'codex', type: 'openai-responses', enabled: true },
    { name: 'dashscope', type: 'openai-compatible', enabled: true },
    { name: 'relay', type: 'openai-compatible', enabled: true },
  ],
}

const pricingFixture: ProviderPricingSnapshot = {
  catalogLoaded: true,
  providers: {
    'github-copilot': {
      name: 'github-copilot',
      editable: false,
      defaultCurrency: 'USD',
      catalogSource: null,
      models: [],
    },
    openrouter: {
      name: 'openrouter',
      editable: false,
      defaultCurrency: 'USD',
      catalogSource: null,
      models: [],
    },
    xai: {
      name: 'xai',
      editable: false,
      defaultCurrency: 'USD',
      catalogSource: null,
      models: [],
    },
    codex: {
      name: 'codex',
      editable: true,
      configuredCurrency: 'USD',
      defaultCurrency: 'USD',
      catalogSource: { kind: 'builtin', providerId: 'codex' },
      models: [
        {
          modelId: 'gpt-6-sol',
          defaultPricing: {
            input: 2,
            output: 10,
            cachedInput: 0.2,
            cacheCreationInput: 2.5,
          },
          defaultSource: 'builtin',
          defaultCurrency: 'USD',
          effectiveSource: 'builtin',
          effectiveCurrency: 'USD',
          effectivePricing: {
            input: 2,
            output: 10,
            cachedInput: 0.2,
            cacheCreationInput: 2.5,
          },
        },
        {
          modelId: 'gpt-image-2',
          defaultSource: 'builtin_image',
          defaultCurrency: 'USD',
          builtinImagePricing: { textInput: 5, imageInput: 8, imageOutput: 30 },
          effectiveSource: 'builtin_image',
          effectiveCurrency: 'USD',
        },
      ],
    },
    dashscope: {
      name: 'dashscope',
      editable: true,
      configuredCurrency: 'CNY',
      defaultCurrency: 'CNY',
      catalogSource: { kind: 'models.dev', providerId: 'alibaba-cn' },
      models: [
        {
          modelId: 'qwen3.8-max',
          defaultPricing: { input: 2, output: 6, cachedInput: 0.5 },
          defaultSource: 'models.dev',
          defaultCurrency: 'USD',
          effectiveSource: 'models.dev',
          effectiveCurrency: 'USD',
          effectivePricing: { input: 2, output: 6, cachedInput: 0.5 },
        },
      ],
    },
    relay: {
      name: 'relay',
      editable: true,
      defaultCurrency: null,
      catalogSource: null,
      models: [
        {
          modelId: 'gpt-5.4',
          effectiveSource: 'none',
          effectiveCurrency: null,
        },
      ],
    },
  },
}

const templatesFixture: ModelsDevPricingTemplatesResponse = {
  catalogLoaded: true,
  providers: [{ id: 'openai', name: 'OpenAI', modelCount: 2 }],
  selectedProvider: {
    id: 'openai',
    name: 'OpenAI',
    models: [
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        pricing: { input: 2, output: 8, cachedInput: 0.2 },
      },
      {
        id: 'gpt-5.4-mini',
        name: 'GPT-5.4 Mini',
        pricing: { input: 0.4, output: 1.6 },
      },
    ],
  },
}

let win: Window
let root: Root
let container: HTMLDivElement
let cleanupDom: () => Promise<void>
let saveConfig: ReturnType<
  typeof mock<
    (input: ProviderManagementUpdate) => Promise<ProviderManagementConfig>
  >
>
let getTemplates: ReturnType<
  typeof mock<
    (providerId?: string) => Promise<ModelsDevPricingTemplatesResponse>
  >
>

function createMockElectronApi(overrides: Record<string, unknown> = {}) {
  return {
    getProviderManagementConfig: mock(() =>
      Promise.resolve(structuredClone(configFixture)),
    ),
    saveProviderManagementConfig: saveConfig,
    deleteProviderManagementConfig: mock(() =>
      Promise.resolve(structuredClone(configFixture)),
    ),
    getProviderModelOptions: mock((): Promise<ProviderModelOptions> =>
      Promise.resolve({
        'github-copilot': ['gpt-5'],
        openrouter: ['anthropic/claude'],
        xai: ['grok-4'],
        codex: ['gpt-6-sol', 'gpt-image-2'],
        dashscope: ['qwen3.8-max'],
        relay: ['gpt-5.4'],
      }),
    ),
    getProviderPricing: mock(() =>
      Promise.resolve(structuredClone(pricingFixture)),
    ),
    getModelsDevPricingTemplates: getTemplates,
    fetchModels: mock(() => Promise.resolve({ data: [] })),
    ...overrides,
  }
}

beforeEach(async () => {
  ;({ win, root, container, cleanup: cleanupDom } = await createTestDom())
  saveConfig = mock(() => Promise.resolve(structuredClone(configFixture)))
  getTemplates = mock((providerId?: string) =>
    Promise.resolve(
      providerId ?
        structuredClone(templatesFixture)
      : {
          catalogLoaded: true,
          providers: structuredClone(templatesFixture.providers),
        },
    ),
  )

  Object.defineProperty(win, 'electronAPI', {
    configurable: true,
    value: createMockElectronApi(),
  })
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  await cleanupDom()
})

async function renderPanel() {
  await act(async () => {
    root.render(
      createElement(LanguageProvider, {
        children: createElement(ProviderManagementPanel, {
          serverRunning: false,
        }),
      }),
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

async function selectProvider(name: string) {
  const btn = container.querySelector<HTMLButtonElement>(
    `nav button[aria-label="${name}"]`,
  )
  if (!btn) throw new Error(`Missing provider button: ${name}`)
  await act(async () => {
    btn.click()
  })
}

function getTabButton(label: string): HTMLButtonElement | undefined {
  return [
    ...container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  ].find((node) => node.textContent?.includes(label))
}

async function changeInput(
  node: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
) {
  await act(async () => {
    const isSelect = node.tagName === 'SELECT'
    const prototype =
      isSelect ? win.HTMLSelectElement.prototype
      : node.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype
      : win.HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(node, value)
    node.dispatchEvent(
      new Event(isSelect ? 'change' : 'input', {
        bubbles: true,
      }),
    )
    node.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

function dialogButton(match: string): HTMLButtonElement {
  const btn = [
    ...container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find((node) => node.textContent?.includes(match))
  if (!btn) throw new Error(`Missing dialog button: ${match}`)
  return btn
}

describe('provider pricing management UI', () => {
  test('hides pricing sub-tab for github-copilot, openrouter, and xai and shows it for managed providers', async () => {
    await renderPanel()

    for (const unmanaged of ['github-copilot', 'openrouter', 'xai']) {
      await selectProvider(unmanaged)
      expect(getTabButton('Pricing')).toBeUndefined()
    }

    await selectProvider('codex')
    const pricingTab = getTabButton('Pricing')
    expect(pricingTab).toBeDefined()

    await act(async () => {
      pricingTab!.click()
    })
    expect(container.textContent).toContain('Built-in Codex rate card')
    expect(container.textContent).toContain('gpt-6-sol')
    expect(container.textContent).toContain('gpt-image-2')
    expect(container.textContent).toContain('Built-in modality rates')
    expect(
      container.querySelector('button[aria-label="gpt-image-2: Edit"]'),
    ).toBeNull()

    // Switching from pricing tab back to an unmanaged provider returns cleanly to models view.
    await selectProvider('openrouter')
    expect(getTabButton('Pricing')).toBeUndefined()
    expect(container.textContent).toContain('Models shown in Coding Agent')
  })

  test('edits basic rates, explicit cache, context tiers, peak/off-peak windows, resets, and saves update payload', async () => {
    await renderPanel()
    await selectProvider('dashscope')
    await act(async () => {
      getTabButton('Pricing')!.click()
    })

    // Filter and search controls.
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="dashscope: Search model pricing…"]',
    )!
    await changeInput(searchInput, 'nomatch')
    expect(container.textContent).toContain('No matching models.')
    await changeInput(searchInput, '')

    const customFilterBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((node) => node.textContent === 'Custom')!
    await act(async () => {
      customFilterBtn.click()
    })
    expect(container.textContent).toContain('No matching models.')

    const allFilterBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((node) => node.textContent === 'All')!
    await act(async () => {
      allFilterBtn.click()
    })

    // Change currency to USD.
    const currencySelect = container.querySelector<HTMLSelectElement>(
      'select[aria-describedby]',
    )!
    await changeInput(currencySelect, 'USD')

    const editBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="qwen3.8-max: Edit"]',
    )
    expect(editBtn).not.toBeNull()
    await act(async () => {
      editBtn!.click()
    })

    // Test Fill default button and explicit cache read field.
    await act(async () => {
      dialogButton('Fill default').click()
    })
    await act(async () => {
      dialogButton('Explicit cache read').click()
    })
    await changeInput(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[aria-label="Explicit cache read (optional)"]',
      )!,
      '0.15',
    )

    const inputField = container.querySelector<HTMLInputElement>(
      '[role="dialog"] input[aria-label="Input"]',
    )!
    const outputField = container.querySelector<HTMLInputElement>(
      '[role="dialog"] input[aria-label="Output"]',
    )!
    await changeInput(inputField, '-1')
    await act(async () => {
      dialogButton('Apply').click()
    })
    expect(container.textContent).toContain('non-negative numbers')

    await changeInput(inputField, '3.5')
    await changeInput(outputField, '11')

    // Expand context tiers, add two tiers, then remove the second one.
    await act(async () => {
      dialogButton('Context tiers').click()
    })
    await act(async () => {
      dialogButton('Add tier').click()
    })
    await act(async () => {
      dialogButton('Add tier').click()
    })
    const removeButtons = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"] button',
      ),
    ].filter((node) => node.textContent === 'Remove')
    await act(async () => {
      removeButtons[1].click()
    })
    await changeInput(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[aria-label="Max input tokens #1"]',
      )!,
      '200000',
    )
    await changeInput(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[aria-label="Tier #1 Input"]',
      )!,
      '3.5',
    )
    await changeInput(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[aria-label="Tier #1 Output"]',
      )!,
      '11',
    )

    // Expand peak/off-peak, add window, toggle weekday, set time + off-peak input rate.
    await act(async () => {
      dialogButton('Peak & off-peak').click()
    })
    await act(async () => {
      dialogButton('Add window').click()
    })
    await changeInput(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[aria-label="Start (UTC) #1"]',
      )!,
      '01:00',
    )
    await changeInput(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[aria-label="End (UTC) #1"]',
      )!,
      '09:00',
    )
    await act(async () => {
      dialogButton('Mon').click()
    })
    await act(async () => {
      dialogButton('Fri').click()
    })
    await changeInput(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[aria-label="Off-peak rates Input"]',
      )!,
      '1.75',
    )

    await act(async () => {
      dialogButton('Apply').click()
    })

    expect(container.textContent).toContain('1 tiers')
    expect(container.textContent).toContain('Peak/off-peak')

    // Add a brand-new model price via "+ Add model price", then clear it.
    const addModelBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent?.includes('Add model price'))!
    await act(async () => {
      addModelBtn.click()
    })
    await changeInput(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[placeholder*="gpt-5.4"]',
      )!,
      'qwen-temp',
    )
    await changeInput(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[aria-label="Input"]',
      )!,
      '1',
    )
    await changeInput(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[aria-label="Output"]',
      )!,
      '2',
    )
    await act(async () => {
      dialogButton('Apply').click()
    })
    const clearTempBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="qwen-temp: Clear"]',
    )!
    await act(async () => {
      clearTempBtn.click()
    })

    // Save at panel level.
    const saveBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent?.includes('Save'))!
    await act(async () => {
      saveBtn.click()
    })

    expect(saveConfig).toHaveBeenCalledTimes(1)
    expect(saveConfig.mock.calls[0]?.[0]).toEqual({
      revision: 'rev-pricing-1',
      providers: {
        dashscope: {
          pricingCurrency: 'USD',
          modelPricing: {
            'qwen3.8-max': {
              input: 3.5,
              output: 11,
              cachedInput: 0.5,
              explicitCachedInput: 0.15,
              tiers: [{ maxInputTokens: 200_000, input: 3.5, output: 11 }],
              peakWindows: [
                { startMinuteUtc: 60, endMinuteUtc: 540, weekdays: [1, 5] },
              ],
              offPeak: { input: 1.75 },
            },
          },
        },
      },
    })
  })

  test('imports scaled models.dev templates for a manual custom provider and auto-sets USD', async () => {
    await renderPanel()
    await selectProvider('relay')
    await act(async () => {
      getTabButton('Pricing')!.click()
    })

    const importBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent === 'Import from models.dev')!
    await act(async () => {
      importBtn.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })

    const providerSelect = container.querySelector<HTMLSelectElement>(
      '[role="dialog"] select[aria-label="models.dev provider"]',
    )!
    await changeInput(providerSelect, 'openai')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })

    // Use preset multiplier button, search, select visible, clear, then match provider models.
    await act(async () => {
      dialogButton('0.5x').click()
    })
    const templateSearch = container.querySelector<HTMLInputElement>(
      '[role="dialog"] input[aria-label="Search template models…"]',
    )!
    await changeInput(templateSearch, 'mini')
    await act(async () => {
      dialogButton('Select visible').click()
    })
    await act(async () => {
      dialogButton('Clear').click()
    })
    await changeInput(templateSearch, '')

    // Toggle overwrite radio then back to fill-missing.
    const radios = [
      ...container.querySelectorAll<HTMLInputElement>(
        '[role="dialog"] input[type="radio"]',
      ),
    ]
    await act(async () => {
      radios[1].click()
    })
    await act(async () => {
      radios[0].click()
    })

    await act(async () => {
      dialogButton('Match provider models (1)').click()
    })

    await act(async () => {
      dialogButton('Import 1 model(s)').click()
    })

    const saveBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent?.includes('Save'))!
    await act(async () => {
      saveBtn.click()
    })

    expect(saveConfig).toHaveBeenCalledTimes(1)
    expect(saveConfig.mock.calls[0]?.[0]).toEqual({
      revision: 'rev-pricing-1',
      providers: {
        relay: {
          pricingCurrency: 'USD',
          modelPricing: {
            'gpt-5.4': { input: 1, output: 4, cachedInput: 0.1 },
          },
        },
      },
    })
  })

  test('converts USD defaults to CNY when editing DashScope, blocks unconvertible EUR prefill, and renders dynamic image rates', async () => {
    const customImageFixture = structuredClone(pricingFixture)
    customImageFixture.providers.codex.models[1].builtinImagePricing = {
      textInput: 6,
      imageInput: 9,
      imageOutput: 35,
    }
    customImageFixture.providers.dashscope.configuredCurrency = 'CNY'
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      value: createMockElectronApi({
        getProviderPricing: mock(() =>
          Promise.resolve(structuredClone(customImageFixture)),
        ),
      }),
    })

    await renderPanel()

    // Dynamic codex builtinImagePricing values are rendered (not hardcoded $5/$8/$30).
    await selectProvider('codex')
    await act(async () => {
      getTabButton('Pricing')!.click()
    })
    expect(container.textContent).toContain('Text in $6')
    expect(container.textContent).toContain('Image in $9')
    expect(container.textContent).toContain('Image out $35')

    // DashScope in default CNY converts 2 USD -> 13.4 CNY on prefill.
    await selectProvider('dashscope')
    await act(async () => {
      getTabButton('Pricing')!.click()
    })
    const editBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="qwen3.8-max: Edit"]',
    )!
    await act(async () => {
      editBtn.click()
    })
    const inputField = container.querySelector<HTMLInputElement>(
      '[role="dialog"] input[aria-label="Input"]',
    )!
    expect(inputField.value).toBe('13.4')
    expect(container.textContent).toContain(
      'Converted to CNY using 6.7 CNY/USD.',
    )
    await act(async () => {
      dialogButton('Cancel').click()
    })

    // Unconvertible custom currency (CHF) leaves fields empty and disables Fill default.
    const chfFixture = structuredClone(pricingFixture)
    chfFixture.providers.dashscope.configuredCurrency = 'CHF'
    await act(async () => {
      root.unmount()
    })
    await cleanupDom()
    ;({ win, root, container, cleanup: cleanupDom } = await createTestDom())
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      value: {
        getProviderManagementConfig: mock(() =>
          Promise.resolve(structuredClone(configFixture)),
        ),
        saveProviderManagementConfig: saveConfig,
        deleteProviderManagementConfig: mock(() =>
          Promise.resolve(structuredClone(configFixture)),
        ),
        getProviderModelOptions: mock(() =>
          Promise.resolve({ dashscope: ['qwen3.8-max'] }),
        ),
        getProviderPricing: mock(() =>
          Promise.resolve(structuredClone(chfFixture)),
        ),
        getModelsDevPricingTemplates: getTemplates,
        fetchModels: mock(() => Promise.resolve({ data: [] })),
      },
    })
    await renderPanel()
    await selectProvider('dashscope')
    await act(async () => {
      getTabButton('Pricing')!.click()
    })
    const chfEditBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="qwen3.8-max: Edit"]',
    )!
    await act(async () => {
      chfEditBtn.click()
    })
    const chfInput = container.querySelector<HTMLInputElement>(
      '[role="dialog"] input[aria-label="Input"]',
    )!
    expect(chfInput.value).toBe('')
    expect(container.textContent).toContain(
      'No automatic conversion from USD to CHF; enter rates in CHF manually.',
    )
    expect(container.textContent).not.toContain('{{')
    expect(dialogButton('Fill default').disabled).toBe(true)
    await act(async () => {
      dialogButton('Cancel').click()
    })

    // Editing an existing custom override in CNY does not claim values were auto-converted until Fill default is clicked.
    const existingOverrideFixture = structuredClone(pricingFixture)
    existingOverrideFixture.providers.dashscope.configuredCurrency = 'CNY'
    existingOverrideFixture.providers.dashscope.models[0] = {
      ...existingOverrideFixture.providers.dashscope.models[0],
      configuredPricing: { input: 9, output: 18 },
      effectiveSource: 'config',
      effectiveCurrency: 'CNY',
      effectivePricing: { input: 9, output: 18 },
    }
    await act(async () => {
      root.unmount()
    })
    await cleanupDom()
    ;({ win, root, container, cleanup: cleanupDom } = await createTestDom())
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      value: createMockElectronApi({
        getProviderPricing: mock(() =>
          Promise.resolve(structuredClone(existingOverrideFixture)),
        ),
      }),
    })
    await renderPanel()
    await selectProvider('dashscope')
    await act(async () => {
      getTabButton('Pricing')!.click()
    })
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="qwen3.8-max: Edit"]',
        )!
        .click()
    })
    expect(container.textContent).not.toContain(
      'Converted to CNY using fixed rate',
    )
    await act(async () => {
      dialogButton('Fill default').click()
    })
    expect(container.textContent).toContain(
      'Converted to CNY using 6.7 CNY/USD.',
    )
  })

  test('blocks editing when pricing fails to load and recovers on Retry, and ignores stale template responses', async () => {
    let pricingCalls = 0
    const flakyPricing = mock(() => {
      pricingCalls += 1
      if (pricingCalls === 1) {
        return Promise.reject(new Error('load failed'))
      }
      return Promise.resolve(structuredClone(pricingFixture))
    })

    let resolveSlow!: (res: ModelsDevPricingTemplatesResponse) => void
    const slowPromise = new Promise<ModelsDevPricingTemplatesResponse>(
      (resolve) => {
        resolveSlow = resolve
      },
    )
    const racedTemplates = mock((providerId?: string) => {
      if (!providerId) {
        return Promise.resolve({
          catalogLoaded: true,
          providers: [
            { id: 'slow', name: 'Slow Provider', modelCount: 1 },
            { id: 'fast', name: 'Fast Provider', modelCount: 1 },
          ],
        })
      }
      if (providerId === 'slow') return slowPromise
      return Promise.resolve({
        catalogLoaded: true,
        providers: [],
        selectedProvider: {
          id: 'fast',
          name: 'Fast Provider',
          models: [
            { id: 'fast-model', name: 'Fast Model', pricing: { input: 1 } },
          ],
        },
      })
    })

    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      value: createMockElectronApi({
        getProviderPricing: flakyPricing,
        getModelsDevPricingTemplates: racedTemplates,
      }),
    })

    await renderPanel()
    await selectProvider('relay')
    await act(async () => {
      getTabButton('Pricing')!.click()
    })

    // Pricing failed to load -> error alert shown, editing buttons hidden, Retry works.
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load provider pricing.',
    )
    expect(container.textContent).not.toContain('Import from models.dev')
    const retryBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent === 'Retry')!
    await act(async () => {
      retryBtn.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(container.textContent).toContain('Import from models.dev')

    // Open import modal and trigger out-of-order provider selection (slow then fast).
    const importBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent === 'Import from models.dev')!
    await act(async () => {
      importBtn.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    const providerSelect = container.querySelector<HTMLSelectElement>(
      '[role="dialog"] select[aria-label="models.dev provider"]',
    )!
    await changeInput(providerSelect, 'slow')
    await changeInput(providerSelect, 'fast')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(container.textContent).toContain('fast-model')

    // Now resolve the older slow request and assert it does not overwrite fast-model.
    await act(async () => {
      resolveSlow({
        catalogLoaded: true,
        providers: [],
        selectedProvider: {
          id: 'slow',
          name: 'Slow Provider',
          models: [
            { id: 'stale-slow-model', name: 'Slow', pricing: { input: 99 } },
          ],
        },
      })
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(container.textContent).toContain('fast-model')
    expect(container.textContent).not.toContain('stale-slow-model')
  })

  test('uses configured exchangeRates in pricing hints, default prefill conversion, and import presets', async () => {
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      value: createMockElectronApi({
        getProviderPricing: mock(() =>
          Promise.resolve({
            ...structuredClone(pricingFixture),
            exchangeRates: { CNY: 7.2, EUR: 0.92, JPY: 150, GBP: 0.8 },
          }),
        ),
      }),
    })

    await renderPanel()
    await selectProvider('dashscope')
    await act(async () => {
      getTabButton('Pricing')!.click()
    })

    expect(container.textContent).toContain('7.2 CNY/USD')
    expect(container.textContent).toContain('EUR')
    expect(container.textContent).toContain('JPY')
    expect(container.textContent).toContain('GBP')

    const editBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent === 'Edit')!
    await act(async () => {
      editBtn.click()
    })
    expect(container.textContent).toContain('7.2 CNY/USD')
    expect(
      container.querySelector<HTMLInputElement>(
        '[role="dialog"] input[aria-label="Input"]',
      )?.value,
    ).toBe('14.4')

    const cancelBtn = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"] button',
      ),
    ].find((btn) => btn.textContent === 'Cancel')!
    await act(async () => {
      cancelBtn.click()
    })

    const importBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent === 'Import from models.dev')!
    await act(async () => {
      importBtn.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(container.textContent).toContain('7.2x (USD→CNY)')
    expect(container.textContent).toContain('0.92x (USD→EUR)')
    expect(container.textContent).toContain('150x (USD→JPY)')
    expect(container.textContent).toContain('0.8x (USD→GBP)')
  })
})

const click = async (control: HTMLElement) => {
  await act(async () => {
    control.click()
  })
}
const button = (label: string) => {
  const found = [
    ...container.querySelectorAll<HTMLButtonElement>('button'),
  ].find((node) => node.textContent?.trim() === label)
  if (!found) throw new Error(`Missing button: ${label}`)
  return found
}
const field = (label: string, type = 'input') => {
  const dialog = container.querySelector('[role="dialog"]')!
  const labeled = [...dialog.querySelectorAll('label')].find(
    (node) => node.textContent?.trim() === label,
  )
  const found =
    dialog.querySelector<HTMLInputElement>(`${type}[aria-label="${label}"]`)
    ?? labeled?.querySelector<HTMLInputElement>(type)
  if (!found) throw new Error(`Missing dialog field: ${label}`)
  return found
}

test('adds a custom DashScope model and peak/off-peak prices in one save without selecting the model', async () => {
  const config = structuredClone(configFixture)
  const provider = config.providers.find(({ name }) => name === 'dashscope')!
  provider.supportsCustomModels = true
  provider.agentsModels = ['qwen3.8-max']
  Object.defineProperty(win, 'electronAPI', {
    configurable: true,
    value: createMockElectronApi({
      getProviderManagementConfig: mock(() => Promise.resolve(config)),
    }),
  })

  const id = 'deepseek-v4.1-flash-1214'

  await renderPanel()
  await selectProvider('dashscope')
  await click(button('Add custom model'))
  await changeInput(field('Model ID'), id)
  await changeInput(field('Context window'), '1000000')
  for (const label of ['text', 'image', 'max']) {
    const option = field(label, 'input[type="checkbox"]')
    if (!option.checked) await click(option)
  }
  await click(dialogButton('Advanced'))
  await changeInput(field('Temperature'), '0.25')
  const extraBody = container.querySelector<HTMLTextAreaElement>(
    '[role="dialog"] textarea[aria-label="Extra body (JSON)"]',
  )!
  await changeInput(extraBody, '[]')
  await click(dialogButton('Add to draft'))
  expect(
    container.querySelector('[role="dialog"] [role="alert"]'),
  ).not.toBeNull()
  expect(saveConfig).not.toHaveBeenCalled()
  await changeInput(extraBody, '{"preserve_thinking":true}')
  await click(dialogButton('Pricing'))
  for (const [label, value] of [
    ['Input', '0.3'],
    ['Output', '1.2'],
    ['Cache read', '0.006'],
  ] as const) {
    await changeInput(field(label), value)
  }
  await click(dialogButton('Peak & off-peak'))
  await click(dialogButton('Add window'))
  for (const [label, value] of [
    ['Start (UTC) #1', '00:00'],
    ['End (UTC) #1', '14:00'],
    ['Off-peak rates Input', '0.15'],
    ['Off-peak rates Output', '0.6'],
    ['Off-peak rates Cache read', '0.003'],
  ] as const) {
    await changeInput(field(label), value)
  }
  await click(dialogButton('Add to draft'))
  expect(saveConfig).not.toHaveBeenCalled()
  expect(
    container.querySelector<HTMLInputElement>(
      `input[aria-label="dashscope: ${id}"]`,
    )?.checked,
  ).toBe(false)
  await click(button('Save'))
  expect(saveConfig).toHaveBeenCalledTimes(1)
  expect(saveConfig).toHaveBeenCalledWith({
    revision: config.revision,
    providers: {
      dashscope: {
        customModels: {
          [id]: {
            temperature: 0.25,
            extraBody: { preserve_thinking: true },
            contextWindow: 1_000_000,
            inputModalities: ['text', 'image'],
            reasoningEfforts: ['max'],
          },
        },
        modelPricing: {
          [id]: {
            input: 0.3,
            output: 1.2,
            cachedInput: 0.006,
            peakWindows: [{ startMinuteUtc: 0, endMinuteUtc: 840 }],
            offPeak: { input: 0.15, output: 0.6, cachedInput: 0.003 },
          },
        },
      },
    },
  })
})

test('requires model metadata, discards canceled edits, and preserves hidden mode without prices', async () => {
  const config = structuredClone(configFixture)
  const provider = config.providers.find(({ name }) => name === 'openrouter')!
  provider.supportsCustomModels = true
  provider.agentsModels = []
  Object.defineProperty(win, 'electronAPI', {
    configurable: true,
    value: createMockElectronApi({
      getProviderManagementConfig: mock(() => Promise.resolve(config)),
    }),
  })
  await renderPanel()
  await selectProvider('openrouter')
  await click(button('Add custom model'))
  expect(getTabButton('Pricing')).toBeUndefined()
  await changeInput(field('Model ID'), 'openrouter/auto')
  await click(dialogButton('Add to draft'))
  expect(
    container.querySelector('[role="dialog"] [role="alert"]')?.textContent,
  ).toContain('Set at least one basic or advanced model field.')
  await changeInput(field('Context window'), '1024')
  await click(dialogButton('Cancel'))
  expect(container.querySelector('[role="dialog"]')).toBeNull()
  expect(saveConfig).not.toHaveBeenCalled()

  await click(button('Add custom model'))
  expect(field('Context window').value).toBe('')
  await changeInput(field('Model ID'), 'openrouter/auto')
  await click(dialogButton('Advanced'))
  const cache = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Context cache"]',
  )!
  const pdf = container.querySelector<HTMLSelectElement>(
    'select[aria-label="PDF support"]',
  )!
  expect(cache.value).toBe('')
  expect(pdf.value).toBe('')
  await changeInput(cache, 'false')
  await changeInput(pdf, 'true')
  await click(dialogButton('Add to draft'))
  expect(container.textContent).toContain('No models shown in Coding Agent')
  await click(button('Save'))
  expect(saveConfig).toHaveBeenCalledTimes(1)
  expect(saveConfig).toHaveBeenCalledWith({
    revision: config.revision,
    providers: {
      openrouter: {
        customModels: {
          'openrouter/auto': { contextCache: false, supportPdf: true },
        },
      },
    },
  })
})

const savedCustomModelId = 'deepseek-v4.1-flash-1214'
const savedCustomModelPrice = { input: 0.3, output: 1.2, cachedInput: 0.006 }

async function openCustomModelTab(
  catalog: 'listed' | 'missing' | 'unknown',
  selected?: string[],
  saved: Omit<CustomModelDetails, 'catalog'> = {
    fields: { contextWindow: 1_000_000, reasoningEfforts: ['max'] },
    hasExtraBody: true,
  },
) {
  const config = structuredClone(configFixture)
  const provider = config.providers.find(({ name }) => name === 'dashscope')!
  provider.supportsCustomModels = true
  provider.agentsModels = selected
  provider.customModelDetails = {
    [savedCustomModelId]: { ...saved, catalog },
  }
  const prices = structuredClone(pricingFixture)
  prices.providers.dashscope.models.push({
    modelId: savedCustomModelId,
    configuredPricing: savedCustomModelPrice,
    effectiveSource: 'config',
    effectiveCurrency: 'CNY',
    effectivePricing: savedCustomModelPrice,
  })
  Object.defineProperty(win, 'electronAPI', {
    configurable: true,
    value: createMockElectronApi({
      getProviderManagementConfig: mock(() => Promise.resolve(config)),
      getProviderPricing: mock(() => Promise.resolve(prices)),
    }),
  })
  await renderPanel()
  await selectProvider('codex')
  expect(getTabButton('Custom models')).toBeUndefined()
  await selectProvider('dashscope')
  await click(getTabButton('Custom models')!)
}

const rowAction = (id: string, action: 'Edit' | 'Remove') =>
  container.querySelector<HTMLButtonElement>(
    `button[aria-label="${id}: ${action}"]`,
  )!

function removeDialog() {
  const dialog = container.querySelector('[role="alertdialog"]')!
  return {
    checkbox: dialog.querySelector<HTMLInputElement>('input[type="checkbox"]'),
    confirm: [...dialog.querySelectorAll('button')].find(
      (node) => node.textContent?.trim() === 'Remove',
    )!,
  }
}

test('prefills safe custom model metadata and price, clearing only the edited field', async () => {
  await openCustomModelTab('listed')
  await click(rowAction(savedCustomModelId, 'Edit'))
  const modelIdInput = container.querySelector<HTMLInputElement>(
    '[role="dialog"] input[aria-label="Model ID"]',
  )
  if (modelIdInput)
    expect(modelIdInput.readOnly || modelIdInput.disabled).toBe(true)
  expect(
    modelIdInput?.value
      ?? container.querySelector('[role="dialog"]')?.textContent,
  ).toContain(savedCustomModelId)
  expect(field('Context window').value).toBe('1000000')
  expect(field('Context window').type).toBe('number')
  expect(field('Context window').closest('.custom-model-dialog')).not.toBeNull()
  expect(field('max', 'input[type="checkbox"]').checked).toBe(true)
  await changeInput(field('Context window'), '')
  await click(dialogButton('Advanced'))
  expect(
    container.querySelector<HTMLTextAreaElement>(
      '[role="dialog"] textarea[aria-label="Extra body (JSON)"]',
    )?.value ?? '',
  ).toBe('')
  await click(dialogButton('Pricing'))
  expect(field('Input').value).toBe('0.3')
  await click(dialogButton('Add to draft'))
  await click(button('Save'))
  expect(saveConfig).toHaveBeenCalledWith({
    revision: configFixture.revision,
    providers: {
      dashscope: {
        customModels: { [savedCustomModelId]: { contextWindow: null } },
      },
    },
  })
})

test.each([
  ['missing', [savedCustomModelId], true, []],
  ['unknown', [savedCustomModelId], false, undefined],
  ['listed', [savedCustomModelId], undefined, undefined],
  ['missing', undefined, undefined, undefined],
  ['missing', [savedCustomModelId, 'qwen3.8-max'], true, ['qwen3.8-max']],
] as const)(
  'removes a %s custom model while respecting manual selection',
  async (catalog, selected, checked, next) => {
    await openCustomModelTab(catalog, selected ? [...selected] : undefined)
    if (catalog === 'listed') {
      await click(rowAction(savedCustomModelId, 'Edit'))
      await changeInput(field('Max output tokens'), '4096')
      await click(dialogButton('Add to draft'))
    }
    await click(rowAction(savedCustomModelId, 'Remove'))
    const { checkbox, confirm } = removeDialog()
    expect(checkbox?.checked).toBe(checked)
    await click(confirm)
    await click(button('Save'))
    expect(saveConfig).toHaveBeenCalledWith({
      revision: configFixture.revision,
      providers: {
        dashscope: {
          customModels: { [savedCustomModelId]: null },
          ...(next && { agentsModels: [...next] }),
        },
      },
    })
  },
)

test('discarding a newly added model clears its metadata and pricing drafts', async () => {
  await openCustomModelTab('listed')
  const id = 'new-unit-model'
  await click(button('Add custom model'))
  await changeInput(field('Model ID'), id)
  await changeInput(field('Context window'), '1024')
  await click(dialogButton('Pricing'))
  await changeInput(field('Input'), '0.3')
  await changeInput(field('Output'), '1.2')
  await click(dialogButton('Add to draft'))
  await click(rowAction(id, 'Remove'))
  await click(removeDialog().confirm)
  await click(button('Save'))
  expect(saveConfig).toHaveBeenCalledWith({ revision: configFixture.revision })
})

test('reopening a draft with only hidden extraBody leaves it intact', async () => {
  await openCustomModelTab('missing')
  await click(rowAction(savedCustomModelId, 'Edit'))
  await changeInput(field('Context window'), '')
  await click(field('max', 'input[type="checkbox"]'))
  await click(dialogButton('Add to draft'))
  await click(rowAction(savedCustomModelId, 'Edit'))
  expect(field('Context window').value).toBe('')
  expect(field('max', 'input[type="checkbox"]').checked).toBe(false)
  await click(dialogButton('Add to draft'))
  await click(button('Save'))
  expect(saveConfig).toHaveBeenCalledWith({
    revision: configFixture.revision,
    providers: {
      dashscope: {
        customModels: {
          [savedCustomModelId]: { contextWindow: null, reasoningEfforts: null },
        },
      },
    },
  })
})

test.each([false, true])(
  'clearing the last populated field preserves the price (empty list: %s)',
  async (hasEmptyList) => {
    await openCustomModelTab('listed', [savedCustomModelId], {
      fields: {
        contextWindow: 4096,
        ...(hasEmptyList ? { reasoningEfforts: [] } : {}),
      },
      hasExtraBody: false,
    })
    await click(rowAction(savedCustomModelId, 'Edit'))
    await changeInput(field('Context window'), '')
    await click(dialogButton('Add to draft'))
    await click(button('Save'))
    expect(saveConfig).toHaveBeenCalledWith({
      revision: configFixture.revision,
      providers: {
        dashscope: {
          customModels: { [savedCustomModelId]: { contextWindow: null } },
        },
      },
    })
  },
)
