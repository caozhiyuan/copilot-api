import type { Context } from "hono"

import { streamSSE } from "hono/streaming"

import { logCodexRateLimitsEvent } from "~/lib/providers/codex-rate-limit"
import {
  type ModelConfig,
  type ProviderType,
  type ResolvedProviderConfig,
  resolveProviderConfigForModel,
} from "@copilot-api/runtime/config"
import { HTTPError } from "~/lib/http/error"
import { recordResponsesFirstToken } from "~/lib/http/first-token"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import {
  observeProviderResponsesQuota,
  setRequestUpstreamQuotaTarget,
} from "~/lib/providers/upstream-quota-cooldown"
import { requestContext } from "~/lib/http/request-context"
import {
  readResponsesStreamEvent,
  type ResponsesStreamChunk,
} from "~/lib/http/responses-stream-event"
import { writeSSEIfConnected } from "~/lib/http/sse"
import {
  createProviderTokenUsageRecorder,
  normalizeResponsesUsage,
  recordTokenUsageEvent,
  type UsageTokens,
} from "~/lib/token-usage"
import { hasAnyToken } from "~/lib/token-usage/normalize"
import { isResponsesStream } from "~/lib/utils"
import { isCodexUserAgent } from "~/routes/models/codex-models"
import { isOpencodeUserAgent } from "~/routes/models/opencode-models"
import {
  applyDefaultReasoningSummary,
  applyResponsesApiContextManagement,
  compactInputByLatestCompaction,
  filterReasoningForTransport,
  normalizeResponsesReasoningContext,
  replayMessagesCompactionForResponses,
} from "~/routes/responses/utils"
import { handleResponsesViaMessages } from "~/routes/responses/messages-handler"
import { createResponsesStreamTerminalTracker } from "~/routes/responses/stream-failure"
import { getCodexTaskTitleModel } from "~/routes/responses/task-title"
import {
  buildForwardedProviderResponseHeaders,
  forwardProviderResponseHeaders,
  normalizeProviderResponsesReasoningEffort,
} from "~/routes/provider/utils"

import type {
  ResponsesPayload,
  ResponsesResult,
  ResponseStreamEvent,
  ResponsesStream,
} from "~/lib/types/responses"
import {
  forwardCodexResponses,
  resolveCodexResponsesTransport,
} from "~/services/codex/create-responses"
import { getModels as getCodexModels } from "~/services/codex/get-models"
import { createResponsesSafeStream } from "~/services/responses-websocket-helpers"
import { createResponsesHttpEventStream } from "~/services/responses-http"
import { getCodexSubscriptionPlanType } from "~/services/subscription-usage"
import {
  createProviderProxyResponse,
  forwardProviderResponses,
} from "~/services/providers/provider-proxy"
import type { ContentfulStatusCode } from "hono/utils/http-status"

const logger = createHandlerLogger("provider-responses-handler")

export const providerResponsesHandlerDependencies = {
  resolveProviderConfig,
}

export async function handleProviderResponsesForProvider(
  c: Context,
  options: {
    payload: ResponsesPayload
    provider: string
    publicModel?: string
  },
): Promise<Response> {
  const { payload, provider } = options
  const taskTitleModel = getCodexTaskTitleModel(
    c.req.header("user-agent"),
    payload.input,
    provider,
  )
  if (taskTitleModel) payload.model = taskTitleModel
  setRequestUpstreamQuotaTarget(payload.model, payload.service_tier)
  const publicModel = taskTitleModel ?? options.publicModel ?? payload.model

  debugJson(logger, "Responses request payload:", {
    payload,
    provider,
  })

  const configuredProvider =
    await providerResponsesHandlerDependencies.resolveProviderConfig(provider)
  const providerConfig =
    configuredProvider
    && resolveProviderConfigForModel(configuredProvider, payload.model)
  if (!providerConfig) {
    return c.json(
      {
        error: {
          message: `Provider '${provider}' does not support the /v1/responses endpoint`,
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  const effectiveType = providerConfig.type
  const normalizedReasoningEffort = normalizeProviderResponsesReasoningEffort(
    payload,
    providerConfig,
  )
  if (normalizedReasoningEffort) {
    logger.debug(
      `Normalized reasoning effort from ${normalizedReasoningEffort.from} to ${normalizedReasoningEffort.to} based on the provider model configuration`,
    )
  }

  if (shouldFallbackToMessages(c, payload.model, effectiveType)) {
    filterReasoningForTransport(payload, true)
    return await handleResponsesViaMessages(c, {
      payload,
      publicModel,
      targetModel: `${provider}/${payload.model}`,
    })
  }

  if (effectiveType !== "openai-responses") {
    return c.json(
      {
        error: {
          message: `Provider '${provider}' does not support the /v1/responses endpoint`,
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  filterReasoningForTransport(payload, false)
  applyDefaultReasoningSummary(payload)
  const normalizedReasoningContext = normalizeResponsesReasoningContext(payload)
  if (normalizedReasoningContext) {
    logger.debug(
      `Normalized reasoning context from ${normalizedReasoningContext.from} to ${normalizedReasoningContext.to} for model ${payload.model}`,
    )
  }

  const model =
    providerConfig.name === "codex" ?
      getCodexModels().data.find((model) => model.id === payload.model)
    : undefined

  // Smaller than the client compaction threshold, use server-side compaction to maintain cache hit rate.
  const shouldCompactInput = applyResponsesApiContextManagement(
    payload,
    model?.capabilities.limits.max_prompt_tokens,
    {
      compactThresholdRatio: 0.8,
      source: "responses",
    },
  )
  if (shouldCompactInput) {
    compactInputByLatestCompaction(payload)
  }
  replayMessagesCompactionForResponses(payload)

  debugJson(logger, "Translated Responses request payload:", {
    contextManagement: payload.context_management,
    provider,
  })

  const modelConfig = providerConfig.models?.[payload.model]

  if (providerConfig.name === "codex") {
    const transport = resolveCodexResponsesTransport()
    const streamAbort =
      payload.stream && transport === "websocket" ?
        new AbortController()
      : undefined
    const tier = payload.service_tier?.trim().toLowerCase()
    const auth =
      providerConfig.oauthAccountId ?
        {
          accountId: providerConfig.oauthAccountId,
          accessToken: providerConfig.apiKey,
        }
      : undefined
    const planType =
      tier === "fast" || tier === "priority" ?
        getCodexSubscriptionPlanType(auth)
      : undefined
    const upstreamResponse = await forwardCodexResponses(
      payload,
      c.req.raw.headers,
      providerConfig.baseUrl,
      {
        auth,
        clientSignal:
          streamAbort ?
            AbortSignal.any([c.req.raw.signal, streamAbort.signal])
          : c.req.raw.signal,
        onResponseHeaders: (headers) =>
          forwardProviderResponseHeaders(c, headers),
      },
    )
    const recordUsage = createProviderResponsesUsageRecorder(
      payload,
      provider,
      modelConfig,
      providerConfig,
      planType,
    )

    if (payload.stream && isResponsesStream(upstreamResponse)) {
      return streamProviderResponses(c, upstreamResponse, {
        normalizeCodex: true,
        provider,
        publicModel,
        recordUsage,
        streamAbort,
      })
    }

    const responseBody = upstreamResponse as ResponsesResult
    await recordUsage(normalizeResponsesUsage(responseBody.usage))
    return c.json(responseBody)
  }

  const upstreamResponse = await forwardProviderResponses(
    providerConfig,
    payload,
    c.req.raw.headers,
    { clientSignal: c.req.raw.signal },
  )

  if (!upstreamResponse.ok) {
    throw new HTTPError(
      `Failed to create ${provider} responses`,
      upstreamResponse,
    )
  }

  const recordUsage = createProviderResponsesUsageRecorder(
    payload,
    provider,
    modelConfig,
    providerConfig,
  )

  if (payload.stream) {
    return streamProviderResponses(c, getResponsesEvents(upstreamResponse), {
      normalizeCodex: false,
      provider,
      publicModel,
      recordUsage,
    })
  }

  const responseBody = (await upstreamResponse
    .clone()
    .json()) as ResponsesResult
  await recordUsage(normalizeResponsesUsage(responseBody.usage))

  return createProviderProxyResponse(upstreamResponse)
}

const shouldFallbackToMessages = (
  c: Context,
  modelId: string,
  effectiveType: ProviderType,
): boolean => {
  if (
    effectiveType === "anthropic"
    || effectiveType === "openai-compatible"
    || effectiveType === "google"
  ) {
    return true
  }

  const userAgent = c.req.header("user-agent")
  if (isCodexUserAgent(userAgent) || isOpencodeUserAgent(userAgent)) {
    return !(modelId.startsWith("gpt") || modelId.startsWith("codex"))
  }

  return false
}

const createProviderResponsesUsageRecorder = (
  payload: ResponsesPayload,
  provider: string,
  modelConfig: ModelConfig | undefined,
  providerConfig: Pick<
    ResolvedProviderConfig,
    "baseUrl" | "modelsDevProviderId" | "pricingCurrency"
  >,
  codexPlanType?: Promise<string | undefined>,
): ((usage: UsageTokens) => void | Promise<void>) => {
  const sessionAffinity =
    requestContext.getStore()?.sessionAffinity?.trim() || null

  const options = {
    baseUrl: providerConfig.baseUrl,
    endpoint: "responses" as const,
    model: payload.model,
    modelsDevProviderId: providerConfig.modelsDevProviderId,
    pricing: modelConfig?.pricing,
    pricingCurrency: providerConfig.pricingCurrency,
    providerName: provider,
    serviceTier: payload.service_tier,
    sessionId: sessionAffinity ?? "",
  }
  const recordUsage = createProviderTokenUsageRecorder(options)
  if (!codexPlanType) return recordUsage

  return async (usage) => {
    if (!hasAnyToken(usage) || usage.cost != null) {
      recordUsage(usage)
      return
    }
    recordTokenUsageEvent({
      ...usage,
      ...options,
      codexPlanType: await codexPlanType,
      source: "provider",
    })
  }
}

const streamProviderResponses = async (
  c: Context,
  upstreamResponse: ResponsesStream,
  options: {
    normalizeCodex: boolean
    provider: string
    publicModel: string
    recordUsage: (usage: UsageTokens) => void | Promise<void>
    streamAbort?: AbortController
  },
): Promise<Response> => {
  const iterator = upstreamResponse[Symbol.asyncIterator]()
  const firstResult = await iterator.next()
  if (firstResult.done) {
    await iterator.return?.()
    throw new HTTPError(
      `Empty stream from ${options.provider} responses`,
      new Response("", { status: 502 }),
    )
  }

  const firstChunk = firstResult.value
  const firstEvent = parseProviderResponsesStreamEvent(
    firstChunk,
    options.provider,
  )
  if (firstEvent?.type === "error") {
    const statusCode = firstEvent.status_code ?? 500
    await iterator.return?.()
    const headers =
      firstEvent.headers ?
        buildForwardedProviderResponseHeaders(new Headers(firstEvent.headers))
      : new Headers()
    headers.set("content-type", "application/json; charset=UTF-8")
    return new Response(
      JSON.stringify({
        error: {
          message: firstEvent.message,
          ...firstEvent.error,
        },
      }),
      {
        status: statusCode as ContentfulStatusCode,
        headers,
      },
    )
  }

  return streamSSE(c, async (stream) => {
    stream.onAbort(() => options.streamAbort?.abort())
    const terminalTracker = createResponsesStreamTerminalTracker(
      options.publicModel,
    )
    let responseId: string | undefined
    let usage: UsageTokens = {}

    const writeChunk = async (
      chunk: ResponsesStreamChunk,
      event = parseProviderResponsesStreamEvent(chunk, options.provider),
    ) => {
      debugJson(logger, "Responses stream chunk:", chunk)
      if (options.normalizeCodex) {
        logCodexRateLimitsEvent(event)
      }

      terminalTracker.observe(event)
      if (
        event
        && "response" in event
        && typeof event.response.id === "string"
        && event.response.id
      ) {
        responseId = event.response.id
      }

      recordResponsesFirstToken(event)
      if (event) {
        const nextUsage = getResponsesStreamEventUsage(event)
        if (nextUsage) {
          usage = nextUsage
        }
      }

      await writeSSEIfConnected(
        stream,
        {
          data: chunk.data ?? "",
          event: options.normalizeCodex && event ? event.type : chunk.event,
        },
        event?.type,
      )
    }

    try {
      await writeChunk(firstChunk, firstEvent)

      for await (const chunk of {
        [Symbol.asyncIterator]: () => iterator,
      }) {
        await writeChunk(chunk)
      }
    } finally {
      await iterator.return?.()

      const failure = terminalTracker.finalize(responseId)
      if (failure && (await writeSSEIfConnected(stream, failure.sse))) {
        logger.warn(
          `Responses stream ended without a terminal event; sent response.failed (${failure.code}: ${failure.message})`,
        )
      }
      await options.recordUsage(usage)
    }
  })
}

const parseProviderResponsesStreamEvent = (
  chunk: ResponsesStreamChunk,
  provider: string,
): ResponseStreamEvent | null => {
  try {
    return readResponsesStreamEvent(chunk)
  } catch (error) {
    logger.error("provider.responses.parse_chunk_error", {
      provider,
      data: chunk.data,
      error,
    })
    return null
  }
}

const getResponsesStreamEventUsage = (
  event: ResponseStreamEvent,
): UsageTokens | null => {
  if (
    event.type === "response.completed"
    || event.type === "response.failed"
    || event.type === "response.incomplete"
  ) {
    return normalizeResponsesUsage(event.response.usage)
  }

  return null
}

const getResponsesEvents = (response: Response): ResponsesStream =>
  createResponsesSafeStream(
    observeProviderResponsesQuota(
      createResponsesHttpEventStream(response),
      response,
    ),
  )
