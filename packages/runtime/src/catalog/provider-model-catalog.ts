import { isForbiddenModelKey } from "@copilot-api/core/pricing"

import { builtinProviderModelRegistry } from "./builtin-provider-models"
import {
  getModelsDevModelConfig,
  getModelsDevProviderModelRecords,
  getOpencodeGoModelRecords,
  isModelsDevModelVisible,
} from "./models-dev-cache"
import type { ProviderConfig } from "@copilot-api/core/types/config"

const CATALOG_PROVIDERS = new Set([
  "xai",
  "openrouter",
  "deepseek",
  "kimi",
  "dashscope",
])
const CATALOG_ALIASES: Record<
  string,
  { id: string; hosts: Record<string, string> }
> = {
  kimi: {
    id: "kimi-code-plan-cn",
    hosts: {
      "api.kimi.ai": "kimi-code-plan-global",
      "api.moonshot.ai": "moonshotai",
      "api.moonshot.cn": "moonshotai-cn",
    },
  },
  dashscope: {
    id: "alibaba-cn",
    hosts: {
      "dashscope-intl.aliyuncs.com": "alibaba",
      "coding.dashscope.aliyuncs.com": "alibaba-coding-plan-cn",
      "coding-intl.dashscope.aliyuncs.com": "alibaba-coding-plan",
      "token-plan.cn-beijing.maas.aliyuncs.com": "alibaba-token-plan-cn",
      "token-plan.ap-southeast-1.maas.aliyuncs.com": "alibaba-token-plan",
    },
  },
}

export function usesModelsDevModelCatalog(provider: string): boolean {
  return CATALOG_PROVIDERS.has(provider)
}

type CatalogProviderConfig = Pick<
  ProviderConfig,
  "baseUrl" | "modelsDevProviderId"
>

export function resolveProviderModelsDevId(
  provider: string,
  config?: CatalogProviderConfig | null,
): string {
  if (config?.modelsDevProviderId) return config.modelsDevProviderId
  const alias = CATALOG_ALIASES[provider]
  if (!alias) return provider

  const baseUrl = config?.baseUrl
  if (baseUrl) {
    try {
      return alias.hosts[new URL(baseUrl).hostname] ?? alias.id
    } catch {
      // Custom proxies and invalid URLs use the provider's default catalog.
    }
  }
  return alias.id
}

export function isProviderModelVisible(
  provider: string,
  modelId: string,
  config?: CatalogProviderConfig | null,
): boolean {
  return isModelsDevModelVisible(
    resolveProviderModelsDevId(provider, config),
    modelId,
  )
}

export function supportsCustomProviderModels(
  provider: string,
  config?: Pick<ProviderConfig, "modelsDevProviderId"> | null,
): boolean {
  return (
    provider !== "codex"
    && provider !== "github-copilot"
    && provider !== "copilot"
    && provider !== "opencode-go"
    && (usesModelsDevModelCatalog(provider)
      || Boolean(config?.modelsDevProviderId))
  )
}

export function getLocalProviderModelRecords(
  provider: string,
  config?: (CatalogProviderConfig & Pick<ProviderConfig, "models">) | null,
): Array<Record<string, unknown>> | undefined {
  if (provider === "opencode-go") return getOpencodeGoModelRecords()
  if (!config?.modelsDevProviderId && !usesModelsDevModelCatalog(provider)) {
    return undefined
  }
  const catalogId = resolveProviderModelsDevId(provider, config)
  const records = getModelsDevProviderModelRecords(catalogId)
  if (!config?.models || !supportsCustomProviderModels(provider, config)) {
    return records
  }

  const byId = new Map<string, Record<string, unknown>>(
    records.map((record) => [record.id, record]),
  )
  for (const [id, model] of Object.entries(config.models)) {
    if (
      !id.trim()
      || isForbiddenModelKey(id)
      || !isModelsDevModelVisible(catalogId, id)
      || !Object.entries(model).some(
        ([field, value]) => field !== "pricing" && value !== undefined,
      )
    ) {
      continue
    }
    const record = byId.get(id) ?? {
      id,
      name: id,
      object: "model",
      created: 0,
      owned_by: provider,
    }
    byId.set(id, {
      ...record,
      ...(model.contextWindow !== undefined && {
        context_window: model.contextWindow,
      }),
      ...(model.maxOutputTokens !== undefined && {
        max_output_tokens: model.maxOutputTokens,
      }),
      ...(model.inputModalities !== undefined && {
        input_modalities: [...model.inputModalities],
      }),
      ...(model.reasoningEfforts !== undefined && {
        reasoning_efforts: [...model.reasoningEfforts],
      }),
    })
  }
  return [...byId.values()]
}

export function getProviderModelConfig(
  provider: string,
  model: string,
  config?: CatalogProviderConfig | null,
) {
  return (
    getModelsDevModelConfig(resolveProviderModelsDevId(provider, config), model)
    ?? builtinProviderModelRegistry.getModelConfig(provider, model)
  )
}
