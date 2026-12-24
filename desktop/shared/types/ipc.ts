import type { TraceQuery } from '../token-usage-filters'
import type { ConfigEditorReply } from '@copilot-api/core/config-editor-errors'
import type {
  AdminAuthMode,
  AdminDiagnosticsResponse,
  AdminStatusResponse,
  AppConfigDocument,
  AppConfigSaveResult,
  AppConfigUpdate,
  AuthResult,
  AuthStatus,
  ClearLogsResponse,
  CodexAccountSummary,
  CodexLoginInput,
  CopilotDeviceCodeInfo,
  CopilotLoginInput,
  CustomProviderAuthType,
  DeviceCodeInfo,
  GatewayHealthResponse,
  GatewayHealthStatus,
  ModelMappingsConfig,
  ModelsDevProviderOption,
  OAuthLoginProvider,
  OAuthLoginSessionSnapshot,
  ProviderAuthInput,
  ProviderAuthTypeInput,
  ProviderDiagnosticStatus,
  ProviderHealthSummary,
  QuickProviderName,
  ResponsesWebSocketPoolDiagnostics,
  ServerAuthInfo,
  ServerKeysConfig,
  ServerKeysConfigUpdate,
  ServerLogRecord,
  UpstreamCooldownEntry,
  UpstreamCooldownReason,
  UsageStoreHealthStatus,
  XaiLoginInput,
} from '@copilot-api/core/types/admin'
import type {
  ApiKeyQuotaCurrency,
  ApiKeyQuotaUsage,
  ClientKeyOption,
  ClientKeyOptions,
  ClientKeyOptionsQuery,
  ClientKeyPage,
  ClientKeyPageQuery,
  GatewayApiKeyConfig,
} from '@copilot-api/core/types/api-key'
import type {
  ModelMappingTarget,
  ProviderType,
} from '@copilot-api/core/types/config'
import type {
  OAuthAccountSummary,
  XaiAuthInfo,
} from '@copilot-api/core/types/oauth'
import type {
  ModelsDevPricingTemplateModel,
  ModelsDevPricingTemplateProvider,
  ModelsDevPricingTemplatesResponse,
  ProviderManagementConfig,
  ProviderManagementUpdate,
  ProviderModelOptions,
  ProviderModelPricingEntry,
  ProviderPricingInfo,
  ProviderPricingSnapshot,
  ProviderPricingSource,
} from '@copilot-api/core/types/provider-management'
import type {
  SubscriptionProvider,
  SubscriptionUsage,
} from '@copilot-api/core/types/subscription-usage'
import type {
  TokenUsageCost,
  TokenUsageEventCost,
  TokenUsagePeriod,
  TokenUsageUpstreamCredential,
} from '@copilot-api/core/types/token-usage'
import type { LangPreference } from '../locales'
import type {
  ClientAgent,
  ClientId,
  ClientIntegrationsState,
  ClientModelOption,
  ClientRestoreResult,
  ClientSetupInput,
  ClientSetupResult,
} from '../client-integrations'
import type {
  CreatedImage,
  ImageCreationInput,
  SaveMediaInput,
  VideoCreationInput,
  VideoCreationResult,
} from './media'

export type {
  AdminDiagnosticsResponse,
  AdminStatusResponse,
  ApiKeyQuotaCurrency,
  ApiKeyQuotaUsage,
  ClientKeyOption,
  ClientKeyOptions,
  ClientKeyOptionsQuery,
  ClientKeyPage,
  ClientKeyPageQuery,
  AppConfigDocument,
  AppConfigSaveResult,
  AppConfigUpdate,
  AuthResult,
  AuthStatus,
  ClearLogsResponse,
  CodexAccountSummary,
  CodexLoginInput,
  CopilotDeviceCodeInfo,
  CopilotLoginInput,
  DeviceCodeInfo,
  GatewayApiKeyConfig,
  GatewayHealthResponse,
  GatewayHealthStatus,
  ModelMappingsConfig,
  ModelsDevPricingTemplateModel,
  ModelsDevPricingTemplateProvider,
  ModelsDevPricingTemplatesResponse,
  ModelsDevProviderOption,
  OAuthLoginProvider,
  OAuthLoginSessionSnapshot,
  ProviderAuthInput,
  ProviderAuthTypeInput,
  ProviderDiagnosticStatus,
  ProviderHealthSummary,
  ProviderManagementConfig,
  ProviderManagementUpdate,
  ProviderModelOptions,
  ProviderModelPricingEntry,
  ProviderPricingInfo,
  ProviderPricingSnapshot,
  ProviderPricingSource,
  ProviderType,
  QuickProviderName,
  ResponsesWebSocketPoolDiagnostics,
  ServerAuthInfo,
  ServerKeysConfig,
  ServerKeysConfigUpdate,
  ServerLogRecord,
  SubscriptionProvider,
  SubscriptionUsage,
  TokenUsageCost,
  TokenUsageEventCost,
  TokenUsagePeriod,
  TokenUsageUpstreamCredential,
  UpstreamCooldownEntry,
  UpstreamCooldownReason,
  UsageStoreHealthStatus,
  XaiAuthInfo,
  XaiLoginInput,
}

export type ClientIntegrationReply<T> = { data: T } | { error: string }
export type DesktopAuthMode = AdminAuthMode
export type ProviderAuthType = CustomProviderAuthType
export type ModelMappingValue = ModelMappingTarget

export interface ServerStatus {
  running: boolean
  restarting?: boolean
  intentional?: boolean
  port?: number
  host?: string
  error?: string
}

export interface TokenUsageTotals {
  request_count: number
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  costs: TokenUsageCost[]
  total_tokens: number
}

export interface TokenUsageModelSummary extends TokenUsageTotals {
  average_first_token_ms: number | null
  output_tokens_per_second: number | null
  model: string
}

export interface TokenUsageSessionSummary extends TokenUsageTotals {
  session_id: string
}

export interface TokenUsageSummary {
  period: TokenUsagePeriod
  range: {
    start_ms: number
    end_ms: number
    start_utc: string
    end_utc: string
  }
  totals: TokenUsageTotals
  byModel: TokenUsageModelSummary[]
  upstreamCredentials?: TokenUsageUpstreamCredential[]
}

export interface TokenUsageDailyBucket {
  date: string
  start_ms: number
  end_ms: number
  totals: TokenUsageTotals
  byModel: TokenUsageModelSummary[]
}

export interface TokenUsageDailySummary {
  period: TokenUsagePeriod
  range: {
    start_ms: number
    end_ms: number
    start_utc: string
    end_utc: string
  }
  totals: TokenUsageTotals
  byModel: TokenUsageModelSummary[]
  days: TokenUsageDailyBucket[]
}

export interface TokenUsageEventRecord {
  request_id: string | null
  first_token_ms: number | null
  duration_ms: number | null
  safeguard_duration_ms?: number | null
  request_outcome: 'completed' | 'cancelled' | 'error' | null
  output_tokens_per_second: number | null
  id: number
  created_at_ms: number
  created_at_utc: string
  trace_id: string
  user_agent: string
  session_id: string
  user_id: string
  upstream_credential?: string | null
  source: 'copilot' | 'provider'
  endpoint: string
  provider_name: string | null
  model: string
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  cost: TokenUsageEventCost | null
  total_tokens: number
}

export interface TokenUsageEventsPage {
  items: TokenUsageEventRecord[]
  page: number
  page_size: number
  period: TokenUsagePeriod
  range: {
    start_ms: number
    end_ms: number
    start_utc: string
    end_utc: string
  }
  total: number
  total_pages: number
}

export interface TokenUsageSessionsPage {
  items: TokenUsageSessionSummary[]
  page: number
  page_size: number
  period: TokenUsagePeriod
  range: {
    start_ms: number
    end_ms: number
    start_utc: string
    end_utc: string
  }
  total: number
  total_pages: number
}

export type ThemePreference = 'light' | 'dark' | 'auto'

export interface AppUpdateStatus {
  phase:
    | 'idle'
    | 'checking'
    | 'not-available'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'installing'
    | 'error'
    | 'disabled'
  currentVersion: string
  manualInstall: boolean
  packageReady?: boolean
  releaseUrl: string
  version?: string
  percent?: number
  error?: string
}

export type DesktopProxyMode = 'system' | 'custom' | 'direct'

export type ServerRuntime = 'bun' | 'node'

export interface BunRuntimeStatus {
  available: boolean
  version?: string
  path?: string
}

export interface DesktopProxySettings {
  mode: DesktopProxyMode
  http_proxy: string
  https_proxy: string
  no_proxy: string
}

export interface DesktopSettings {
  serverRuntime: ServerRuntime
  apiHome: string
  sqliteDbPath: string
  oauthApp: 'default' | 'opencode'
  enterpriseUrl: string
  host: string
  lastPort: number
  launchAtLogin: boolean
  autoStartServer: boolean
  minimizeToTray: boolean
  accountType: 'individual' | 'business' | 'enterprise'
  verbose: boolean
  showToken: boolean
  showCreate: boolean
  language: LangPreference
  theme: ThemePreference
  proxy: DesktopProxySettings
}

// Extend the global window type for the renderer process.
declare global {
  interface Window {
    electronAPI: {
      getAuthStatus: () => Promise<AuthStatus>
      getDeviceCode: () => Promise<DeviceCodeInfo>
      saveToken: (token: string) => Promise<AuthResult>
      checkSavedToken: () => Promise<AuthResult>
      configureProvider: (input: ProviderAuthInput) => Promise<AuthResult>
      getModelsDevProviders: () => Promise<Array<ModelsDevProviderOption>>
      getCopilotAccounts: () => Promise<Array<OAuthAccountSummary>>
      switchCopilotAccount: (accountId: string) => Promise<AuthResult>
      removeCopilotAccount: (accountId: string) => Promise<AuthResult>
      startCopilotLogin: (input?: CopilotLoginInput) => Promise<AuthResult>
      cancelCopilotLogin: () => Promise<boolean>
      onCopilotAuth: (
        callback: (info: CopilotDeviceCodeInfo) => void,
      ) => () => void
      onCopilotLoginSaving: (callback: () => void) => () => void
      getCodexAccounts: () => Promise<Array<CodexAccountSummary>>
      switchCodexAccount: (accountId: string) => Promise<AuthResult>
      removeCodexAccount: (accountId: string) => Promise<AuthResult>
      startCodexLogin: (input?: CodexLoginInput) => Promise<AuthResult>
      cancelCodexLogin: () => Promise<boolean>
      submitCodexCallback?: (callbackUrlOrCode: string) => Promise<void>
      onCodexAuthUrl: (callback: (url: string) => void) => () => void
      onCodexLoginSaving: (callback: () => void) => () => void
      getXaiAccounts: () => Promise<Array<CodexAccountSummary>>
      switchXaiAccount: (accountId: string) => Promise<AuthResult>
      removeXaiAccount: (accountId: string) => Promise<AuthResult>
      startXaiLogin: (input?: XaiLoginInput) => Promise<AuthResult>
      cancelXaiLogin: () => Promise<boolean>
      onXaiAuth: (callback: (info: XaiAuthInfo) => void) => () => void
      onXaiLoginSaving: (callback: () => void) => () => void
      logout: () => Promise<void>
      startServer: (
        port: number,
        authMode?: DesktopAuthMode,
        host?: string,
      ) => Promise<ServerStatus>
      stopServer: () => Promise<void>
      getServerStatus: () => Promise<ServerStatus>
      getSettings: () => Promise<DesktopSettings>
      getBunRuntime: () => Promise<BunRuntimeStatus>
      getAppUpdateStatus: () => Promise<AppUpdateStatus>
      checkAppUpdate: () => Promise<AppUpdateStatus>
      installAppUpdate: () => Promise<AppUpdateStatus>
      openAppUpdatePackage: (showInFolder?: boolean) => Promise<void>
      onAppUpdateStatus: (
        callback: (status: AppUpdateStatus) => void,
      ) => () => void
      saveSettings: (settings: DesktopSettings) => Promise<void>
      previewTheme?: (theme: ThemePreference) => Promise<boolean | undefined>
      getModelMappingsConfig: () => Promise<ModelMappingsConfig>
      getAppConfig: () => Promise<ConfigEditorReply<AppConfigDocument>>
      saveAppConfig: (
        input: AppConfigUpdate,
      ) => Promise<ConfigEditorReply<AppConfigSaveResult>>
      applyAppConfig: (
        revision: string,
      ) => Promise<ConfigEditorReply<AppConfigSaveResult>>
      getProviderManagementConfig: () => Promise<ProviderManagementConfig>
      saveProviderManagementConfig: (
        input: ProviderManagementUpdate,
      ) => Promise<ProviderManagementConfig>
      deleteProviderManagementConfig: (
        name: string,
        revision?: string,
      ) => Promise<ProviderManagementConfig>
      saveModelMappings: (
        modelMappings: Record<string, ModelMappingValue>,
      ) => Promise<void>
      openUrl: (url: string) => Promise<void>
      fetchUsage: () => Promise<unknown>
      fetchSubscriptionUsage: (
        provider: SubscriptionProvider,
      ) => Promise<SubscriptionUsage | null>
      fetchModels: () => Promise<unknown>
      fetchDiagnostics?: () => Promise<AdminDiagnosticsResponse | null>
      getClientIntegrations: (
        agent?: ClientAgent,
      ) => Promise<ClientIntegrationReply<ClientIntegrationsState>>
      getClientModels: (
        client: 'claude' | 'codex',
        apiKeyId?: string,
      ) => Promise<ClientIntegrationReply<ClientModelOption[]>>
      setupClient: (
        input: ClientSetupInput,
      ) => Promise<ClientIntegrationReply<ClientSetupResult>>
      restoreClient: (
        client: ClientId,
        revision: string,
      ) => Promise<ClientIntegrationReply<ClientRestoreResult>>
      openClientConfig: (
        client: ClientId,
      ) => Promise<ClientIntegrationReply<void>>
      createImages: (
        id: string,
        input: ImageCreationInput,
      ) => Promise<CreatedImage[]>
      createVideo: (
        id: string,
        input: VideoCreationInput,
      ) => Promise<VideoCreationResult>
      getVideo: (id: string, requestId: string) => Promise<VideoCreationResult>
      cancelMediaRequest: (id: string) => Promise<void>
      saveMedia: (input: SaveMediaInput) => Promise<boolean>
      getProviderModelOptions: () => Promise<ProviderModelOptions>
      getProviderPricing: (
        provider?: string,
      ) => Promise<ProviderPricingSnapshot>
      getModelsDevPricingTemplates: (
        providerId?: string,
      ) => Promise<ModelsDevPricingTemplatesResponse>
      fetchTokenUsage: (
        period: TokenUsagePeriod,
        apiKeyId?: string,
        upstreamCredential?: TokenUsageUpstreamCredential,
      ) => Promise<unknown>
      fetchTokenUsageDaily: (
        period: TokenUsagePeriod,
        apiKeyId?: string,
        upstreamCredential?: TokenUsageUpstreamCredential,
      ) => Promise<unknown>
      fetchRequestTraces: (query: TraceQuery) => Promise<unknown>
      fetchTokenUsageEvents: (
        period: TokenUsagePeriod,
        page: number,
        pageSize: number,
        apiKeyId?: string,
        upstreamCredential?: TokenUsageUpstreamCredential,
      ) => Promise<unknown>
      fetchTokenUsageSessions: (
        period: TokenUsagePeriod,
        page: number,
        pageSize: number,
        apiKeyId?: string,
        upstreamCredential?: TokenUsageUpstreamCredential,
      ) => Promise<unknown>
      getServerAuthInfo: () => Promise<ServerAuthInfo>
      getManagedApiKeys: () => Promise<GatewayApiKeyConfig[]>
      getManagedApiKey: (id: string) => Promise<GatewayApiKeyConfig>
      getManagedApiKeyOptions: (
        query: ClientKeyOptionsQuery,
      ) => Promise<ClientKeyOptions>
      getManagedApiKeyPage: (
        query: ClientKeyPageQuery,
      ) => Promise<ClientKeyPage>
      saveManagedApiKey: (
        key: GatewayApiKeyConfig,
      ) => Promise<GatewayApiKeyConfig[]>
      removeManagedApiKey: (id: string) => Promise<GatewayApiKeyConfig[]>
      getApiKeyQuotaUsage: (
        ids?: string[],
      ) => Promise<ApiKeyQuotaUsage[] | null>
      getServerKeys: () => Promise<ServerKeysConfig>
      saveServerKeys: (
        keys: ServerKeysConfigUpdate,
      ) => Promise<ServerKeysConfig>
      getLogs: () => Promise<ServerLogRecord[]>
      clearLogs: () => Promise<number>
      onAuthSuccess: (callback: (result: AuthResult) => void) => () => void
      onServerStatus: (callback: (status: ServerStatus) => void) => () => void
      onServerLog: (callback: (log: ServerLogRecord) => void) => () => void
      platform: NodeJS.Platform
      windowReload: () => void
      windowMinimize: () => void
      windowMaximizeToggle: () => void
      windowClose: () => void
      windowQuit: () => void
      windowZoomIn: () => void
      windowZoomOut: () => void
      windowZoomReset: () => void
      windowIsMaximized: () => Promise<boolean>
      onWindowMaximizeChange: (
        callback: (maximized: boolean) => void,
      ) => () => void
    }
  }
}
