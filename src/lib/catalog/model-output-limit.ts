import {
  getProviderModelConfig,
  resolveProviderModelsDevId,
} from "@copilot-api/runtime/catalog/provider-model-catalog"
import { findEndpointModel } from "~/lib/catalog/models"
import { getModelsDevModelMaxOutputTokens } from "@copilot-api/runtime/catalog/models-dev-cache"
import { getRawProviderConfig } from "@copilot-api/runtime/config/provider-config"
import { parseProviderModelAlias } from "~/lib/catalog/provider-model"

export function resolveDefaultMaxOutputTokens(model: string): number {
  const alias = parseProviderModelAlias(model)
  const providerConfig = alias ? getRawProviderConfig(alias.provider) : null
  const catalogMaxOutputTokens =
    alias ?
      getModelsDevModelMaxOutputTokens(
        resolveProviderModelsDevId(alias.provider, providerConfig),
        alias.model,
      )
    : undefined
  const builtinModelConfig =
    alias ?
      getProviderModelConfig(alias.provider, alias.model, providerConfig)
    : undefined
  const tokenLimits =
    alias && (providerConfig || builtinModelConfig || catalogMaxOutputTokens) ?
      [
        providerConfig?.models?.[alias.model]?.maxOutputTokens,
        catalogMaxOutputTokens,
        builtinModelConfig?.maxOutputTokens,
      ]
    : [findEndpointModel(model)?.capabilities.limits.max_output_tokens]

  return (
    tokenLimits.find(
      (limit): limit is number =>
        typeof limit === "number" && Number.isInteger(limit) && limit > 0,
    ) ?? 32_000
  )
}
