import type { ModelMappingTarget, ProviderType } from "./config"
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

export type CustomProviderAuthType =
  "authorization" | "x-api-key" | "x-goog-api-key"

export type ProviderAuthTypeInput = CustomProviderAuthType | "__default__"

export type ProviderAuthInput =
  | {
      apiKey: string
      baseUrl?: string
      provider: QuickProviderName
      type?: ProviderType
    }
  | {
      apiKey: string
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
}

export interface ServerKeysConfigUpdate {
  apiKeys?: Array<string>
  isolateApiKeyUsage?: boolean
  // undefined = leave the field untouched, '' or null = remove the admin key
  adminApiKey?: string | null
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
