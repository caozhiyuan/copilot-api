import { contextBridge, ipcRenderer } from 'electron'
import {
  tokenUsageFilterArgs,
  type TraceQuery,
} from '../shared/token-usage-filters'
import type {
  AppUpdateStatus,
  ClientKeyOptionsQuery,
  ClientKeyPageQuery,
  CopilotDeviceCodeInfo,
  ServerLogRecord,
  ThemePreference,
  TokenUsageUpstreamCredential,
  XaiAuthInfo,
} from '../shared/types/ipc'
import type {
  ImageCreationInput,
  SaveMediaInput,
  VideoCreationInput,
} from '../shared/types/media'

contextBridge.exposeInMainWorld('electronAPI', {
  getAuthStatus: () => ipcRenderer.invoke('auth:get-status'),
  getDeviceCode: () => ipcRenderer.invoke('auth:get-device-code'),
  saveToken: (token: string) => ipcRenderer.invoke('auth:save-token', token),
  checkSavedToken: () => ipcRenderer.invoke('auth:check-saved'),
  configureProvider: (input: unknown) =>
    ipcRenderer.invoke('auth:configure-provider', input),
  getModelsDevProviders: () =>
    ipcRenderer.invoke('auth:get-models-dev-providers'),
  getCopilotAccounts: () => ipcRenderer.invoke('auth:get-copilot-accounts'),
  switchCopilotAccount: (accountId: string) =>
    ipcRenderer.invoke('auth:switch-copilot-account', accountId),
  removeCopilotAccount: (accountId: string) =>
    ipcRenderer.invoke('auth:remove-copilot-account', accountId),
  startCopilotLogin: (input?: unknown) =>
    ipcRenderer.invoke('auth:start-copilot-login', input),
  cancelCopilotLogin: () => ipcRenderer.invoke('auth:cancel-copilot-login'),
  onCopilotAuth: (callback: (info: CopilotDeviceCodeInfo) => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      info: CopilotDeviceCodeInfo,
    ) => callback(info)
    ipcRenderer.on('auth:copilot-code', handler)
    return () => ipcRenderer.off('auth:copilot-code', handler)
  },
  onCopilotLoginSaving: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on('auth:copilot-saving', handler)
    return () => ipcRenderer.off('auth:copilot-saving', handler)
  },
  getCodexAccounts: () => ipcRenderer.invoke('auth:get-codex-accounts'),
  switchCodexAccount: (accountId: string) =>
    ipcRenderer.invoke('auth:switch-codex-account', accountId),
  removeCodexAccount: (accountId: string) =>
    ipcRenderer.invoke('auth:remove-codex-account', accountId),
  startCodexLogin: (input?: unknown) =>
    ipcRenderer.invoke('auth:start-codex-login', input),
  cancelCodexLogin: () => ipcRenderer.invoke('auth:cancel-codex-login'),
  onCodexAuthUrl: (callback: (url: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, url: string) =>
      callback(url)
    ipcRenderer.on('auth:codex-url', handler)
    return () => ipcRenderer.off('auth:codex-url', handler)
  },
  onCodexLoginSaving: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on('auth:codex-saving', handler)
    return () => ipcRenderer.off('auth:codex-saving', handler)
  },
  getXaiAccounts: () => ipcRenderer.invoke('auth:get-xai-accounts'),
  switchXaiAccount: (accountId: string) =>
    ipcRenderer.invoke('auth:switch-xai-account', accountId),
  removeXaiAccount: (accountId: string) =>
    ipcRenderer.invoke('auth:remove-xai-account', accountId),
  startXaiLogin: (input?: unknown) =>
    ipcRenderer.invoke('auth:start-xai-login', input),
  cancelXaiLogin: () => ipcRenderer.invoke('auth:cancel-xai-login'),
  onXaiAuth: (callback: (info: XaiAuthInfo) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, info: XaiAuthInfo) =>
      callback(info)
    ipcRenderer.on('auth:xai-code', handler)
    return () => ipcRenderer.off('auth:xai-code', handler)
  },
  onXaiLoginSaving: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on('auth:xai-saving', handler)
    return () => ipcRenderer.off('auth:xai-saving', handler)
  },
  logout: () => ipcRenderer.invoke('auth:logout'),

  startServer: (port: number, authMode?: string, host?: string) =>
    ipcRenderer.invoke('server:start', port, authMode, host),
  stopServer: () => ipcRenderer.invoke('server:stop'),
  getServerStatus: () => ipcRenderer.invoke('server:get-status'),

  getSettings: () => ipcRenderer.invoke('settings:get'),
  getBunRuntime: () => ipcRenderer.invoke('settings:get-bun-runtime'),
  getAppUpdateStatus: () => ipcRenderer.invoke('update:get-status'),
  checkAppUpdate: () => ipcRenderer.invoke('update:check'),
  installAppUpdate: () => ipcRenderer.invoke('update:install'),
  openAppUpdatePackage: (showInFolder = false) =>
    ipcRenderer.invoke('update:open-package', showInFolder),
  onAppUpdateStatus: (callback: (status: AppUpdateStatus) => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      status: AppUpdateStatus,
    ) => callback(status)
    ipcRenderer.on('update:status', handler)
    return () => ipcRenderer.off('update:status', handler)
  },
  saveSettings: (settings: unknown) =>
    ipcRenderer.invoke('settings:save', settings),
  previewTheme: (theme: ThemePreference) =>
    ipcRenderer.invoke('settings:preview-theme', theme),
  getModelMappingsConfig: () => ipcRenderer.invoke('config:get-model-mappings'),
  getAppConfig: () => ipcRenderer.invoke('config:get-document'),
  saveAppConfig: (input: unknown) =>
    ipcRenderer.invoke('config:save-document', input),
  applyAppConfig: (revision: string) =>
    ipcRenderer.invoke('config:apply-document', revision),
  getProviderManagementConfig: () =>
    ipcRenderer.invoke('config:get-provider-management'),
  getProviderModelOptions: () =>
    ipcRenderer.invoke('config:get-provider-model-options'),
  getProviderPricing: (provider?: string) =>
    ipcRenderer.invoke('config:get-provider-pricing', provider),
  getModelsDevPricingTemplates: (providerId?: string) =>
    ipcRenderer.invoke('config:get-models-dev-pricing-templates', providerId),
  saveProviderManagementConfig: (input: unknown) =>
    ipcRenderer.invoke('config:save-provider-management', input),
  deleteProviderManagementConfig: (name: string, revision?: string) =>
    ipcRenderer.invoke('config:delete-provider-management', name, revision),
  saveModelMappings: (modelMappings: Record<string, string | string[]>) =>
    ipcRenderer.invoke('config:save-model-mappings', modelMappings),

  openUrl: (url: string) => ipcRenderer.invoke('shell:open-url', url),

  fetchUsage: () => ipcRenderer.invoke('server:fetch-usage'),
  fetchSubscriptionUsage: (
    provider: 'github-copilot' | 'codex' | 'xai' | 'opencode-go',
    accountId?: string,
  ) =>
    ipcRenderer.invoke('server:fetch-subscription-usage', provider, accountId),
  fetchModels: () => ipcRenderer.invoke('server:fetch-models'),
  fetchDiagnostics: () => ipcRenderer.invoke('server:fetch-diagnostics'),
  getClientIntegrations: (agent?: string) =>
    ipcRenderer.invoke('clients:get-state', agent),
  getClientModels: (client: string, apiKeyId?: string) =>
    ipcRenderer.invoke(
      'clients:get-models',
      client,
      ...(apiKeyId === undefined ? [] : [apiKeyId]),
    ),
  setupClient: (input: unknown) => ipcRenderer.invoke('clients:setup', input),
  restoreClient: (client: string, revision: string) =>
    ipcRenderer.invoke('clients:restore', client, revision),
  openClientConfig: (client: string) =>
    ipcRenderer.invoke('clients:open-config', client),
  createImages: (id: string, input: ImageCreationInput) =>
    ipcRenderer.invoke('media:create-images', id, input),
  createVideo: (id: string, input: VideoCreationInput) =>
    ipcRenderer.invoke('media:create-video', id, input),
  getVideo: (id: string, requestId: string) =>
    ipcRenderer.invoke('media:get-video', id, requestId),
  cancelMediaRequest: (id: string) => ipcRenderer.invoke('media:cancel', id),
  saveMedia: (input: SaveMediaInput) => ipcRenderer.invoke('media:save', input),
  fetchTokenUsage: (
    period: string,
    apiKeyId?: string,
    upstreamCredential?: TokenUsageUpstreamCredential,
  ) =>
    ipcRenderer.invoke(
      'server:fetch-token-usage',
      period,
      ...tokenUsageFilterArgs(apiKeyId, upstreamCredential),
    ),
  fetchTokenUsageDaily: (
    period: string,
    apiKeyId?: string,
    upstreamCredential?: TokenUsageUpstreamCredential,
  ) =>
    ipcRenderer.invoke(
      'server:fetch-token-usage-daily',
      period,
      ...tokenUsageFilterArgs(apiKeyId, upstreamCredential),
    ),
  fetchRequestTraces: (query: TraceQuery) =>
    ipcRenderer.invoke('server:fetch-request-traces', query),
  fetchTokenUsageEvents: (
    period: string,
    page: number,
    pageSize: number,
    apiKeyId?: string,
    upstreamCredential?: TokenUsageUpstreamCredential,
  ) =>
    ipcRenderer.invoke(
      'server:fetch-token-usage-events',
      period,
      page,
      pageSize,
      ...tokenUsageFilterArgs(apiKeyId, upstreamCredential),
    ),
  fetchTokenUsageSessions: (
    period: string,
    page: number,
    pageSize: number,
    apiKeyId?: string,
    upstreamCredential?: TokenUsageUpstreamCredential,
  ) =>
    ipcRenderer.invoke(
      'server:fetch-token-usage-sessions',
      period,
      page,
      pageSize,
      ...tokenUsageFilterArgs(apiKeyId, upstreamCredential),
    ),
  getServerAuthInfo: () => ipcRenderer.invoke('server:get-auth-info'),
  getManagedApiKeys: () => ipcRenderer.invoke('auth:get-managed-api-keys'),
  getManagedApiKey: (id: string) =>
    ipcRenderer.invoke('auth:get-managed-api-key', id),
  getManagedApiKeyOptions: (query: ClientKeyOptionsQuery) =>
    ipcRenderer.invoke('auth:get-managed-api-key-options', query),
  getManagedApiKeyPage: (query: ClientKeyPageQuery) =>
    ipcRenderer.invoke('auth:get-managed-api-key-page', query),
  saveManagedApiKey: (key: unknown) =>
    ipcRenderer.invoke('auth:save-managed-api-key', key),
  removeManagedApiKey: (id: string) =>
    ipcRenderer.invoke('auth:remove-managed-api-key', id),
  getApiKeyQuotaUsage: (ids?: string[]) =>
    ipcRenderer.invoke('auth:get-api-key-quota-usage', ids),
  getServerKeys: () => ipcRenderer.invoke('auth:get-server-keys'),
  saveServerKeys: (keys: unknown) =>
    ipcRenderer.invoke('auth:save-server-keys', keys),
  getLogs: () => ipcRenderer.invoke('server:get-logs'),
  clearLogs: () => ipcRenderer.invoke('server:clear-logs'),

  onAuthSuccess: (callback: (result: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, result: unknown) =>
      callback(result)
    ipcRenderer.on('auth:success', handler)
    return () => ipcRenderer.off('auth:success', handler)
  },

  onServerStatus: (callback: (status: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: unknown) =>
      callback(status)
    ipcRenderer.on('server:status', handler)
    return () => ipcRenderer.off('server:status', handler)
  },

  onServerLog: (callback: (log: ServerLogRecord) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, log: ServerLogRecord) =>
      callback(log)
    ipcRenderer.on('server:log', handler)
    return () => ipcRenderer.off('server:log', handler)
  },

  platform: process.platform,
  windowReload: () => ipcRenderer.send('window:reload'),
  windowMinimize: () => ipcRenderer.send('window:minimize'),
  windowMaximizeToggle: () => ipcRenderer.send('window:maximize-toggle'),
  windowClose: () => ipcRenderer.send('window:close'),
  windowQuit: () => ipcRenderer.send('window:quit'),
  windowZoomIn: () => ipcRenderer.send('window:zoom-in'),
  windowZoomOut: () => ipcRenderer.send('window:zoom-out'),
  windowZoomReset: () => ipcRenderer.send('window:zoom-reset'),
  windowIsMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  onWindowMaximizeChange: (callback: (maximized: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, maximized: boolean) =>
      callback(maximized)
    ipcRenderer.on('window:maximize-changed', handler)
    return () => ipcRenderer.off('window:maximize-changed', handler)
  },
})
