import {
  CODEX_BUILTIN_IMAGE_PRICING,
  hasBuiltinCodexImagePricing,
  hasPricingRate,
  isPricingManagedProvider,
  normalizePricingCurrency,
  resolveProviderDefaultCurrency,
  stripEmptyPricingFields,
} from "@copilot-api/core/pricing"
import type { AppConfig, ProviderConfig } from "@copilot-api/core/types/config"
import type { TokenUsagePricingConfig } from "@copilot-api/core/types/pricing"
import type {
  ModelsDevPricingTemplatesResponse,
  ProviderModelPricingEntry,
  ProviderPricingCatalogKind,
  ProviderPricingInfo,
  ProviderPricingSnapshot,
} from "@copilot-api/core/types/provider-management"

import {
  getExchangeRates,
  readEditableConfigFromDisk,
} from "../config/config-store"
import { GITHUB_COPILOT_PROVIDER } from "../providers/github-copilot-provider"
import {
  builtinProviderModelRegistry,
  getBuiltinProviderImageModelRecords,
} from "./builtin-provider-models"
import {
  getModelsDevModelPricing,
  getModelsDevPricingTemplateModels,
  getModelsDevPricingTemplateProviders,
  getModelsDevProviderModelIds,
  getOpencodeGoModelConfig,
  getOpencodeGoModelIds,
  hasModelsDevCatalog,
  loadCachedModelsDevCatalog,
} from "./models-dev-cache"
import {
  isProviderModelVisible,
  resolveProviderModelsDevId,
  usesModelsDevModelCatalog,
} from "./provider-model-catalog"

type CatalogProviderRef = Pick<
  ProviderConfig,
  "baseUrl" | "modelsDevProviderId"
>

export interface ResolvedDefaultModelPricing {
  pricing?: TokenUsagePricingConfig
  builtinImagePricing?: typeof CODEX_BUILTIN_IMAGE_PRICING
  source: "models.dev" | "builtin" | "builtin_image"
  currency: string
}

function hasEffectivePricingRates(
  pricing: TokenUsagePricingConfig | null | undefined,
): pricing is TokenUsagePricingConfig {
  if (!pricing) return false
  return (
    hasPricingRate(pricing)
    || Boolean(pricing.tiers?.some((tier) => hasPricingRate(tier)))
  )
}

export function resolveBuiltinCodexPricingModelId(model: string): string {
  return model.trim().toLowerCase() === "gpt-5.6" ? "gpt-5.6-sol" : model
}

export function resolveProviderCatalogSource(
  providerName: string,
  provider?: CatalogProviderRef | null,
): { kind: ProviderPricingCatalogKind; providerId: string } | null {
  const normalized = providerName.trim().toLowerCase()
  if (normalized === "codex") {
    return { kind: "builtin", providerId: "codex" }
  }
  if (normalized === "opencode-go") {
    return { kind: "models.dev", providerId: "opencode-go" }
  }
  if (
    provider?.modelsDevProviderId
    || usesModelsDevModelCatalog(providerName)
  ) {
    return {
      kind: "models.dev",
      providerId: resolveProviderModelsDevId(providerName, provider),
    }
  }
  return null
}

export function resolveProviderDefaultModelPricing(
  providerName: string,
  modelId: string,
  provider?: CatalogProviderRef | null,
): ResolvedDefaultModelPricing | null {
  const normalized = providerName.trim().toLowerCase()

  if (normalized === "opencode-go") {
    const pricing = getOpencodeGoModelConfig(modelId)?.pricing
    if (hasEffectivePricingRates(pricing)) {
      return {
        pricing: stripEmptyPricingFields(pricing),
        source: "models.dev",
        currency: "USD",
      }
    }
    return null
  }

  if (
    provider?.modelsDevProviderId
    || usesModelsDevModelCatalog(providerName)
  ) {
    const pricing = getModelsDevModelPricing(
      resolveProviderModelsDevId(providerName, provider),
      modelId,
    )
    if (hasEffectivePricingRates(pricing)) {
      return {
        pricing: stripEmptyPricingFields(pricing),
        source: "models.dev",
        currency: "USD",
      }
    }
  }

  if (normalized === "codex" && hasBuiltinCodexImagePricing(modelId)) {
    return {
      builtinImagePricing: CODEX_BUILTIN_IMAGE_PRICING,
      source: "builtin_image",
      currency: "USD",
    }
  }

  const builtinModelId =
    normalized === "codex" ?
      resolveBuiltinCodexPricingModelId(modelId)
    : modelId
  const builtinPricing = builtinProviderModelRegistry.getModelConfig(
    providerName,
    builtinModelId,
  )?.pricing
  if (hasEffectivePricingRates(builtinPricing)) {
    return {
      pricing: stripEmptyPricingFields(builtinPricing),
      source: "builtin",
      currency: resolveProviderDefaultCurrency(providerName) ?? "USD",
    }
  }

  return null
}

function buildProviderPricingInfo(
  name: string,
  provider: ProviderConfig,
): ProviderPricingInfo {
  const editable = isPricingManagedProvider(name)
  const configuredCurrency =
    normalizePricingCurrency(provider.pricingCurrency) ?? undefined
  const defaultCurrency = resolveProviderDefaultCurrency(name)

  if (!editable) {
    return {
      name,
      editable: false,
      ...(configuredCurrency ? { configuredCurrency } : {}),
      defaultCurrency: defaultCurrency ?? "USD",
      catalogSource: null,
      models: [],
    }
  }

  const catalogSource = resolveProviderCatalogSource(name, provider)
  const configuredModelIds = Object.keys(provider.models ?? {})
  const agentModelIds = (provider.agentsModels ?? [])
    .map((id) => id.trim())
    .filter(Boolean)
  const builtinIds =
    name.trim().toLowerCase() === "codex" ?
      [
        ...builtinProviderModelRegistry.getModelIds("codex"),
        ...getBuiltinProviderImageModelRecords("codex")
          .map((record) => record.id)
          .filter((id): id is string => typeof id === "string"),
      ]
    : []
  const catalogIds =
    catalogSource?.kind === "models.dev" ?
      catalogSource.providerId === "opencode-go" ?
        getOpencodeGoModelIds()
      : getModelsDevProviderModelIds(catalogSource.providerId)
    : []

  const allModelIds = [
    ...new Set([
      ...configuredModelIds,
      ...agentModelIds,
      ...builtinIds,
      ...catalogIds,
    ]),
  ]
    .filter((modelId) => {
      const hasConfiguredOverride = hasEffectivePricingRates(
        provider.models?.[modelId]?.pricing,
      )
      return (
        hasConfiguredOverride || isProviderModelVisible(name, modelId, provider)
      )
    })
    .sort((left, right) => left.localeCompare(right, "en"))

  const configuredEffectiveCurrency = configuredCurrency ?? defaultCurrency
  const models: Array<ProviderModelPricingEntry> = allModelIds.map(
    (modelId) => {
      const rawConfigured = provider.models?.[modelId]?.pricing
      const configuredPricing =
        hasEffectivePricingRates(rawConfigured) ?
          stripEmptyPricingFields(rawConfigured)
        : undefined
      const defaultResolved = resolveProviderDefaultModelPricing(
        name,
        modelId,
        provider,
      )

      const entry: ProviderModelPricingEntry = {
        modelId,
        ...(configuredPricing ? { configuredPricing } : {}),
        ...(defaultResolved?.pricing ?
          { defaultPricing: defaultResolved.pricing }
        : {}),
        ...(defaultResolved ?
          {
            defaultSource: defaultResolved.source,
            defaultCurrency: defaultResolved.currency,
          }
        : {}),
        ...(defaultResolved?.builtinImagePricing ?
          { builtinImagePricing: defaultResolved.builtinImagePricing }
        : {}),
        effectiveSource:
          configuredPricing ? "config" : (defaultResolved?.source ?? "none"),
        effectiveCurrency:
          configuredPricing ? configuredEffectiveCurrency
          : defaultResolved ? defaultResolved.currency
          : null,
        ...(configuredPricing ? { effectivePricing: configuredPricing }
        : defaultResolved?.pricing ?
          { effectivePricing: defaultResolved.pricing }
        : {}),
      }
      return entry
    },
  )

  return {
    name,
    editable: true,
    ...(configuredCurrency ? { configuredCurrency } : {}),
    defaultCurrency,
    catalogSource,
    models,
  }
}

export function buildProviderPricingSnapshot(
  config: AppConfig,
  options: { providerName?: string } = {},
): ProviderPricingSnapshot {
  const providersMap: NonNullable<AppConfig["providers"]> = {
    [GITHUB_COPILOT_PROVIDER]: {},
    ...config.providers,
  }
  const targetName = options.providerName?.trim()
  const entries = Object.entries(providersMap).filter(([name]) => {
    if (name === "copilot") return false
    if (targetName && name !== targetName) return false
    return true
  })

  return {
    catalogLoaded: hasModelsDevCatalog(),
    exchangeRates: getExchangeRates(config),
    providers: Object.fromEntries(
      entries.map(([name, provider]) => [
        name,
        buildProviderPricingInfo(name, provider),
      ]),
    ),
  }
}

export async function loadProviderPricingSnapshot(
  providerName?: string,
): Promise<ProviderPricingSnapshot> {
  await loadCachedModelsDevCatalog()
  return buildProviderPricingSnapshot(readEditableConfigFromDisk(), {
    providerName,
  })
}

export function buildModelsDevPricingTemplates(
  providerId?: string,
): ModelsDevPricingTemplatesResponse {
  const catalogLoaded = hasModelsDevCatalog()
  const providers = getModelsDevPricingTemplateProviders()
  const trimmedId = providerId?.trim()
  const selectedProvider =
    trimmedId ? getModelsDevPricingTemplateModels(trimmedId) : undefined
  return {
    catalogLoaded,
    providers,
    ...(selectedProvider ? { selectedProvider } : {}),
  }
}

export async function loadModelsDevPricingTemplates(
  providerId?: string,
): Promise<ModelsDevPricingTemplatesResponse> {
  await loadCachedModelsDevCatalog()
  return buildModelsDevPricingTemplates(providerId)
}
