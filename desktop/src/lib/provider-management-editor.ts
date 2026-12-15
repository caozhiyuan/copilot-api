import type {
  ProviderAccountStrategy,
  ProviderApiKeyStrategy,
} from '@copilot-api/core/types/config'
import type {
  ProviderManagementConfig,
  ProviderManagementUpdate,
} from '../../shared/types/ipc'
import type { CustomProviderModel } from '@copilot-api/core/types/provider-management'
import type { ProviderPricingDraft } from './provider-pricing-editor'

export type ModelSelectionMode = 'auto' | 'selected' | 'none'
export interface ProviderDraft {
  name: string
  type: string
  enabled: boolean
  apiKeyStrategy?: ProviderApiKeyStrategy
  accountStrategy?: ProviderAccountStrategy
  removable?: boolean
  mode: ModelSelectionMode
  models: string
  customModels?: Record<string, CustomProviderModel>
}

export function createProviderDrafts(
  config: ProviderManagementConfig,
): ProviderDraft[] {
  return config.providers.map((provider) => ({
    name: provider.name,
    type: provider.type,
    enabled: provider.enabled,
    apiKeyStrategy: provider.apiKeyStrategy,
    accountStrategy: provider.accountStrategy,
    removable: provider.removable,
    ...(provider.supportsCustomModels ? { customModels: {} } : {}),
    mode:
      provider.agentsModels === undefined ? 'auto'
      : provider.agentsModels.length ? 'selected'
      : 'none',
    models: provider.agentsModels?.join('\n') ?? '',
  }))
}

export function buildProviderManagementUpdate(
  drafts: ProviderDraft[],
  original: ProviderManagementConfig,
  pricingDrafts: Record<string, ProviderPricingDraft> = {},
): ProviderManagementUpdate {
  const providers: NonNullable<ProviderManagementUpdate['providers']> = {}
  for (const draft of drafts) {
    const previous = original.providers.find(
      (provider) => provider.name === draft.name,
    )
    if (!previous) throw new Error(`Provider '${draft.name}' is not configured`)
    const models = [
      ...new Set(
        draft.models
          .split(/\r?\n/u)
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ]
    if (draft.mode === 'selected' && models.length === 0) {
      throw new Error(`Enter at least one model ID for '${draft.name}'.`)
    }
    const agentsModels =
      draft.mode === 'auto' ? null
      : draft.mode === 'none' ? []
      : models
    const update: NonNullable<ProviderManagementUpdate['providers']>[string] =
      {}
    if (draft.enabled !== previous.enabled) update.enabled = draft.enabled
    if (
      draft.apiKeyStrategy !== undefined
      && draft.apiKeyStrategy !== previous.apiKeyStrategy
    ) {
      update.apiKeyStrategy = draft.apiKeyStrategy
    }
    if (
      draft.accountStrategy !== undefined
      && draft.accountStrategy !== previous.accountStrategy
    ) {
      update.accountStrategy = draft.accountStrategy
    }
    if (
      JSON.stringify(agentsModels)
      !== JSON.stringify(previous.agentsModels ?? null)
    ) {
      update.agentsModels = agentsModels
    }
    if (draft.customModels && Object.keys(draft.customModels).length)
      update.customModels = draft.customModels
    const pricingDraft = pricingDrafts[draft.name]
    if (pricingDraft) {
      if (pricingDraft.pricingCurrency !== undefined) {
        update.pricingCurrency = pricingDraft.pricingCurrency
      }
      if (Object.keys(pricingDraft.modelPricing).length > 0) {
        update.modelPricing = { ...pricingDraft.modelPricing }
      }
    }
    if (Object.keys(update).length > 0) providers[draft.name] = update
  }
  return {
    ...(original.revision ? { revision: original.revision } : {}),
    ...(Object.keys(providers).length > 0 ? { providers } : {}),
  }
}
