import type { ConfigEditorReply } from '@copilot-api/core/config-editor-errors'
import type {
  AdminStatusResponse,
  AppConfigDocument,
  AppConfigSaveResult,
  AppConfigUpdate,
  ModelMappingsConfig,
  ServerAuthInfo,
  ServerKeysConfig,
  ServerKeysConfigUpdate,
} from '@copilot-api/core/types/admin'
import type {
  ApiKeyQuotaUsage,
  GatewayApiKeyConfig,
} from '@copilot-api/core/types/api-key'
import type {
  ModelsDevPricingTemplatesResponse,
  ProviderManagementConfig,
  ProviderManagementUpdate,
  ProviderModelOptions,
  ProviderPricingSnapshot,
} from '@copilot-api/core/types/provider-management'
import { adminJson, adminNullableJson } from './client'

export function createWebConfigAndProvidersAPI() {
  return {
    getModelMappingsConfig: () =>
      adminJson<ModelMappingsConfig>('/admin/config/model-mappings'),
    saveModelMappings: async (
      modelMappings: Record<string, string | string[]>,
    ) => {
      await adminJson('/admin/config/model-mappings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelMappings }),
      })
    },

    getAppConfig: () =>
      adminJson<ConfigEditorReply<AppConfigDocument>>('/admin/config/document'),
    saveAppConfig: (input: AppConfigUpdate) =>
      adminJson<ConfigEditorReply<AppConfigSaveResult>>(
        '/admin/config/document',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        },
      ),
    applyAppConfig: (revision: string) =>
      adminJson<ConfigEditorReply<AppConfigSaveResult>>(
        '/admin/config/document/apply',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ revision }),
        },
      ),

    getProviderManagementConfig: () =>
      adminJson<ProviderManagementConfig>('/admin/providers'),
    saveProviderManagementConfig: (input: ProviderManagementUpdate) =>
      adminJson<ProviderManagementConfig>('/admin/providers', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),
    deleteProviderManagementConfig: (name: string, revision?: string) =>
      adminJson<ProviderManagementConfig>(
        `/admin/providers/${encodeURIComponent(name)}${revision ? `?revision=${encodeURIComponent(revision)}` : ''}`,
        { method: 'DELETE' },
      ),
    getProviderModelOptions: () =>
      adminJson<ProviderModelOptions>('/admin/providers/model-options'),
    getProviderPricing: (provider?: string) =>
      adminJson<ProviderPricingSnapshot>(
        `/admin/providers/pricing${provider ? `?provider=${encodeURIComponent(provider)}` : ''}`,
      ),
    getModelsDevPricingTemplates: (providerId?: string) =>
      adminJson<ModelsDevPricingTemplatesResponse>(
        `/admin/providers/pricing/templates${providerId ? `?provider=${encodeURIComponent(providerId)}` : ''}`,
      ),

    getServerAuthInfo: async (): Promise<ServerAuthInfo> => {
      try {
        const status = await adminJson<AdminStatusResponse>('/admin/status')
        return status.auth
      } catch {
        return { enabled: false }
      }
    },
    getManagedApiKeys: () =>
      adminJson<GatewayApiKeyConfig[]>('/admin/api-keys'),
    saveManagedApiKey: (key: GatewayApiKeyConfig) =>
      adminJson<GatewayApiKeyConfig[]>('/admin/api-keys', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(key),
      }),
    removeManagedApiKey: (id: string) =>
      adminJson<GatewayApiKeyConfig[]>(
        `/admin/api-keys/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      ),
    getApiKeyQuotaUsage: async (): Promise<ApiKeyQuotaUsage[] | null> => {
      const result = await adminNullableJson('/admin/api-keys/usage')
      return Array.isArray(result) ? (result as ApiKeyQuotaUsage[]) : null
    },
    getServerKeys: () =>
      adminJson<ServerKeysConfig>('/admin/api-keys/server-keys'),
    saveServerKeys: (keys: ServerKeysConfigUpdate) =>
      adminJson<ServerKeysConfig>('/admin/api-keys/server-keys', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(keys),
      }),
  }
}
