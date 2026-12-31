import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { Window } from 'happy-dom'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'
import { createTestDom } from './helpers/dom'
import AdvancedConfigPage from '../src/pages/AdvancedConfigPage'
import { LanguageProvider } from '../src/contexts/LanguageContext'
import type {
  AppConfigDocument,
  AppConfigSaveResult,
  AppConfigUpdate,
  ProviderManagementConfig,
  ProviderModelOptions,
} from '../shared/types/ipc'
import {
  defaultConfig,
  type AppConfig,
} from '@copilot-api/runtime/config/config-store'
import type { ConfigEditorReply } from '@copilot-api/core/config-editor-errors'

let win: Window
let root: Root
let container: HTMLDivElement
let documentFixture: AppConfigDocument
let read: ReturnType<
  typeof mock<() => Promise<ConfigEditorReply<AppConfigDocument>>>
>
let save: ReturnType<
  typeof mock<
    (input: AppConfigUpdate) => Promise<ConfigEditorReply<AppConfigSaveResult>>
  >
>
let apply: ReturnType<
  typeof mock<
    (revision: string) => Promise<ConfigEditorReply<AppConfigSaveResult>>
  >
>
let getModelOptions: ReturnType<
  typeof mock<() => Promise<ProviderModelOptions>>
>
let getProviders: ReturnType<
  typeof mock<() => Promise<ProviderManagementConfig>>
>
let cleanupDom: () => Promise<void>

beforeEach(async () => {
  ;({ win, root, container, cleanup: cleanupDom } = await createTestDom())
  documentFixture = {
    configPath: '/custom-api-home/config.json',
    revision: 'initial-revision',
    content: JSON.stringify({
      useMessagesApi: true,
      auth: { adminApiKey: 'test-admin-key', apiKeys: ['test-gateway-key'] },
      providers: { custom: { apiKey: 'test-provider-key' } },
      future: { keep: true },
    }),
    defaultContent: JSON.stringify({
      ...defaultConfig,
      claudeTokenMultiplier: 1.15,
      exchangeRates: { CNY: 6.7, EUR: 0.92, JPY: 150 },
    }),
  }
  read = mock(() => Promise.resolve(structuredClone(documentFixture)))
  save = mock((input: AppConfigUpdate) => {
    documentFixture = {
      ...documentFixture,
      ...input,
      revision: 'saved-revision',
    }
    return Promise.resolve({ ...documentFixture, saved: true, applied: false })
  })
  apply = mock((_revision: string) =>
    Promise.resolve({ ...documentFixture, saved: true, applied: true }),
  )
  getModelOptions = mock(() =>
    Promise.resolve({
      codex: [
        'codex-auto-review',
        'gpt-reserve',
        'gpt-6-luna',
        'gpt-6.1-sol',
        'gpt-image-2',
      ],
    }),
  )
  getProviders = mock(() =>
    Promise.resolve({
      configPath: documentFixture.configPath,
      providers: [
        { name: 'codex', type: 'openai-responses', enabled: true },
        { name: 'github-copilot', type: 'github-copilot', enabled: true },
      ],
    }),
  )
  Object.defineProperty(win, 'electronAPI', {
    configurable: true,
    value: {
      getAppConfig: read,
      saveAppConfig: save,
      applyAppConfig: apply,
      getProviderModelOptions: getModelOptions,
      getProviderManagementConfig: getProviders,
    },
  })
})
afterEach(async () => {
  await act(async () => root.unmount())
  await cleanupDom()
})
async function render(serverRunning = false, active = true) {
  await act(async () =>
    root.render(
      createElement(LanguageProvider, {
        children: createElement(AdvancedConfigPage, { serverRunning, active }),
      }),
    ),
  )
}
function button(text: string): HTMLButtonElement {
  const result = [...container.querySelectorAll('button')].find(
    (el) => el.textContent === text,
  )
  if (!result) throw new Error('Button not found: ' + text)
  return result
}
async function click(text: string) {
  await act(async () => button(text).click())
}
async function change(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  await act(async () => {
    const prototype =
      element.tagName === 'TEXTAREA' ?
        win.HTMLTextAreaElement.prototype
      : win.HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(
      element,
      value,
    )
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
function field(id: string): HTMLInputElement {
  return container.querySelector<HTMLInputElement>('#config-' + id)!
}
function jsonEditor(): HTMLTextAreaElement {
  return container.querySelector<HTMLTextAreaElement>(
    '#config-panel-json textarea',
  )!
}
async function reveal() {
  await act(async () =>
    container
      .querySelector<HTMLInputElement>('#config-panel-json input')!
      .click(),
  )
}

describe('Desktop config editor', () => {
  test('shared form hides raw JSON and secrets but can save request settings', async () => {
    documentFixture = {
      ...documentFixture,
      formOnly: true,
      content: '{}',
      defaultContent: '{}',
    }
    await render(true)
    expect(button('JSON').disabled).toBe(true)
    expect(container.textContent).toContain('Shared PostgreSQL configuration')
    await click('Request settings')
    expect(field('anthropicApiKey')).toBeNull()
    await change(field('responsesImageSoftLimit'), '60')
    await click('Save and apply')
    expect(save).toHaveBeenCalledTimes(1)
    const [input] = save.mock.calls[0]
    expect(JSON.parse(input.content)).toEqual({ responsesImageSoftLimit: 60 })
    expect(input.revision).toBe('initial-revision')
  })

  for (const { language, section, label, saveLabel } of [
    {
      language: 'en',
      section: 'Model rules',
      label: 'Claude Code server-side tool review model',
      saveLabel: 'Save configuration',
    },
    {
      language: 'zh',
      section: '模型规则',
      label: 'Claude Code 服务端工具审核模型',
      saveLabel: '保存配置',
    },
  ]) {
    test(`edits and clears the safeguards model in ${language}`, async () => {
      win.localStorage.setItem('copilot-api-lang-pref', language)
      win.document.documentElement.classList.toggle('dark', language === 'zh')
      documentFixture.content =
        '{"claudeSafeguardsModel":"github-copilot/gpt-6-luna"}'
      await render()
      await click(section)
      expect(container.textContent).toContain(label)
      expect(container.textContent).toContain('JSON Schema')
      const input = field('claudeSafeguardsModel')
      expect(input.value).toBe('github-copilot/gpt-6-luna')

      await change(input, 'gpt-6-luna')
      await click(saveLabel)
      expect(JSON.parse(save.mock.calls[0][0].content)).toHaveProperty(
        'claudeSafeguardsModel',
        'gpt-6-luna',
      )

      await change(input, '')
      await click(saveLabel)
      expect(JSON.parse(save.mock.calls[1][0].content)).toHaveProperty(
        'claudeSafeguardsModel',
        '',
      )
    })
  }

  for (const { language, section, label, responsesUploadLabel, saveLabel } of [
    {
      language: 'en',
      section: 'Request settings',
      label: 'Upload Copilot chat images',
      responsesUploadLabel: 'Upload Copilot Responses images',
      saveLabel: 'Save configuration',
    },
    {
      language: 'zh',
      section: '请求设置',
      label: 'Copilot 图片附件上传',
      responsesUploadLabel: 'Copilot Responses 图片附件上传',
      saveLabel: '保存配置',
    },
  ]) {
    test(`validates and saves the Responses image threshold in ${language}`, async () => {
      win.localStorage.setItem('copilot-api-lang-pref', language)
      await render()
      await click(section)
      const input = field('responsesImageSoftLimit')
      expect(input.value).toBe('45')
      await change(input, '0')
      expect(button(saveLabel).disabled).toBe(true)
      await change(input, '1.5')
      expect(button(saveLabel).disabled).toBe(true)
      await change(input, '52')
      await click(saveLabel)
      expect(JSON.parse(save.mock.calls[0][0].content)).toHaveProperty(
        'responsesImageSoftLimit',
        52,
      )
    })

    test(`persists the opt-in Copilot image switch in ${language}`, async () => {
      win.localStorage.setItem('copilot-api-lang-pref', language)
      win.document.documentElement.classList.toggle('dark', language === 'zh')
      await render()
      await click(section)
      expect(container.textContent).toContain(label)
      expect(container.textContent).toContain(responsesUploadLabel)
      expect(field('useCopilotChatImageUploads').checked).toBe(false)
      expect(field('useCopilotResponsesImageUploads').checked).toBe(false)

      await act(async () => field('useCopilotChatImageUploads').click())
      await act(async () => field('useCopilotResponsesImageUploads').click())
      await click(saveLabel)
      expect(JSON.parse(save.mock.calls[0][0].content)).toMatchObject({
        useCopilotChatImageUploads: true,
        useCopilotResponsesImageUploads: true,
      })

      await act(async () => field('useCopilotChatImageUploads').click())
      await act(async () => field('useCopilotResponsesImageUploads').click())
      await click(saveLabel)
      expect(JSON.parse(save.mock.calls[1][0].content)).toMatchObject({
        useCopilotChatImageUploads: false,
        useCopilotResponsesImageUploads: false,
      })
    })
  }

  test('saves while offline, preserving hidden credentials and unknown fields without displaying the config path', async () => {
    await render()
    await click('Request settings')
    expect(container.textContent).not.toContain('/custom-api-home/config.json')
    expect(container.textContent).toContain('The service is stopped')
    expect(container.textContent).not.toContain('contextManagement')
    expect(container.textContent).not.toContain(
      'modelResponsesApiCompactThresholds',
    )
    expect(button('Save configuration').disabled).toBe(true)
    await act(async () => field('useMessagesApi').click())
    await click('Save configuration')
    expect(save).toHaveBeenCalledTimes(1)
    const input = save.mock.calls[0][0]
    expect(input.revision).toBe('initial-revision')
    expect(JSON.parse(input.content)).toEqual({
      useMessagesApi: false,
      auth: { adminApiKey: 'test-admin-key', apiKeys: ['test-gateway-key'] },
      providers: { custom: { apiKey: 'test-provider-key' } },
      future: { keep: true },
    })
    expect(container.textContent).toContain('next service start')
    expect(button('Save configuration').disabled).toBe(true)
  })

  test('synchronizes form and JSON changes without saving masked placeholders', async () => {
    await render(true)
    await click('Request settings')
    await act(async () => field('useMessagesApi').click())
    await click('JSON')
    expect(jsonEditor().readOnly).toBe(true)
    expect(jsonEditor().value).toContain('••••••')
    expect(jsonEditor().value).not.toContain('test-admin-key')
    await reveal()
    const config = JSON.parse(jsonEditor().value) as Record<string, unknown>
    config.opencodeModelContextWindow = 320000
    config.useMessagesApi = true
    await change(jsonEditor(), JSON.stringify(config))
    await reveal()
    await click('Visual')
    expect(field('useMessagesApi').checked).toBe(true)
    expect(field('opencodeModelContextWindow').value).toBe('320000')
    await click('Save and apply')
    expect(save.mock.calls[0][0].content).toContain('test-admin-key')
    expect(save.mock.calls[0][0].content).not.toContain('••••••')
  })

  test('validates JSON syntax, root shape and field types, keeping invalid drafts editable', async () => {
    await render()
    await click('Request settings')
    await click('JSON')
    await reveal()
    await change(jsonEditor(), '{invalid')
    expect(button('Visual').disabled).toBe(true)
    expect(button('Save configuration').disabled).toBe(true)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Invalid JSON',
    )
    await change(jsonEditor(), '[]')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'JSON object',
    )
    await change(jsonEditor(), '{"opencodeModelContextWindow":0}')
    expect(button('Save configuration').disabled).toBe(true)
    await click('Visual')
    await change(field('opencodeModelContextWindow'), '128000')
    expect(button('Save configuration').disabled).toBe(false)
    await click('Discard changes')
    expect(field('opencodeModelContextWindow').value).toBe('400000')
  })

  test('repairs a corrupt file only after revealing its raw contents', async () => {
    documentFixture.content = '{"anthropicApiKey":"test-broken-key",'
    await render()
    expect(jsonEditor().readOnly).toBe(true)
    expect(jsonEditor().value).not.toContain('test-broken-key')
    await reveal()
    expect(jsonEditor().value).toContain('test-broken-key')
    await change(jsonEditor(), '{"anthropicApiKey":"test-broken-key"}')
    await click('Save configuration')
    expect(save.mock.calls[0][0].content).toContain('test-broken-key')
  })

  test('preserves a conflict draft and explicitly reloads the new disk version', async () => {
    await render()
    await click('Request settings')
    save.mockResolvedValueOnce({ error: { code: 'conflict' } })
    await act(async () => field('useMessagesApi').click())
    await click('Save configuration')
    expect(field('useMessagesApi').checked).toBe(false)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'The saved configuration changed',
    )
    documentFixture = {
      ...documentFixture,
      revision: 'external-revision',
      content: '{"useMessagesApi":true}',
    }
    await click('Reload and discard changes')
    expect(field('useMessagesApi').checked).toBe(true)
    await act(async () => field('useMessagesApi').click())
    await click('Save configuration')
    expect(save.mock.calls[1][0].revision).toBe('external-revision')
  })

  test('separates saved state from refresh failure and retries without another write', async () => {
    await render(true)
    await click('Request settings')
    save.mockImplementationOnce((input) => {
      documentFixture = {
        ...documentFixture,
        ...input,
        revision: 'persisted-revision',
      }
      return Promise.resolve({
        ...documentFixture,
        saved: true,
        applied: false,
        refreshError: 'offline upstream',
      })
    })
    await act(async () => field('useMessagesApi').click())
    await click('Save and apply')
    expect(container.textContent).toContain(
      'Configuration saved, but applying it failed',
    )
    expect(button('Save and apply').disabled).toBe(true)
    await click('Retry apply')
    expect(apply).toHaveBeenCalledWith('persisted-revision')
    expect(save).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('saved and applied')
  })

  test('reports load and apply errors without discarding edits', async () => {
    read.mockResolvedValueOnce({ error: { code: 'readFailed' } })
    await render(true)
    await click('Request settings')
    expect(container.textContent).toContain('Could not read the configuration')
    expect(button('Save and apply').disabled).toBe(true)
    await click('Reload')
    expect(field('useMessagesApi').checked).toBe(true)
    save.mockImplementationOnce((input) => {
      documentFixture = { ...documentFixture, ...input }
      return Promise.resolve({
        ...documentFixture,
        saved: true,
        applied: false,
        refreshError: 'refresh failed',
      })
    })
    await act(async () => field('useMessagesApi').click())
    await click('Save and apply')
    apply.mockResolvedValueOnce({ error: { code: 'conflict' } })
    await click('Retry apply')
    expect(container.textContent).toContain('The saved configuration changed')
    expect(field('useMessagesApi').checked).toBe(false)
  })

  test('uses one draft for model mapping rows and the full JSON document', async () => {
    await render()
    expect(button('Model mappings').getAttribute('aria-current')).toBe('page')
    await click('Add mapping')
    const inputs = () => [
      ...container.querySelectorAll<HTMLInputElement>(
        '#config-panel-form section input:not([type="checkbox"])',
      ),
    ]
    // The new row is inserted right under the add button, not after the list.
    expect(inputs()[0].value).toBe('')
    expect(inputs()[2].value).toBe('codex-auto-review')
    await change(inputs()[0], 'alias.model')
    expect(button('JSON').disabled).toBe(true)
    expect(button('Save configuration').disabled).toBe(true)
    await change(inputs()[1], 'custom/model.1')
    await click('JSON')
    await reveal()
    expect(
      (
        JSON.parse(jsonEditor().value) as {
          modelMappings: Record<string, string>
        }
      ).modelMappings['alias.model'],
    ).toBe('custom/model.1')
    await click('Visual')
    await change(inputs()[0], 'codex-auto-review')
    expect(container.textContent).toContain('Duplicate requested model')
    // Clicking the already-selected Visual tab must preserve the invalid row.
    await click('Visual')
    expect(inputs()[0].value).toBe('codex-auto-review')
    await act(async () =>
      [
        ...container.querySelectorAll<HTMLButtonElement>(
          '#config-panel-form section button',
        ),
      ]
        .filter((el) => el.textContent === 'Remove')[0]
        .click(),
    )
    expect(button('JSON').disabled).toBe(false)
    await click('Reset group to defaults')
    await click('JSON')
    await reveal()
    expect(
      (JSON.parse(jsonEditor().value) as Record<string, unknown>).modelMappings,
    ).toBeUndefined()
  })

  test('defaults mapping visibility switches to off and saves opt-in changes', async () => {
    documentFixture.content = JSON.stringify({
      modelMappings: {
        'team-fast': 'codex/gpt-6-sol',
        internal: 'codex/gpt-6-astra',
      },
    })
    await render(true)
    const switches = () => [
      ...container.querySelectorAll<HTMLInputElement>(
        '#config-panel-form section input[role="switch"]',
      ),
    ]
    expect(switches().map(({ checked }) => checked)).toEqual([false, false])
    await act(async () => switches()[0].click())
    expect(save).not.toHaveBeenCalled()
    await click('Save and apply')
    expect(JSON.parse(save.mock.calls[0][0].content)).toMatchObject({
      listedModelMappings: ['team-fast'],
    })
    expect(switches().map(({ checked }) => checked)).toEqual([true, false])

    await act(async () => switches()[0].click())
    await click('Save and apply')
    expect(JSON.parse(save.mock.calls[1][0].content)).toMatchObject({
      listedModelMappings: [],
    })
  })

  test('saves the strategy for distinct model targets through the shared configuration draft', async () => {
    documentFixture.content = JSON.stringify({
      modelMappings: { 'alias.model': 'custom/one' },
    })
    await render(true)
    const panel = container.querySelector('#config-panel-form section')!
    const target = panel.querySelectorAll('input')[1]
    const select = () => panel.querySelector<HTMLSelectElement>('select')
    expect(select()).toBeNull()
    await change(target, 'custom/one, custom/one')
    expect(select()).toBeNull()
    await change(target, 'custom/one, custom/two')
    expect(select()?.value).toBe('failover')
    await act(async () => {
      select()!.value = 'session-balanced'
      select()!.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await click('JSON')
    await reveal()
    const expected = {
      modelMappings: { 'alias.model': ['custom/one', 'custom/two'] },
      modelMappingStrategies: { 'alias.model': 'session-balanced' },
    }
    expect(JSON.parse(jsonEditor().value)).toEqual(expected)
    await click('Visual')
    await click('Save and apply')
    expect(JSON.parse(save.mock.calls[0][0].content)).toEqual(expected)
    expect(select()?.value).toBe('session-balanced')

    await act(async () => {
      select()!.value = 'failover'
      select()!.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await click('Save and apply')
    expect(JSON.parse(save.mock.calls[1][0].content)).toEqual({
      modelMappings: expected.modelMappings,
    })
  })

  test('moves and removes strategy and visibility settings with their mapping rows', async () => {
    documentFixture.content = JSON.stringify({
      modelMappings: { 'alias.v1': ['custom/one', 'custom/two'] },
      modelMappingStrategies: {
        'alias.v1': 'session-balanced',
        future: 'failover',
      },
      listedModelMappings: ['alias.v1'],
    })
    await render()
    const panel = container.querySelector('#config-panel-form section')!
    expect(panel.querySelector('select')?.value).toBe('session-balanced')
    await change(panel.querySelector('input')!, 'alias.v2')
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[0][0].content)).toEqual({
      modelMappings: { 'alias.v2': ['custom/one', 'custom/two'] },
      modelMappingStrategies: {
        'alias.v2': 'session-balanced',
        future: 'failover',
      },
      listedModelMappings: ['alias.v2'],
    })
    await click('Remove')
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[1][0].content)).toEqual({
      modelMappings: {},
      modelMappingStrategies: { future: 'failover' },
      listedModelMappings: [],
    })
    await click('Reset group to defaults')
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[2][0].content)).toEqual({})
  })

  test('maps all Codex models into the shared draft and preserves unrelated mappings', async () => {
    documentFixture.content = JSON.stringify({
      future: { keep: true },
      modelMappings: {
        'codex-auto-review': 'custom/review',
        'gpt-6-luna': 'custom/luna',
        alias: 'custom/model',
      },
    })
    await render(true)
    await click('Map Codex models')
    await click('Map Codex models')
    expect(save).not.toHaveBeenCalled()
    await click('JSON')
    await reveal()
    const expected = {
      future: { keep: true },
      modelMappings: {
        'codex-auto-review': 'codex/codex-auto-review',
        'gpt-reserve': 'codex/gpt-reserve',
        'gpt-6-luna': 'codex/gpt-6-luna',
        'gpt-6.1-sol': 'codex/gpt-6.1-sol',
        'gpt-image-2': 'codex/gpt-image-2',
        alias: 'custom/model',
      },
    }
    expect(JSON.parse(jsonEditor().value)).toEqual(expected)
    await click('Save and apply')
    expect(JSON.parse(save.mock.calls[0][0].content)).toEqual(expected)
    expect(save.mock.calls[0][0].revision).toBe('initial-revision')
  })

  test('Copilot changes only auto review and saves through the existing offline flow', async () => {
    const modelMappings = {
      'codex-auto-review': 'codex/codex-auto-review',
      'gpt-reserve': 'codex/gpt-reserve',
      'gpt-6-luna': 'codex/gpt-6-luna',
      alias: 'custom/model',
    }
    documentFixture.content = JSON.stringify({ modelMappings })
    await render()
    await click('Map GitHub Copilot review')
    await click('Map GitHub Copilot review')
    expect(save).not.toHaveBeenCalled()
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[0][0].content)).toEqual({
      modelMappings: { ...modelMappings, 'codex-auto-review': 'gpt-6-luna' },
    })
  })

  test('keeps Codex disabled while models load without blocking the Copilot preset', async () => {
    let resolveModels!: (options: ProviderModelOptions) => void
    getModelOptions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveModels = resolve
        }),
    )
    await render()
    expect(button('Map Codex models').disabled).toBe(true)
    await click('Map GitHub Copilot review')
    expect(button('Save configuration').disabled).toBe(false)
    await act(async () => resolveModels({ codex: ['gpt-6.1-sol'] }))
    expect(button('Map Codex models').disabled).toBe(false)
    await click('Map Codex models')
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[0][0].content)).toMatchObject({
      modelMappings: {
        'codex-auto-review': 'gpt-6-luna',
        'gpt-6.1-sol': 'codex/gpt-6.1-sol',
      },
    })
  })

  test('handles unavailable Codex models and recovers when reopening the section', async () => {
    getModelOptions.mockRejectedValueOnce(new Error('read failed'))
    await render()
    expect(button('Map Codex models').disabled).toBe(true)
    expect(container.textContent).toContain('Could not load quick mappings')
    expect(button('Map GitHub Copilot review').disabled).toBe(false)
    await click('Request settings')
    await click('Model mappings')
    expect(button('Map Codex models').disabled).toBe(false)
    expect(container.textContent).not.toContain('Could not load quick mappings')
    await click('Request settings')
    getModelOptions.mockResolvedValueOnce({})
    await click('Model mappings')
    expect(button('Map Codex models').disabled).toBe(true)
  })

  test.each([
    { codex: true, copilot: false },
    { codex: false, copilot: true },
    { codex: false, copilot: false },
  ])(
    'only shows presets for enabled providers: %j',
    async ({ codex, copilot }) => {
      getProviders.mockResolvedValueOnce({
        configPath: documentFixture.configPath,
        providers: [
          { name: 'codex', type: 'openai-responses', enabled: codex },
          { name: 'github-copilot', type: 'github-copilot', enabled: copilot },
        ],
      })
      await render()
      const labels = [...container.querySelectorAll('button')].map(
        (el) => el.textContent,
      )
      expect(labels.includes('Map Codex models')).toBe(codex)
      expect(labels.includes('Map GitHub Copilot review')).toBe(copilot)
      expect(getModelOptions).toHaveBeenCalledTimes(codex ? 1 : 0)
      expect(
        container.textContent?.includes('Codex maps all its model names'),
      ).toBe(codex || copilot)
    },
  )

  test('hides presets for unconfigured providers and when provider loading fails', async () => {
    getProviders.mockResolvedValueOnce({
      configPath: documentFixture.configPath,
      providers: [],
    })
    await render()
    expect(container.textContent).not.toContain('Map Codex models')
    expect(container.textContent).not.toContain('Map GitHub Copilot review')
    await click('Request settings')
    getProviders.mockRejectedValueOnce(new Error('read failed'))
    await click('Model mappings')
    expect(container.textContent).not.toContain('Map Codex models')
    expect(container.textContent).not.toContain('Map GitHub Copilot review')
    expect(container.textContent).toContain('Could not load quick mappings')
  })

  test('refreshes enabled providers when returning without discarding unsaved mappings', async () => {
    await render()
    await click('Map GitHub Copilot review')
    await render(false, false)
    getProviders.mockResolvedValueOnce({
      configPath: documentFixture.configPath,
      providers: [],
    })
    await render(false, true)
    expect(container.textContent).not.toContain('Map Codex models')
    expect(container.textContent).not.toContain('Map GitHub Copilot review')
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[0][0].content)).toMatchObject({
      modelMappings: { 'codex-auto-review': 'gpt-6-luna' },
    })
  })

  test('edits, saves and resets Codex Multi-Agent V1 through the visual form', async () => {
    await render(true)
    await click('Request settings')
    expect(field('codexMultiAgentV1').checked).toBe(false)
    await act(async () => field('codexMultiAgentV1').click())
    await click('Save and apply')
    expect(save).toHaveBeenCalledTimes(1)
    expect(JSON.parse(save.mock.calls[0][0].content)).toMatchObject({
      codexMultiAgentV1: true,
      future: { keep: true },
    })
    await click('Reset to default')
    expect(field('codexMultiAgentV1').checked).toBe(false)
    await click('Save and apply')
    expect(JSON.parse(save.mock.calls[1][0].content)).not.toHaveProperty(
      'codexMultiAgentV1',
    )
  })

  for (const { language, section, label, resetLabel, saveLabel } of [
    {
      language: 'en',
      section: 'Model rules',
      label: 'Show single-provider model suffix',
      resetLabel: 'Reset to default',
      saveLabel: 'Save and apply',
    },
    {
      language: 'zh',
      section: '模型规则',
      label: '单服务商显示模型后缀',
      resetLabel: '恢复默认值',
      saveLabel: '保存并应用',
    },
  ]) {
    test(`edits, saves and resets showSingleProviderModelSuffix in ${language}`, async () => {
      win.localStorage.setItem('copilot-api-lang-pref', language)
      await render(true)
      await click(section)
      expect(container.textContent).toContain(label)
      expect(field('showSingleProviderModelSuffix').checked).toBe(true)

      await act(async () => field('showSingleProviderModelSuffix').click())
      await click(saveLabel)
      expect(save).toHaveBeenCalledTimes(1)
      expect(JSON.parse(save.mock.calls[0][0].content)).toMatchObject({
        showSingleProviderModelSuffix: false,
        future: { keep: true },
      })

      await click(resetLabel)
      expect(field('showSingleProviderModelSuffix').checked).toBe(true)
      await click(saveLabel)
      expect(JSON.parse(save.mock.calls[1][0].content)).not.toHaveProperty(
        'showSingleProviderModelSuffix',
      )
    })
  }

  test('edits and resets encrypted output model exclusions through the visual form', async () => {
    await render(true)
    await click('Model rules')
    const exclusions = () =>
      container.querySelector<HTMLTextAreaElement>(
        '#config-noEncryptedOutputModels',
      )!
    expect(exclusions().value).toBe('[]')
    expect(
      container.querySelector('label[for="config-noEncryptedOutputModels"]')
        ?.textContent,
    ).toBe('Models without encrypted output')
    expect(button('Save and apply').disabled).toBe(true)

    await change(exclusions(), '["gpt-6-astra"]')
    await click('JSON')
    await reveal()
    expect(
      (JSON.parse(jsonEditor().value) as AppConfig).noEncryptedOutputModels,
    ).toEqual(['gpt-6-astra'])
    await click('Visual')
    await click('Save and apply')
    expect(save).toHaveBeenCalledTimes(1)
    const saved = JSON.parse(save.mock.calls[0][0].content) as AppConfig & {
      future: { keep: boolean }
    }
    expect(saved.noEncryptedOutputModels).toEqual(['gpt-6-astra'])
    expect(saved.auth?.adminApiKey).toBe('test-admin-key')
    expect(saved.future).toEqual({ keep: true })

    await click('Reset to default')
    expect(exclusions().value).toBe('[]')
    await click('Save and apply')
    expect(save).toHaveBeenCalledTimes(2)
    const reset = JSON.parse(save.mock.calls[1][0].content) as AppConfig & {
      future: { keep: boolean }
    }
    expect(reset).not.toHaveProperty('noEncryptedOutputModels')
    expect(reset.auth).toEqual(saved.auth)
    expect(reset.future).toEqual(saved.future)
  })

  test.each(['{broken', '{}', '[1]', '[""]', '"gpt-6-astra"'])(
    'blocks invalid encrypted output model exclusions %s and allows correction',
    async (value) => {
      await render()
      await click('Model rules')
      const exclusions = container.querySelector<HTMLTextAreaElement>(
        '#config-noEncryptedOutputModels',
      )!
      await change(exclusions, value)
      expect(button('Save configuration').disabled).toBe(true)
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'noEncryptedOutputModels',
      )
      expect(save).not.toHaveBeenCalled()
      await change(exclusions, '["gpt-6-astra"]')
      expect(button('Save configuration').disabled).toBe(false)
    },
  )

  test('explains encrypted output model exclusions in Chinese', async () => {
    Object.defineProperty(win.navigator, 'language', { value: 'zh-CN' })
    await render()
    await click('模型规则')
    expect(
      container.querySelector('label[for="config-noEncryptedOutputModels"]')
        ?.textContent,
    ).toBe('禁用输出加密的模型')
    expect(container.textContent).toContain('默认 [] 不限制')
  })

  test('supports model rules, inherited values, explicit disable and group resets', async () => {
    await render()
    await click('Model rules')
    const modelMode = container.querySelector<HTMLSelectElement>(
      '#config-claudeAutoModel',
    )!
    const select = async (value: string) => {
      await act(async () => {
        modelMode.value = value
        modelMode.dispatchEvent(new Event('change', { bubbles: true }))
      })
    }
    await select('off')
    await click('JSON')
    await reveal()
    expect(
      (JSON.parse(jsonEditor().value) as { claudeAutoModel: string })
        .claudeAutoModel,
    ).toBe('')
    await click('Visual')
    const mode = container.querySelector<HTMLSelectElement>(
      '#config-claudeAutoModel',
    )!
    await act(async () => {
      mode.value = 'custom'
      mode.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const modelInput = container.querySelector<HTMLInputElement>(
      '[aria-label="Specify a model"]',
    )!
    await change(modelInput, '')
    expect(
      container.querySelector('[aria-label="Specify a model"]'),
    ).not.toBeNull()
    expect(button('Save configuration').disabled).toBe(false)
    await click('JSON')
    await reveal()
    expect((JSON.parse(jsonEditor().value) as AppConfig).claudeAutoModel).toBe(
      '',
    )
    await click('Visual')
    await change(modelInput, 'custom/review-model')
    const prompts = container.querySelector<HTMLTextAreaElement>(
      '#config-extraPrompts',
    )!
    await change(prompts, '{broken')
    expect(button('Save configuration').disabled).toBe(true)
    await change(prompts, '{"model.1":"Be concise"}')
    expect(button('Save configuration').disabled).toBe(false)
    await click('Reset group to defaults')
    expect(
      container.querySelector<HTMLSelectElement>('#config-claudeAutoModel')!
        .value,
    ).toBe('default')
    await click('Search')
    await change(field('alphaSearchModel'), '')
    expect(container.querySelector('#config-imageGenerationModel')).toBeNull()
    expect(container.querySelector('#config-imageEditModel')).toBeNull()
    expect(button('Save configuration').disabled).toBe(false)
    await click('Upstream transport')
    expect(field('codexCatalogTimeoutMs').value).toBe('4000')
    await change(field('codexCatalogTimeoutMs'), '0')
    expect(button('Save configuration').disabled).toBe(true)
    await change(field('codexCatalogTimeoutMs'), '4500')
    expect(button('Save configuration').disabled).toBe(false)
    await change(field('headersTimeoutMs'), '0')
    expect(button('Save configuration').disabled).toBe(true)
    await click('Reset group to defaults')
    expect(field('codexCatalogTimeoutMs').value).toBe('4000')
    expect(field('headersTimeoutMs').value).toBe('300000')
  })

  test('keeps inherited group resets clean without reformatting the document', async () => {
    documentFixture.content =
      '{"future":{"keep":true},"anthropicApiKey":"test-key"}'
    await render()
    for (const group of [
      'Request settings',
      'Model rules',
      'Search',
      'Upstream transport',
      'Model mappings',
    ]) {
      await click(group)
      await click('Reset group to defaults')
      await click('Reset group to defaults')
      expect(button('Save configuration').disabled).toBe(true)
      expect(button('Review changes').disabled).toBe(true)
      expect(container.textContent).not.toContain('Unsaved changes')
    }
    await click('JSON')
    await reveal()
    expect(jsonEditor().value).toBe(documentFixture.content)
    expect(save).not.toHaveBeenCalled()
  })

  test('keeps default-valued resets clean while recording explicit JSON inheritance changes', async () => {
    documentFixture.content = JSON.stringify({
      opencodeModelContextWindow: 400000,
      future: { keep: true },
    })
    await render()
    await click('Request settings')
    expect(
      field('opencodeModelContextWindow').closest('div.grid')!.textContent,
    ).toContain('Default value')
    expect(
      [...container.querySelectorAll('button')].some(
        (element) => element.textContent === 'Reset to default',
      ),
    ).toBe(false)
    expect(field('opencodeModelContextWindow').value).toBe('400000')
    await click('Reset group to defaults')
    expect(field('opencodeModelContextWindow').value).toBe('400000')
    expect(button('Save configuration').disabled).toBe(true)
    expect(button('Review changes').disabled).toBe(true)
    await click('JSON')
    await reveal()
    expect(jsonEditor().value).toBe(documentFixture.content)
    await change(jsonEditor(), '{"future":{"keep":true}}')
    expect(container.textContent).toContain('1 unsaved changes')
    await click('Review changes')
    const review = container.querySelector(
      'section[aria-label="Review changes"]',
    )!
    expect(review.textContent).toContain('Explicit value: 400000')
    expect(review.textContent).toContain('Inherit default')
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[0][0].content)).toEqual({
      future: { keep: true },
    })
  })

  test.each([
    'Request settings',
    'Model rules',
    'Search',
    'Upstream transport',
    'Model mappings',
  ])(
    'keeps explicitly stored defaults unchanged when resetting %s',
    async (group) => {
      documentFixture.content = JSON.stringify({
        ...defaultConfig,
        claudeTokenMultiplier: 1.15,
      })
      await render()
      await click(group)
      await click('Reset group to defaults')
      await click('Reset group to defaults')
      expect(button('Save configuration').disabled).toBe(true)
      expect(button('Review changes').disabled).toBe(true)
      await click('JSON')
      await reveal()
      expect(jsonEditor().value).toBe(documentFixture.content)
    },
  )

  test('offers reset only for a value that differs from the default', async () => {
    documentFixture.content = '{"opencodeModelContextWindow":300000}'
    await render()
    await click('Request settings')
    expect(
      field('opencodeModelContextWindow').closest('div.grid')!.textContent,
    ).toContain('Explicit value')
    await click('Reset to default')
    expect(field('opencodeModelContextWindow').value).toBe('400000')
    expect(
      [...container.querySelectorAll('button')].some(
        (element) => element.textContent === 'Reset to default',
      ),
    ).toBe(false)
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[0][0].content)).toEqual({})
  })

  test('clears changes when resetting back to an explicitly stored default', async () => {
    documentFixture.content = '{"opencodeModelContextWindow":400000}'
    await render()
    await click('Request settings')
    await change(field('opencodeModelContextWindow'), '300000')
    await click('Reset group to defaults')
    expect(field('opencodeModelContextWindow').value).toBe('400000')
    expect(button('Save configuration').disabled).toBe(true)
    expect(button('Review changes').disabled).toBe(true)
    await click('JSON')
    await reveal()
    expect(jsonEditor().value).toBe(documentFixture.content)
  })

  test.each([
    ['{"opencodeModelContextWindow":400000}', '{}', 'Request settings'],
    ['{"noEncryptedOutputModels":[]}', '{}', 'Model rules'],
    ['{}', '{"noEncryptedOutputModels":[]}', 'Model rules'],
    ['{}', '{"upstreamTransport":{}}', 'Upstream transport'],
    ['{"upstreamTransport":{}}', '{}', 'Upstream transport'],
  ])(
    'restores the saved representation of %s when resetting a source-only draft',
    async (saved, draft, group) => {
      documentFixture.content = saved
      await render()
      await click('JSON')
      await reveal()
      await change(jsonEditor(), draft)
      await click('Visual')
      await click(group)
      expect(button('Save configuration').disabled).toBe(false)
      await click('Reset group to defaults')
      expect(button('Save configuration').disabled).toBe(true)
      await click('JSON')
      expect(jsonEditor().value).toBe(documentFixture.content)
    },
  )

  test('clears changes when a visual edit returns to an inherited default', async () => {
    documentFixture.content = '{}'
    await render()
    await click('Request settings')
    await change(field('opencodeModelContextWindow'), '300000')
    await change(field('opencodeModelContextWindow'), '400000')
    expect(button('Save configuration').disabled).toBe(true)
    await click('JSON')
    await reveal()
    expect(jsonEditor().value).toBe('{}')
  })

  test.each([
    '{"future":{"keep":true}}',
    '{"future":{"keep":true},"upstreamTransport":{}}',
  ])(
    'restores the original document when resetting a nested override in %s',
    async (content) => {
      documentFixture.content = content
      await render()
      await click('Upstream transport')
      await change(field('headersTimeoutMs'), '5000')
      expect(button('Save configuration').disabled).toBe(false)
      await click('Reset group to defaults')
      expect(field('headersTimeoutMs').value).toBe('300000')
      expect(button('Save configuration').disabled).toBe(true)
      await click('JSON')
      await reveal()
      expect(jsonEditor().value).toBe(documentFixture.content)
    },
  )

  test('preserves deliberate JSON formatting when resetting an inherited group', async () => {
    documentFixture.content = '{"future":{"keep":true}}'
    await render()
    await click('JSON')
    await reveal()
    await click('Format')
    const formatted = jsonEditor().value
    expect(formatted).not.toBe(documentFixture.content)
    await click('Visual')
    await click('Reset group to defaults')
    expect(button('Save configuration').disabled).toBe(false)
    await click('Save configuration')
    expect(save.mock.calls[0][0].content).toBe(formatted)
  })

  test('recognizes explicit object defaults regardless of key order', async () => {
    documentFixture.content = JSON.stringify({
      smallModels: {
        copilot: defaultConfig.smallModels!.copilot,
        codex: defaultConfig.smallModels!.codex,
      },
    })
    await render()
    await click('Model rules')
    expect(field('smallModels').closest('div.grid')!.textContent).toContain(
      'Default value',
    )
    expect(
      [...container.querySelectorAll('button')].some(
        (element) => element.textContent === 'Reset to default',
      ),
    ).toBe(false)
    expect(button('Save configuration').disabled).toBe(true)
  })

  test('explains resetting a custom value in Chinese', async () => {
    Object.defineProperty(win.navigator, 'language', { value: 'zh-CN' })
    documentFixture.content = '{"opencodeModelContextWindow":300000}'
    await render()
    await click('请求设置')
    expect(
      field('opencodeModelContextWindow').closest('div.grid')!.textContent,
    ).toContain('显式配置')
    await click('恢复默认值')
    expect(field('opencodeModelContextWindow').value).toBe('400000')
    expect(
      field('opencodeModelContextWindow').closest('div.grid')!.textContent,
    ).toContain('默认值')
    await click('查看变更')
    const review = container.querySelector('section[aria-label="查看变更"]')!
    expect(review.textContent).toContain('显式配置：300000')
    expect(review.textContent).toContain('继承默认')
  })

  test('shows dollar replacement sequences literally in change previews', async () => {
    await render()
    await click('Search')
    await change(field('alphaSearchModel'), 'model$&name$$')
    await click('Review changes')
    const review = container.querySelector(
      'section[aria-label="Review changes"]',
    )!
    expect(review.textContent).toContain('Explicit value: "model$&name$$"')
    expect(review.textContent).not.toContain('{{value}}')
  })

  test('redacts change previews and discards changes without leaking values', async () => {
    await render()
    await click('JSON')
    await reveal()
    await change(
      jsonEditor(),
      '{"auth":{"adminApiKey":"new-test-secret"},"useMessagesApi":false}',
    )
    await click('Review changes')
    const review = container.querySelector(
      'section[aria-label="Review changes"]',
    )!
    expect(review.textContent).not.toContain('new-test-secret')
    expect(review.textContent).not.toContain('test-provider-key')
    expect(review.textContent).toContain('••••••')
    await click('Close')
    await click('Format')
    expect(jsonEditor().value).toContain('\n')
    await click('Discard changes')
    expect(jsonEditor().value).toBe(documentFixture.content)
  })

  test('can persist JSON-only formatting and remove an explicit field override', async () => {
    documentFixture.content = '{"useMessagesApi":false}'
    await render()
    await click('Request settings')
    await click('JSON')
    await reveal()
    await click('Format')
    expect(button('Save configuration').disabled).toBe(false)
    expect(container.textContent).toContain('Unsaved changes')
    await click('Save configuration')
    expect(save.mock.calls[0][0].content).toContain('\n')
    await click('Visual')
    await click('Reset to default')
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[1][0].content)).not.toHaveProperty(
      'useMessagesApi',
    )
  })

  test('ignores a document response after unmount', async () => {
    const pending = Promise.withResolvers<AppConfigDocument>()
    read.mockImplementationOnce(() => pending.promise)
    await render()
    await act(async () => root.render(null))
    await act(async () => pending.resolve(documentFixture))
    expect(container.textContent).toBe('')
  })

  test('keeps the Anthropic credential when resetting the request settings group', async () => {
    documentFixture.content = JSON.stringify({
      anthropicApiKey: 'test-anthropic-key',
      useMessagesApi: false,
    })
    await render()
    await click('Request settings')
    await change(field('anthropicApiKey'), 'test-replaced-key')
    await click('Reset group to defaults')
    expect(field('anthropicApiKey').value).toBe('test-replaced-key')
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[0][0].content)).toEqual({
      anthropicApiKey: 'test-replaced-key',
    })
    await click('Reset to default')
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[1][0].content)).not.toHaveProperty(
      'anthropicApiKey',
    )
  })

  test('opens model mappings on clean entry but retains unsaved edits and their section', async () => {
    await render(false, false)
    expect(read).not.toHaveBeenCalled()
    await render()
    expect(button('Model mappings').getAttribute('aria-current')).toBe('page')
    await click('Request settings')
    expect(read).toHaveBeenCalledTimes(1)
    await click('JSON')
    await render(false, false)
    documentFixture = {
      ...documentFixture,
      revision: 'external',
      content: '{"useMessagesApi":false}',
    }
    await render()
    expect(read).toHaveBeenCalledTimes(2)
    expect(button('Model mappings').getAttribute('aria-current')).toBe('page')
    expect(button('Visual').getAttribute('aria-selected')).toBe('true')
    await click('Request settings')
    expect(field('useMessagesApi').checked).toBe(false)
    await act(async () => field('useMessagesApi').click())
    await render(false, false)
    documentFixture.content = '{"useMessagesApi":false,"external":true}'
    await render()
    expect(read).toHaveBeenCalledTimes(2)
    expect(button('Request settings').getAttribute('aria-current')).toBe('page')
    expect(field('useMessagesApi').checked).toBe(true)
  })

  test('rebases a conflict draft onto the latest raw document without losing rotated credentials', async () => {
    const initial = JSON.parse(documentFixture.content) as AppConfig
    await render()
    await click('Request settings')
    await act(async () => field('useMessagesApi').click())
    save.mockResolvedValueOnce({ error: { code: 'conflict' } })
    await click('Save configuration')
    documentFixture = {
      ...documentFixture,
      revision: 'external-revision',
      content: JSON.stringify({
        ...initial,
        providers: { custom: { apiKey: 'test-rotated-key' } },
        future: { keep: true, added: true },
      }),
    }
    await click('Reload and keep changes')
    expect(container.textContent).toContain(
      'Merged with the latest configuration',
    )
    expect(field('useMessagesApi').checked).toBe(false)
    await click('Save configuration')
    expect(save.mock.calls[1][0].revision).toBe('external-revision')
    const saved = JSON.parse(save.mock.calls[1][0].content) as AppConfig & {
      future: Record<string, unknown>
    }
    expect(saved.providers?.custom.apiKey).toBe('test-rotated-key')
    expect(saved.auth).toEqual(initial.auth)
    expect(saved.future).toEqual({ keep: true, added: true })
    expect(saved.useMessagesApi).toBe(false)
    expect(save.mock.calls[1][0].content).not.toContain('••••••')
  })

  test.each([
    ['Use my values for conflicts', 'mine'],
    ['Use saved values for conflicts', 'disk'],
  ])(
    'resolves overlapping changes explicitly with %s',
    async (choice, expected) => {
      const baseline = { alphaSearchModel: 'old', useMessagesApi: true }
      documentFixture.content = JSON.stringify(baseline)
      await render()
      await click('Request settings')
      await act(async () => field('useMessagesApi').click())
      await click('Search')
      await change(field('alphaSearchModel'), 'mine')
      save.mockResolvedValueOnce({ error: { code: 'conflict' } })
      await click('Save configuration')
      documentFixture = {
        ...documentFixture,
        revision: 'latest',
        content: JSON.stringify({
          ...baseline,
          alphaSearchModel: 'disk',
          external: true,
        }),
      }
      await click('Reload and keep changes')
      expect(button('Save configuration').disabled).toBe(true)
      expect(container.textContent).toContain('alphaSearchModel')
      await click(choice)
      expect(field('alphaSearchModel').value).toBe(expected)
      await click('Save configuration')
      expect(JSON.parse(save.mock.calls[1][0].content)).toEqual({
        alphaSearchModel: expected,
        useMessagesApi: false,
        external: true,
      })
      expect(save.mock.calls[1][0].revision).toBe('latest')
    },
  )

  test('keeps a conflict draft when loading the latest file fails', async () => {
    await render()
    await click('Request settings')
    await act(async () => field('useMessagesApi').click())
    save.mockResolvedValueOnce({ error: { code: 'conflict' } })
    await click('Save configuration')
    read.mockResolvedValueOnce({ error: { code: 'readFailed' } })
    await click('Reload and keep changes')
    expect(container.textContent).toContain('Could not read the configuration')
    expect(field('useMessagesApi').checked).toBe(false)
  })

  test('warns about unchanged tolerated legacy fields without blocking unrelated edits', async () => {
    documentFixture.content =
      '{"auth":{"apiKeys":[""]},"opencodeModelContextWindow":0,"useMessagesApi":true}'
    await render()
    await click('Request settings')
    expect(container.textContent).toContain(
      'Unchanged legacy values are preserved',
    )
    await act(async () => field('useMessagesApi').click())
    expect(button('Save configuration').disabled).toBe(false)
    await change(field('opencodeModelContextWindow'), '-1')
    expect(button('Save configuration').disabled).toBe(true)
    await change(field('opencodeModelContextWindow'), '0')
    await click('Save configuration')
    expect(
      (JSON.parse(save.mock.calls[0][0].content) as AppConfig).auth?.apiKeys,
    ).toEqual([''])
  })

  test('treats blank numbers as inherited and preserves JSON text while typing', async () => {
    documentFixture.content = '{"opencodeModelContextWindow":320000}'
    await render()
    await click('Request settings')
    await change(field('opencodeModelContextWindow'), '')
    expect(field('opencodeModelContextWindow').value).toBe('')
    expect(button('Save configuration').disabled).toBe(false)
    await act(async () =>
      field('opencodeModelContextWindow').dispatchEvent(
        new Event('focusout', { bubbles: true }),
      ),
    )
    expect(field('opencodeModelContextWindow').value).toBe('400000')
    await click('Model rules')
    const prompts = container.querySelector<HTMLTextAreaElement>(
      '#config-extraPrompts',
    )!
    const text = '{  "model" : "text"  }'
    await change(prompts, text)
    expect(prompts.value).toBe(text)
    await act(async () =>
      prompts.dispatchEvent(new Event('focusout', { bubbles: true })),
    )
    expect(prompts.value).toBe('{\n  "model": "text"\n}')
    await click('Save configuration')
    expect(JSON.parse(save.mock.calls[0][0].content)).toEqual({
      extraPrompts: { model: 'text' },
    })
  })

  test('clears a custom model to explicit disable on blur and allows selecting a new model', async () => {
    documentFixture.content = '{"claudeAutoModel":"custom/old"}'
    await render()
    await click('Model rules')
    const input = container.querySelector<HTMLInputElement>(
      '[aria-label="Specify a model"]',
    )!
    await change(input, '')
    await act(async () =>
      input.dispatchEvent(new Event('focusout', { bubbles: true })),
    )
    expect(container.querySelector('[aria-label="Specify a model"]')).toBeNull()
    expect(
      container.querySelector<HTMLSelectElement>('#config-claudeAutoModel')!
        .value,
    ).toBe('off')
    await click('Save configuration')
    expect(
      (JSON.parse(save.mock.calls[0][0].content) as AppConfig).claudeAutoModel,
    ).toBe('')
    const mode = container.querySelector<HTMLSelectElement>(
      '#config-claudeAutoModel',
    )!
    await act(async () => {
      mode.value = 'custom'
      mode.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await change(
      container.querySelector<HTMLInputElement>(
        '[aria-label="Specify a model"]',
      )!,
      'custom/new',
    )
    await click('Save configuration')
    expect(
      (JSON.parse(save.mock.calls[1][0].content) as AppConfig).claudeAutoModel,
    ).toBe('custom/new')
  })

  test('shows validation details and localized generic errors without raw IPC prefixes', async () => {
    await render()
    await click('Request settings')
    await act(async () => field('useMessagesApi').click())
    save.mockResolvedValueOnce({
      error: { code: 'validation', message: 'test field is invalid' },
    })
    await click('Save configuration')
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Invalid configuration: test field is invalid',
    )
    save.mockRejectedValueOnce(
      new Error('Error invoking remote method: test-internal-detail'),
    )
    await click('Save configuration')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not confirm the save',
    )
    expect(container.textContent).not.toContain('test-internal-detail')
  })

  test('keeps corrupt JSON files in JSON repair mode when re-entering unchanged', async () => {
    documentFixture.content = '{"anthropicApiKey":"test-broken-key",'
    await render()
    expect(button('JSON').getAttribute('aria-selected')).toBe('true')
    expect(button('Visual').disabled).toBe(true)
    expect(
      container.querySelector('#config-panel-json')?.hasAttribute('hidden'),
    ).toBe(false)
    expect(
      container.querySelector('#config-panel-form')?.hasAttribute('hidden'),
    ).toBe(true)

    await render(false, false)
    await render(false, true)
    expect(read).toHaveBeenCalledTimes(2)
    expect(button('JSON').getAttribute('aria-selected')).toBe('true')
    expect(button('Visual').disabled).toBe(true)
    expect(
      container.querySelector('#config-panel-json')?.hasAttribute('hidden'),
    ).toBe(false)
    expect(
      container.querySelector('#config-panel-form')?.hasAttribute('hidden'),
    ).toBe(true)
  })

  test('does not let an in-flight silent refresh overwrite edits made after re-entering', async () => {
    await render()
    await click('Request settings')
    expect(field('useMessagesApi').checked).toBe(true)

    await render(false, false)
    const pending = Promise.withResolvers<AppConfigDocument>()
    read.mockImplementationOnce(() => pending.promise)
    await render(false, true)

    await click('Request settings')
    await act(async () => field('useMessagesApi').click())
    expect(field('useMessagesApi').checked).toBe(false)

    await act(async () =>
      pending.resolve({
        ...documentFixture,
        revision: 'external-revision',
        content: JSON.stringify({
          useMessagesApi: true,
          future: { external: true },
        }),
      }),
    )

    expect(field('useMessagesApi').checked).toBe(false)
    expect(button('Save configuration').disabled).toBe(false)
  })

  test('skips unnecessary state updates on unchanged silent re-entry and supersedes stale refreshes on reload', async () => {
    await render()
    await render(false, false)
    await render(false, true)
    expect(read).toHaveBeenCalledTimes(2)
    expect(button('Visual').getAttribute('aria-selected')).toBe('true')

    await render(false, false)
    const staleSilent = Promise.withResolvers<AppConfigDocument>()
    read.mockImplementationOnce(() => staleSilent.promise)
    await render(false, true)

    read.mockResolvedValueOnce({
      ...documentFixture,
      revision: 'manual-reload-revision',
      content: JSON.stringify({ useMessagesApi: false }),
    })
    await click('Reload')
    await click('Request settings')
    expect(field('useMessagesApi').checked).toBe(false)

    await act(async () =>
      staleSilent.resolve({
        ...documentFixture,
        revision: 'stale-revision',
        content: JSON.stringify({ useMessagesApi: true }),
      }),
    )
    expect(field('useMessagesApi').checked).toBe(false)
  })

  test('clears busy state when an automatic re-entry refresh supersedes an in-flight manual reload', async () => {
    await render()
    const manualReload = Promise.withResolvers<AppConfigDocument>()
    read.mockImplementationOnce(() => manualReload.promise)
    await click('Reload')
    expect(button('Reload').disabled).toBe(true)

    await render(false, false)
    const silentRefresh = Promise.withResolvers<AppConfigDocument>()
    read.mockImplementationOnce(() => silentRefresh.promise)
    await render(false, true)

    await act(async () =>
      silentRefresh.resolve({
        ...documentFixture,
        revision: 'fresh-silent-revision',
        content: JSON.stringify({ useMessagesApi: false }),
      }),
    )
    await act(async () =>
      manualReload.resolve({
        ...documentFixture,
        revision: 'stale-manual-revision',
        content: JSON.stringify({ useMessagesApi: true }),
      }),
    )

    expect(button('Reload').disabled).toBe(false)
    await click('Request settings')
    expect(field('useMessagesApi').disabled).toBe(false)
    expect(field('useMessagesApi').checked).toBe(false)
  })

  test('edits and validates exchangeRates in Request settings with built-in defaults', async () => {
    await render()
    await click('Request settings')
    expect(field('exchangeRates').value).toContain('"CNY": 6.7')
    expect(field('exchangeRates').value).toContain('"EUR": 0.92')
    expect(field('exchangeRates').value).toContain('"JPY": 150')

    await change(field('exchangeRates'), '{"CNY": 0.001}')
    expect(button('Save configuration').disabled).toBe(true)

    await change(field('exchangeRates'), '{"CNY": 7.2, "GBP": 0.79}')
    expect(button('Save configuration').disabled).toBe(false)
    await click('Save configuration')
    expect(save).toHaveBeenCalledTimes(1)
    expect(JSON.parse(save.mock.calls[0][0].content)).toHaveProperty(
      'exchangeRates',
      { CNY: 7.2, GBP: 0.79 },
    )
  })
})
