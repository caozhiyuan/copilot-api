import {
  CLAUDE_ENV_DEFAULTS,
  CODEX_STATIC_DEFAULTS,
} from '@copilot-api/core/client-presets'
import type { AdminClientModelOption } from '@copilot-api/core/types/admin'

export type ClientId = 'claude' | 'opencode' | 'codex' | 'harness'
export type ClientAgent = ClientId | 'agy'
export type ClientPlugin = 'agent-inject' | 'tool-search'
export const CODEX_SANDBOX_MODES = [
  'danger-full-access',
  'workspace-write',
  'read-only',
] as const
export const CODEX_APPROVAL_POLICIES = ['on-request', 'never'] as const
export const CODEX_APPROVAL_REVIEWERS = ['auto_review', 'user'] as const
export const CODEX_WEB_SEARCH_MODES = [
  'live',
  'indexed',
  'cached',
  'disabled',
] as const
export const CODEX_REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const
export interface CodexClientSettings {
  sandboxMode: string
  /** Null means an existing structured policy managed in config.toml. */
  approvalPolicy: string | null
  approvalsReviewer: string
  webSearch: string
  reasoningEffort: string
  modelContextWindow?: number | string
  daemonAutoStart: boolean
  defaultModeRequestUserInput: boolean
  preventIdleSleep: boolean
  showTurnDetails: boolean
}
export interface CodexClientOptions extends CodexClientSettings {
  sandboxMode: (typeof CODEX_SANDBOX_MODES)[number]
  approvalPolicy: (typeof CODEX_APPROVAL_POLICIES)[number]
  approvalsReviewer: (typeof CODEX_APPROVAL_REVIEWERS)[number]
  webSearch: (typeof CODEX_WEB_SEARCH_MODES)[number]
  modelContextWindow: number
}
export const CODEX_CLIENT_DEFAULTS = {
  sandboxMode: 'danger-full-access',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
  webSearch: 'live',
  reasoningEffort: 'max',
  modelContextWindow: CODEX_STATIC_DEFAULTS.modelContextWindow,
  daemonAutoStart: true,
  defaultModeRequestUserInput: true,
  preventIdleSleep: true,
  showTurnDetails: !CODEX_STATIC_DEFAULTS.tuiCollapseTurnDetails,
} satisfies CodexClientOptions

export const CLAUDE_AUTO_COMPACT_WINDOW_DEFAULT = Number(
  CLAUDE_ENV_DEFAULTS.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
)
export const CLAUDE_AUTO_COMPACT_WINDOW_MIN = 100000

export function parseContextWindow(value: string, min = 1): number | undefined {
  if (!/^\d+$/.test(value)) return undefined
  const tokens = Number(value)
  return Number.isSafeInteger(tokens) && tokens >= min ? tokens : undefined
}

export const CLIENT_ERROR_CODES = [
  'invalidConfig',
  'symlinkConfig',
  'invalidInput',
  'conflict',
  'invalidKey',
  'noBackup',
  'commandMissing',
  'commandFailed',
  'environmentFailed',
  'modelsFailed',
  'operationFailed',
] as const
export type ClientErrorCode = (typeof CLIENT_ERROR_CODES)[number]

export interface ClientSetupInput {
  client: ClientId
  revision: string
  apiKey: string
  profile?: string
  model: string
  fableModel: string
  opusModel: string
  sonnetModel: string
  smallModel: string
  reviewModel: string
  nativeToolSearch: boolean
  agentContext: boolean
  plugins: ClientPlugin[]
  codex?: Partial<CodexClientOptions>
  claudeAutoCompactWindow?: number
}

export interface ClientIntegrationStatus {
  client: ClientId
  configPath: string
  revision: string
  state: 'unconfigured' | 'configured' | 'outdated' | 'error'
  canRestore: boolean
  model: string
  fableModel: string
  opusModel: string
  sonnetModel: string
  smallModel: string
  reviewModel: string
  nativeToolSearch: boolean
  agentContext: boolean
  plugins: ClientPlugin[]
  codex?: CodexClientSettings
  claudeAutoCompactWindow?: string
  error?: string
}

export interface ClientIntegrationsState {
  baseUrl: string
  clients: ClientIntegrationStatus[]
  harnessProfiles: string[]
}

export type ClientModelOption = AdminClientModelOption

export interface ClientSetupResult {
  status: ClientIntegrationStatus
  pluginError?: string
  pluginFailure?: ClientCommandFailure
}

export interface ClientRestoreResult extends ClientIntegrationStatus {
  pluginError?: string
  pluginFailure?: ClientCommandFailure
}

export interface ClientCommandFailure {
  command: string
  exitCode?: string
}
