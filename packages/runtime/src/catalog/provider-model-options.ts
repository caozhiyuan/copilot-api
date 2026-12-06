import {
  builtinProviderModelRegistry,
  getBuiltinProviderImageModelRecords,
} from "./builtin-provider-models"
import {
  getModelsDevProviderModelIds,
  loadCachedModelsDevCatalog,
} from "./models-dev-cache"
import {
  isProviderModelVisible,
  resolveProviderModelsDevId,
} from "./provider-model-catalog"
import {
  readEditableConfigFromDisk,
  type AppConfig,
} from "../config/config-store"
import type { ProviderModelOptions } from "@copilot-api/core/types/provider-management"

export function buildProviderModelOptions(
  config: AppConfig,
  sources = {
    builtin: (name: string) => [
      ...builtinProviderModelRegistry.getModelIds(name),
      ...getBuiltinProviderImageModelRecords(name)
        .map((model) => model.id)
        .filter((id): id is string => typeof id === "string"),
    ],
    catalog: getModelsDevProviderModelIds,
  },
): ProviderModelOptions {
  const providers: NonNullable<AppConfig["providers"]> = {
    "github-copilot": {},
    ...config.providers,
  }
  return Object.fromEntries(
    Object.entries(providers)
      .filter(([name]) => name !== "copilot")
      .map(([name, provider]) => {
        const configured = [
          ...Object.keys(provider.models ?? {}),
          ...(provider.agentsModels ?? []),
        ]
        // Copilot chat models come from the account; image defaults are local.
        if (name === "github-copilot") {
          return [
            name,
            [...new Set([...configured, ...sources.builtin(name)])].sort(),
          ]
        }
        return [
          name,
          [
            ...new Set([
              ...configured,
              ...sources.builtin(name),
              ...sources.catalog(resolveProviderModelsDevId(name, provider)),
            ]),
          ]
            .filter((id) => isProviderModelVisible(name, id, provider))
            .sort(),
        ]
      }),
  )
}

export async function loadProviderModelOptions(): Promise<ProviderModelOptions> {
  await loadCachedModelsDevCatalog()
  return buildProviderModelOptions(readEditableConfigFromDisk())
}
