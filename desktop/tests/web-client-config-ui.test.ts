import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { Window } from 'happy-dom'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'
import { createTestDom } from './helpers/dom'

import ClientKeySelect from '../src/components/ClientKeySelect'
import type {
  ClientKeyOptions,
  ClientKeyOptionsQuery,
} from '../shared/types/ipc'
import ApiKeyManager from '../src/components/ApiKeyManager'
import ConfigFieldEditor from '../src/components/ConfigFieldEditor'
import { LanguageProvider } from '../src/contexts/LanguageContext'
import { configFields } from '../shared/config-fields'
import WebClientConfigPage from '../src/pages/WebClientConfigPage'
import type { ClientModelOption } from '../shared/client-integrations'
import type { GatewayApiKeyConfig } from '../shared/types/ipc'

let win: Window
let container: HTMLDivElement
let root: Root
let cleanupDom: () => Promise<void>

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 25))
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
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

function findButton(pattern: RegExp): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((btn) =>
    pattern.test(btn.textContent ?? ''),
  )
}

function managedKeys(keys: GatewayApiKeyConfig[]) {
  return {
    getManagedApiKeyOptions: mock(({ limit }: { limit: number }) => {
      const active = keys.filter((key) => key.enabled !== false)
      return Promise.resolve({
        items: active.slice(0, limit).map(({ id, name }) => ({ id, name })),
        hasMore: active.length > limit,
      })
    }),
    getManagedApiKey: mock((id: string) =>
      Promise.resolve(keys.find((key) => key.id === id)!),
    ),
  }
}

async function chooseKey(title: string) {
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Gateway API key"]')!
      .click()
  })
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>(`button[title="${title}"]`)!
      .click()
  })
}

beforeEach(async () => {
  ;({ win, root, container, cleanup: cleanupDom } = await createTestDom())
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  await cleanupDom()
})

test('searches usage keys on demand, appends by ID, and ignores stale results', async () => {
  const stale = Promise.withResolvers<ClientKeyOptions>()
  const options = mock(({ name, after }: ClientKeyOptionsQuery) => {
    if (name === 'old') return stale.promise
    if (name === 'error') return Promise.reject(new Error('offline'))
    if (name === 'team')
      return Promise.resolve({ items: [{ id: 'team' }], hasMore: false })
    if (after) return Promise.resolve({ items: [{ id: 'b' }], hasMore: false })
    return Promise.resolve({ items: [{ id: 'a' }], hasMore: true })
  })
  Object.defineProperty(win, 'electronAPI', {
    configurable: true,
    value: { getManagedApiKeyOptions: options },
  })
  const onChange = mock(() => {})
  await act(async () => {
    root.render(
      createElement(LanguageProvider, {
        children: createElement(ClientKeySelect, {
          activeOnly: false,
          label: 'Usage',
          value: { id: '' },
          shortcuts: [{ id: '', name: 'All keys' }],
          onChange,
        }),
      }),
    )
  })
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Usage"]',
  )!
  expect(options).not.toHaveBeenCalled()
  await act(async () => trigger.click())
  await act(async () => findButton(/^Load more$/)!.click())
  expect(options).toHaveBeenLastCalledWith({
    name: '',
    after: 'a',
    activeOnly: false,
    limit: 20,
  })
  expect(findButton(/^a$/)).toBeDefined()
  expect(findButton(/^b$/)).toBeDefined()
  const search =
    container.querySelector<HTMLInputElement>('input[type=search]')!
  const type = async (value: string) => {
    await act(async () => setInputValue(search, value))
  }
  const debounce = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 340))
    })
  }
  await type('o')
  await type('old')
  expect(options).toHaveBeenCalledTimes(2)
  await debounce()
  expect(options).toHaveBeenCalledTimes(3)
  await type('error')
  await debounce()
  expect(container.textContent).toContain('Could not load API keys')
  expect(findButton(/^All keys$/)).toBeDefined()
  await type('team')
  await debounce()
  expect(options).toHaveBeenLastCalledWith({
    name: 'team',
    after: undefined,
    activeOnly: false,
    limit: 20,
  })
  await act(async () =>
    stale.resolve({ items: [{ id: 'late' }], hasMore: false }),
  )
  expect(findButton(/^late$/)).toBeUndefined()
  await act(async () => findButton(/^team$/)!.click())
  expect(onChange).toHaveBeenCalledWith({ id: 'team' })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  await act(async () => trigger.click())
  await act(async () => {
    trigger.dispatchEvent(
      new win.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
      }) as unknown as Event,
    )
  })
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
})

describe('WebClientConfigPage UI', () => {
  test('generates live configs across all 5 agents, switches platform, copies, and downloads', async () => {
    const keys: GatewayApiKeyConfig[] = [
      { id: 'k1', key: 'sk-active-key', name: 'Work Key', enabled: true },
      { id: 'k2', key: 'sk-disabled', name: 'Disabled', enabled: false },
    ]
    const codexModels: ClientModelOption[] = [
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        reasoningEfforts: ['medium', 'high', 'max', 'ultra'],
      },
      {
        id: 'gpt-5.4-mini',
        name: 'GPT-5.4 Mini',
        reasoningEfforts: ['low', 'high', 'ultra'],
      },
    ]
    const claudeModels: ClientModelOption[] = [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
    ]
    const getClientModels = mock((client: 'claude' | 'codex') =>
      Promise.resolve({
        data: client === 'codex' ? codexModels : claudeModels,
      }),
    )
    const api = managedKeys(keys)

    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        ...api,
        getClientModels,
      },
    })

    const copiedTexts: string[] = []
    Object.defineProperty(win.navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: mock((text: string) => {
          copiedTexts.push(text)
          return Promise.resolve()
        }),
      },
    })

    const origCreate = URL.createObjectURL.bind(URL)
    const origRevoke = URL.revokeObjectURL.bind(URL)
    const createUrlMock = mock(() => 'blob:mock')
    const revokeUrlMock = mock(() => {})
    URL.createObjectURL = createUrlMock
    URL.revokeObjectURL = revokeUrlMock

    try {
      await act(async () => {
        root.render(
          createElement(LanguageProvider, {
            children: createElement(WebClientConfigPage, {
              initialBaseUrl: 'http://192.168.1.50:4141',
            }),
          }),
        )
      })
      await flush()

      // Codex loaded with auto-picked model and highest reasoning effort + active key.
      const agentButtonLabels = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
      )
        .slice(0, 5)
        .map((btn) => btn.textContent)
      expect(agentButtonLabels).toEqual([
        'Codex',
        'Claude Code',
        'OpenCode',
        'AGY CLI',
        'DeepSeek Harness',
      ])
      expect(container.textContent).toContain('model = "gpt-5.4"')
      expect(container.textContent).toContain('model_reasoning_effort = "max"')
      expect(container.textContent).toContain('http://192.168.1.50:4141')
      expect(container.textContent).toContain('sk-active-key')
      expect(container.textContent).not.toContain('sk-disabled')

      expect(container.textContent).toContain('approval_policy = "on-request"')

      // Change Codex model -> auto-picks highest supported effort ('high').
      const modelSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Default model"]',
      )!
      await act(async () => {
        setSelectValue(modelSelect, 'gpt-5.4-mini')
      })
      expect(container.textContent).toContain('model = "gpt-5.4-mini"')
      expect(container.textContent).toContain('model_reasoning_effort = "high"')

      expect(container.textContent).toContain('daemon_auto_start = true')
      const showTurnDetails = container.querySelector<HTMLInputElement>(
        'input[aria-label="Show turn details"]',
      )!
      expect(showTurnDetails.checked).toBe(true)
      expect(container.textContent).toContain('collapse_turn_details = false')
      await act(async () => showTurnDetails.click())
      expect(showTurnDetails.checked).toBe(false)
      expect(container.textContent).toContain('collapse_turn_details = true')
      await act(async () => showTurnDetails.click())
      expect(showTurnDetails.checked).toBe(true)
      expect(container.textContent).toContain('collapse_turn_details = false')
      const codexWindow = container.querySelector<HTMLInputElement>(
        'input[aria-label="Context window (tokens)"]',
      )!
      expect(codexWindow.value).toBe('400000')
      await act(async () => setInputValue(codexWindow, '0'))
      expect(findButton(/^Copy$/i)).toBeUndefined()
      await act(async () => setInputValue(codexWindow, '540000'))
      // Update Codex options (sandbox, approval reviewer, web search, feature switches).
      await act(async () => {
        setSelectValue(
          container.querySelector<HTMLSelectElement>(
            'select[aria-label="Sandbox mode"]',
          )!,
          'workspace-write',
        )
        setSelectValue(
          container.querySelector<HTMLSelectElement>(
            'select[aria-label="Approval policy"]',
          )!,
          'never',
        )
        setSelectValue(
          container.querySelector<HTMLSelectElement>(
            'select[aria-label="Approval reviewer"]',
          )!,
          'user',
        )
        setSelectValue(
          container.querySelector<HTMLSelectElement>(
            'select[aria-label="Web search"]',
          )!,
          'cached',
        )
        setSelectValue(
          container.querySelector<HTMLSelectElement>(
            'select[aria-label="Reasoning effort"]',
          )!,
          'low',
        )
        container
          .querySelector<HTMLInputElement>(
            'input[aria-label="Automatically start the Codex daemon"]',
          )!
          .click()
        container
          .querySelector<HTMLInputElement>(
            'input[aria-label="Allow questions in default mode"]',
          )!
          .click()
        container
          .querySelector<HTMLInputElement>(
            'input[aria-label="Prevent sleep while a turn is running"]',
          )!
          .click()
        showTurnDetails.click()
      })
      expect(container.textContent).toContain(
        'sandbox_mode = "workspace-write"',
      )
      expect(container.textContent).toContain('daemon_auto_start = false')

      // Switch to custom API key and edit Gateway URL.
      await chooseKey('Custom key…')
      const customInput = container.querySelector<HTMLInputElement>(
        'input[name="web-client-custom-api-key"]',
      )!
      const urlInput = container.querySelector<HTMLInputElement>(
        'input[name="web-client-gateway-url"]',
      )!
      await act(async () => {
        setInputValue(customInput, 'sk-custom-777')
        setInputValue(urlInput, 'https://gw.example.com')
      })
      expect(container.textContent).toContain('sk-custom-777')
      expect(container.textContent).toContain('https://gw.example.com')

      // Toggle shell platform between Windows PowerShell and macOS / Linux.
      await act(async () => {
        findButton(/Windows PowerShell/i)!.click()
      })
      expect(container.textContent).toContain(
        '%USERPROFILE%\\.codex\\config.toml',
      )
      expect(container.textContent).toContain('$env:GITHUB_COPILOT_API_KEY')
      await act(async () => {
        findButton(/macOS \/ Linux/i)!.click()
      })
      expect(container.textContent).toContain('~/.codex/config.toml')
      expect(container.textContent).toContain('export GITHUB_COPILOT_API_KEY=')

      // Copy and Download buttons work.
      await act(async () => {
        findButton(/^Copy$/i)!.click()
      })
      await flush()
      expect(copiedTexts.length).toBeGreaterThan(0)
      expect(copiedTexts[0]).toContain('model_context_window = 540000')
      expect(copiedTexts[0]).toContain('approval_policy = "never"')
      expect(copiedTexts[0]).toContain('approvals_reviewer = "user"')
      expect(copiedTexts[0]).toContain('model = "gpt-5.4-mini"')
      expect(copiedTexts[0]).toContain('collapse_turn_details = true')

      await act(async () => {
        findButton(/^Download$/i)!.click()
      })
      expect(createUrlMock).toHaveBeenCalledTimes(1)

      // Switch to Claude Code and toggle switches/models (including codex-auto-review).
      await act(async () => {
        findButton(/^Claude Code$/i)!.click()
      })
      await flush()
      expect(container.textContent).toContain('ANTHROPIC_BASE_URL')
      expect(container.textContent).toContain('claude-sonnet-4-6')
      const autoCompactWindow = container.querySelector<HTMLInputElement>(
        'input[aria-label="Auto compact window (tokens)"]',
      )!
      expect(autoCompactWindow.value).toBe('400000')
      await act(async () => setInputValue(autoCompactWindow, '99999'))
      expect(findButton(/^Copy$/i)).toBeUndefined()
      await act(async () => setInputValue(autoCompactWindow, '250000'))
      expect(container.textContent).toContain(
        '"CLAUDE_CODE_AUTO_COMPACT_WINDOW": "250000"',
      )
      const reviewSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Review model"]',
      )!
      const reviewOptions = Array.from(reviewSelect.options).map(
        (opt) => opt.value,
      )
      expect(reviewOptions).toContain('codex-auto-review')
      await act(async () => {
        setSelectValue(reviewSelect, 'codex-auto-review')
        setSelectValue(
          container.querySelector<HTMLSelectElement>(
            'select[aria-label="Opus model"]',
          )!,
          'claude-opus-4-6',
        )
        container
          .querySelector<HTMLInputElement>(
            'input[aria-label="Enable native Tool Search (requires upstream support)"]',
          )!
          .click()
        container
          .querySelector<HTMLInputElement>(
            'input[aria-label="Agent reminder rules (agent-inject)"]',
          )!
          .click()
        container
          .querySelector<HTMLInputElement>(
            'input[aria-label="Tool Search MCP bridge (tool-search)"]',
          )!
          .click()
      })
      expect(container.textContent).toContain('"ENABLE_TOOL_SEARCH": "true"')
      expect(container.textContent).toContain(
        'agent-inject@copilot-api-marketplace',
      )

      // Switch to OpenCode and toggle Agent Context.
      await act(async () => {
        findButton(/^OpenCode$/i)!.click()
      })
      await flush()
      expect(container.textContent).toContain('agent-context.js')
      await act(async () => {
        container
          .querySelector<HTMLInputElement>(
            'input[aria-label="Install Agent Context for root session grouping"]',
          )!
          .click()
      })
      expect(container.textContent).not.toContain('agent-context.js')

      // Switch to DeepSeek Harness and customize profile.
      await act(async () => {
        findButton(/^DeepSeek Harness$/i)!.click()
      })
      await flush()
      const profileInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Harness profile"]',
      )!
      await act(async () => {
        setInputValue(profileInput, 'staging')
      })
      expect(container.textContent).toContain(
        'dsh plugin --profile staging add dsh-copilot-api',
      )

      // Switch to AGY CLI and toggle statusline.
      await act(async () => {
        findButton(/^AGY CLI$/i)!.click()
      })
      await flush()
      expect(container.textContent).toContain('AGY_LLM_GATEWAY_WIRE_PROTOCOL')
      expect(container.textContent).toContain('plugin/agy/statusline')
      await act(async () => {
        container
          .querySelector<HTMLInputElement>(
            'input[aria-label="Include AGY CLI Statusline plugin install command"]',
          )!
          .click()
      })
      expect(container.textContent).not.toContain('plugin/agy/statusline')

      // Refresh keeps custom keys local.
      await act(async () => {
        findButton(/^Refresh$/i)!.click()
      })
      await flush()
      expect(api.getManagedApiKeyOptions).toHaveBeenCalledTimes(2)
      expect(api.getManagedApiKeyOptions).toHaveBeenCalledWith({
        name: '',
        limit: 1,
        activeOnly: true,
      })
      expect(api.getManagedApiKey).toHaveBeenCalledTimes(1)
      expect(api.getManagedApiKey).toHaveBeenCalledWith('k1')
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
  })

  test('clears generated credentials while switching and rejects a disabled selection', async () => {
    const api = managedKeys([
      { id: 'one', key: 'first-secret' },
      { id: 'two', key: 'second-secret' },
    ])
    const pending = Promise.withResolvers<GatewayApiKeyConfig>()
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      value: {
        ...api,
        getClientModels: () => Promise.resolve({ data: [{ id: 'model' }] }),
      },
    })
    await act(async () => {
      root.render(
        createElement(LanguageProvider, {
          children: createElement(WebClientConfigPage),
        }),
      )
    })
    expect(container.textContent).toContain('first-secret')
    api.getManagedApiKey.mockImplementationOnce(() => pending.promise)
    await chooseKey('two')
    expect(container.querySelector('pre')).toBeNull()
    await act(async () =>
      pending.resolve({ id: 'two', key: 'second-secret', enabled: false }),
    )
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load API keys',
    )
    expect(container.querySelector('pre')).toBeNull()
    await act(async () => findButton(/^Refresh$/)!.click())
    expect(container.textContent).toContain('second-secret')
    expect(container.textContent).not.toContain('first-secret')
  })

  test('updates Codex and Claude model choices when switching managed keys', async () => {
    const keys: GatewayApiKeyConfig[] = [
      { id: 'all', key: 'all-key' },
      { id: 'mini', key: 'mini-key', allowedModels: ['*-mini'] },
      { id: 'none', key: 'none-key', allowedModels: [] },
    ]
    const getClientModels = mock(
      (client: 'codex' | 'claude', keyId?: string) => {
        const models = [
          { id: `${client}-large`, name: 'Large model' },
          { id: `${client}-mini`, name: 'Small model' },
        ]
        return Promise.resolve({
          data:
            keyId === 'none' ? []
            : keyId === 'mini' ? models.slice(1)
            : models,
        })
      },
    )
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      value: {
        ...managedKeys(keys),
        getClientModels,
      },
    })
    await act(async () => {
      root.render(
        createElement(LanguageProvider, {
          children: createElement(WebClientConfigPage),
        }),
      )
    })
    await flush()
    expect(getClientModels).toHaveBeenCalledWith('codex', 'all')
    expect(container.textContent).toContain('model = "codex-large"')
    await chooseKey('mini')
    expect(getClientModels).toHaveBeenCalledWith('codex', 'mini')
    expect(container.textContent).toContain('model = "codex-mini"')
    expect(container.textContent).not.toContain('Large model')

    await act(async () => {
      findButton(/^Claude Code$/i)!.click()
    })
    expect(getClientModels).toHaveBeenCalledWith('claude', 'mini')
    expect(container.textContent).toContain('"model": "claude-mini"')
    expect(container.textContent).not.toContain('codex-auto-review')

    await chooseKey('Custom key…')
    await act(async () => {
      setInputValue(
        container.querySelector<HTMLInputElement>(
          'input[name="web-client-custom-api-key"]',
        )!,
        'mini-key',
      )
    })
    expect(getClientModels).toHaveBeenLastCalledWith('claude', 'mini')
    expect(container.textContent).not.toContain('Large model')
    await chooseKey('none')
    expect(getClientModels).toHaveBeenCalledWith('claude', 'none')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'No models are available for this API key',
    )
    expect(findButton(/^Download$/i)).toBeUndefined()
    expect(container.querySelector('pre')).toBeNull()
  })

  test('falls back to manual model entry when model loading fails', async () => {
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        ...managedKeys([]),
        getClientModels: () => Promise.resolve({ error: 'modelsFailed' }),
      },
    })

    await act(async () => {
      root.render(
        createElement(LanguageProvider, {
          children: createElement(WebClientConfigPage),
        }),
      )
    })
    await flush()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load the models',
    )
    await chooseKey('Custom key…')
    await chooseKey('Authentication disabled · dummy')
    expect(
      container.querySelector('input[name="web-client-custom-api-key"]'),
    ).toBeNull()
    const manualInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Default model"]',
    )!
    expect(manualInput).not.toBeNull()
    await act(async () => {
      setInputValue(manualInput, 'custom-codex-model')
    })
    expect(container.textContent).toContain('model = "custom-codex-model"')
  })

  test('preserves manual Codex reasoningEffort across Refresh and clears stale models while switching agents', async () => {
    let resolveClaudeModels:
      ((value: { data: ClientModelOption[] }) => void) | undefined
    const getClientModels = mock((client: 'claude' | 'codex') => {
      if (client === 'codex') {
        return Promise.resolve({
          data: [
            {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              reasoningEfforts: ['low', 'medium', 'high', 'max', 'ultra'],
            },
          ],
        })
      }
      return new Promise<{ data: ClientModelOption[] }>((resolve) => {
        resolveClaudeModels = resolve
      })
    })

    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        ...managedKeys([]),
        getClientModels,
      },
    })

    await act(async () => {
      root.render(
        createElement(LanguageProvider, {
          children: createElement(WebClientConfigPage),
        }),
      )
    })
    await flush()

    // Manual effort ('low') is preserved after clicking Refresh for the same model.
    const effortSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Reasoning effort"]',
    )!
    await act(async () => {
      setSelectValue(effortSelect, 'low')
    })
    expect(container.textContent).toContain('model_reasoning_effort = "low"')

    await act(async () => {
      findButton(/^Refresh$/i)!.click()
    })
    await flush()
    expect(container.textContent).toContain('model_reasoning_effort = "low"')

    // Switching to Claude Code immediately clears Codex models before Claude models resolve.
    await act(async () => {
      findButton(/^Claude Code$/i)!.click()
    })
    const staleSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Default model"]',
    )
    expect(staleSelect).toBeNull()

    await act(async () => {
      resolveClaudeModels?.({
        data: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
      })
    })
    await flush()
    const loadedClaudeSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Default model"]',
    )!
    expect(loadedClaudeSelect.value).toBe('claude-sonnet-4-6')
  })
})

describe('Anti-autofill attributes on secret config and API key inputs', () => {
  test('ConfigFieldEditor avoids type="password" on anthropicApiKey and marks anti-autofill attributes', async () => {
    const retentionField = configFields.find(
      (f) => f.id === 'tokenUsageRetentionDays',
    )!
    const secretField = configFields.find((f) => f.id === 'anthropicApiKey')!

    await act(async () => {
      root.render(
        createElement(LanguageProvider, {
          children: createElement('div', null, [
            createElement(ConfigFieldEditor, {
              key: 'retention',
              field: retentionField,
              value: 30,
              defaultValue: undefined,
              disabled: false,
              onChange: () => {},
            }),
            createElement(ConfigFieldEditor, {
              key: 'secret',
              field: secretField,
              value: 'sk-ant-123',
              defaultValue: '',
              disabled: false,
              onChange: () => {},
            }),
          ]),
        }),
      )
    })

    const retentionInput = container.querySelector<HTMLInputElement>(
      '#config-tokenUsageRetentionDays',
    )!
    const secretInput = container.querySelector<HTMLInputElement>(
      '#config-anthropicApiKey',
    )!

    expect(retentionInput.type).toBe('number')
    expect(retentionInput.readOnly).toBe(true)
    expect(retentionInput.getAttribute('autocomplete')).toBe('off')
    expect(retentionInput.getAttribute('data-1p-ignore')).toBe('true')
    expect(retentionInput.getAttribute('data-lpignore')).toBe('true')

    expect(secretInput.type).toBe('text')
    expect(secretInput.readOnly).toBe(true)
    expect(secretInput.className).toContain('secret-input')
    expect(secretInput.getAttribute('autocomplete')).toBe('off')
    expect(secretInput.getAttribute('data-1p-ignore')).toBe('true')
    expect(secretInput.getAttribute('data-lpignore')).toBe('true')
    expect(container.querySelector('input[type="password"]')).toBeNull()

    // Focusing or clicking unlocks readOnly so the user can edit immediately.
    await act(async () => {
      retentionInput.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      secretInput.focus()
    })
    expect(retentionInput.readOnly).toBe(false)
    expect(secretInput.readOnly).toBe(false)
  })

  test('a new key is masked until revealed, resets on reopen, and avoids password autofill', async () => {
    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        getManagedApiKeyPage: () =>
          Promise.resolve({ items: [], total: 0, usedCurrencies: [] }),
        getServerKeys: () =>
          Promise.resolve({ apiKeys: [], adminApiKey: 'adm' }),
        saveServerKeys: () =>
          Promise.resolve({ apiKeys: [], adminApiKey: 'adm' }),
        getApiKeyQuotaUsage: () => Promise.resolve([]),
        saveManagedApiKey: () => Promise.resolve([]),
        removeManagedApiKey: () => Promise.resolve([]),
      },
    })

    await act(async () => {
      root.render(
        createElement(LanguageProvider, {
          children: createElement(ApiKeyManager),
        }),
      )
    })
    await flush()

    const addButton = findButton(/Add key/i)!
    await act(async () => {
      addButton.click()
    })
    await flush()

    const secretInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Key"]',
    )!
    expect(secretInput.type).toBe('text')
    expect(secretInput.readOnly).toBe(true)
    expect(secretInput.className).toContain('secret-input')
    expect(secretInput.getAttribute('data-1p-ignore')).toBe('true')
    expect(container.querySelector('input[type="password"]')).toBeNull()

    await act(async () => {
      secretInput.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(secretInput.readOnly).toBe(false)

    const original = secretInput.value
    await act(async () => findButton(/^Show$/)!.click())
    expect(secretInput.classList.contains('secret-input')).toBe(false)
    expect(secretInput.value).toBe(original)
    expect(secretInput.type).toBe('text')
    await act(async () => findButton(/^Hide$/)!.click())
    expect(secretInput.classList.contains('secret-input')).toBe(true)
    await act(async () => findButton(/^Show$/)!.click())
    await act(async () => findButton(/^Cancel$/)!.click())
    await act(async () => addButton.click())
    const next = container.querySelector<HTMLInputElement>(
      '#gateway-api-key-secret',
    )!
    expect(next.classList.contains('secret-input')).toBe(true)
    expect(next.value).not.toBe(original)
  })
})
