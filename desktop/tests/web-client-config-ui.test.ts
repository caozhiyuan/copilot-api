import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { Window } from 'happy-dom'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'
import { createTestDom } from './helpers/dom'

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

beforeEach(async () => {
  ;({ win, root, container, cleanup: cleanupDom } = await createTestDom())
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  await cleanupDom()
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
    const getManagedApiKeys = mock(() => Promise.resolve(keys))

    Object.defineProperty(win, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        getManagedApiKeys,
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

      // Change Codex model -> auto-picks highest supported effort ('high').
      const modelSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Default model"]',
      )!
      await act(async () => {
        setSelectValue(modelSelect, 'gpt-5.4-mini')
      })
      expect(container.textContent).toContain('model = "gpt-5.4-mini"')
      expect(container.textContent).toContain('model_reasoning_effort = "high"')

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
      })
      expect(container.textContent).toContain(
        'sandbox_mode = "workspace-write"',
      )
      expect(container.textContent).toContain('daemon_auto_start = true')

      // Switch to custom API key and edit Gateway URL.
      const keySelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Gateway API key"]',
      )!
      await act(async () => {
        setSelectValue(keySelect, '__custom__')
      })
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
      expect(copiedTexts[0]).toContain('model = "gpt-5.4-mini"')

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

      // Refresh reloads keys.
      await act(async () => {
        findButton(/^Refresh$/i)!.click()
      })
      await flush()
      expect(getManagedApiKeys).toHaveBeenCalledTimes(2)
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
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
        getManagedApiKeys: () => Promise.resolve(keys),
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
    const keySelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Gateway API key"]',
    )!
    await act(async () => {
      setSelectValue(keySelect, 'key:mini')
    })
    expect(getClientModels).toHaveBeenCalledWith('codex', 'mini')
    expect(container.textContent).toContain('model = "codex-mini"')
    expect(container.textContent).not.toContain('Large model')

    await act(async () => {
      findButton(/^Claude Code$/i)!.click()
    })
    expect(getClientModels).toHaveBeenCalledWith('claude', 'mini')
    expect(container.textContent).toContain('"model": "claude-mini"')
    expect(container.textContent).not.toContain('codex-auto-review')

    await act(async () => {
      setSelectValue(keySelect, 'key:none')
    })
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
        getManagedApiKeys: () => Promise.resolve([]),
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
        getManagedApiKeys: () => Promise.resolve([]),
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

  test('ApiKeyManager avoids type="password" when adding a key', async () => {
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
  })
})
