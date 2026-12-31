import { randomUUID } from "node:crypto"
import { events } from "fetch-event-stream"
import type { Context } from "hono"
import { streamSSE } from "hono/streaming"
import type { ContentfulStatusCode } from "hono/utils/http-status"

import { getProviderModelPdfSupport } from "~/lib/catalog/model-pdf-support"
import { findEndpointModel } from "~/lib/catalog/models"
import { parseProviderModelAlias } from "~/lib/catalog/provider-model"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { isAntigravityUserAgent } from "~/lib/cli/antigravity"
import {
  getConfig,
  getMessageApiWebSearchModel,
  getProviderConfig,
  getRawProviderConfig,
  isResponsesApiWebSearchEnabled,
  resolveMappedModelTargets,
  resolveProviderConfigForModel,
  type ModelConfig,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import {
  UPSTREAM_MODEL_HEADER,
  UPSTREAM_PROVIDER_HEADER,
  withUpstreamResponseHeaders,
} from "~/services/upstream-failover"
import { HTTPError } from "~/lib/http/error"
import { recordGoogleFirstToken } from "~/lib/http/first-token"
import { stripInternalRequestHeaders } from "~/lib/http/internal-headers"
import { requestContext } from "~/lib/http/request-context"
import { setPluginRequestModel } from "~/lib/http/request-events"
import {
  forEachWithIdleKeepalive,
  writeRawSSEIfConnected,
  writeSSEIfConnected,
} from "~/lib/http/sse"
import { resolveSubagentMarker } from "@copilot-api/runtime/http/subagent"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import {
  resolveConfiguredProviderModelAlias,
  resolveProviderConfig,
} from "~/lib/providers/provider-resolver"
import { state } from "@copilot-api/runtime/state"
import {
  createProviderTokenUsageRecorder,
  normalizeAnthropicUsage,
} from "~/lib/token-usage"
import type { AnthropicResponse } from "~/lib/types/anthropic"
import type {
  GoogleGenerateContentRequest,
  GoogleGenerateContentResponse,
  GoogleModelsResponse,
  GoogleUsageMetadata,
} from "~/lib/types/google"
import { translateGoogleUsage } from "~/protocols/messages-google/messages-to-google"
import { executeMessagesTargetWithSearch } from "~/routes/messages/http-execution"
import {
  isWebSearchOnlyRequest,
  resolveWebSearchRoute,
} from "~/routes/messages/web-search/fulfill"
import {
  getAggregatedModels,
  type ClientModel,
} from "~/routes/models/model-discovery"
import { applyMissingExtraBody } from "~/routes/provider/utils"
import { resolveCopilotRequestRuntime } from "~/services/copilot/runtime"
import { forwardGoogleGenerateContent } from "~/services/providers/google"
import { resolveOpencodeMessagesSession } from "~/services/providers/provider-proxy"

import {
  applyAntigravityModelEffort,
  createAntigravityModelCatalog,
  mayUseAntigravityModelAlias,
} from "./antigravity-models"
import { stripAntigravitySignatures } from "~/protocols/messages-google/antigravity-signatures"
import { translateMessagesStreamToGoogle } from "~/protocols/messages-google/messages-stream-to-google"
import { providerEndpoints } from "~/lib/catalog/model-capabilities"
import { dispatchGeneration } from "~/services/routing/dispatch"
import { planProviderAttempt } from "~/services/routing/plan"
import { translateGoogleToMessages } from "~/services/routing/translate-request"
import {
  createGoogleErrorPayload,
  GoogleMessagesTranslationError,
  translateAnthropicResponseToGoogle,
} from "~/protocols/messages-google/google-to-messages"

const logger = createHandlerLogger("google-handler")

const GOOGLE_MODEL_ACTION_PATH_PATTERN = /^\/v1beta\/models\/(.+)$/u
const SESSION_UUID_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu
// Empty SSE frames keep reverse proxies alive without emitting SSE comments
// (rejected by google.golang.org/genai) or synthetic JSON data chunks.
const GOOGLE_SSE_KEEPALIVE_FRAME = "\n\n"
const DEFAULT_GOOGLE_SSE_KEEPALIVE_INTERVAL_MS = 15_000

export const googleHandlerDependencies = {
  forwardGoogleGenerateContent,
  getAggregatedModels,
  getMessageApiWebSearchModel,
  getProviderConfig,
  executeMessagesTargetWithSearch,
  isResponsesApiWebSearchEnabled,
  resolveConfiguredProviderModelAlias,
  resolveProviderConfig,
  sseKeepaliveIntervalMs: DEFAULT_GOOGLE_SSE_KEEPALIVE_INTERVAL_MS,
}

export interface ParsedGoogleModelAction {
  model: string
  action: string
}

export function parseGoogleModelActionPath(
  url: string,
): ParsedGoogleModelAction | null {
  let pathname: string
  try {
    pathname = new URL(url).pathname
  } catch {
    pathname = url.split("?")[0] ?? ""
  }

  const match = GOOGLE_MODEL_ACTION_PATH_PATTERN.exec(pathname)
  if (!match) return null

  const suffix = match[1]
  const colonIndex = suffix.lastIndexOf(":")
  if (colonIndex <= 0 || colonIndex === suffix.length - 1) {
    return null
  }

  const rawModel = suffix.slice(0, colonIndex)
  const action = suffix.slice(colonIndex + 1)

  let decodedModel: string
  try {
    decodedModel = decodeURIComponent(rawModel)
  } catch {
    throw new GoogleMessagesTranslationError(
      "Malformed URL-encoded model identifier",
      400,
    )
  }

  const normalizedModel = decodedModel.replace(/^models\//u, "").trim()
  if (!normalizedModel) {
    throw new GoogleMessagesTranslationError(
      "Model identifier must not be empty",
      400,
    )
  }

  return { model: normalizedModel, action }
}

function toGoogleModelEntry(
  model: ClientModel,
): NonNullable<GoogleModelsResponse["models"]>[number] {
  const displayName =
    typeof model.display_name === "string" && model.display_name.length > 0 ?
      model.display_name
    : model.id
  const inputTokenLimit =
    typeof model.input_limit === "number" ? model.input_limit
    : typeof model.context_window === "number" ? model.context_window
    : undefined
  const outputTokenLimit =
    typeof model.max_output_tokens === "number" ?
      model.max_output_tokens
    : undefined

  return {
    name: `models/${model.id}`,
    displayName,
    ...(inputTokenLimit !== undefined ? { inputTokenLimit } : {}),
    ...(outputTokenLimit !== undefined ? { outputTokenLimit } : {}),
    supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
  }
}

type ModelAliasCatalog = ReturnType<typeof createAntigravityModelCatalog>

type ModelAliases = Pick<
  ModelAliasCatalog,
  "mediaAliases" | "pdfSupport" | "variants"
>

let modelAliasCatalog:
  | {
      config: ReturnType<typeof getConfig>
      copilotModels: typeof state.models
      aliases: ModelAliases
    }
  | undefined

let inFlightAliasCatalogRefresh:
  | {
      config: ReturnType<typeof getConfig>
      copilotModels: typeof state.models
      promise: Promise<ModelAliasCatalog>
    }
  | undefined

function refreshModelAliasCatalog(c: Context): Promise<ModelAliasCatalog> {
  const config = getConfig()
  const copilotModels = state.models
  const pending = (async () => {
    const models = await googleHandlerDependencies.getAggregatedModels(
      stripInternalRequestHeaders(c.req.raw.headers),
      {
        deferProviderDisplayNames: true,
        includeImageModels: false,
        includeUnlistedModelMappings: true,
      },
    )
    const catalog = createAntigravityModelCatalog(
      models,
      googleHandlerDependencies.getProviderConfig,
    )
    if (getConfig() === config && state.models === copilotModels) {
      modelAliasCatalog = {
        config,
        copilotModels,
        aliases: {
          mediaAliases: catalog.mediaAliases,
          pdfSupport: catalog.pdfSupport,
          variants: catalog.variants,
        },
      }
    }
    return catalog
  })()

  const entry = { config, copilotModels, promise: pending }
  inFlightAliasCatalogRefresh = entry
  const clearInFlight = () => {
    if (inFlightAliasCatalogRefresh === entry) {
      inFlightAliasCatalogRefresh = undefined
    }
  }
  pending.then(clearInFlight, clearInFlight)
  return pending
}

export async function handleGoogleModelsList(c: Context): Promise<Response> {
  const { entries } = await refreshModelAliasCatalog(c)
  const response: GoogleModelsResponse = {
    models: entries.map(toGoogleModelEntry),
  }
  return c.json(response)
}

async function getModelAliases(c: Context): Promise<ModelAliases> {
  const config = getConfig()
  const copilotModels = state.models
  const catalog = modelAliasCatalog
  if (catalog?.config === config && catalog.copilotModels === copilotModels) {
    return catalog.aliases
  }
  const inFlight = inFlightAliasCatalogRefresh
  if (inFlight?.config === config && inFlight.copilotModels === copilotModels) {
    return await inFlight.promise
  }
  return await refreshModelAliasCatalog(c)
}

function readSessionLabel(value: unknown): string | undefined {
  const id = typeof value === "string" ? value.trim() : ""
  return SESSION_UUID_PATTERN.test(id) ? id : undefined
}

function applyAntigravitySessionLabels(
  labels: GoogleGenerateContentRequest["labels"],
): void {
  const context = requestContext.getStore()
  if (!labels || !context || !isAntigravityUserAgent(context.userAgent)) return
  if (context.sessionAffinity || context.rootSessionId) return

  context.sessionAffinity = readSessionLabel(labels.cascade_id)
  context.rootSessionId = readSessionLabel(labels.root_cascade_id)
  // Auxiliary AGY calls (e.g. title generation) carry labels without cascade IDs.
  if (!context.sessionAffinity && !context.rootSessionId) {
    context.sessionAffinity = randomUUID()
  }
  context.parentSessionId ??= readSessionLabel(labels.parent_cascade_id)
  context.subagent = resolveSubagentMarker(
    context.rootSessionId,
    context.sessionAffinity,
  )
  if (context.sessionAffinity) {
    context.pluginRequest?.setSessionId(context.sessionAffinity)
  }
}

export async function handleGoogleGenerateContent(
  c: Context,
): Promise<Response> {
  try {
    const parsedPath = parseGoogleModelActionPath(c.req.url)
    if (!parsedPath) {
      return c.json(
        createGoogleErrorPayload(
          404,
          "Expected path ending with ':generateContent' or ':streamGenerateContent'",
        ),
        404,
      )
    }

    if (
      parsedPath.action !== "generateContent"
      && parsedPath.action !== "streamGenerateContent"
    ) {
      return c.json(
        createGoogleErrorPayload(
          400,
          `Unsupported Google Gemini action '${parsedPath.action}'. Supported actions are 'generateContent' and 'streamGenerateContent'.`,
        ),
        400,
      )
    }

    let requestBody: GoogleGenerateContentRequest
    try {
      requestBody = await c.req.json<GoogleGenerateContentRequest>()
    } catch {
      return c.json(
        createGoogleErrorPayload(400, "Invalid JSON request body"),
        400,
      )
    }

    const stream = parsedPath.action === "streamGenerateContent"
    const useSSE = c.req.query("alt")?.toLowerCase() === "sse"
    applyAntigravitySessionLabels(requestBody?.labels)
    setPluginRequestModel(parsedPath.model, stream)

    let mappingSource = parsedPath.model
    let isMediaAlias = false
    let catalogPdfSupport: ReadonlyMap<string, boolean> | undefined
    let mappedTargets = resolveMappedModelTargets(mappingSource)
    if (
      mappedTargets.length === 1
      && mappedTargets[0] === parsedPath.model
      && mayUseAntigravityModelAlias(parsedPath.model)
    ) {
      const { mediaAliases, pdfSupport, variants } = await getModelAliases(c)
      const model = mediaAliases.get(parsedPath.model) ?? parsedPath.model
      if (model !== parsedPath.model) {
        isMediaAlias = true
        catalogPdfSupport = pdfSupport
        mappingSource = model
        mappedTargets = resolveMappedModelTargets(mappingSource)
      }
      const variant =
        mappedTargets.length === 1 && mappedTargets[0] === model ?
          variants.get(model)
        : undefined
      if (variant) {
        mappingSource = variant.model
        mappedTargets = resolveMappedModelTargets(mappingSource)
        applyAntigravityModelEffort(requestBody, variant.effort)
      }
    }

    return await dispatchGeneration({
      client: "gemini",
      requestedModel: parsedPath.model,
      mappingSource,
      targets: mappedTargets,
      payload: requestBody,
      clientSignal: c.req.raw.signal,
      execute: ({ payload, targetModel, requestedModel, hasFallbackTargets }) =>
        handleGoogleGenerateContentForTarget(c, {
          action: parsedPath.action,
          catalogSupportPdf: catalogPdfSupport?.get(targetModel),
          hasFallbackTargets,
          mappedModel: targetModel,
          isMediaAlias,
          publicModel: requestedModel,
          requestBody: payload,
          stream,
          useSSE,
        }),
    })
  } catch (error) {
    if (error instanceof GoogleMessagesTranslationError) {
      return c.json(
        createGoogleErrorPayload(error.status, error.message),
        error.status,
      )
    }
    throw error
  }
}

async function handleGoogleGenerateContentForTarget(
  c: Context,
  options: {
    action: string
    catalogSupportPdf?: boolean
    hasFallbackTargets: boolean
    mappedModel: string
    isMediaAlias: boolean
    publicModel: string
    requestBody: GoogleGenerateContentRequest
    stream: boolean
    useSSE: boolean
  },
): Promise<Response> {
  const { action, mappedModel, publicModel, requestBody, stream, useSSE } =
    options
  debugJson(logger, "Google generateContent request:", {
    action,
    mappedModel,
    model: publicModel,
    useSSE,
    requestBody,
  })

  const providerAlias =
    await googleHandlerDependencies.resolveConfiguredProviderModelAlias(
      mappedModel,
      googleHandlerDependencies.resolveProviderConfig,
    )
  let providerConfig: ResolvedProviderConfig | null = null
  if (providerAlias) {
    const configuredProvider =
      await googleHandlerDependencies.resolveProviderConfig(
        providerAlias.provider,
      )
    providerConfig =
      configuredProvider ?
        resolveProviderConfigForModel(configuredProvider, providerAlias.model)
      : null
    if (
      providerConfig
      && planProviderAttempt("gemini", providerConfig.type, providerAlias.model)
        .kind === "native"
    ) {
      const response = await handleNativeGoogleProviderPassthrough(c, {
        model: providerAlias.model,
        payload: requestBody,
        providerConfig,
        stream,
        useSSE,
      })
      return withUpstreamResponseHeaders(
        response,
        providerAlias.provider,
        providerAlias.model,
      )
    }
  }

  // Prefer catalog metadata for known models, including live Copilot capabilities.
  // Only mapping targets absent from the catalog need a fresh provider lookup.
  let supportPdf = !options.isMediaAlias
  if (options.isMediaAlias) {
    if (options.catalogSupportPdf !== undefined) {
      supportPdf = options.catalogSupportPdf
    } else if (providerAlias) {
      supportPdf =
        providerConfig ?
          getProviderModelPdfSupport(providerAlias.model, providerConfig)
        : false
    } else {
      await resolveCopilotRequestRuntime()
      supportPdf = getProviderModelPdfSupport(
        mappedModel,
        {
          ...getRawProviderConfig(GITHUB_COPILOT_PROVIDER),
          name: GITHUB_COPILOT_PROVIDER,
        },
        findEndpointModel(mappedModel),
      )
    }
  }

  const messagesPayload = translateGoogleToMessages(requestBody, {
    model: mappedModel,
    supportPdf,
    stream,
  })
  debugJson(logger, "Translated Messages payload:", messagesPayload)

  if (isWebSearchOnlyRequest(messagesPayload)) {
    const webSearchModel =
      googleHandlerDependencies.getMessageApiWebSearchModel()
    const responsesWebSearchEnabled =
      googleHandlerDependencies.isResponsesApiWebSearchEnabled()
    const webSearchRoute = await resolveWebSearchRoute(messagesPayload, {
      webSearchModel,
      responsesWebSearchEnabled,
      resolveProviderConfig: googleHandlerDependencies.resolveProviderConfig,
    })

    if (webSearchRoute.kind === "strip") {
      return c.json(
        createGoogleErrorPayload(
          400,
          buildGoogleWebSearchUnavailableMessage(webSearchModel),
        ),
        400,
      )
    }

    if (webSearchRoute.kind === "provider") {
      const configuredWebSearchProvider =
        await googleHandlerDependencies.resolveProviderConfig(
          webSearchRoute.alias.provider,
        )
      const webSearchProviderConfig =
        configuredWebSearchProvider
        && resolveProviderConfigForModel(
          configuredWebSearchProvider,
          webSearchRoute.alias.model,
        )
      if (
        webSearchProviderConfig
        && providerEndpoints[webSearchProviderConfig.type].protocol === "gemini"
      ) {
        const response = await handleNativeGoogleProviderPassthrough(c, {
          model: webSearchRoute.alias.model,
          payload: requestBody,
          providerConfig: webSearchProviderConfig,
          stream,
          useSSE,
        })
        return withUpstreamResponseHeaders(
          response,
          webSearchRoute.alias.provider,
          webSearchRoute.alias.model,
        )
      }
      if (
        webSearchProviderConfig
        && providerEndpoints[webSearchProviderConfig.type].protocol === "chat"
      ) {
        return c.json(
          createGoogleErrorPayload(
            400,
            `Google Search is not supported by 'messageApiWebSearchModel' ('${webSearchModel}') because provider '${webSearchRoute.alias.provider}' uses type 'openai-compatible'.`,
          ),
          400,
        )
      }
    }
  }

  const messagesResponse =
    await googleHandlerDependencies.executeMessagesTargetWithSearch(
      c,
      messagesPayload,
      {
        forwardStructuredOutput: true,
        hasFallbackTargets: options.hasFallbackTargets,
        usageEndpoint: "generate_content",
      },
    )

  if (!messagesResponse.ok) {
    return messagesResponse
  }

  const upstreamProvider =
    messagesResponse.headers.get(UPSTREAM_PROVIDER_HEADER) ?? undefined
  const upstreamModel =
    messagesResponse.headers.get(UPSTREAM_MODEL_HEADER) ?? undefined
  const attachHeaders = (response: Response): Response =>
    upstreamProvider && upstreamModel ?
      withUpstreamResponseHeaders(response, upstreamProvider, upstreamModel)
    : response

  const contentType = messagesResponse.headers.get("content-type") ?? ""
  if (contentType.includes("text/event-stream")) {
    if (!stream) {
      clearStreamSSEHeaders(c)
      await messagesResponse.body?.cancel()
      throw new GoogleMessagesTranslationError(
        "Messages API returned a stream for a non-streaming generateContent request",
        502,
      )
    }
    if (useSSE) {
      return attachHeaders(
        streamTranslatedGoogleSSE(c, messagesResponse, publicModel),
      )
    }
    clearStreamSSEHeaders(c)
    return attachHeaders(
      await collectTranslatedGoogleJsonArray(c, messagesResponse, publicModel),
    )
  }

  const body: unknown = await messagesResponse.json()
  if (!isAnthropicResponse(body)) {
    throw new GoogleMessagesTranslationError(
      "Messages API returned an invalid response body",
      502,
    )
  }

  const googleResponse = translateAnthropicResponseToGoogle(body, publicModel, {
    preserveAntigravityReasoning: isAntigravityUserAgent(
      c.req.header("user-agent"),
    ),
  })
  debugJson(logger, "Translated Google response:", googleResponse)

  if (!stream) {
    return attachHeaders(c.json(googleResponse))
  }
  if (useSSE) {
    return attachHeaders(
      streamSSE(c, async (sseStream) => {
        await writeSSEIfConnected(sseStream, {
          data: JSON.stringify(googleResponse),
        })
      }),
    )
  }
  return attachHeaders(c.json([googleResponse]))
}

function buildGoogleWebSearchUnavailableMessage(
  webSearchModel: string | undefined,
): string {
  if (!webSearchModel) {
    return "Google Search is not configured on this gateway. Configure 'messageApiWebSearchModel' (and enable 'useResponsesApiWebSearch' for Copilot models) or route the model to a Google provider."
  }
  if (parseProviderModelAlias(webSearchModel)) {
    return `Google Search is unavailable because 'messageApiWebSearchModel' ('${webSearchModel}') does not match an enabled provider.`
  }
  return "Google Search is disabled because 'useResponsesApiWebSearch' is off. Enable 'useResponsesApiWebSearch' or configure 'messageApiWebSearchModel' with a web-search-capable provider."
}

function clearStreamSSEHeaders(c: Context): void {
  c.header("Transfer-Encoding", undefined)
  c.header("Cache-Control", undefined)
  c.header("Connection", undefined)
}

function createAbortableResponse(
  response: Response,
  signal: AbortSignal,
): Response {
  return new Response(
    response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
      signal,
    }),
    { headers: response.headers },
  )
}

function createAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  const error = new Error("The operation was aborted")
  error.name = "AbortError"
  return error
}

function resolveGoogleErrorStatus(
  code: number | undefined,
): ContentfulStatusCode {
  return (
    (
      typeof code === "number"
      && Number.isInteger(code)
      && code >= 400
      && code <= 599
    ) ?
      code
    : 502) as ContentfulStatusCode
}

function markProtocolFailed(): void {
  const timing = requestContext.getStore()?.requestTiming
  if (timing) timing.protocolFailed = true
}

function applyGoogleModelConfigDefaults(
  payload: GoogleGenerateContentRequest,
  modelConfig: ModelConfig | undefined,
): GoogleGenerateContentRequest {
  if (
    !modelConfig
    || typeof payload !== "object"
    || payload === null
    || Array.isArray(payload)
  ) {
    return payload
  }

  const extraGenerationConfig = modelConfig.extraBody?.generationConfig
  const hasExtraGenerationConfig =
    Boolean(extraGenerationConfig)
    && typeof extraGenerationConfig === "object"
    && !Array.isArray(extraGenerationConfig)
  const hasSamplingDefaults =
    modelConfig.temperature !== undefined
    || modelConfig.topP !== undefined
    || modelConfig.topK !== undefined

  if (!hasSamplingDefaults && !modelConfig.extraBody) {
    return payload
  }

  const forwarded: GoogleGenerateContentRequest = { ...payload }
  if (hasSamplingDefaults || hasExtraGenerationConfig) {
    const generationConfig: Record<string, unknown> = {
      ...forwarded.generationConfig,
    }
    if (
      generationConfig.temperature === undefined
      && modelConfig.temperature !== undefined
    ) {
      generationConfig.temperature = modelConfig.temperature
    }
    if (generationConfig.topP === undefined && modelConfig.topP !== undefined) {
      generationConfig.topP = modelConfig.topP
    }
    if (generationConfig.topK === undefined && modelConfig.topK !== undefined) {
      generationConfig.topK = modelConfig.topK
    }
    if (hasExtraGenerationConfig) {
      for (const [key, value] of Object.entries(
        extraGenerationConfig as Record<string, unknown>,
      )) {
        if (generationConfig[key] === undefined) {
          generationConfig[key] = value
        }
      }
    }
    forwarded.generationConfig = generationConfig
  }

  applyMissingExtraBody(forwarded as unknown as Record<string, unknown>, {
    extraBody: modelConfig.extraBody,
  })
  return forwarded
}

async function* readNativeGoogleStream(
  upstream: Response,
  signal: AbortSignal,
): AsyncGenerator<GoogleGenerateContentResponse> {
  const response = createAbortableResponse(upstream, signal)
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    for await (const event of events(response, signal)) {
      if (!event.data || event.data === "[DONE]") continue
      yield JSON.parse(event.data) as GoogleGenerateContentResponse
    }
    return
  }

  const body = (await response.json()) as
    GoogleGenerateContentResponse | Array<GoogleGenerateContentResponse>
  yield* Array.isArray(body) ? body : [body]
}

async function handleNativeGoogleProviderPassthrough(
  c: Context,
  options: {
    model: string
    payload: GoogleGenerateContentRequest
    providerConfig: ResolvedProviderConfig
    stream: boolean
    useSSE: boolean
  },
): Promise<Response> {
  const { model, payload, providerConfig, stream, useSSE } = options
  const modelConfig = providerConfig.models?.[model]
  const forwardedPayload = applyGoogleModelConfigDefaults(
    stripAntigravitySignatures(payload),
    modelConfig,
  )
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, c.req.raw.signal])

  const upstream = await googleHandlerDependencies.forwardGoogleGenerateContent(
    providerConfig,
    model,
    forwardedPayload,
    c.req.raw.headers,
    {
      stream,
      clientSignal: signal,
      sessionId: resolveOpencodeMessagesSession(),
    },
  )

  if (!upstream.ok) {
    throw new HTTPError("Failed to create Google response", upstream)
  }

  const recordUsage = createProviderTokenUsageRecorder({
    baseUrl: providerConfig.baseUrl,
    endpoint: "generate_content",
    model,
    modelsDevProviderId: providerConfig.modelsDevProviderId,
    pricing: modelConfig?.pricing,
    pricingCurrency: providerConfig.pricingCurrency,
    providerName: providerConfig.name,
  })

  if (!stream) {
    const response = (await upstream.json()) as GoogleGenerateContentResponse
    recordUsage(
      normalizeAnthropicUsage(translateGoogleUsage(response.usageMetadata)),
    )
    return c.json(response)
  }

  let usageMetadata: GoogleUsageMetadata = {}
  const recordStreamChunk = (chunk: GoogleGenerateContentResponse): void => {
    recordGoogleFirstToken(chunk)
    if (chunk.usageMetadata) {
      usageMetadata = { ...usageMetadata, ...chunk.usageMetadata }
    }
  }

  if (!useSSE) {
    const chunks: Array<GoogleGenerateContentResponse> = []
    try {
      for await (const chunk of readNativeGoogleStream(upstream, signal)) {
        recordStreamChunk(chunk)
        chunks.push(chunk)
      }
      if (signal.aborted) {
        throw createAbortError(signal.reason)
      }
    } finally {
      controller.abort()
      recordUsage(normalizeAnthropicUsage(translateGoogleUsage(usageMetadata)))
    }

    const errorChunk = chunks.find((chunk) => chunk.error)
    if (errorChunk?.error) {
      markProtocolFailed()
      return c.json(errorChunk, resolveGoogleErrorStatus(errorChunk.error.code))
    }

    return c.json(chunks)
  }

  return streamSSE(c, async (sseStream) => {
    sseStream.onAbort(() => controller.abort())
    try {
      await forEachWithIdleKeepalive(readNativeGoogleStream(upstream, signal), {
        intervalMs: googleHandlerDependencies.sseKeepaliveIntervalMs,
        signal,
        onChunk: async (chunk) => {
          recordStreamChunk(chunk)
          return await writeSSEIfConnected(
            sseStream,
            { data: JSON.stringify(chunk) },
            chunk.error ? "error" : undefined,
          )
        },
        onKeepalive: () =>
          writeRawSSEIfConnected(sseStream, GOOGLE_SSE_KEEPALIVE_FRAME),
      })
    } catch (error) {
      if (!signal.aborted) {
        logger.warn("google.passthrough.stream_interrupted", error)
        const errorPayload = createGoogleErrorPayload(
          502,
          error instanceof Error ? error.message : "Google stream interrupted",
        )
        await writeSSEIfConnected(
          sseStream,
          { data: JSON.stringify(errorPayload) },
          "error",
        )
      }
    } finally {
      controller.abort()
      recordUsage(normalizeAnthropicUsage(translateGoogleUsage(usageMetadata)))
    }
  })
}

function streamTranslatedGoogleSSE(
  c: Context,
  messagesResponse: Response,
  fallbackModel: string,
): Response {
  return streamSSE(c, async (sseStream) => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, c.req.raw.signal])
    sseStream.onAbort(() => controller.abort())
    try {
      const response = createAbortableResponse(messagesResponse, signal)
      await forEachWithIdleKeepalive(
        translateMessagesStreamToGoogle(events(response, signal), {
          fallbackModel,
          signal,
          preserveAntigravityReasoning: isAntigravityUserAgent(
            c.req.header("user-agent"),
          ),
        }),
        {
          intervalMs: googleHandlerDependencies.sseKeepaliveIntervalMs,
          signal,
          onChunk: async (chunk) => {
            debugJson(logger, "Translated Google stream chunk:", chunk)
            return await writeSSEIfConnected(
              sseStream,
              { data: JSON.stringify(chunk) },
              chunk.error ? "error" : undefined,
            )
          },
          onKeepalive: () =>
            writeRawSSEIfConnected(sseStream, GOOGLE_SSE_KEEPALIVE_FRAME),
        },
      )
    } finally {
      controller.abort()
    }
  })
}

async function collectTranslatedGoogleJsonArray(
  c: Context,
  messagesResponse: Response,
  fallbackModel: string,
): Promise<Response> {
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, c.req.raw.signal])
  const chunks: Array<GoogleGenerateContentResponse> = []
  try {
    const response = createAbortableResponse(messagesResponse, signal)
    for await (const chunk of translateMessagesStreamToGoogle(
      events(response, signal),
      {
        fallbackModel,
        signal,
        preserveAntigravityReasoning: isAntigravityUserAgent(
          c.req.header("user-agent"),
        ),
      },
    )) {
      chunks.push(chunk)
    }
    if (c.req.raw.signal.aborted) {
      throw createAbortError(c.req.raw.signal.reason)
    }
  } finally {
    controller.abort()
  }

  const errorChunk = chunks.find((chunk) => chunk.error)
  if (errorChunk?.error) {
    markProtocolFailed()
    return c.json(errorChunk, resolveGoogleErrorStatus(errorChunk.error.code))
  }

  return c.json(chunks)
}

function isAnthropicResponse(value: unknown): value is AnthropicResponse {
  return (
    typeof value === "object"
    && value !== null
    && "type" in value
    && value.type === "message"
    && "content" in value
    && Array.isArray(value.content)
  )
}
