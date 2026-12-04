import type { Context } from "hono"

import { streamSSE } from "hono/streaming"

import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"

import type {
  ResponsesResult,
  ResponseStreamEvent,
  ResponsesStream,
} from "~/lib/types/responses"

import { type ModelConfig, type ResolvedProviderConfig } from "~/lib/config"
import { logCodexRateLimitsEvent } from "~/lib/providers/codex-rate-limit"

import { HTTPError } from "~/lib/http/error"
import { recordResponsesFirstToken } from "~/lib/http/first-token"
import { debugJson, debugLazy } from "~/lib/logger"
import { writeSSEIfConnected } from "~/lib/http/sse"
import { resolveResponsesToolSearchName } from "~/lib/cli/tool-search"
import {
  normalizeResponsesUsage,
  type TokenUsageEndpoint,
  type UsageTokens,
} from "~/lib/token-usage"
import { isResponsesStream } from "~/lib/utils"

import {
  buildErrorEvent,
  createResponsesStreamState,
  translateResponsesStreamEvent,
} from "~/routes/messages/responses-stream-translation"
import { collectResponsesStreamResult } from "~/routes/messages/responses-stream-collection"
import {
  translateAnthropicMessagesToResponsesPayload,
  translateResponsesResultToAnthropic,
} from "~/routes/messages/responses-translation"
import {
  buildSyntheticStreamEvents,
  prepareWebSearchResponsesPayload,
  reconstructWebSearchResponse,
} from "~/routes/messages/web-search/fulfill"

import {
  applyResponsesApiContextManagement,
  compactInputByLatestCompaction,
} from "~/routes/responses/utils"
import { getModels as getCodexModels } from "~/services/codex/get-models"
import {
  forwardCodexResponses,
  resolveCodexResponsesTransport,
} from "~/services/codex/create-responses"
import { forwardProviderResponses } from "~/services/providers/provider-proxy"
import { createResponsesHttpEventStream } from "~/services/responses-http"
import { createResponsesSafeStream } from "~/services/responses-websocket-helpers"
import { extractEarlyStreamHttpError } from "~/services/upstream-failover"
import {
  buildForwardedProviderResponseHeaders,
  normalizeProviderResponsesReasoningEffort,
} from "~/routes/provider/utils"

import { logger } from "./log"
import { createProviderMessagesUsageRecorder } from "./usage"

export const handleOpenAIResponsesProviderWebSearchMessages = async (
  c: Context,
  options: {
    modelConfig: ModelConfig | undefined
    payload: AnthropicMessagesPayload
    provider: string
    providerConfig: ResolvedProviderConfig
    usageEndpoint?: TokenUsageEndpoint
  },
): Promise<Response> => {
  const { modelConfig, payload, provider, providerConfig, usageEndpoint } =
    options
  const responsesPayload = prepareWebSearchResponsesPayload(payload)
  const normalizedReasoningEffort = normalizeProviderResponsesReasoningEffort(
    responsesPayload,
    providerConfig,
  )
  if (normalizedReasoningEffort) {
    logger.debug(
      `Normalized reasoning effort from ${normalizedReasoningEffort.from} to ${normalizedReasoningEffort.to} based on the provider model configuration`,
    )
  }

  debugJson(logger, "provider.messages.responses.web_search.request", {
    payload: responsesPayload,
    provider,
  })

  if (providerConfig.name === "codex") {
    const upstreamResponse = await forwardCodexResponses(
      responsesPayload,
      c.req.raw.headers,
      providerConfig.baseUrl,
      { clientSignal: c.req.raw.signal },
    )

    if (isResponsesStream(upstreamResponse)) {
      const body = await collectResponsesStreamResult({
        errorMessagePrefix: `${provider} web search responses stream`,
        parseEvent: (data) =>
          parseResponsesProviderStreamChunk(data, providerConfig),
        upstreamResponse,
        logger,
      })
      return respondWebSearchProviderMessagesJson(c, {
        body,
        modelConfig,
        payload,
        pricingCurrency: providerConfig.pricingCurrency,
        provider,
        usageEndpoint,
      })
    }

    return respondWebSearchProviderMessagesJson(c, {
      body: upstreamResponse,
      modelConfig,
      payload,
      pricingCurrency: providerConfig.pricingCurrency,
      provider,
      usageEndpoint,
    })
  }

  const upstreamResponse = await forwardProviderResponses(
    providerConfig,
    responsesPayload,
    c.req.raw.headers,
    { clientSignal: c.req.raw.signal },
  )

  if (!upstreamResponse.ok) {
    logger.error("Failed to create provider web search responses", {
      provider,
      upstreamResponse,
    })
    throw new HTTPError(
      "Failed to create provider web search responses",
      upstreamResponse,
    )
  }

  const contentType = upstreamResponse.headers.get("content-type") ?? ""
  if (contentType.includes("text/event-stream")) {
    const body = await collectResponsesStreamResult({
      errorMessagePrefix: `${provider} web search responses stream`,
      parseEvent: (data) =>
        parseResponsesProviderStreamChunk(data, providerConfig),
      upstreamResponse: createResponsesHttpEventStream(upstreamResponse),
      logger,
    })
    return respondWebSearchProviderMessagesJson(c, {
      body,
      modelConfig,
      payload,
      pricingCurrency: providerConfig.pricingCurrency,
      provider,
      usageEndpoint,
    })
  }

  const jsonBody = (await upstreamResponse.json()) as ResponsesResult
  return respondWebSearchProviderMessagesJson(c, {
    body: jsonBody,
    modelConfig,
    payload,
    pricingCurrency: providerConfig.pricingCurrency,
    provider,
    usageEndpoint,
  })
}

export const handleOpenAIResponsesProviderMessages = async (
  c: Context,
  options: {
    forwardStructuredOutput?: boolean
    hasFallbackTargets?: boolean
    modelConfig: ModelConfig | undefined
    payload: AnthropicMessagesPayload
    provider: string
    providerConfig: ResolvedProviderConfig
    usageEndpoint?: TokenUsageEndpoint
  },
): Promise<Response> => {
  const {
    forwardStructuredOutput,
    hasFallbackTargets,
    modelConfig,
    payload,
    provider,
    providerConfig,
    usageEndpoint,
  } = options
  const selectedModel =
    providerConfig.name === "codex" ?
      getCodexModels().data.find((model) => model.id === payload.model)
    : undefined
  const wantsStream = payload.stream === true
  const responsesPayload = translateAnthropicMessagesToResponsesPayload(
    payload,
    {
      forwardStructuredOutput,
    },
  )
  const normalizedMessagesReasoningEffort =
    normalizeProviderResponsesReasoningEffort(responsesPayload, providerConfig)
  if (normalizedMessagesReasoningEffort) {
    logger.debug(
      `Normalized reasoning effort from ${normalizedMessagesReasoningEffort.from} to ${normalizedMessagesReasoningEffort.to} based on the provider model configuration`,
    )
  }

  if (providerConfig.name === "codex" && !wantsStream) {
    responsesPayload.stream = true
  }

  const shouldCompactInput = applyResponsesApiContextManagement(
    responsesPayload,
    selectedModel?.capabilities.limits.max_prompt_tokens,
    {
      source: "messages",
    },
  )
  if (shouldCompactInput) {
    compactInputByLatestCompaction(responsesPayload)
  }

  debugJson(logger, "provider.messages.responses.request", {
    payload: responsesPayload,
    provider,
  })

  if (providerConfig.name === "codex") {
    const codexTransport = resolveCodexResponsesTransport()
    const upstreamResponse = await forwardCodexResponses(
      responsesPayload,
      c.req.raw.headers,
      providerConfig.baseUrl,
      { clientSignal: c.req.raw.signal },
    )

    if (isResponsesStream(upstreamResponse)) {
      if (wantsStream) {
        return await streamResponsesProviderMessages({
          c,
          modelConfig,
          payload,
          peekEarlyWebSocketError: Boolean(
            hasFallbackTargets && codexTransport === "websocket",
          ),
          pricingCurrency: providerConfig.pricingCurrency,
          provider,
          providerConfig,
          upstreamResponse,
          usageEndpoint,
        })
      }

      const body = await collectResponsesStreamResult({
        errorMessagePrefix: `${provider} messages responses stream`,
        parseEvent: (data) =>
          parseResponsesProviderStreamChunk(data, providerConfig),
        upstreamResponse,
        logger,
      })
      return respondResponsesProviderMessagesJson(c, {
        body,
        modelConfig,
        payload,
        pricingCurrency: providerConfig.pricingCurrency,
        provider,
        providerConfig,
        usageEndpoint,
      })
    }

    return respondResponsesProviderMessagesJson(c, {
      body: upstreamResponse,
      modelConfig,
      payload,
      pricingCurrency: providerConfig.pricingCurrency,
      provider,
      providerConfig,
      usageEndpoint,
    })
  }

  const upstreamResponse = await forwardProviderResponses(
    providerConfig,
    responsesPayload,
    c.req.raw.headers,
    { clientSignal: c.req.raw.signal },
  )

  if (!upstreamResponse.ok) {
    logger.error("Failed to create provider responses", upstreamResponse)
    throw new HTTPError("Failed to create provider responses", upstreamResponse)
  }

  if (responsesPayload.stream) {
    return await streamResponsesProviderMessages({
      c,
      modelConfig,
      payload,
      pricingCurrency: providerConfig.pricingCurrency,
      provider,
      providerConfig,
      upstreamResponse: createResponsesSafeStream(
        createResponsesHttpEventStream(upstreamResponse),
      ),
      usageEndpoint,
    })
  }

  const jsonBody = (await upstreamResponse.json()) as ResponsesResult
  return respondResponsesProviderMessagesJson(c, {
    body: jsonBody,
    modelConfig,
    payload,
    pricingCurrency: providerConfig.pricingCurrency,
    provider,
    providerConfig,
    usageEndpoint,
  })
}

interface PrefetchedProviderStreamChunk {
  chunk: { data?: string; event?: string }
  parsed?: ResponseStreamEvent | null
}

const replayResponsesStream = async function* (
  prefetched: Array<PrefetchedProviderStreamChunk>,
  iterator: AsyncIterator<{ data?: string; event?: string }>,
  iteratorDone: boolean,
): AsyncGenerator<PrefetchedProviderStreamChunk, void, unknown> {
  for (const entry of prefetched) {
    yield entry
  }
  if (iteratorDone) {
    return
  }
  while (true) {
    const nextResult = await iterator.next()
    if (nextResult.done) {
      return
    }
    yield { chunk: nextResult.value }
  }
}

const wrapResponsesStreamEntries = async function* (
  source: AsyncIterable<{ data?: string; event?: string }>,
): AsyncGenerator<PrefetchedProviderStreamChunk, void, unknown> {
  for await (const chunk of source) {
    yield { chunk }
  }
}

export const streamResponsesProviderMessages = async ({
  c,
  modelConfig,
  payload,
  peekEarlyWebSocketError = false,
  pricingCurrency,
  provider,
  providerConfig,
  upstreamResponse,
  usageEndpoint,
}: {
  c: Context
  modelConfig: ModelConfig | undefined
  payload: AnthropicMessagesPayload
  peekEarlyWebSocketError?: boolean
  pricingCurrency: string | undefined
  provider: string
  providerConfig: ResolvedProviderConfig
  upstreamResponse: ResponsesStream
  usageEndpoint?: TokenUsageEndpoint
}): Promise<Response> => {
  logger.debug("provider.messages.responses.streaming", {
    provider,
  })
  let streamEntries: AsyncIterable<PrefetchedProviderStreamChunk> =
    wrapResponsesStreamEntries(upstreamResponse)
  let peekIterator: AsyncIterator<{ data?: string; event?: string }> | undefined

  if (peekEarlyWebSocketError) {
    const iterator = upstreamResponse[Symbol.asyncIterator]()
    peekIterator = iterator
    const prefetchedChunks: Array<PrefetchedProviderStreamChunk> = []
    let iteratorDone = false

    try {
      while (true) {
        const nextResult = await iterator.next()
        if (nextResult.done) {
          iteratorDone = true
          break
        }
        const chunk = nextResult.value
        if (chunk.event === "ping" || !chunk.data || chunk.data === "[DONE]") {
          prefetchedChunks.push({ chunk })
          if (chunk.data === "[DONE]") {
            break
          }
          continue
        }

        const parsed = parseResponsesProviderStreamChunk(
          chunk.data,
          providerConfig,
        )
        if (!parsed) {
          continue
        }

        if (parsed.type === "error") {
          const earlyError = extractEarlyStreamHttpError(parsed)
          if (earlyError) {
            await iterator.return?.()
            const headers = buildForwardedProviderResponseHeaders(
              earlyError.headers,
            )
            headers.set("content-type", "application/json; charset=UTF-8")
            const errorType =
              earlyError.statusCode === 429 ? "rate_limit_error"
              : earlyError.statusCode === 401 ? "authentication_error"
              : earlyError.statusCode === 403 ? "permission_error"
              : earlyError.statusCode >= 500 ? "api_error"
              : "invalid_request_error"
            return new Response(
              JSON.stringify({
                type: "error",
                error: {
                  type: errorType,
                  message: earlyError.message,
                },
              }),
              {
                status: earlyError.statusCode,
                headers,
              },
            )
          }
          prefetchedChunks.push({ chunk, parsed })
          break
        }

        if (
          typeof parsed.type === "string"
          && !parsed.type.startsWith("response.")
        ) {
          // Informational event (e.g., codex.rate_limits) already processed; keep peeking.
          continue
        }

        prefetchedChunks.push({ chunk, parsed })
        break
      }
    } catch (error) {
      await iterator.return?.()
      throw error
    }

    streamEntries = replayResponsesStream(
      prefetchedChunks,
      iterator,
      iteratorDone,
    )
  }

  const recordUsage = createProviderMessagesUsageRecorder(
    payload,
    provider,
    modelConfig,
    pricingCurrency,
    usageEndpoint,
  )
  return streamSSE(c, async (stream) => {
    let usage: UsageTokens = {}
    const streamState = createResponsesStreamState({
      toolSearchName: resolveResponsesToolSearchName({
        model: payload.model,
        tools: payload.tools,
      }),
    })
    let streamErrorMessage: string | undefined

    try {
      for await (const { chunk, parsed: predecoded } of streamEntries) {
        logger.debug(
          "provider.messages.responses.raw_stream_event:",
          chunk.data,
        )
        const eventName = chunk.event
        if (eventName === "ping") {
          await writeSSEIfConnected(stream, {
            event: "ping",
            data: '{"type":"ping"}',
          })
          continue
        }

        if (!chunk.data || chunk.data === "[DONE]") {
          if (chunk.data === "[DONE]") {
            break
          }
          continue
        }

        const parsed =
          predecoded !== undefined ? predecoded : (
            parseResponsesProviderStreamChunk(chunk.data, providerConfig)
          )
        recordResponsesFirstToken(parsed)
        if (!parsed) {
          continue
        }

        if (
          parsed.type === "response.completed"
          || parsed.type === "response.failed"
          || parsed.type === "response.incomplete"
        ) {
          usage = normalizeResponsesUsage(parsed.response.usage)
        }

        const events = translateResponsesStreamEvent(parsed, streamState)
        for (const event of events) {
          const eventData = JSON.stringify(event)
          debugLazy(logger, () => [
            "provider.messages.responses.translated_event:",
            eventData,
          ])
          await writeSSEIfConnected(stream, {
            event: event.type,
            data: eventData,
          })
        }
      }
    } catch (error) {
      if (!c.req.raw.signal.aborted) {
        streamErrorMessage =
          error instanceof Error && error.message ?
            error.message
          : String(error)
      }
    } finally {
      await peekIterator?.return?.()
      if (!streamState.messageCompleted && !c.req.raw.signal.aborted) {
        const errorEvent = buildErrorEvent(
          streamErrorMessage
            ?? `${provider} stream ended without a completion event, retry your request.`,
        )
        await writeSSEIfConnected(stream, {
          event: errorEvent.type,
          data: JSON.stringify(errorEvent),
        }).catch(() => undefined)
      }

      recordUsage(usage)
    }
  })
}

export const parseResponsesProviderStreamChunk = (
  data: string,
  providerConfig: ResolvedProviderConfig,
): ResponseStreamEvent | null => {
  try {
    const parsed = JSON.parse(data) as ResponseStreamEvent
    if (providerConfig.name === "codex") {
      logCodexRateLimitsEvent(parsed)
    }

    return parsed
  } catch (error) {
    logger.error("provider.messages.responses.parse_chunk_error", {
      provider: providerConfig.name,
      data,
      error,
    })
    return null
  }
}

export const respondResponsesProviderMessagesJson = (
  c: Context,
  options: {
    body: ResponsesResult
    modelConfig: ModelConfig | undefined
    payload: AnthropicMessagesPayload
    pricingCurrency: string | undefined
    provider: string
    providerConfig: ResolvedProviderConfig
    usageEndpoint?: TokenUsageEndpoint
  },
): Response => {
  const {
    body,
    modelConfig,
    payload,
    pricingCurrency,
    provider,
    providerConfig,
    usageEndpoint,
  } = options
  const recordUsage = createProviderMessagesUsageRecorder(
    payload,
    provider,
    modelConfig,
    pricingCurrency,
    usageEndpoint,
  )
  recordUsage(normalizeResponsesUsage(body.usage))

  const anthropicResponse = translateResponsesResultToAnthropic(body, {
    toolSearchName: resolveResponsesToolSearchName({
      model: payload.model,
      tools: payload.tools,
    }),
  })
  debugJson(
    logger,
    "provider.messages.responses.no_stream result:",
    anthropicResponse,
  )

  if (providerConfig.name === "codex") {
    logger.debug("provider.messages.codex.no_stream.result")
  }
  return c.json(anthropicResponse)
}

export const respondWebSearchProviderMessagesJson = (
  c: Context,
  options: {
    body: ResponsesResult
    modelConfig: ModelConfig | undefined
    payload: AnthropicMessagesPayload
    pricingCurrency: string | undefined
    provider: string
    usageEndpoint?: TokenUsageEndpoint
  },
): Response => {
  const {
    body,
    modelConfig,
    payload,
    pricingCurrency,
    provider,
    usageEndpoint,
  } = options
  const recordUsage = createProviderMessagesUsageRecorder(
    payload,
    provider,
    modelConfig,
    pricingCurrency,
    usageEndpoint,
  )
  recordUsage(normalizeResponsesUsage(body.usage))

  const { extract, response } = reconstructWebSearchResponse(payload, body, {
    requestId: body.id || `${provider}:${payload.model}`,
  })

  debugJson(
    logger,
    `Web search via responses: ${extract.queries.length} quer(y/ies), ${extract.sources.length} source(s)`,
    body,
  )

  if (!payload.stream) {
    return c.json(response)
  }

  return streamSSE(c, async (stream) => {
    for (const event of buildSyntheticStreamEvents(response)) {
      const data = JSON.stringify(event)
      logger.debug(`Web search stream event`, data)
      await writeSSEIfConnected(stream, {
        event: event.type,
        data: data,
      })
    }
  })
}
