import { describe, expect, mock, test } from 'bun:test'
import { parseEnv } from 'node:util'
import { createTestDom } from './helpers/dom'

import { downloadTextFile } from '../src/lib/browser-compat'
import {
  createDefaultWebClientInput,
  formatDotEnvLine,
  generateWebClientConfig,
  normalizeGatewayApiKey,
  normalizeGatewayBaseUrl,
  quotePowerShellSingle,
  quoteShellSingle,
  sanitizeHarnessProfile,
} from '../src/lib/web-client-config'

describe('web-client-config helpers and escaping', () => {
  test('normalizes URLs, keys, profiles, and safely quotes shell/dotenv values', () => {
    expect(normalizeGatewayBaseUrl('  http://192.168.1.10:4141/// \n')).toBe(
      'http://192.168.1.10:4141',
    )
    expect(normalizeGatewayBaseUrl('   ')).toBe('http://localhost:4141')
    expect(normalizeGatewayApiKey('  sk-abc\r\n ')).toBe('sk-abc')
    expect(normalizeGatewayApiKey('')).toBe('dummy')

    expect(sanitizeHarnessProfile('work-profile_1')).toBe('work-profile_1')
    expect(sanitizeHarnessProfile('web; rm -rf /')).toBe('web')
    expect(sanitizeHarnessProfile('')).toBe('web')

    expect(quoteShellSingle("a'b$(whoami)\n")).toBe("'a'\\''b$(whoami)'")
    expect(quotePowerShellSingle("a'b$(whoami)\r\n")).toBe("'a''b$(whoami)'")
    // Unicode typographic single quotes (U+2018..U+201B) are also doubled in PowerShell.
    expect(quotePowerShellSingle('a\u2018b\u2019c\u201Ad\u201Be')).toBe(
      "'a\u2018\u2018b\u2019\u2019c\u201A\u201Ad\u201B\u201Be'",
    )

    expect(formatDotEnvLine('KEY', 'simple-value_1')).toBe('KEY=simple-value_1')
    expect(formatDotEnvLine('KEY', 'has "space" & $var')).toBe(
      `KEY='has "space" & $var'`,
    )
    expect(formatDotEnvLine('KEY', '')).toBe("KEY=''")

    // Verify exact round-trip fidelity with Node.js node:util parseEnv.
    const envCases = [
      'sk-abc$123',
      'has "space" & $var',
      "o'brien\\path #comment",
      "o'brien\\nline",
      `both 'single' and "double"`,
      "has 'single' and `backtick`",
      '',
    ]
    for (const value of envCases) {
      const line = formatDotEnvLine('GITHUB_COPILOT_API_KEY', value)
      expect(parseEnv(line).GITHUB_COPILOT_API_KEY).toBe(value)
    }
  })

  test('generates Codex config.toml and cross-platform commands', () => {
    const input = {
      ...createDefaultWebClientInput('http://nas.local:4141/', "sk-o'brien"),
      agent: 'codex' as const,
      model: 'gpt-5.4',
      codex: {
        modelContextWindow: 540000,
        sandboxMode: 'workspace-write' as const,
        approvalPolicy: 'never' as const,
        approvalsReviewer: 'user' as const,
        webSearch: 'cached' as const,
        reasoningEffort: 'xhigh',
        daemonAutoStart: true,
        defaultModeRequestUserInput: false,
        preventIdleSleep: false,
        showTurnDetails: false,
      },
    }

    const result = generateWebClientConfig(input)
    expect(result.files).toHaveLength(1)
    const toml = result.files[0]
    expect(toml.filename).toBe('config.toml')
    expect(toml.targetPath).toBe('~/.codex/config.toml')
    expect(toml.content).toContain('model = "gpt-5.4"')
    expect(toml.content).toContain('model_context_window = 540000')
    expect(toml.content).toContain('model_reasoning_effort = "xhigh"')
    expect(toml.content).toContain('sandbox_mode = "workspace-write"')
    expect(toml.content).toContain('approval_policy = "never"')
    expect(toml.content).toContain('approvals_reviewer = "user"')
    expect(toml.content).toContain('web_search = "cached"')
    expect(toml.content).toContain('base_url = "http://nas.local:4141"')
    expect(toml.content).toContain(
      'model_catalog_url = "http://nas.local:4141/models"',
    )
    expect(toml.content).toContain(
      'http_headers = { "x-codex-client" = "codex" }',
    )
    expect(toml.content).toContain('unified_image_budget = false')
    expect(toml.content).toContain('daemon_auto_start = true')
    expect(toml.content).toContain('default_mode_request_user_input = false')
    expect(toml.content).toContain('prevent_idle_sleep = false')
    expect(toml.content).toContain('[tui]\ncollapse_turn_details = true\n')
    const defaults = createDefaultWebClientInput('http://nas.local:4141/')
    expect(defaults.codex.showTurnDetails).toBe(true)
    expect(generateWebClientConfig(defaults).files[0].content).toContain(
      '[tui]\ncollapse_turn_details = false\n',
    )

    expect(result.commands).toHaveLength(2)
    expect(result.commands[0].unix).toContain(
      "export GITHUB_COPILOT_API_KEY='sk-o'\\''brien'",
    )
    expect(result.commands[0].unix).toContain(
      "export COPILOT_API_BASE_URL='http://nas.local:4141'",
    )
    expect(result.commands[0].powershell).toContain(
      "$env:GITHUB_COPILOT_API_KEY = 'sk-o''brien'",
    )
    expect(result.commands[0].powershell).toContain(
      "$env:COPILOT_API_BASE_URL = 'http://nas.local:4141'",
    )
    expect(result.commands[1].kind).toBe('installSkills')
    expect(result.commands[1].unix).toContain('--agent codex')
  })

  test('generates Claude Code settings.json with optional review model and plugin commands', () => {
    const input = {
      ...createDefaultWebClientInput('http://10.0.0.2:4141', 'sk-claude'),
      agent: 'claude' as const,
      model: 'claude-sonnet-4-6',
      claudeAutoCompactWindow: 320000,
      fableModel: 'claude-opus-4-6',
      opusModel: '',
      sonnetModel: '',
      smallModel: 'claude-haiku-4-5',
      reviewModel: 'gpt-5.4',
      nativeToolSearch: true,
      claudePlugins: ['agent-inject', 'tool-search'] as (
        'agent-inject' | 'tool-search'
      )[],
    }

    const result = generateWebClientConfig(input)
    expect(result.files).toHaveLength(1)
    const parsed = JSON.parse(result.files[0].content) as {
      model: string
      env: Record<string, string>
    }
    expect(parsed.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('320000')
    expect(parsed.model).toBe('claude-sonnet-4-6')
    expect(parsed.env.ANTHROPIC_BASE_URL).toBe('http://10.0.0.2:4141')
    expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-claude')
    expect(parsed.env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('claude-opus-4-6')
    expect(parsed.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-sonnet-4-6')
    expect(parsed.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-haiku-4-5')
    expect(parsed.env.CLAUDE_CODE_AUTO_MODE_MODEL).toBe('gpt-5.4')
    expect(parsed.env.ENABLE_TOOL_SEARCH).toBe('true')
    expect(parsed.env.CLAUDE_CODE_USE_VERTEX).toBe('0')

    expect(result.commands.map((c) => c.kind)).toEqual([
      'envVars',
      'claudePlugins',
      'installSkills',
    ])
    expect(result.commands[0].unix).toContain(
      "export COPILOT_API_BASE_URL='http://10.0.0.2:4141'",
    )
    expect(result.commands[0].unix).toContain(
      "export GITHUB_COPILOT_API_KEY='sk-claude'",
    )
    expect(result.commands[0].powershell).toContain(
      "$env:COPILOT_API_BASE_URL = 'http://10.0.0.2:4141'",
    )
    expect(result.commands[0].powershell).toContain(
      "$env:GITHUB_COPILOT_API_KEY = 'sk-claude'",
    )
    expect(result.commands[1].unix).toContain(
      'claude plugin install agent-inject@copilot-api-marketplace --scope user',
    )
    expect(result.commands[1].unix).toContain(
      'claude plugin install tool-search@copilot-api-marketplace --scope user',
    )
    expect(result.commands[2].unix).toContain('--agent claude-code')

    // Without review model or plugins, omits CLAUDE_CODE_AUTO_MODE_MODEL and plugin block.
    const minimal = generateWebClientConfig({
      ...input,
      reviewModel: '',
      nativeToolSearch: false,
      claudePlugins: [],
    })
    const minParsed = JSON.parse(minimal.files[0].content) as {
      env: Record<string, string>
    }
    expect(minParsed.env.CLAUDE_CODE_AUTO_MODE_MODEL).toBeUndefined()
    expect(minParsed.env.ENABLE_TOOL_SEARCH).toBe('false')
    expect(minimal.commands.map((c) => c.kind)).toEqual([
      'envVars',
      'installSkills',
    ])
  })

  test('generates OpenCode, DeepSeek Harness, and AGY CLI configs', () => {
    const base = createDefaultWebClientInput('https://ai.example.com', 'sk-xyz')

    const opencodeWithCtx = generateWebClientConfig({
      ...base,
      agent: 'opencode',
      opencodeAgentContext: true,
    })
    expect(opencodeWithCtx.files).toHaveLength(0)
    expect(opencodeWithCtx.commands[0].unix).toContain(
      'copilot-api-provider.js',
    )
    expect(opencodeWithCtx.commands[0].unix).toContain('agent-context.js')
    expect(opencodeWithCtx.commands[0].powershell).toContain('agent-context.js')
    expect(opencodeWithCtx.commands[1].unix).toContain(
      "export COPILOT_API_URL='https://ai.example.com/v1'",
    )

    const opencodeNoCtx = generateWebClientConfig({
      ...base,
      agent: 'opencode',
      opencodeAgentContext: false,
    })
    expect(opencodeNoCtx.commands[0].unix).not.toContain('agent-context.js')
    expect(opencodeNoCtx.commands[0].powershell).not.toContain(
      'agent-context.js',
    )

    const harness = generateWebClientConfig({
      ...base,
      agent: 'harness',
      harnessProfile: 'dev-profile',
    })
    expect(harness.files[0].filename).toBe('.env')
    expect(harness.files[0].content).toContain(
      'COPILOT_API_BASE_URL=https://ai.example.com',
    )
    expect(harness.files[0].content).toContain('GITHUB_COPILOT_API_KEY=sk-xyz')
    expect(harness.commands[0].unix).toBe(
      'dsh plugin --profile dev-profile add dsh-copilot-api',
    )

    const agyWithStatus = generateWebClientConfig({
      ...base,
      agent: 'agy',
      agyIncludeStatusline: true,
    })
    expect(agyWithStatus.commands.map((c) => c.kind)).toEqual([
      'envVars',
      'verifyGateway',
      'installPlugin',
    ])
    expect(agyWithStatus.commands[0].unix).toContain(
      "export AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'",
    )
    expect(agyWithStatus.commands[0].powershell).not.toContain(
      'SetEnvironmentVariable',
    )
    expect(agyWithStatus.commands[1].powershell).toContain(
      'https://ai.example.com/v1beta/models',
    )
    expect(agyWithStatus.commands[1].powershell).toContain(
      "Authorization = 'Bearer sk-xyz'",
    )
    expect(agyWithStatus.commands[2].unix).toContain('plugin/agy/statusline')

    const agyNoStatus = generateWebClientConfig({
      ...base,
      agent: 'agy',
      agyIncludeStatusline: false,
    })
    expect(agyNoStatus.commands.map((c) => c.kind)).toEqual([
      'envVars',
      'verifyGateway',
    ])
  })

  test('downloadTextFile creates a Blob URL, triggers anchor download, and revokes URL', async () => {
    const dom = await createTestDom()
    const created: string[] = []
    const revoked: string[] = []
    const origCreate = URL.createObjectURL.bind(URL)
    const origRevoke = URL.revokeObjectURL.bind(URL)
    URL.createObjectURL = mock(() => {
      created.push('blob:test-config')
      return 'blob:test-config'
    })
    URL.revokeObjectURL = mock((url: string) => {
      revoked.push(url)
    })
    try {
      downloadTextFile('config.toml', 'model = "gpt-5.4"\n', 10)
      expect(created).toEqual(['blob:test-config'])
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(revoked).toEqual(['blob:test-config'])
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      await dom.cleanup()
    }
  })
})
