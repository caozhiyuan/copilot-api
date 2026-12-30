import {
  CLAUDE_ENV_DEFAULTS,
  CODEX_ENABLED_REASONING_EFFORTS,
  CODEX_STATIC_DEFAULTS,
} from '@copilot-api/core/client-presets'
import {
  CLAUDE_AUTO_COMPACT_WINDOW_DEFAULT,
  CLAUDE_AUTO_COMPACT_WINDOW_MIN,
  CODEX_CLIENT_DEFAULTS,
  type ClientPlugin,
  type CodexClientOptions,
} from '../../shared/client-integrations'

export const WEB_CLIENT_AGENTS = [
  'codex',
  'claude',
  'opencode',
  'agy',
  'harness',
] as const

export type WebClientAgent = (typeof WEB_CLIENT_AGENTS)[number]

export const CLIENT_AGENT_LABELS: Record<WebClientAgent, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  opencode: 'OpenCode',
  agy: 'AGY CLI',
  harness: 'DeepSeek Harness',
}

export type ShellPlatform = 'unix' | 'powershell'

export interface GeneratedConfigFile {
  id: string
  filename: string
  targetPath: string
  windowsPath: string
  language: 'toml' | 'json' | 'dotenv'
  content: string
}

export type CommandBlockKind =
  | 'envVars'
  | 'installPlugin'
  | 'claudePlugins'
  | 'verifyGateway'
  | 'installSkills'

export interface GeneratedCommandBlock {
  id: string
  kind: CommandBlockKind
  unix: string
  powershell: string
}

export interface WebClientConfigInput {
  agent: WebClientAgent
  baseUrl: string
  apiKey: string
  model: string
  fableModel: string
  opusModel: string
  sonnetModel: string
  smallModel: string
  reviewModel: string
  nativeToolSearch: boolean
  claudePlugins: ClientPlugin[]
  claudeAutoCompactWindow: number
  codex: CodexClientOptions
  opencodeAgentContext: boolean
  harnessProfile: string
  agyIncludeStatusline: boolean
}

export interface GeneratedAgentConfig {
  agent: WebClientAgent
  files: GeneratedConfigFile[]
  commands: GeneratedCommandBlock[]
}

const DEFAULT_BASE_URL = 'http://localhost:4141'
const DEFAULT_CODEX_MODEL = 'gpt-5.4'
const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-4.6'
const DEFAULT_HARNESS_PROFILE = 'web'

const OPENCODE_PROVIDER_RAW_URL =
  'https://raw.githubusercontent.com/caozhiyuan/copilot-api/dev/plugin/opencode/copilot-api-provider.js'
const OPENCODE_AGENT_CONTEXT_RAW_URL =
  'https://raw.githubusercontent.com/caozhiyuan/copilot-api/dev/plugin/opencode/agent-context.js'
const SKILLS_REPO_URL =
  'https://github.com/caozhiyuan/copilot-api/tree/dev/.agents/skills'
const AGY_STATUSLINE_URL =
  'https://github.com/caozhiyuan/copilot-api/tree/dev/plugin/agy/statusline'
const CLAUDE_MARKETPLACE_URL = 'https://github.com/caozhiyuan/copilot-api.git'

export function sanitizeSingleLine(value: string): string {
  return value.replaceAll(/[\r\n\0]/gu, '').trim()
}

export function normalizeGatewayBaseUrl(raw: string): string {
  const cleaned = sanitizeSingleLine(raw).replace(/\/+$/u, '')
  return cleaned || DEFAULT_BASE_URL
}

export function normalizeGatewayApiKey(raw: string): string {
  return sanitizeSingleLine(raw) || 'dummy'
}

export function sanitizeHarnessProfile(raw: string): string {
  const cleaned = sanitizeSingleLine(raw)
  return /^[\w-]+$/u.test(cleaned) ? cleaned : DEFAULT_HARNESS_PROFILE
}

export function quoteShellSingle(value: string): string {
  const safe = sanitizeSingleLine(value)
  return `'${safe.replaceAll("'", "'\\''")}'`
}

export function quotePowerShellSingle(value: string): string {
  const safe = sanitizeSingleLine(value)
  // PowerShell treats both ASCII apostrophe and Unicode typographic single
  // quotes (U+2018..U+201B) as single-quoted string delimiters.
  return `'${safe.replaceAll(/['\u2018\u2019\u201A\u201B]/gu, '$&$&')}'`
}

export function quoteTomlString(value: string): string {
  return JSON.stringify(sanitizeSingleLine(value))
}

export function formatDotEnvLine(key: string, value: string): string {
  const safe = sanitizeSingleLine(value)
  if (safe && /^[A-Za-z0-9_./:@+-]+$/u.test(safe)) {
    return `${key}=${safe}`
  }
  // Match Node.js node:util parseEnv by choosing an unconflicting quote
  // delimiter. Prefer single quotes, then backticks (neither expands `\n` in
  // parseEnv), before falling back to double quotes.
  if (!safe.includes("'")) {
    return `${key}='${safe}'`
  }
  if (!safe.includes('`')) {
    return `${key}=\`${safe}\``
  }
  if (!safe.includes('"')) {
    return `${key}="${safe}"`
  }
  return `${key}=${safe}`
}

export function createDefaultWebClientInput(
  baseUrl: string,
  apiKey = 'dummy',
): WebClientConfigInput {
  return {
    agent: 'codex',
    baseUrl: normalizeGatewayBaseUrl(baseUrl),
    apiKey: normalizeGatewayApiKey(apiKey),
    model: '',
    fableModel: '',
    opusModel: '',
    sonnetModel: '',
    smallModel: '',
    reviewModel: '',
    nativeToolSearch: false,
    claudePlugins: [],
    claudeAutoCompactWindow: CLAUDE_AUTO_COMPACT_WINDOW_DEFAULT,
    codex: { ...CODEX_CLIENT_DEFAULTS },
    opencodeAgentContext: true,
    harnessProfile: DEFAULT_HARNESS_PROFILE,
    agyIncludeStatusline: true,
  }
}

function buildSkillsCommand(agentFlag: 'codex' | 'claude-code'): string {
  return `npx -y skills@latest add "${SKILLS_REPO_URL}" --global --agent ${agentFlag} --copy --yes --skill copilot-api-web-search copilot-api-imagegen copilot-api-videogen`
}

function buildSkillsEnvBlock(
  id: string,
  baseUrl: string,
  apiKey: string,
): GeneratedCommandBlock {
  const variables = [
    ['COPILOT_API_BASE_URL', baseUrl],
    ['GITHUB_COPILOT_API_KEY', apiKey],
  ]
  return {
    id,
    kind: 'envVars',
    unix: variables
      .map(([name, value]) => `export ${name}=${quoteShellSingle(value)}`)
      .join('\n'),
    powershell: variables
      .flatMap(([name, value]) => [
        `$env:${name} = ${quotePowerShellSingle(value)}`,
        `[Environment]::SetEnvironmentVariable('${name}', ${quotePowerShellSingle(value)}, 'User')`,
      ])
      .join('\n'),
  }
}

function buildCodexConfig(
  input: WebClientConfigInput,
  baseUrl: string,
  apiKey: string,
): GeneratedAgentConfig {
  if (
    !Number.isSafeInteger(input.codex.modelContextWindow)
    || input.codex.modelContextWindow < 1
  )
    throw new Error('invalidInput')
  const model = sanitizeSingleLine(input.model) || DEFAULT_CODEX_MODEL
  const reasoningEffort =
    sanitizeSingleLine(input.codex.reasoningEffort)
    || CODEX_CLIENT_DEFAULTS.reasoningEffort
  const enabledReasoningEfforts =
    CODEX_ENABLED_REASONING_EFFORTS.map(quoteTomlString).join(', ')
  const tomlLines = [
    `model = ${quoteTomlString(model)}`,
    `model_reasoning_effort = ${quoteTomlString(reasoningEffort)}`,
    'model_provider = "copilot_api"',
    `model_reasoning_summary = ${quoteTomlString(CODEX_STATIC_DEFAULTS.modelReasoningSummary)}`,
    `plan_mode_reasoning_effort = ${quoteTomlString(CODEX_STATIC_DEFAULTS.planModeReasoningEffort)}`,
    `model_context_window = ${input.codex.modelContextWindow}`,
    `sandbox_mode = ${quoteTomlString(input.codex.sandboxMode)}`,
    `approval_policy = ${quoteTomlString(input.codex.approvalPolicy)}`,
    `approvals_reviewer = ${quoteTomlString(input.codex.approvalsReviewer)}`,
    `suppress_unstable_features_warning = ${String(CODEX_STATIC_DEFAULTS.suppressUnstableFeaturesWarning)}`,
    `web_search = ${quoteTomlString(input.codex.webSearch)}`,
    `service_tier = ${quoteTomlString(CODEX_STATIC_DEFAULTS.serviceTier)}`,
    '',
    '[model_providers.copilot_api]',
    'name = "OpenAI"',
    `base_url = ${quoteTomlString(baseUrl)}`,
    `model_catalog_url = ${quoteTomlString(`${baseUrl}/models`)}`,
    'env_key = "GITHUB_COPILOT_API_KEY"',
    'requires_openai_auth = true',
    'supports_websockets = false',
    `supports_standalone_web_search = ${String(CODEX_STATIC_DEFAULTS.providerSupportsStandaloneWebSearch)}`,
    'wire_api = "responses"',
    'http_headers = { "x-codex-client" = "codex" }',
    `request_max_retries = ${CODEX_STATIC_DEFAULTS.providerRequestMaxRetries}`,
    `stream_max_retries = ${CODEX_STATIC_DEFAULTS.providerStreamMaxRetries}`,
    `stream_idle_timeout_ms = ${CODEX_STATIC_DEFAULTS.providerStreamIdleTimeoutMs}`,
    '',
    '[features]',
    `remote_compaction_v2 = ${String(CODEX_STATIC_DEFAULTS.featureRemoteCompactionV2)}`,
    `api_key_model_discovery = ${String(CODEX_STATIC_DEFAULTS.featureApiKeyModelDiscovery)}`,
    `default_mode_request_user_input = ${String(input.codex.defaultModeRequestUserInput)}`,
    `standalone_web_search = ${String(CODEX_STATIC_DEFAULTS.featureStandaloneWebSearch)}`,
    `daemon_auto_start = ${String(input.codex.daemonAutoStart)}`,
    `prevent_idle_sleep = ${String(input.codex.preventIdleSleep)}`,
    `defer_mailbox_preemption = ${String(CODEX_STATIC_DEFAULTS.featureDeferMailboxPreemption)}`,
    `instant_interrupt = ${String(CODEX_STATIC_DEFAULTS.featureInstantInterrupt)}`,
    `unified_image_budget = ${String(CODEX_STATIC_DEFAULTS.featureUnifiedImageBudget)}`,
    '',
    '[desktop]',
    `enabled-reasoning-efforts = [${enabledReasoningEfforts}]`,
    '',
    '[tui]',
    `collapse_turn_details = ${String(CODEX_STATIC_DEFAULTS.tuiCollapseTurnDetails)}`,
    '',
    '[analytics]',
    `enabled = ${String(CODEX_STATIC_DEFAULTS.analyticsEnabled)}`,
    '',
  ]

  const skillsCommand = buildSkillsCommand('codex')
  return {
    agent: 'codex',
    files: [
      {
        id: 'codex-config',
        filename: 'config.toml',
        targetPath: '~/.codex/config.toml',
        windowsPath: '%USERPROFILE%\\.codex\\config.toml',
        language: 'toml',
        content: tomlLines.join('\n'),
      },
    ],
    commands: [
      buildSkillsEnvBlock('codex-env', baseUrl, apiKey),
      {
        id: 'codex-skills',
        kind: 'installSkills',
        unix: skillsCommand,
        powershell: skillsCommand,
      },
    ],
  }
}

function buildClaudeConfig(
  input: WebClientConfigInput,
  baseUrl: string,
  apiKey: string,
): GeneratedAgentConfig {
  if (
    !Number.isSafeInteger(input.claudeAutoCompactWindow)
    || input.claudeAutoCompactWindow < CLAUDE_AUTO_COMPACT_WINDOW_MIN
  )
    throw new Error('invalidInput')
  const main = sanitizeSingleLine(input.model) || DEFAULT_CLAUDE_MODEL
  const fable = sanitizeSingleLine(input.fableModel) || main
  const opus = sanitizeSingleLine(input.opusModel) || main
  const sonnet = sanitizeSingleLine(input.sonnetModel) || main
  const small = sanitizeSingleLine(input.smallModel) || main
  const review = sanitizeSingleLine(input.reviewModel)

  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: apiKey,
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
    ANTHROPIC_DEFAULT_FABLE_MODEL: fable,
    ANTHROPIC_DEFAULT_OPUS_MODEL: opus,
    ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: small,
    ...(review ? { CLAUDE_CODE_AUTO_MODE_MODEL: review } : {}),
    ENABLE_TOOL_SEARCH: input.nativeToolSearch ? 'true' : 'false',
    CLAUDE_CODE_USE_VERTEX: '0',
    CLAUDE_CODE_USE_BEDROCK: '0',
    CLAUDE_CODE_USE_FOUNDRY: '0',
    ...CLAUDE_ENV_DEFAULTS,
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(input.claudeAutoCompactWindow),
  }

  const settingsJson = `${JSON.stringify({ model: main, env }, null, 2)}\n`

  const commands = [buildSkillsEnvBlock('claude-env', baseUrl, apiKey)]
  if (input.claudePlugins.length > 0) {
    const pluginCmds = [
      `claude plugin marketplace add ${CLAUDE_MARKETPLACE_URL} --scope user`,
      ...input.claudePlugins.map(
        (plugin) =>
          `claude plugin install ${plugin}@copilot-api-marketplace --scope user`,
      ),
    ].join('\n')
    commands.push({
      id: 'claude-plugins',
      kind: 'claudePlugins',
      unix: pluginCmds,
      powershell: pluginCmds,
    })
  }

  const skillsCommand = buildSkillsCommand('claude-code')
  commands.push({
    id: 'claude-skills',
    kind: 'installSkills',
    unix: skillsCommand,
    powershell: skillsCommand,
  })

  return {
    agent: 'claude',
    files: [
      {
        id: 'claude-settings',
        filename: 'settings.json',
        targetPath: '~/.claude/settings.json',
        windowsPath: '%USERPROFILE%\\.claude\\settings.json',
        language: 'json',
        content: settingsJson,
      },
    ],
    commands,
  }
}

function buildOpenCodeConfig(
  input: WebClientConfigInput,
  baseUrl: string,
  apiKey: string,
): GeneratedAgentConfig {
  const apiUrl = `${baseUrl}/v1`
  const unixInstall = [
    'mkdir -p ~/.config/opencode/plugins',
    `curl -fsSL ${OPENCODE_PROVIDER_RAW_URL} -o ~/.config/opencode/plugins/copilot-api-provider.js`,
    ...(input.opencodeAgentContext ?
      [
        `curl -fsSL ${OPENCODE_AGENT_CONTEXT_RAW_URL} -o ~/.config/opencode/plugins/agent-context.js`,
      ]
    : []),
  ].join('\n')

  const psInstall = [
    'New-Item -ItemType Directory -Force "$HOME/.config/opencode/plugins" | Out-Null',
    `Invoke-WebRequest -Uri '${OPENCODE_PROVIDER_RAW_URL}' -OutFile "$HOME/.config/opencode/plugins/copilot-api-provider.js"`,
    ...(input.opencodeAgentContext ?
      [
        `Invoke-WebRequest -Uri '${OPENCODE_AGENT_CONTEXT_RAW_URL}' -OutFile "$HOME/.config/opencode/plugins/agent-context.js"`,
      ]
    : []),
  ].join('\n')

  return {
    agent: 'opencode',
    files: [],
    commands: [
      {
        id: 'opencode-plugin',
        kind: 'installPlugin',
        unix: unixInstall,
        powershell: psInstall,
      },
      {
        id: 'opencode-env',
        kind: 'envVars',
        unix: [
          `export COPILOT_API_URL=${quoteShellSingle(apiUrl)}`,
          `export GITHUB_COPILOT_API_KEY=${quoteShellSingle(apiKey)}`,
        ].join('\n'),
        powershell: [
          `$env:COPILOT_API_URL = ${quotePowerShellSingle(apiUrl)}`,
          `$env:GITHUB_COPILOT_API_KEY = ${quotePowerShellSingle(apiKey)}`,
          `[Environment]::SetEnvironmentVariable('COPILOT_API_URL', ${quotePowerShellSingle(apiUrl)}, 'User')`,
          `[Environment]::SetEnvironmentVariable('GITHUB_COPILOT_API_KEY', ${quotePowerShellSingle(apiKey)}, 'User')`,
        ].join('\n'),
      },
    ],
  }
}

function buildHarnessConfig(
  input: WebClientConfigInput,
  baseUrl: string,
  apiKey: string,
): GeneratedAgentConfig {
  const profile = sanitizeHarnessProfile(input.harnessProfile)
  const dotenvContent = `${[
    formatDotEnvLine('COPILOT_API_BASE_URL', baseUrl),
    formatDotEnvLine('GITHUB_COPILOT_API_KEY', apiKey),
  ].join('\n')}\n`
  const installCmd = `dsh plugin --profile ${profile} add dsh-copilot-api`

  return {
    agent: 'harness',
    files: [
      {
        id: 'harness-env',
        filename: '.env',
        targetPath: '~/.dsh/.env',
        windowsPath: '%USERPROFILE%\\.dsh\\.env',
        language: 'dotenv',
        content: dotenvContent,
      },
    ],
    commands: [
      {
        id: 'harness-plugin',
        kind: 'installPlugin',
        unix: installCmd,
        powershell: installCmd,
      },
    ],
  }
}

function buildAgyConfig(
  input: WebClientConfigInput,
  baseUrl: string,
  apiKey: string,
): GeneratedAgentConfig {
  const modelsUrl = `${baseUrl}/v1beta/models`
  const commands: GeneratedCommandBlock[] = [
    {
      id: 'agy-env',
      kind: 'envVars',
      unix: [
        `export AGY_LLM_GATEWAY_URL=${quoteShellSingle(baseUrl)}`,
        `export AGY_LLM_GATEWAY_API_KEY=${quoteShellSingle(apiKey)}`,
        "export AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'",
        'agy',
      ].join('\n'),
      powershell: [
        `$env:AGY_LLM_GATEWAY_URL = ${quotePowerShellSingle(baseUrl)}`,
        `$env:AGY_LLM_GATEWAY_API_KEY = ${quotePowerShellSingle(apiKey)}`,
        "$env:AGY_LLM_GATEWAY_WIRE_PROTOCOL = 'genai'",
        'agy',
      ].join('\n'),
    },
    {
      id: 'agy-verify',
      kind: 'verifyGateway',
      unix: `curl -fsS ${quoteShellSingle(modelsUrl)} -H ${quoteShellSingle(`Authorization: Bearer ${apiKey}`)}`,
      powershell: `(Invoke-RestMethod -Uri ${quotePowerShellSingle(modelsUrl)} -Headers @{ Authorization = ${quotePowerShellSingle(`Bearer ${apiKey}`)} }).models | Select-Object name, displayName`,
    },
  ]

  if (input.agyIncludeStatusline) {
    const statuslineCmd = `agy plugin install ${AGY_STATUSLINE_URL}`
    commands.push({
      id: 'agy-statusline',
      kind: 'installPlugin',
      unix: statuslineCmd,
      powershell: statuslineCmd,
    })
  }

  return {
    agent: 'agy',
    files: [],
    commands,
  }
}

export function generateWebClientConfig(
  input: WebClientConfigInput,
): GeneratedAgentConfig {
  const baseUrl = normalizeGatewayBaseUrl(input.baseUrl)
  const apiKey = normalizeGatewayApiKey(input.apiKey)

  switch (input.agent) {
    case 'codex':
      return buildCodexConfig(input, baseUrl, apiKey)
    case 'claude':
      return buildClaudeConfig(input, baseUrl, apiKey)
    case 'opencode':
      return buildOpenCodeConfig(input, baseUrl, apiKey)
    case 'harness':
      return buildHarnessConfig(input, baseUrl, apiKey)
    case 'agy':
      return buildAgyConfig(input, baseUrl, apiKey)
  }
}
