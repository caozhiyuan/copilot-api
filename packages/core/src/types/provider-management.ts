import type {
  ModelConfig,
  ProviderAccountStrategy,
  ProviderApiKeyStrategy,
} from "./config"
import type {
  BuiltinImagePricingSummary,
  TokenUsagePricingConfig,
} from "./pricing"

export type CustomProviderModel = Omit<ModelConfig, "pricing">

export type CustomModelPatch = {
  [K in keyof CustomProviderModel]:
    CustomProviderModel[K] | (K extends "extraBody" ? never : null)
}

export interface CustomModelDetails {
  fields: Omit<CustomProviderModel, "extraBody">
  hasExtraBody: boolean
  catalog: "listed" | "missing" | "unknown"
}

export type ProviderModelOptions = Record<string, Array<string>>

export type ProviderPricingSource =
  "config" | "models.dev" | "builtin" | "builtin_image" | "none"

export type ProviderPricingCatalogKind = "models.dev" | "builtin"

export interface ProviderModelPricingEntry {
  modelId: string
  configuredPricing?: TokenUsagePricingConfig
  defaultPricing?: TokenUsagePricingConfig
  defaultSource?: Exclude<ProviderPricingSource, "config" | "none">
  defaultCurrency?: string
  builtinImagePricing?: BuiltinImagePricingSummary
  effectiveSource: ProviderPricingSource
  effectiveCurrency: string | null
  effectivePricing?: TokenUsagePricingConfig
}

export interface ProviderPricingInfo {
  name: string
  editable: boolean
  configuredCurrency?: string
  defaultCurrency: string | null
  catalogSource: {
    kind: ProviderPricingCatalogKind
    providerId: string
  } | null
  models: Array<ProviderModelPricingEntry>
}

export interface ProviderPricingSnapshot {
  catalogLoaded: boolean
  exchangeRates?: Record<string, number>
  providers: Record<string, ProviderPricingInfo>
}

export interface ModelsDevPricingTemplateProvider {
  id: string
  name: string
  modelCount: number
}

export interface ModelsDevPricingTemplateModel {
  id: string
  name: string
  pricing: TokenUsagePricingConfig
}

export interface ModelsDevPricingTemplatesResponse {
  catalogLoaded: boolean
  providers: Array<ModelsDevPricingTemplateProvider>
  selectedProvider?: {
    id: string
    name: string
    models: Array<ModelsDevPricingTemplateModel>
  }
}

export interface ProviderManagementConfig {
  configPath: string
  revision?: string
  providers: Array<{
    name: string
    type: string
    enabled: boolean
    supportsCustomModels?: true
    customModelDetails?: Record<string, CustomModelDetails>
    agentsModels?: Array<string>
    apiKeyStrategy?: ProviderApiKeyStrategy
    accountStrategy?: ProviderAccountStrategy
    removable?: boolean
  }>
}

export interface ProviderManagementUpdate {
  revision?: string
  providers?: Record<
    string,
    {
      enabled?: boolean
      customModels?: Record<string, CustomModelPatch | null>
      agentsModels?: Array<string> | null
      apiKeyStrategy?: ProviderApiKeyStrategy
      accountStrategy?: ProviderAccountStrategy
      pricingCurrency?: string | null
      modelPricing?: Record<string, TokenUsagePricingConfig | null>
    }
  >
}
