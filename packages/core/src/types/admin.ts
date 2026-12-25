import type {
  ModelMappingTarget,
  ProviderAuthType,
  ProviderType,
} from "./config"
import type { OAuthAccountSummary, XaiAuthInfo } from "./oauth"

export type AdminAuthMode = "copilot" | "provider" | "none"

export interface DeviceCodeInfo {
  device_code: string
  user_code: string
  verification_uri: string
  expires_in: number
  interval: number
}

export type CopilotDeviceCodeInfo = Pick<
  DeviceCodeInfo,
  "user_code" | "verification_uri"
>

export interface AuthResult {
  success: boolean
  mode?: AdminAuthMode
  providers?: Array<string>
  error?: string
  cancelled?: boolean
}

export interface AuthStatus extends AuthResult {
  mode: AdminAuthMode
  copilotExternalSource?: "cli" | "env"
}

export type CodexAccountSummary = OAuthAccountSummary

export interface CodexLoginInput {
  alias?: string
  callbackUrlOrCode?: string
}

export interface XaiLoginInput {
  alias?: string
}

export interface CopilotLoginInput {
  alias?: string
}

export type OAuthLoginProvider = "copilot" | "codex" | "xai"

export type OAuthLoginSessionStatus =
  "starting" | "pending" | "saving" | "succeeded" | "failed" | "cancelled"

export interface CodexAuthSessionInfo {
  url: string
  callbackMode: "local-or-manual" | "manual-only"
}

export interface OAuthLoginSessionSnapshot {
  id: string
  provider: OAuthLoginProvider
  status: OAuthLoginSessionStatus
  copilotAuth?: CopilotDeviceCodeInfo
  codexAuth?: CodexAuthSessionInfo
  xaiAuth?: XaiAuthInfo
  result?: AuthResult
  error?: string
}

export type QuickProviderName =
  "opencode-go" | "kimi" | "deepseek" | "dashscope" | "openrouter"

export type CustomProviderAuthType = Exclude<ProviderAuthType, "oauth2">

export type ProviderAuthTypeInput = CustomProviderAuthType | "__default__"

export type ProviderAuthInput =
  | {
      apiKey: string
      baseUrl?: string
      provider: QuickProviderName
      type?: ProviderType
    }
  | {
      apiKey?: string
      authType?: ProviderAuthTypeInput
      baseUrl: string
      name: string
      provider: "custom"
      type: ProviderType
      modelsDevProviderId?: string
    }

export interface ModelsDevProviderOption {
  id: string
  name: string
  api: string
  type: ProviderType
}

export interface ServerAuthInfo {
  enabled: boolean
  headerName?: string
  headerValue?: string
}

export interface AdminStatusResponse {
  ok: boolean
  running: boolean
  port: number
  networkExposed: boolean
  auth: ServerAuthInfo
}

export interface ServerKeysConfig {
  apiKeys: Array<string>
  adminApiKey: string
  isolateApiKeyUsage?: boolean
  exchangeRates?: Record<string, number>
}

export interface ServerKeysConfigUpdate {
  apiKeys?: Array<string>
  isolateApiKeyUsage?: boolean
  // undefined = leave the field untouched, '' or null = remove the admin key
  adminApiKey?: string | null
  // undefined = leave untouched, null or {} = clear overrides and fall back to defaults
  exchangeRates?: Record<string, number> | null
}

export interface ServerLogRecord {
  sequence: number
  text: string
}

export interface ClearLogsResponse {
  watermark: number
}

export interface ModelMappingsConfig {
  configPath: string
  modelMappings: Record<string, ModelMappingTarget>
}

export interface AppConfigDocument {
  /** Only the explicitly supported non-secret form fields are present. */
  formOnly?: true
  configPath: string
  content: string
  revision: string
  defaultContent: string
}

export interface AppConfigUpdate {
  content: string
  revision: string
}

export interface AppConfigSaveResult extends AppConfigDocument {
  saved: true
  applied: boolean
  refreshError?: string
}

export interface AdminClientModelOption {
  id: string
  name: string
  reasoningEfforts?: Array<string>
}

export type GatewayHealthStatus = "ok" | "degraded"

export type UsageStoreHealthStatus = "ok" | "degraded" | "disabled" | "closing"

export interface GatewayHealthResponse {
  status: GatewayHealthStatus
  uptimeSeconds: number
  startedAt: string
  usageStore: {
    enabled: boolean
    status: UsageStoreHealthStatus
  }
}

export type UpstreamCooldownReason = "auth" | "rate_limit" | "transient"

export interface UpstreamCooldownEntry {
  scope: string
  provider?: string
  candidateId: string
  reason: UpstreamCooldownReason
  status?: number
  strikes: number
  until: number
  remainingMs: number
}

export interface ResponsesWebSocketPoolDiagnostics {
  idleConnections: number
  activeRequests: number
  maxIdleConnections: number
  totalPooledRequests: number
}

export type ProviderDiagnosticStatus =
  "healthy" | "degraded" | "cooling" | "disabled"

export interface ProviderHealthSummary {
  name: string
  type: string
  enabled: boolean
  status: ProviderDiagnosticStatus
  credentialCount: number
  coolingCredentials: number
  nextRecoveryMs: number | null
  activeCooldowns: Array<UpstreamCooldownEntry>
}

export interface AdminDiagnosticsResponse {
  status: GatewayHealthStatus
  timestamp: string
  uptimeSeconds: number
  startedAt: string
  usageStore: {
    enabled: boolean
    status: UsageStoreHealthStatus
  }
  websocketPool: ResponsesWebSocketPoolDiagnostics
  cooldowns: {
    activeCount: number
    sessionPinCount: number
    entries: Array<UpstreamCooldownEntry>
  }
  providers: Array<ProviderHealthSummary>
}
