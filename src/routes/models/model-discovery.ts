import { usesSharedOAuth } from "@copilot-api/runtime/auth/shared-oauth"
import { loadSharedCopilotRuntime } from "~/services/copilot/runtime"
import type { Context } from "hono"

import {
  getBuiltinProviderImageModelRecords,
  getBuiltinProviderModelRecords,
} from "@copilot-api/runtime/catalog/builtin-provider-models"
import {
  getConfig,
  getModelMappings,
  getRawProviderConfig,
  listEnabledProviders,
  shouldShowSingleProviderModelSuffix,
  type ProviderConfig,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import {
  GITHUB_COPILOT_PROVIDER,
  isGitHubCopilotAvailable,
  isGitHubCopilotEnabled,
} from "@copilot-api/runtime/providers/github-copilot-provider"
import { createHandlerLogger } from "~/lib/logger"
import { isRecord } from "~/lib/type-guards"
import { isDecisionModel } from "~/lib/catalog/decision-models"
import { withModelDisplayName } from "~/lib/catalog/model-display-name"
import { toClientModelId } from "~/lib/catalog/models"
import { getModelsDevModel } from "@copilot-api/runtime/catalog/models-dev-cache"
import {
  getLocalProviderModelRecords,
  isProviderModelVisible,
  resolveProviderModelsDevId,
} from "@copilot-api/runtime/catalog/provider-model-catalog"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import { getProviderAgentModels } from "@copilot-api/runtime/config/provider-management"
import { state } from "@copilot-api/runtime/state"
import type { Model } from "@copilot-api/core/types/models"
import { getModels as getCodexModels } from "~/services/codex/get-models"
import { forwardProviderModels } from "~/services/providers/provider-proxy"

const logger = createHandlerLogger("models-handler")
const EPOCH_ISO = new Date(0).toISOString()
const mappedModelSourceId = Symbol("mappedModelSourceId")

export type ClientModel = Record<string, unknown> & {
  id: string
  object: string
  readonly [mappedModelSourceId]?: string
}

export function getModelSourceId(
  model: Record<string, unknown>,
): string | undefined {
  const sourceId = (model as { [mappedModelSourceId]?: unknown })[
    mappedModelSourceId
  ]
  if (typeof sourceId === "string" && sourceId.trim()) {
    return sourceId
  }
  return getStringField(model, "id")
}

export function firstPositiveInteger(
  ...values: Array<unknown>
): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
      return Math.floor(value)
    }
  }
  return undefined
}

function normalizeModelCapabilities<T extends { capabilities?: unknown }>(
  model: T,
) {
  if (!isRecord(model.capabilities)) return model
  const limits = getRecordField(model.capabilities, "limits")
  const supports = getRecordField(model.capabilities, "supports")
  return {
    context_window: firstPositiveInteger(
      limits?.max_context_window_tokens,
      limits?.max_prompt_tokens,
    ),
    max_output_tokens: limits?.max_output_tokens,
    input_limit: limits?.max_prompt_tokens,
    input_modalities:
      typeof supports?.vision === "boolean" ?
        ["text", ...(supports.vision ? ["image"] : [])]
      : undefined,
    reasoning_efforts: supports?.reasoning_effort,
    ...model,
  }
}

export function normalizeCopilotModel(
  model: Model,
  options?: { includeProviderSuffix?: boolean },
): ClientModel {
  const clientId = toClientModelId(model.id)
  const includeProviderSuffix = options?.includeProviderSuffix ?? true
  return {
    claude_model_id: `${clientId}[1m]`,
    ...withModelDisplayName(
      normalizeModelCapabilities(model),
      includeProviderSuffix ? GITHUB_COPILOT_PROVIDER : undefined,
    ),
    id: clientId,
    object: "model",
    type: "model",
    created: 0,
    created_at: EPOCH_ISO,
    owned_by: model.vendor,
  }
}

export function getStringField(
  model: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = model[field]
  return typeof value === "string" && value.trim() ? value : undefined
}

export function getRecordField(
  model: Record<string, unknown> | undefined,
  field: string,
): Record<string, unknown> | undefined {
  const value = model?.[field]
  return isRecord(value) ? value : undefined
}

export function getStringList(value: unknown): Array<string> | undefined {
  if (!Array.isArray(value)) return undefined
  const strings = [
    ...new Set(
      value.filter((item): item is string => typeof item === "string"),
    ),
  ]
  return strings.length > 0 ? strings : undefined
}

export function isImageOnlyModel(
  provider: string,
  modelId: string,
  model: unknown,
  config?: ProviderConfig | null,
): boolean {
  const record = isRecord(model) ? model : undefined
  const catalog = getModelsDevModel(
    resolveProviderModelsDevId(provider, config),
    modelId,
  )
  const builtin = getBuiltinProviderImageModelRecords(provider).find(
    (image) => image.id === modelId,
  )
  const output =
    getStringList(record?.output_modalities)
    ?? getStringList(getRecordField(record, "architecture")?.output_modalities)
    ?? getStringList(catalog?.modalities?.output)
    ?? getStringList(builtin?.output_modalities)
  if (output) return output.includes("image") && !output.includes("text")
  return (
    record?.type === "image"
    || getRecordField(record, "capabilities")?.type === "image"
  )
}

type ProviderModelsFallbackReason = "error" | "invalid_body" | "non_ok"

function getFallbackProviderModelRecords(
  provider: string,
  reason: ProviderModelsFallbackReason,
  details: Record<string, unknown> = {},
): Array<Record<string, unknown>> {
  const fallbackModels =
    getLocalProviderModelRecords(provider, getRawProviderConfig(provider))
    ?? getBuiltinProviderModelRecords(provider)
  logger.warn(`models.provider.fallback_${reason}`, {
    provider,
    ...details,
    fallbackModelCount: fallbackModels.length,
  })
  return fallbackModels
}

function normalizeProviderModel(
  provider: string,
  model: unknown,
  config?: ProviderConfig | null,
  includeImageModels = false,
  includeDecisionModels = false,
  includeProviderSuffix = true,
): ClientModel | null {
  if (!isRecord(model)) {
    return null
  }

  const rawId = getStringField(model, "id")
  if (
    !rawId
    || !isProviderModelVisible(provider, rawId, config)
    || (!includeImageModels && isImageOnlyModel(provider, rawId, model, config))
    || (!includeDecisionModels && isDecisionModel(model))
  ) {
    return null
  }

  const id = `${provider}/${rawId}`
  const ownedBy =
    getStringField(model, "owned_by")
    ?? getStringField(model, "vendor")
    ?? provider

  return {
    ...withModelDisplayName(
      model,
      includeProviderSuffix ? provider : undefined,
    ),
    id,
    object: getStringField(model, "object") ?? "model",
    type: getStringField(model, "type") ?? "model",
    created: typeof model.created === "number" ? model.created : 0,
    created_at: getStringField(model, "created_at") ?? EPOCH_ISO,
    owned_by: ownedBy,
  }
}

function normalizeProviderModels(
  provider: string,
  models: Array<unknown>,
  config?: ProviderConfig | null,
  includeImageModels = false,
  includeDecisionModels = false,
  includeProviderSuffix = true,
): Array<ClientModel> {
  return models
    .map((model) =>
      normalizeProviderModel(
        provider,
        model,
        config,
        includeImageModels,
        includeDecisionModels,
        includeProviderSuffix,
      ),
    )
    .filter((model): model is ClientModel => model !== null)
}

export async function getProviderModelRecords(
  providerConfig: ResolvedProviderConfig,
  requestHeaders: Headers,
): Promise<Array<Record<string, unknown>>> {
  const localModels = getLocalProviderModelRecords(
    providerConfig.name,
    providerConfig,
  )
  if (localModels !== undefined) return localModels

  try {
    const response = await forwardProviderModels(providerConfig, requestHeaders)
    if (!response.ok) {
      return getFallbackProviderModelRecords(providerConfig.name, "non_ok", {
        statusCode: response.status,
      })
    }

    const body: unknown = await response.json()
    if (!isRecord(body) || !Array.isArray(body.data)) {
      return getFallbackProviderModelRecords(
        providerConfig.name,
        "invalid_body",
      )
    }

    return body.data.filter(isRecord).map(normalizeModelCapabilities)
  } catch (error) {
    return getFallbackProviderModelRecords(providerConfig.name, "error", {
      error,
    })
  }
}

type ProviderModelSelector = (
  providerConfig: ProviderConfig | null,
  models: Array<unknown>,
) => Array<unknown>

interface ModelSelectors {
  includeDecisionModels?: boolean
  includeImageModels?: boolean
  includeUnlistedModelMappings?: boolean
  selectCopilotModels?: (models: Array<Model>) => Array<Model>
  selectProviderModels?: ProviderModelSelector
}

export function getCopilotModelRecords(): Array<Model> {
  return isGitHubCopilotEnabled() ? (state.models?.data ?? []) : []
}

export function getModelsById(
  models: Array<unknown>,
): Map<string, Record<string, unknown>> {
  return new Map(
    models.flatMap((model) => {
      if (!isRecord(model)) return []
      const id = getStringField(model, "id")
      return id ? [[id, model] as const] : []
    }),
  )
}

export function deduplicateModels<T>(
  models: Array<T>,
  getId: (model: T) => string,
): Array<T> {
  const seen = new Set<string>()
  return models.filter((model) => {
    const id = getId(model)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

function withProviderImageModels(
  provider: string,
  models: Array<unknown>,
): Array<unknown> {
  const imageModels = getModelsById(
    getBuiltinProviderImageModelRecords(provider),
  )
  if (imageModels.size === 0) return models
  const listedModels = getModelsById(models)
  return [
    ...models.map((model) =>
      isRecord(model) ?
        { ...imageModels.get(getStringField(model, "id") ?? ""), ...model }
      : model,
    ),
    ...[...imageModels.values()].filter(
      (model) => !listedModels.has(getStringField(model, "id") ?? ""),
    ),
  ]
}

type ResolvedEnabledProvider =
  | { provider: string; status: "resolved"; config: ResolvedProviderConfig }
  | { provider: string; status: "unavailable" }
  | { provider: string; status: "error"; error: unknown }

async function resolveEnabledProvider(
  provider: string,
): Promise<ResolvedEnabledProvider> {
  try {
    const config = await resolveProviderConfig(provider, undefined, {
      skipOAuthSession: true,
    })
    return config ?
        { provider, status: "resolved", config }
      : { provider, status: "unavailable" }
  } catch (error) {
    return { provider, status: "error", error }
  }
}

async function getProviderModels(
  entry: ResolvedEnabledProvider,
  requestHeaders: Headers,
  selectModels?: ProviderModelSelector,
  includeImageModels = false,
  includeDecisionModels = false,
  includeProviderSuffix = true,
): Promise<Array<ClientModel>> {
  if (entry.status === "unavailable") return []

  const fallbackFromError = (error: unknown): Array<ClientModel> => {
    if (entry.provider === "codex") {
      logger.warn("models.provider.skip_error", {
        provider: entry.provider,
        error,
      })
      return []
    }

    const fallbackModels = getFallbackProviderModelRecords(
      entry.provider,
      "error",
      { error },
    )
    const providerConfig = getRawProviderConfig(entry.provider)
    return normalizeProviderModels(
      entry.provider,
      selectModels?.(providerConfig, fallbackModels) ?? fallbackModels,
      providerConfig,
      includeImageModels,
      includeDecisionModels,
      includeProviderSuffix,
    )
  }

  if (entry.status === "error") {
    return fallbackFromError(entry.error)
  }

  try {
    const { config: providerConfig } = entry
    const upstreamModels =
      providerConfig.name === "codex" ?
        getCodexModels().data.map(normalizeModelCapabilities)
      : await getProviderModelRecords(providerConfig, requestHeaders)
    const models =
      includeImageModels ?
        withProviderImageModels(providerConfig.name, upstreamModels)
      : upstreamModels
    return normalizeProviderModels(
      providerConfig.name,
      selectModels?.(providerConfig, models) ?? models,
      providerConfig,
      includeImageModels,
      includeDecisionModels,
      includeProviderSuffix,
    )
  } catch (error) {
    return fallbackFromError(error)
  }
}

type ModelMappingValue = string | ReadonlyArray<string>

export function resolvePrimaryMappedTarget(
  target: unknown,
): string | undefined {
  if (typeof target === "string") {
    const trimmed = target.trim()
    return trimmed || undefined
  }
  if (!Array.isArray(target)) return undefined
  for (const item of target) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

export interface AppendMappedModelsOptions<T> {
  getId: (model: T) => string
  cloneModel: (target: T, alias: string, index: number) => T
  resolveTarget?: (
    targetId: string,
    modelsById: ReadonlyMap<string, T>,
  ) => T | undefined
  modelMappings?: Record<string, ModelMappingValue>
  includeUnlistedModelMappings?: boolean
}

export function getListedModelMappingIds(): ReadonlySet<string> {
  const ids = getConfig().listedModelMappings
  return new Set(Array.isArray(ids) ? ids : [])
}

export function appendMappedModels<T>(
  models: Array<T>,
  options: AppendMappedModelsOptions<T>,
): { models: Array<T>; addedIds: Array<string> } {
  const mappings = options.modelMappings ?? getModelMappings()
  const entries = Object.entries(mappings)
  const listedIds =
    options.includeUnlistedModelMappings ? undefined : (
      getListedModelMappingIds()
    )
  if (entries.length === 0 || listedIds?.size === 0) {
    return { models, addedIds: [] }
  }

  const modelsById = new Map<string, T>()
  const seenIds = new Set<string>()
  for (const model of models) {
    const id = options.getId(model)
    modelsById.set(id, model)
    seenIds.add(id)
  }

  const mappedModels: Array<T> = []
  const addedIds: Array<string> = []
  for (const [alias, rawTarget] of entries) {
    if (listedIds && !listedIds.has(alias)) continue
    const targetId = resolvePrimaryMappedTarget(rawTarget)
    if (!alias || alias !== alias.trim() || !targetId || seenIds.has(alias)) {
      continue
    }

    const target =
      modelsById.get(targetId)
      ?? modelsById.get(toClientModelId(targetId))
      ?? options.resolveTarget?.(targetId, modelsById)
    if (!target) continue

    seenIds.add(alias)
    addedIds.push(alias)
    mappedModels.push(options.cloneModel(target, alias, mappedModels.length))
  }

  if (mappedModels.length === 0) {
    return { models, addedIds }
  }

  return {
    models: [...models, ...mappedModels],
    addedIds,
  }
}

function cloneMappedClientModel(
  target: ClientModel,
  alias: string,
): ClientModel {
  const sourceId = getModelSourceId(target) ?? target.id
  return {
    ...target,
    id: alias,
    display_name: alias,
    is_model_mapping: true,
    ...(typeof target.name === "string" ? { name: alias } : {}),
    ...(typeof target.claude_model_id === "string" ?
      { claude_model_id: alias.endsWith("[1m]") ? alias : `${alias}[1m]` }
    : {}),
    [mappedModelSourceId]: sourceId,
  }
}

export async function getAggregatedModels(
  requestHeaders: Headers,
  selectors: ModelSelectors = {},
): Promise<Array<ClientModel>> {
  const shared = usesSharedOAuth()
  const sharedRuntime = shared ? await loadSharedCopilotRuntime() : undefined
  const hasCopilot =
    shared ? Boolean(sharedRuntime?.copilotToken) : isGitHubCopilotAvailable()
  const rawCopilotModels =
    shared ? (sharedRuntime?.models?.data ?? []) : getCopilotModelRecords()
  const resolvedProviders = await Promise.all(
    listEnabledProviders().map(resolveEnabledProvider),
  )
  const activeProviderCount =
    (hasCopilot || rawCopilotModels.length > 0 ? 1 : 0)
    + resolvedProviders.filter((entry) => entry.status !== "unavailable").length
  const includeProviderSuffix =
    shouldShowSingleProviderModelSuffix() || activeProviderCount > 1
  const copilotConfig = getRawProviderConfig(GITHUB_COPILOT_PROVIDER)
  const isCopilotImage = (model: Model) =>
    isImageOnlyModel(GITHUB_COPILOT_PROVIDER, model.id, model, copilotConfig)
  const copilotModels = (
    selectors.selectCopilotModels?.(rawCopilotModels) ?? rawCopilotModels
  )
    .filter(
      (model) =>
        !isCopilotImage(model)
        && (selectors.includeDecisionModels || !isDecisionModel(model)),
    )
    .map((model) => normalizeCopilotModel(model, { includeProviderSuffix }))
  const rawCopilotImages =
    selectors.includeImageModels && hasCopilot ?
      withProviderImageModels(
        GITHUB_COPILOT_PROVIDER,
        rawCopilotModels.filter(isCopilotImage),
      )
    : []
  const copilotImages =
    selectors.includeImageModels && hasCopilot ?
      normalizeProviderModels(
        GITHUB_COPILOT_PROVIDER,
        (
          selectors.selectProviderModels?.(copilotConfig, rawCopilotImages)
          ?? rawCopilotImages
        ).filter(
          (model) =>
            isRecord(model)
            && isImageOnlyModel(
              GITHUB_COPILOT_PROVIDER,
              getStringField(model, "id") ?? "",
              model,
              copilotConfig,
            ),
        ),
        copilotConfig,
        true,
        false,
        includeProviderSuffix,
      )
    : []
  const providerModelsByProvider = await Promise.all(
    resolvedProviders.map((entry) =>
      getProviderModels(
        entry,
        requestHeaders,
        selectors.selectProviderModels,
        selectors.includeImageModels,
        selectors.includeDecisionModels,
        includeProviderSuffix,
      ),
    ),
  )

  const deduplicated = deduplicateModels(
    [...copilotModels, ...copilotImages, ...providerModelsByProvider.flat()],
    (model) => model.id,
  )
  return appendMappedModels(deduplicated, {
    getId: (model) => model.id,
    cloneModel: cloneMappedClientModel,
    includeUnlistedModelMappings: selectors.includeUnlistedModelMappings,
  }).models
}

function selectAgentCopilotModels(models: Array<Model>): Array<Model> {
  const selection = getProviderAgentModels(
    getRawProviderConfig(GITHUB_COPILOT_PROVIDER),
  )
  if (selection === undefined) return models
  return models.filter(
    (model) =>
      selection.includes(model.id)
      || selection.includes(toClientModelId(model.id)),
  )
}

function selectAgentProviderModels(
  providerConfig: ProviderConfig | null,
  models: Array<unknown>,
): Array<unknown> {
  const selection = getProviderAgentModels(providerConfig)
  if (selection === undefined) return models
  const modelsById = getModelsById(models)
  return selection.map((id) => modelsById.get(id) ?? { id })
}

export async function getAgentModels(
  requestHeaders: Headers,
  options: {
    includeDecisionModels?: boolean
    includeImageModels?: boolean
  } = {},
): Promise<Array<ClientModel>> {
  return getAggregatedModels(requestHeaders, {
    includeDecisionModels: options.includeDecisionModels,
    includeImageModels: options.includeImageModels,
    selectCopilotModels: selectAgentCopilotModels,
    selectProviderModels: selectAgentProviderModels,
  })
}

export function createModelListResponse(
  c: Context,
  models: Array<{ id: string }>,
): Response {
  return c.json({
    object: "list",
    data: models,
    has_more: false,
  })
}
