import { loadCachedModelsDevCatalog } from '@copilot-api/runtime/catalog/models-dev-cache'
import { GITHUB_COPILOT_PROVIDER } from '@copilot-api/runtime/providers/github-copilot-provider'
import {
  getProviderManagementConfig,
  type ProviderManagementConfig,
} from '@copilot-api/runtime/config/provider-management'
import { readToken } from './auth'

export async function getDesktopProviderManagementConfig(
  config?: ProviderManagementConfig,
): Promise<ProviderManagementConfig> {
  if (!config) {
    await loadCachedModelsDevCatalog()
    config = getProviderManagementConfig()
  }

  // List saved providers without making availability depend on a network check.
  if (await readToken()) return config

  return {
    ...config,
    providers: config.providers.filter(
      (provider) => provider.name !== GITHUB_COPILOT_PROVIDER,
    ),
  }
}
