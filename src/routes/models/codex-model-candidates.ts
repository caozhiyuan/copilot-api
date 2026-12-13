import {
  resolveEffectiveProviderType,
  type CodexReasoningEffort,
  type ProviderType,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import { createHandlerLogger } from "~/lib/logger"
import { isDecisionModel } from "~/lib/catalog/decision-models"
import { toClientModelId } from "~/lib/catalog/models"
import { isProviderModelVisible } from "@copilot-api/runtime/catalog/provider-model-catalog"
import { getProviderAgentModels } from "@copilot-api/runtime/config/provider-management"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import type { Model } from "@copilot-api/core/types/models"
import type { SyntheticCodexModelCandidate } from "~/lib/types/codex-models"
import {
  deduplicateModels,
  getCopilotModelRecords,
  getModelsById,
  getProviderModelRecords,
  getStringField,
  isImageOnlyModel,
} from "~/routes/models/model-discovery"
import { getModelMetadata } from "~/routes/models/model-metadata"

const logger = createHandlerLogger("models-handler")
const RESPONSES_ENDPOINTS = new Set(["/responses", "ws:/responses"])
const MESSAGES_ENDPOINT = "/v1/messages"
const CHAT_COMPLETIONS_ENDPOINT = "/chat/completions"

const CODEX_REASONING_EFFORTS = new Set<CodexReasoningEffort>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
])

export async function getSyntheticCodexModels(
  requestHeaders: Headers,
  providers: Array<string>,
): Promise<Array<SyntheticCodexModelCandidate>> {
  const copilotModels = getCopilotCodexCandidates()
  const providerResults = await Promise.allSettled(
    providers.map((provider) =>
      getProviderCodexCandidates(provider, requestHeaders),
    ),
  )
  const providerModels = providerResults.flatMap((result) =>
    result.status === "fulfilled" ? result.value : [],
  )

  return deduplicateModels(
    [...copilotModels, ...providerModels],
    (candidate) => candidate.slug,
  )
}

function getCopilotCodexCandidates(): Array<SyntheticCodexModelCandidate> {
  const candidates: Array<SyntheticCodexModelCandidate> = []
  for (const model of getCopilotModelRecords()) {
    try {
      if (isCopilotCodexCandidate(model)) {
        candidates.push(createCopilotCodexCandidate(model))
      }
    } catch (error) {
      logger.warn("models.codex.copilot_skip_error", {
        modelId: model.id,
        error,
      })
    }
  }
  return candidates
}

function isCopilotCodexCandidate(model: Model): boolean {
  const endpoints = model.supported_endpoints ?? []
  return (
    !isImageOnlyModel("github-copilot", model.id, model)
    && !isDecisionModel(model)
    && endpoints.some(
      (endpoint) =>
        endpoint === MESSAGES_ENDPOINT
        || endpoint === CHAT_COMPLETIONS_ENDPOINT
        || RESPONSES_ENDPOINTS.has(endpoint),
    )
    && model.capabilities.supports.tool_calls !== false
  )
}

function createCopilotCodexCandidate(
  model: Model,
): SyntheticCodexModelCandidate {
  const reasoningEfforts = normalizeReasoningEfforts(
    model.capabilities.supports.reasoning_effort,
  )
  return {
    slug: toClientModelId(model.id),
    catalogSlug: model.id,
    displayName: model.name,
    description: model.name,
    contextWindow: positiveNumber(
      model.capabilities.limits.max_prompt_tokens,
      256_000,
    ),
    maxOutputTokens: positiveNumber(
      model.capabilities.limits.max_output_tokens,
      32_000,
    ),
    inputModalities:
      model.capabilities.supports.vision ? ["text", "image"] : ["text"],
    reasoningEfforts,
    defaultReasoningEffort: selectDefaultReasoningEffort(reasoningEfforts),
  }
}

async function getProviderCodexCandidates(
  provider: string,
  requestHeaders: Headers,
): Promise<Array<SyntheticCodexModelCandidate>> {
  if (provider === "codex") return []

  try {
    const providerConfig = await resolveProviderConfig(provider, undefined, {
      skipOAuthSession: true,
    })
    if (!providerConfig || providerConfig.name === "codex") return []

    const providerModels = await getProviderModelRecords(
      providerConfig,
      requestHeaders,
    )
    const modelsById = getModelsById(providerModels)
    const modelIds = new Set([
      ...modelsById.keys(),
      ...Object.keys(providerConfig.models ?? {}),
      ...(getProviderAgentModels(providerConfig) ?? []),
    ])

    const candidates: Array<SyntheticCodexModelCandidate> = []
    for (const modelId of modelIds) {
      if (!isProviderModelVisible(provider, modelId, providerConfig)) continue
      const remoteModel = modelsById.get(modelId)
      if (
        isImageOnlyModel(provider, modelId, remoteModel, providerConfig)
        || isDecisionModel(remoteModel)
      ) {
        continue
      }
      const effectiveType = resolveEffectiveProviderType(
        providerConfig,
        modelId,
      )
      const usesMessagesFallback = isMessagesFallbackProviderType(effectiveType)
      if (!usesMessagesFallback && effectiveType !== "openai-responses") {
        continue
      }
      candidates.push(
        createProviderCodexCandidate(
          providerConfig,
          modelId,
          remoteModel,
          effectiveType,
        ),
      )
    }
    return candidates
  } catch (error) {
    logger.warn("models.codex.provider_skip_error", { provider, error })
    return []
  }
}

function isMessagesFallbackProviderType(type: ProviderType): boolean {
  return (
    type === "anthropic" || type === "openai-compatible" || type === "google"
  )
}

function createProviderCodexCandidate(
  providerConfig: ResolvedProviderConfig,
  modelId: string,
  remoteModel: Record<string, unknown> | undefined,
  effectiveType: ProviderType,
): SyntheticCodexModelCandidate {
  const metadata = getModelMetadata(
    providerConfig.name,
    modelId,
    remoteModel ?? {},
    providerConfig,
  )
  const reasoningEfforts = normalizeReasoningEfforts(metadata.reasoningEfforts)
  const displayName =
    getStringField(remoteModel ?? {}, "display_name")
    ?? getStringField(remoteModel ?? {}, "name")
    ?? modelId
  // Codex clients only drive gpt-* models through the native Responses API;
  // other Responses-capable models fall back to the Messages adapter (see
  // shouldFallbackToMessages), so only gpt-* models require upstream catalog
  // metadata and the rest can be synthesized like Messages-fallback models.
  const requiresCatalogMatch =
    effectiveType === "openai-responses" && modelId.startsWith("gpt")

  return {
    slug: `${providerConfig.name}/${modelId}`,
    catalogSlug: modelId,
    catalogMatchRequired: requiresCatalogMatch,
    providerName: providerConfig.name,
    displayName: `${displayName} (${providerConfig.name})`,
    description: displayName,
    contextWindow: metadata.contextWindow ?? 256_000,
    maxOutputTokens: metadata.maxOutputTokens ?? 32_000,
    inputModalities: normalizeInputModalities(metadata.inputModalities),
    reasoningEfforts,
    defaultReasoningEffort: selectDefaultReasoningEffort(
      reasoningEfforts,
      metadata.defaultReasoningEffort,
    ),
  }
}

function normalizeReasoningEfforts(
  value: unknown,
): Array<CodexReasoningEffort> {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value.filter(
        (effort): effort is CodexReasoningEffort =>
          typeof effort === "string"
          && CODEX_REASONING_EFFORTS.has(effort as CodexReasoningEffort),
      ),
    ),
  ]
}

function normalizeInputModalities(
  value: Array<string>,
): Array<"text" | "image"> {
  const modalities = [
    ...new Set(
      value.filter(
        (modality): modality is "text" | "image" =>
          modality === "text" || modality === "image",
      ),
    ),
  ]
  return modalities.length > 0 ? modalities : ["text"]
}

function selectDefaultReasoningEffort(
  efforts: Array<CodexReasoningEffort>,
  configured?: CodexReasoningEffort,
): CodexReasoningEffort {
  if (configured && efforts.includes(configured)) return configured
  if (efforts.includes("max")) return "max"
  return efforts[0] ?? "max"
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ?
      Math.floor(value)
    : fallback
}
