import { usesSharedConfig } from "./shared-config-context"
import { z } from "zod"

import {
  invalidateProviderOAuthRevision,
  isOAuthConfigProvider,
  type OAuthConfigProvider,
} from "../auth/provider-oauth-revision"
import {
  resolveProviderModelsDevId,
  supportsCustomProviderModels,
} from "../catalog/provider-model-catalog"
import { getModelsDevProviderModelIds } from "../catalog/models-dev-cache"
import { GITHUB_COPILOT_PROVIDER } from "../providers/github-copilot-provider"

import { configRevisionSchema, createConfigRevision } from "./config-document"
import {
  isForbiddenModelKey,
  isPricingManagedProvider,
  managedTokenUsagePricingSchema,
  normalizePricingCurrency,
  pricingCurrencySchema,
  resolveProviderDefaultCurrency,
  stripEmptyPricingFields,
} from "@copilot-api/core/pricing"
import {
  customModelDetailsSchema,
  customModelPatchSchema,
  providerAccountStrategySchema,
  providerApiKeyStrategySchema,
} from "@copilot-api/core/config-editor"
import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import { withConfigMutation } from "./config-mutation"
import {
  getConfigSourceName,
  invalidateConfigCache,
  readEditableConfigFromDisk,
  writeConfigToDisk,
  type AppConfig,
  type ModelConfig,
  type ProviderConfig,
} from "./config-store"
import { isProviderApiKeyRequired } from "./provider-config"
import type {
  CustomModelDetails,
  ProviderManagementConfig,
} from "@copilot-api/core/types/provider-management"
export type {
  ProviderManagementConfig,
  ProviderManagementUpdate,
} from "@copilot-api/core/types/provider-management"

function assertNoForbiddenModelKeys(input: unknown): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) return
  const providers = (input as Record<string, unknown>).providers
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    return
  }
  for (const providerUpdate of Object.values(
    providers as Record<string, unknown>,
  )) {
    if (
      !providerUpdate
      || typeof providerUpdate !== "object"
      || Array.isArray(providerUpdate)
    ) {
      continue
    }
    for (const field of ["modelPricing", "customModels"] as const) {
      const models = (providerUpdate as Record<string, unknown>)[field]
      if (!models || typeof models !== "object" || Array.isArray(models)) {
        continue
      }
      const seen = new Set<string>()
      for (const rawKey of Object.keys(models)) {
        const id = rawKey.trim()
        if (
          !id
          || isForbiddenModelKey(rawKey)
          || (field === "customModels" && seen.has(id))
        ) {
          throw new ConfigEditorError(
            "validation",
            `Invalid model ID '${rawKey}'.`,
          )
        }
        seen.add(id)
      }
    }
  }
}

const updateSchema = z
  .object({
    revision: configRevisionSchema.optional(),
    providers: z
      .record(
        z.string(),
        z
          .object({
            enabled: z.boolean().optional(),
            apiKeyStrategy: providerApiKeyStrategySchema.optional(),
            accountStrategy: providerAccountStrategySchema.optional(),
            agentsModels: z
              .array(z.string().trim().min(1))
              .nullable()
              .optional(),
            pricingCurrency: pricingCurrencySchema.nullable().optional(),
            customModels: z
              .record(z.string(), customModelPatchSchema.nullable())
              .optional(),
            modelPricing: z
              .record(z.string(), managedTokenUsagePricingSchema.nullable())
              .optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()

function checkRevision(config: AppConfig, revision: unknown): void {
  if (revision === undefined) return
  if (!configRevisionSchema.safeParse(revision).success) {
    throw new ConfigEditorError("validation", "Invalid config revision.")
  }
  if (revision !== createConfigRevision(JSON.stringify(config))) {
    throw new ConfigEditorError(
      "conflict",
      "Provider configuration changed. Reload it before saving or deleting.",
    )
  }
}

function supportsApiKeyStrategy(
  name: string,
  provider: ProviderConfig,
): boolean {
  return (
    name !== GITHUB_COPILOT_PROVIDER
    && isProviderApiKeyRequired(name, provider.authType)
  )
}

function supportsAccountStrategy(
  name: string,
  provider: ProviderConfig,
): boolean {
  return (
    name === GITHUB_COPILOT_PROVIDER
    || ((name === "codex" || name === "xai") && provider.authType === "oauth2")
  )
}

function normalizeAgentModels(
  provider: ProviderConfig | null | undefined,
): Set<string> | undefined {
  const models = provider?.agentsModels
  if (!Array.isArray(models) || !models.every((id) => typeof id === "string")) {
    return undefined
  }
  return new Set(models.map((id) => id.trim()).filter(Boolean))
}

export function getProviderAgentModels(
  provider: ProviderConfig | null | undefined,
): Array<string> | undefined {
  const models = normalizeAgentModels(provider)
  return models ? [...models] : undefined
}

// Undefined allows discovery. An empty selection hides every model.
export function getVisibleProviderAgentModels(
  provider: ProviderConfig | null | undefined,
): ReadonlySet<string> | undefined {
  return provider?.enabled === false ?
      new Set<string>()
    : normalizeAgentModels(provider)
}

export function isProviderAgentModelVisible(
  provider: ProviderConfig | null | undefined,
  modelId: string,
): boolean {
  return getVisibleProviderAgentModels(provider)?.has(modelId) ?? true
}

function hasCustomModelFields(model: ModelConfig | undefined): boolean {
  return Boolean(
    model
    && typeof model === "object"
    && !Array.isArray(model)
    && Object.keys(model).some((key) => key !== "pricing"),
  )
}

function getCustomModelDetails(
  name: string,
  provider: ProviderConfig,
): Record<string, CustomModelDetails> {
  const catalogIds = new Set(
    getModelsDevProviderModelIds(resolveProviderModelsDevId(name, provider)),
  )
  return Object.fromEntries(
    Object.entries(provider.models ?? {}).flatMap(([id, model]) => {
      if (!hasCustomModelFields(model) || !id.trim() || isForbiddenModelKey(id))
        return []
      const fields = Object.fromEntries(
        Object.entries(customModelDetailsSchema.shape).flatMap(
          ([key, schema]) => {
            const parsed = schema.safeParse(
              Object.hasOwn(model, key) ?
                model[key as keyof ModelConfig]
              : undefined,
            )
            return parsed.success && parsed.data !== undefined ?
                [[key, parsed.data]]
              : []
          },
        ),
      )
      return [
        [
          id,
          {
            fields,
            hasExtraBody: Object.hasOwn(model, "extraBody"),
            catalog:
              catalogIds.has(id) ? "listed"
              : catalogIds.size ? "missing"
              : "unknown",
          } satisfies CustomModelDetails,
        ],
      ]
    }),
  )
}

export function getProviderManagementConfig(
  config: AppConfig = readEditableConfigFromDisk(),
): ProviderManagementConfig {
  const providers: NonNullable<AppConfig["providers"]> = {
    [GITHUB_COPILOT_PROVIDER]: {},
    ...config.providers,
  }
  return {
    configPath: getConfigSourceName(),
    revision: createConfigRevision(JSON.stringify(config)),
    providers: Object.entries(providers)
      .filter(([name]) => name !== "copilot")
      .map(
        ([name, provider]): ProviderManagementConfig["providers"][number] => ({
          name,
          type:
            name === GITHUB_COPILOT_PROVIDER ? "github-copilot" : (
              (provider.type ?? "anthropic")
            ),
          enabled: provider.enabled !== false,
          agentsModels: getProviderAgentModels(provider),
          ...(supportsCustomProviderModels(name, provider) ?
            {
              supportsCustomModels: true,
              customModelDetails: getCustomModelDetails(name, provider),
            }
          : {}),
          ...(supportsApiKeyStrategy(name, provider) ?
            {
              apiKeyStrategy:
                (
                  provider.apiKeyStrategy === "session-balanced"
                  || provider.apiKeyStrategy === "client-key-balanced"
                ) ?
                  provider.apiKeyStrategy
                : "failover",
            }
          : {}),
          ...(supportsAccountStrategy(name, provider) ?
            {
              accountStrategy:
                (
                  provider.accountStrategy === "session-balanced"
                  || provider.accountStrategy === "client-key-balanced"
                ) ?
                  provider.accountStrategy
                : "default",
            }
          : {}),
        }),
      ),
  }
}

export function applyProviderManagementUpdate(
  config: AppConfig,
  input: unknown,
): AppConfig {
  assertNoForbiddenModelKeys(input)
  const parsed = updateSchema.safeParse(input)
  if (!parsed.success) {
    throw new ConfigEditorError(
      "validation",
      parsed.error.issues[0]?.message ?? "Invalid provider update",
    )
  }
  const { providers: updates, revision } = parsed.data
  checkRevision(config, revision)
  const providers = { ...config.providers }
  for (const [name, update] of Object.entries(updates ?? {})) {
    if (
      name === "copilot"
      || (name !== GITHUB_COPILOT_PROVIDER && !Object.hasOwn(providers, name))
    ) {
      throw new ConfigEditorError(
        "validation",
        `Provider '${name}' is not configured`,
      )
    }
    const provider = { ...providers[name] }
    if (update.enabled !== undefined) provider.enabled = update.enabled
    if (update.apiKeyStrategy !== undefined) {
      if (!supportsApiKeyStrategy(name, provider)) {
        throw new ConfigEditorError(
          "validation",
          `Provider '${name}' does not use upstream API keys`,
        )
      }
      provider.apiKeyStrategy = update.apiKeyStrategy
    }
    if (update.accountStrategy !== undefined) {
      if (!supportsAccountStrategy(name, provider)) {
        throw new ConfigEditorError(
          "validation",
          `Provider '${name}' does not use OAuth accounts`,
        )
      }
      provider.accountStrategy = update.accountStrategy
    }
    if (update.agentsModels === null) {
      delete provider.agentsModels
    } else if (update.agentsModels !== undefined) {
      provider.agentsModels = [...new Set(update.agentsModels)]
    }
    if (update.customModels !== undefined) {
      if (!supportsCustomProviderModels(name, provider)) {
        throw new ConfigEditorError(
          "validation",
          `Provider '${name}' does not support custom models`,
        )
      }
      if (revision === undefined) {
        throw new ConfigEditorError(
          "validation",
          "Custom model updates require a config revision.",
        )
      }
      const models = { ...provider.models }
      const pricingIds = new Set(
        Object.keys(update.modelPricing ?? {}).map((id) => id.trim()),
      )
      for (const [rawId, metadata] of Object.entries(update.customModels)) {
        const id = rawId.trim()
        const previous = Object.hasOwn(models, id) ? models[id] : undefined
        if (metadata === null) {
          if (
            previous?.pricing !== undefined
            && !isPricingManagedProvider(name)
          ) {
            throw new ConfigEditorError(
              "validation",
              `Cannot remove custom model '${id}': '${name}' has a protected price override. Remove the price from the config file first.`,
            )
          }
          if (!hasCustomModelFields(previous) || pricingIds.has(id)) {
            throw new ConfigEditorError(
              "validation",
              `Cannot remove custom model '${id}'.`,
            )
          }
          delete models[id]
          continue
        }
        const model = { ...previous }
        Object.assign(
          model,
          Object.fromEntries(
            Object.entries(metadata).filter(([, value]) => value !== null),
          ),
        )
        for (const [key, value] of Object.entries(metadata)) {
          if (value === null) delete model[key as keyof ModelConfig]
        }
        if (metadata.extraBody) {
          model.extraBody = { ...previous?.extraBody, ...metadata.extraBody }
        }
        if (
          (metadata.defaultReasoningEffort || metadata.reasoningEfforts)
          && model.defaultReasoningEffort
          && model.reasoningEfforts
          && !model.reasoningEfforts.includes(model.defaultReasoningEffort)
        ) {
          throw new ConfigEditorError(
            "validation",
            `Default reasoning effort must be supported by '${id}'.`,
          )
        }
        if (Object.keys(model).length) models[id] = model
        else delete models[id]
      }
      if (Object.keys(models).length) provider.models = models
      else delete provider.models
    }
    const touchesPricing =
      update.pricingCurrency !== undefined || update.modelPricing !== undefined
    if (touchesPricing) {
      if (!isPricingManagedProvider(name)) {
        throw new ConfigEditorError(
          "validation",
          `Provider '${name}' uses upstream-reported pricing and cannot be configured here.`,
        )
      }
      if (update.pricingCurrency === null) {
        delete provider.pricingCurrency
      } else if (update.pricingCurrency !== undefined) {
        provider.pricingCurrency = update.pricingCurrency
      }
      if (update.modelPricing !== undefined) {
        const models: Record<string, ModelConfig> = { ...provider.models }
        for (const [rawModelId, nextPricing] of Object.entries(
          update.modelPricing,
        )) {
          const modelId = rawModelId.trim()
          if (!modelId || isForbiddenModelKey(modelId)) {
            throw new ConfigEditorError(
              "validation",
              `Invalid model ID '${rawModelId}'.`,
            )
          }
          if (nextPricing === null) {
            if (Object.hasOwn(models, modelId)) {
              const { pricing: _removed, ...rest } = models[modelId]
              if (Object.keys(rest).length === 0) {
                delete models[modelId]
              } else {
                models[modelId] = rest
              }
            }
          } else {
            const existingModel =
              Object.hasOwn(models, modelId) ? models[modelId] : undefined
            models[modelId] = {
              ...existingModel,
              pricing: stripEmptyPricingFields(nextPricing),
            }
          }
        }
        if (Object.keys(models).length === 0) {
          delete provider.models
        } else {
          provider.models = models
        }
      }
      const hasCustomModelPricing = Object.values(provider.models ?? {}).some(
        (modelConfig) => modelConfig.pricing !== undefined,
      )
      const effectiveCurrency =
        normalizePricingCurrency(provider.pricingCurrency)
        ?? resolveProviderDefaultCurrency(name)
      if (hasCustomModelPricing && !effectiveCurrency) {
        throw new ConfigEditorError(
          "validation",
          `Set a pricing currency (such as USD or CNY) for provider '${name}' before saving custom model prices.`,
        )
      }
    }
    providers[name] = provider
  }
  return {
    ...config,
    ...(updates !== undefined ? { providers } : {}),
  }
}

export function saveProviderManagementConfig(
  input: unknown,
  options: { invalidateCache?: boolean } = {},
): ProviderManagementConfig {
  const updated = applyProviderManagementUpdate(
    readEditableConfigFromDisk(),
    input,
  )
  writeConfigToDisk(updated)
  if (options.invalidateCache !== false) invalidateConfigCache()
  return getProviderManagementConfig(updated)
}

export interface DeleteProviderManagementOptions {
  hasGitHubCopilot?: boolean
  copilotRemovable?: boolean
  revision?: string
  invalidateCache?: boolean
}

export function applyProviderManagementDelete(
  config: AppConfig,
  name: string,
  options: DeleteProviderManagementOptions = {},
): {
  config: AppConfig
  removedOAuthProvider?: OAuthConfigProvider
} {
  checkRevision(config, options.revision)
  const normalized = name.trim()
  if (!normalized || normalized === "copilot") {
    throw new ConfigEditorError(
      "validation",
      `Provider '${name}' is not configured`,
    )
  }

  const providers = { ...config.providers }
  const hasGitHubCopilot = options.hasGitHubCopilot ?? true
  const isCopilot = normalized === GITHUB_COPILOT_PROVIDER

  if (isCopilot) {
    if (!hasGitHubCopilot) {
      throw new ConfigEditorError(
        "validation",
        `Provider '${normalized}' is not configured`,
      )
    }
    if (options.copilotRemovable === false) {
      throw new ConfigEditorError(
        "validation",
        "GitHub Copilot is configured via --github-token or COPILOT_API_GITHUB_TOKEN and cannot be deleted here.",
      )
    }
  } else if (!Object.hasOwn(providers, normalized)) {
    throw new ConfigEditorError(
      "validation",
      `Provider '${normalized}' is not configured`,
    )
  }

  const existing = providers[normalized]
  if (existing?.enabled !== false) {
    throw new ConfigEditorError(
      "validation",
      `Disable provider '${normalized}' before deleting it.`,
    )
  }

  const configuredCount = Object.keys(providers).filter(
    (key) => key !== "copilot" && key !== GITHUB_COPILOT_PROVIDER,
  ).length
  const totalProviders = configuredCount + (hasGitHubCopilot ? 1 : 0)
  if (totalProviders <= 1) {
    throw new ConfigEditorError(
      "validation",
      "At least one provider must remain configured.",
    )
  }

  const removedOAuthProvider: OAuthConfigProvider | undefined =
    isCopilot ? "github-copilot"
    : (
      (normalized === "codex" || normalized === "xai")
      && existing.authType === "oauth2"
    ) ?
      normalized
    : undefined

  delete providers[normalized]
  return {
    config: {
      ...config,
      providers,
    },
    ...(removedOAuthProvider ? { removedOAuthProvider } : {}),
  }
}

async function clearRemovedProviderCredentials(
  provider: OAuthConfigProvider,
): Promise<void> {
  if (provider === "github-copilot") {
    const { clearAllCopilotAccounts } = await import("../auth/copilot-accounts")
    await clearAllCopilotAccounts()
  } else if (provider === "codex") {
    const { clearCodexAccounts } = await import("../auth/token")
    await clearCodexAccounts()
  } else if (provider === "xai") {
    const { clearXaiAccounts } = await import("../auth/xai-token")
    await clearXaiAccounts()
  }
}

export async function deleteProviderManagementConfig(
  name: string,
  options:
    | DeleteProviderManagementOptions
    | (() => Promise<DeleteProviderManagementOptions>) = {},
): Promise<ProviderManagementConfig> {
  return withConfigMutation(async () => {
    const settings = typeof options === "function" ? await options() : options
    const currentConfig = readEditableConfigFromDisk()
    const deletion = applyProviderManagementDelete(
      currentConfig,
      name,
      settings,
    )
    const provider = name.trim()
    if (usesSharedConfig() && deletion.removedOAuthProvider)
      throw new ConfigEditorError(
        "validation",
        "Deleting a provider with node-local credentials is not supported in shared config mode.",
      )
    if (!usesSharedConfig() && isOAuthConfigProvider(provider))
      invalidateProviderOAuthRevision(provider)
    if (deletion.removedOAuthProvider) {
      await clearRemovedProviderCredentials(deletion.removedOAuthProvider)
    }
    writeConfigToDisk(deletion.config)
    if (settings.invalidateCache !== false) invalidateConfigCache()
    return getProviderManagementConfig(deletion.config)
  })
}
