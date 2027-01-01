import type { Context } from "hono"

import {
  getConfig,
  getModelMappings,
  getRawProviderConfig,
  listEnabledProviders,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import {
  resolveCodexCatalogCompatibility,
  serializeCodexModelCatalog,
} from "~/lib/catalog/codex-model-catalog"
import { parseProviderModelAlias } from "~/lib/catalog/provider-model"
import { isRecord } from "~/lib/type-guards"
import { getVisibleProviderAgentModels } from "@copilot-api/runtime/config/provider-management"
import { createHandlerLogger } from "~/lib/logger"
import { stripInternalRequestHeaders } from "~/lib/http/internal-headers"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import { usesSharedOAuth } from "@copilot-api/runtime/auth/shared-oauth"
import {
  requireCodexAuthContext,
  type CodexAuthContext,
} from "~/services/codex/create-responses"
import { getSyntheticCodexModels } from "~/routes/models/codex-model-candidates"
import type {
  CodexModel,
  CodexModelsResponse,
  CodexReasoningEffort,
  SyntheticCodexModelCandidate,
} from "~/lib/types/codex-models"
import {
  appendMappedModels,
  isImageOnlyModel,
  resolvePrimaryMappedTarget,
} from "~/routes/models/model-discovery"
import fallbackCodexCatalogJson from "~/routes/models/models.json"
import { forwardCodexModels } from "~/services/codex/get-models"
import { createProviderProxyResponse } from "~/services/providers/provider-proxy"

const logger = createHandlerLogger("codex-models-handler")
const lastSuccessfulCatalogs = new Map<
  string,
  { version: string; catalog: CodexModelsResponse }
>()

const DEFAULT_REASONING_EFFORTS: Array<CodexReasoningEffort> = [
  "high",
  "xhigh",
  "max",
  "ultra",
]

const addUltraReasoningEffort = (
  efforts: Array<CodexReasoningEffort>,
): Array<CodexReasoningEffort> => {
  if (efforts.includes("ultra")) return efforts
  return [...efforts, "ultra"]
}

// Codex clients sort models by the `priority` field. The group bases keep the
// merged list ordered as: upstream catalog, codex provider aliases, copilot
// models, opencode-go models, other providers, then mapped model aliases.
const CODEX_ALIAS_PRIORITY_BASE = 1_000
const COPILOT_PRIORITY_BASE = 2_000
const OPENCODE_GO_PRIORITY_BASE = 3_000
const PROVIDER_PRIORITY_BASE = 4_000
const MAPPED_MODEL_PRIORITY_BASE = 5_000

// Bundled copy of the upstream Codex models catalog, downloaded from
// https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json
// Used when the upstream catalog is unavailable.
const FALLBACK_CODEX_MODELS = (
  fallbackCodexCatalogJson as unknown as CodexModelsResponse
).models
const FALLBACK_BASE_INSTRUCTIONS =
  FALLBACK_CODEX_MODELS.find((model) => model.base_instructions?.trim())
    ?.base_instructions
  ?? FALLBACK_CODEX_MODELS.find((model) =>
    model.model_messages?.instructions_template?.trim(),
  )?.model_messages.instructions_template
  ?? ""

interface CodexCatalogResult {
  catalog: CodexModelsResponse
  cacheFor?: { accountId: string; version: string }
}

/**
 * Proxies a models request to the fixed Codex upstream models endpoint.
 * Returns a 404 JSON response when the codex provider is unavailable.
 * Falls back to the last successful or bundled catalog after a timeout.
 * Pass `resolvedProviderConfig` when the caller already resolved the codex
 * provider to avoid a second resolve.
 */
export async function handleCodexModelsProxy(
  c: Context,
  resolvedProviderConfig?: ResolvedProviderConfig,
): Promise<Response> {
  const codexProviderConfig =
    resolvedProviderConfig
    ?? (await resolveProviderConfig("codex", undefined, {
      skipOAuthSession: true,
    }))
  if (!codexProviderConfig) {
    return c.json(
      {
        error: {
          message: "Provider 'codex' not found or disabled",
          type: "invalid_request_error",
        },
      },
      404,
    )
  }

  const upstream = await loadCodexCatalog(
    c,
    codexCatalogAuth(codexProviderConfig),
    { catalog: { models: FALLBACK_CODEX_MODELS } },
  )
  if (upstream instanceof Response) return createProviderProxyResponse(upstream)
  if (!upstream) {
    return c.json(
      { error: { message: "Invalid Codex model catalog", type: "api_error" } },
      502,
    )
  }
  const { catalog } = upstream
  const providerConfig = getRawProviderConfig("codex")
  const selection = getVisibleProviderAgentModels(providerConfig)
  return createCodexCatalogResponse(
    c,
    {
      ...catalog,
      models: catalog.models.filter(
        (model) =>
          !isImageOnlyModel("codex", model.slug, model, providerConfig)
          && (selection === undefined || selection.has(model.slug)),
      ),
    },
    selection ?? new Set(),
    FALLBACK_CODEX_MODELS[0].model_messages,
    upstream,
  )
}

export async function handleCodexModels(c: Context): Promise<Response> {
  const enabledProviders = listEnabledProviders()
  return await handleMergedCodexModels(
    c,
    getSyntheticCodexModels(
      stripInternalRequestHeaders(c.req.raw.headers),
      enabledProviders,
    ),
    enabledProviders,
  )
}

export async function handleMergedCodexModels(
  c: Context,
  candidatesRequest:
    | Array<SyntheticCodexModelCandidate>
    | Promise<Array<SyntheticCodexModelCandidate>>,
  enabledProviders: Array<string> = [],
): Promise<Response> {
  const hasCodex = enabledProviders.includes("codex")
  const [upstreamCatalogResult, candidates] = await Promise.all([
    hasCodex ? tryGetCodexCatalog(c) : null,
    Promise.resolve(candidatesRequest).catch((error: unknown) => {
      logger.warn("models.codex.candidates_error", { error })
      return []
    }),
  ])
  const upstreamCatalog = upstreamCatalogResult?.catalog
  const codexConfig = getRawProviderConfig("codex")
  const catalogModels = upstreamCatalog?.models ?? FALLBACK_CODEX_MODELS
  const upstreamModels = catalogModels.filter(
    (model) => !isImageOnlyModel("codex", model.slug, model, codexConfig),
  )
  const template = selectTemplate(upstreamModels)
  const catalogModelsBySlug = new Map(
    upstreamModels.map((model) => [model.slug, model]),
  )
  const codexSelection = getVisibleProviderAgentModels(codexConfig)
  const copilotSelection = getVisibleProviderAgentModels(
    getRawProviderConfig("github-copilot"),
  )
  const selections = new Map([
    ["codex", codexSelection],
    ["github-copilot", copilotSelection],
  ])
  const explicitSlugs = new Set<string>()
  const visibleCandidates = candidates.filter((candidate) => {
    const providerName = candidate.providerName ?? "github-copilot"
    if (!selections.has(providerName)) {
      selections.set(
        providerName,
        getVisibleProviderAgentModels(getRawProviderConfig(providerName)),
      )
    }
    const selectedModels = selections.get(providerName)
    if (selectedModels === undefined) return true
    const modelId =
      candidate.catalogSlug
      ?? (candidate.providerName ?
        candidate.slug.slice(providerName.length + 1)
      : candidate.slug)
    const selected =
      selectedModels.has(modelId)
      || (providerName === "github-copilot"
        && selectedModels.has(candidate.slug))
    if (selected) explicitSlugs.add(candidate.slug)
    return selected
  })
  // Without Codex, the bundled catalog supplies metadata, not availability.
  // Only eligible, selected Copilot candidates may expose its unscoped models.
  const copilotSlugs = new Set(
    visibleCandidates
      .filter((candidate) => !candidate.providerName)
      .map((candidate) => candidate.slug),
  )
  const copilotCandidatesBySlug = new Map(
    visibleCandidates
      .filter((candidate) => !candidate.providerName)
      .map((candidate) => [candidate.slug, candidate]),
  )
  const visibleUpstreamModels = upstreamModels
    .filter((model) =>
      hasCodex ?
        codexSelection === undefined || codexSelection.has(model.slug)
      : copilotSlugs.has(model.slug),
    )
    .map((model) =>
      hasCodex ? model : (
        applyCopilotDiscoveryLimits(
          model,
          copilotCandidatesBySlug.get(model.slug),
        )
      ),
    )
  for (const model of visibleUpstreamModels) {
    if (hasCodex && codexSelection?.has(model.slug)) {
      explicitSlugs.add(model.slug)
      explicitSlugs.add(`codex/${model.slug}`)
    }
  }
  const seenSlugs = new Set(visibleUpstreamModels.map((model) => model.slug))
  const modelMappings = getModelMappings()
  const codexProviderAliases =
    hasCodex ?
      visibleUpstreamModels.flatMap((model, index) => {
        const slug = `codex/${model.slug}`
        const mapped = modelMappings[model.slug]
        const matchesMapped =
          Array.isArray(mapped) ?
            mapped.length === 1 && mapped[0] === slug
          : mapped === slug
        if (seenSlugs.has(slug) || matchesMapped) {
          return []
        }
        seenSlugs.add(slug)
        return [
          {
            ...createCatalogAlias(model, slug, "codex"),
            priority: CODEX_ALIAS_PRIORITY_BASE + index,
          },
        ]
      })
    : []
  const syntheticModels = visibleCandidates
    .filter((candidate) => !seenSlugs.has(candidate.slug))
    .flatMap((candidate, index) => {
      const priorityBase = getCandidatePriorityBase(candidate)
      const catalogModel =
        candidate.catalogSlug ?
          catalogModelsBySlug.get(candidate.catalogSlug)
        : undefined
      if (catalogModel) {
        return [
          {
            ...applyCopilotDiscoveryLimits(
              createCatalogAlias(
                catalogModel,
                candidate.slug,
                candidate.providerName,
              ),
              candidate,
            ),
            priority: priorityBase + index,
          },
        ]
      }
      if (candidate.catalogMatchRequired) return []

      return [
        applyCopilotCatalogMetadata(
          createSyntheticCodexModel(candidate, template, priorityBase + index),
          candidate,
          catalogModels,
        ),
      ]
    })

  const visibleUpstreamBySlug = new Map(
    visibleUpstreamModels.map((model) => [model.slug, model]),
  )
  const codexPrefix = "codex/"
  const baseModels = [
    ...visibleUpstreamModels,
    ...codexProviderAliases,
    ...syntheticModels,
  ]
  const { models: mergedModels, addedIds: mappedSlugs } = appendMappedModels(
    baseModels,
    {
      getId: (model) => model.slug,
      modelMappings,
      resolveTarget: (targetId) =>
        hasCodex && targetId.startsWith(codexPrefix) ?
          visibleUpstreamBySlug.get(targetId.slice(codexPrefix.length))
        : undefined,
      cloneModel: (target, alias, index): CodexModel => ({
        ...target,
        slug: alias,
        display_name: alias,
        visibility: "list",
        priority: MAPPED_MODEL_PRIORITY_BASE + index,
      }),
    },
  )
  for (const slug of mappedSlugs) {
    explicitSlugs.add(slug)
  }

  const models = mergedModels
    .map((model) => {
      const target =
        resolvePrimaryMappedTarget(modelMappings[model.slug]) ?? model.slug
      const provider = parseProviderModelAlias(target)?.provider
      if (provider === "codex" && hasCodex) return model

      // Access programs belong to the Codex account, not to the catalog template.
      const result: CodexModel = { ...model }
      delete result.available_access_programs
      if (
        !provider
        || !enabledProviders.includes(provider)
        || provider === "github-copilot"
      ) {
        // The GitHub Copilot Responses transport does not forward service_tier.
        if (result.default_service_tier) result.default_service_tier = null
        if (result.service_tiers?.length) result.service_tiers = []
        if (result.additional_speed_tiers?.length)
          result.additional_speed_tiers = []
      }
      return result
    })
    .sort((a, b) => getModelPriority(a) - getModelPriority(b))

  const response: CodexModelsResponse = {
    ...(upstreamCatalog ?? {}),
    models,
  }
  return createCodexCatalogResponse(
    c,
    response,
    explicitSlugs,
    template.model_messages ?? FALLBACK_CODEX_MODELS[0].model_messages,
    upstreamCatalogResult,
  )
}

function createCodexCatalogResponse(
  c: Context,
  response: CodexModelsResponse,
  explicitSlugs: ReadonlySet<string>,
  fallback: CodexModel["model_messages"],
  upstream: CodexCatalogResult | null,
): Response {
  if (getConfig().codexMultiAgentV1 === true) {
    response = {
      ...response,
      models: response.models.map((model) =>
        model.multi_agent_version === "v2" ?
          { ...model, multi_agent_version: "v1" }
        : model,
      ),
    }
  }
  const headers = c.req.raw.headers
  const body = serializeCodexModelCatalog(response, {
    headers,
    ...resolveCodexCatalogCompatibility(c.req.url, headers),
    explicitSlugs,
    fallback,
  })
  if (body === null) {
    return c.json(
      {
        error: {
          message: "Codex model catalog metadata exceeds 1 MiB",
          type: "api_error",
        },
      },
      502,
    )
  }
  if (upstream?.cacheFor) {
    const { accountId, version } = upstream.cacheFor
    lastSuccessfulCatalogs.set(accountId, {
      version,
      catalog: upstream.catalog,
    })
  }
  return c.body(body, 200, {
    "Content-Type": "application/json",
    "Cache-Control": "private, no-store",
  })
}

function applyCopilotDiscoveryLimits(
  model: CodexModel,
  candidate: SyntheticCodexModelCandidate | undefined,
): CodexModel {
  if (
    !candidate
    || candidate.providerName
    || candidate.discoveredContextWindow === undefined
  ) {
    return model
  }
  return {
    ...model,
    context_window: candidate.discoveredContextWindow,
    max_context_window: candidate.discoveredContextWindow,
  }
}

function createCatalogAlias(
  model: CodexModel,
  slug: string,
  providerName: string | undefined,
): CodexModel {
  const provider = providerName?.trim()
  const shouldSuffix =
    provider
    && typeof model.display_name === "string"
    && !model.display_name.endsWith(` (${provider})`)

  return {
    ...model,
    slug,
    ...(shouldSuffix && {
      display_name: `${model.display_name} (${provider})`,
    }),
  }
}

function applyCopilotCatalogMetadata(
  model: CodexModel,
  candidate: SyntheticCodexModelCandidate,
  catalogModels: Array<CodexModel>,
): CodexModel {
  if (candidate.providerName) return model
  const catalogModel =
    catalogModels.find((entry) => entry.slug === candidate.catalogSlug)
    ?? FALLBACK_CODEX_MODELS.find(
      (entry) => entry.slug === candidate.catalogSlug,
    )
  // A live catalog may omit a Copilot model. Reuse that model's bundled
  // instructions without replacing the capabilities of the synthesized entry.
  const messages = catalogModel?.model_messages
  const instructions =
    messages?.instructions_template || catalogModel?.base_instructions
  if (instructions) {
    model = {
      ...model,
      base_instructions: catalogModel?.base_instructions || instructions,
      model_messages: {
        ...(model.model_messages ?? FALLBACK_CODEX_MODELS[0].model_messages),
        instructions_template: instructions,
        instructions_variables: messages?.instructions_variables,
      },
    }
  }

  // Codex sends its Persistent level as the "disabled" reasoning effort. GitHub
  // Copilot accepts that effort without advertising it, so a Copilot model keeps
  // Persistent when the model's own Codex catalog entry offers it, even if that
  // entry is not listed.
  if (candidate.reasoningEfforts.length === 0) return model
  const persistentLevel = catalogModel?.supported_reasoning_levels.find(
    (level) => level.effort === "persistent",
  )
  if (!catalogModel || !persistentLevel) return model

  return {
    ...model,
    supported_reasoning_levels: [
      ...model.supported_reasoning_levels,
      persistentLevel,
    ],
    model_messages: {
      ...model.model_messages,
      persistent_instructions:
        catalogModel.model_messages?.persistent_instructions,
      persistent_turn_budget:
        catalogModel.model_messages?.persistent_turn_budget,
    },
  }
}

export function createSyntheticCodexModel(
  candidate: SyntheticCodexModelCandidate,
  template: CodexModel,
  priority: number,
): CodexModel {
  const reasoningEfforts =
    candidate.reasoningEfforts.length > 0 ?
      addUltraReasoningEffort(candidate.reasoningEfforts)
    : DEFAULT_REASONING_EFFORTS
  const defaultReasoningEffort =
    reasoningEfforts.includes(candidate.defaultReasoningEffort) ?
      candidate.defaultReasoningEffort
    : reasoningEfforts[0]
  const supportsReasoning = reasoningEfforts.some((effort) => effort !== "none")
  const inputModalities = [...new Set(candidate.inputModalities)]

  return {
    ...template,
    slug: candidate.slug,
    display_name: candidate.displayName,
    description: candidate.description,
    priority,
    visibility: "list",
    supported_in_api: true,
    minimal_client_version: "0.0.0",
    prefer_websockets: false,
    support_verbosity: false,
    default_verbosity: "medium",
    apply_patch_tool_type: "freeform",
    web_search_tool_type: "text_and_image",
    // Also enables deferred Apps/MCP tool discovery in Codex Code Mode.
    supports_search_tool: true,
    use_responses_lite: true,
    // Gateway adapters use request-level effort, regardless of template capabilities.
    supports_reasoning_effort_updates: false,
    tool_mode: "code_mode_only",
    multi_agent_version: getConfig().codexMultiAgentV1 === true ? "v1" : "v2",
    multi_agent_reasoning_effort: null,
    shell_type: template.shell_type,
    experimental_supported_tools: [],
    input_modalities: inputModalities,
    supports_image_detail_original: false,
    supports_parallel_tool_calls: true,
    context_window: candidate.contextWindow,
    max_context_window: candidate.contextWindow,
    max_output_tokens: candidate.maxOutputTokens,
    auto_compact_token_limit: null,
    comp_hash: null,
    effective_context_window_percent: 95,
    default_reasoning_level: defaultReasoningEffort,
    supported_reasoning_levels: reasoningEfforts.map((effort) => ({
      effort,
      description: `${effort} reasoning effort`,
    })),
    supports_reasoning_summary_parameter: supportsReasoning,
    supports_reasoning_summaries: supportsReasoning,
    default_reasoning_summary: supportsReasoning ? "auto" : "none",
    reasoning_summary_format: "experimental",
    availability_nux: null,
    upgrade: null,
    available_in_plans: template.available_in_plans,
    model_messages: template.model_messages,
    auto_review_model_override: null,
    default_service_tier: null,
    service_tiers: [],
    additional_speed_tiers: [],
    include_skills_usage_instructions: false,
    truncation_policy: { mode: "tokens", limit: 10_000 },
    base_instructions:
      template.base_instructions?.trim() ?
        template.base_instructions
      : FALLBACK_BASE_INSTRUCTIONS,
  }
}

function isCodexCatalogTimeout(error: unknown): boolean {
  return (
    error instanceof Error
    && (error.name === "TimeoutError" || error.name === "AbortError")
  )
}

function codexCatalogAuth(config: ResolvedProviderConfig): CodexAuthContext {
  if (!usesSharedOAuth()) return requireCodexAuthContext()
  if (!config.oauthAccountId || !config.apiKey) {
    throw new Error(
      "No shared Codex account is available for the model catalog",
    )
  }
  return { accountId: config.oauthAccountId, accessToken: config.apiKey }
}

async function loadCodexCatalog(
  c: Context,
  auth: CodexAuthContext,
  fallback: CodexCatalogResult | null = null,
): Promise<CodexCatalogResult | Response | null> {
  const { accountId } = auth
  // Codex appends its version after the configured catalog query parameters.
  const version = c.req.queries("client_version")?.at(-1)

  try {
    const response = await forwardCodexModels(
      c.req.url,
      c.req.raw.headers,
      auth,
    )
    if (!response.ok) return response

    const catalog: unknown = await response.json().catch((error: unknown) => {
      if (isCodexCatalogTimeout(error)) throw error
      return null
    })
    if (!isCodexModelsResponse(catalog)) {
      logger.warn("models.codex.catalog_invalid")
      return null
    }

    return {
      catalog,
      cacheFor: accountId && version ? { accountId, version } : undefined,
    }
  } catch (error) {
    if (!isCodexCatalogTimeout(error)) throw error
    logger.warn("models.codex.catalog_timeout", { error })
    const cached = accountId ? lastSuccessfulCatalogs.get(accountId) : undefined
    return cached && cached.version === version ?
        { catalog: cached.catalog }
      : fallback
  }
}

async function tryGetCodexCatalog(
  c: Context,
): Promise<CodexCatalogResult | null> {
  try {
    const providerConfig = await resolveProviderConfig("codex", undefined, {
      skipOAuthSession: true,
    })
    if (!providerConfig) return null

    const result = await loadCodexCatalog(c, codexCatalogAuth(providerConfig))
    if (result instanceof Response) {
      logger.warn("models.codex.catalog_fallback", {
        statusCode: result.status,
      })
      return null
    }

    return result
  } catch (error) {
    logger.warn("models.codex.catalog_error", { error })
    return null
  }
}

function selectTemplate(models: Array<CodexModel>): CodexModel {
  const candidates = models.length > 0 ? models : FALLBACK_CODEX_MODELS
  return (
    candidates.find(
      (model) =>
        model.visibility === "list" && model.supported_in_api !== false,
    ) ?? candidates[0]
  )
}

function getModelPriority(model: CodexModel): number {
  return typeof model.priority === "number" && Number.isFinite(model.priority) ?
      model.priority
    : 0
}

function getCandidatePriorityBase(
  candidate: SyntheticCodexModelCandidate,
): number {
  if (!candidate.providerName) return COPILOT_PRIORITY_BASE
  if (candidate.providerName === "opencode-go") return OPENCODE_GO_PRIORITY_BASE
  return PROVIDER_PRIORITY_BASE
}

function isCodexModelsResponse(value: unknown): value is CodexModelsResponse {
  if (!isRecord(value) || !Array.isArray(value.models)) return false
  return value.models.every(
    (model: unknown) => isRecord(model) && typeof model.slug === "string",
  )
}
