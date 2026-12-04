import type { Context } from "hono"

import { streamSSE } from "hono/streaming"

import {
  isResponsesApiWebSearchEnabled as isConfiguredResponsesApiWebSearchEnabled,
  resolveMappedModel,
  resolveMappedModelTargets,
} from "~/lib/config"
import { createHandlerLogger, debugJson, debugJsonTail } from "~/lib/logger"
import { recordResponsesFirstToken } from "~/lib/http/first-token"
import { findEndpointModel } from "~/lib/catalog/models"
import { resolveConfiguredProviderModelAlias } from "~/lib/providers/provider-resolver"
import { requestContext } from "~/lib/http/request-context"
import { setPluginRequestModel } from "~/lib/http/request-events"
import { readResponsesStreamEvent } from "~/lib/http/responses-stream-event"
import { writeSSEIfConnected } from "~/lib/http/sse"
import { isCodexUserAgent } from "~/routes/models/codex-models"
import {
  handleProviderResponsesForProvider,
  providerResponsesHandlerDependencies,
} from "~/routes/provider/responses/handler"
import {
  createCopilotTokenUsageRecorder,
  normalizeOptionalToken,
  normalizeResponsesUsage,
  type UsageTokens,
} from "~/lib/token-usage"
import {
  generateRequestIdFromPayload,
  getUUID,
  isResponsesStream,
} from "~/lib/utils"
import type {
  CreateResponsesReturn,
  ResponsesPayload,
  ResponsesResult,
  ResponsesStream,
  ResponsesTransport,
} from "~/lib/types/responses"
import { createResponses as createCopilotResponses } from "~/services/copilot/create-responses"
import { createResponsesErrorServerSentEventChunk } from "~/services/responses-websocket-helpers"
import {
  executeWithModelTargetFailover,
  extractEarlyStreamHttpError,
  withUpstreamResponseHeaders,
} from "~/services/upstream-failover"
import { buildForwardedProviderResponseHeaders } from "~/routes/provider/utils"

import { handleResponsesViaMessages } from "./messages-handler"
import { createResponsesStreamTerminalTracker } from "./stream-failure"
import {
  createCopilotResponsesSseMessage,
  createStreamIdTracker,
} from "./stream-id-sync"
import { getCodexTaskTitleModel } from "./task-title"
import {
  applyDefaultReasoningSummary,
  applyResponsesApiContextManagement,
  compactInputByLatestCompaction,
  countInputImages,
  filterReasoningForTransport,
  getResponsesTransportForModel,
  getResponsesRequestOptions,
  hasTerminalCompactionTrigger,
  normalizeGuardianAgentMessages,
  normalizeInputImageDetails,
  normalizeResponsesReasoningContext,
  normalizeResponsesReasoningEffort,
  replayMessagesCompactionForResponses,
  sanitizeOversizedInputImages,
  sanitizeUnsupportedInputFields,
  RESPONSES_ENDPOINT,
} from "./utils"
import consola from "consola"

const logger = createHandlerLogger("responses-handler")

export const responsesHandlerDependencies = {
  createResponses: createCopilotResponses,
  findEndpointModel,
  isResponsesApiWebSearchEnabled: isConfiguredResponsesApiWebSearchEnabled,
  resolveMappedModel,
  resolveMappedModelTargets,
}

export const handleResponses = async (c: Context) => {
  const originalPayload = await c.req.json<ResponsesPayload>()
  setPluginRequestModel(originalPayload.model)
  const requestedModel = originalPayload.model
  const targets =
    responsesHandlerDependencies.resolveMappedModel !== resolveMappedModel ?
      [responsesHandlerDependencies.resolveMappedModel(requestedModel)]
    : responsesHandlerDependencies.resolveMappedModelTargets(requestedModel)
  const hasFallbackTargets = targets.length > 1
  const { response } = await executeWithModelTargetFailover({
    requestedModel,
    targets,
    clientSignal: c.req.raw.signal,
    execute: (targetModel) =>
      handleResponsesForTarget(
        c,
        hasFallbackTargets ?
          { ...structuredClone(originalPayload), model: targetModel }
        : { ...originalPayload, model: targetModel },
        requestedModel,
        hasFallbackTargets,
      ),
  })
  return response
}

const handleResponsesForTarget = async (
  c: Context,
  payload: ResponsesPayload,
  requestedModel: string,
  hasFallbackTargets = false,
): Promise<Response> => {
  if (payload.model !== requestedModel) {
    consola.debug(
      `Resolved model mapping: ${requestedModel} -> ${payload.model}`,
    )
  }

  const providerModelAlias = await resolveConfiguredProviderModelAlias(
    payload.model,
    providerResponsesHandlerDependencies.resolveProviderConfig,
  )
  if (providerModelAlias) {
    payload.model = providerModelAlias.model
    const response = await handleProviderResponsesForProvider(c, {
      payload,
      provider: providerModelAlias.provider,
      publicModel: requestedModel,
    })
    return withUpstreamResponseHeaders(
      response,
      providerModelAlias.provider,
      payload.model,
    )
  }

  const taskTitleModel = getCodexTaskTitleModel(
    c.req.header("user-agent"),
    payload.input,
    "copilot",
  )
  if (taskTitleModel) payload.model = taskTitleModel
  const publicModel = taskTitleModel ?? requestedModel

  debugJson(logger, "Responses request payload:", payload)

  const store = requestContext.getStore()
  const rootSessionId = store?.rootSessionId
  const sessionAffinity = store?.sessionAffinity

  const subagentMarker = store?.subagent ?? null
  if (subagentMarker) {
    debugJson(logger, "Detected subagent session:", subagentMarker)
  }

  const sessionId = rootSessionId ? getUUID(rootSessionId) : undefined
  const requestId =
    sessionAffinity ?
      getUUID(sessionAffinity + "_")
    : generateRequestIdFromPayload({ messages: payload.input }, sessionId)
  logger.debug("Generated request ID:", requestId)

  const fallbackSessionId = sessionId ?? getUUID(requestId)
  logger.debug("Extracted session ID:", fallbackSessionId)
  const selectedModel = responsesHandlerDependencies.findEndpointModel(
    payload.model,
  )
  payload.model = selectedModel?.id ?? payload.model
  const normalizedReasoningEffort = normalizeResponsesReasoningEffort(
    payload,
    selectedModel?.capabilities?.supports?.reasoning_effort,
  )
  if (normalizedReasoningEffort) {
    logger.debug(
      `Normalized reasoning effort from ${normalizedReasoningEffort.from} to ${normalizedReasoningEffort.to} based on the selected model capabilities`,
    )
  }
  const responsesTransport = getResponsesTransportForModel(selectedModel)

  const useMessagesFallback = shouldFallbackToMessages(
    c,
    payload.model,
    selectedModel,
    responsesTransport,
  )
  if (useMessagesFallback) {
    filterReasoningForTransport(payload, true)
    const messagesResponse = await handleResponsesViaMessages(c, {
      payload,
      publicModel,
      targetModel: payload.model,
      subagentMarker,
      requestId,
      sessionId: fallbackSessionId,
    })
    return withUpstreamResponseHeaders(
      messagesResponse,
      "github-copilot",
      payload.model,
    )
  }

  if (!responsesTransport) {
    return c.json(
      {
        error: {
          message:
            "This model does not support the responses endpoint. Please choose a different model.",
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

  const recordUsage = createCopilotTokenUsageRecorder({
    endpoint: "responses",
    fallbackSessionId,
    model: payload.model,
  })

  const normalizedAgentMessageCount = normalizeGuardianAgentMessages(payload)
  if (normalizedAgentMessageCount > 0) {
    logger.debug(
      `Translated ${normalizedAgentMessageCount} Guardian agent message(s) to user messages before forwarding to Copilot Responses`,
    )
  }

  const sanitizedUnsupportedFieldCount = sanitizeUnsupportedInputFields(payload)
  if (sanitizedUnsupportedFieldCount > 0) {
    logger.debug(
      `Removed ${sanitizedUnsupportedFieldCount} unsupported input field(s) before forwarding to Copilot Responses`,
    )
  }

  const normalizedImageDetailCount = normalizeInputImageDetails(payload)
  if (normalizedImageDetailCount > 0) {
    logger.debug(
      `Normalized ${normalizedImageDetailCount} unsupported input image detail value(s) before forwarding to Copilot Responses`,
    )
  }

  removeUnsupportedTools(payload)
  fillEmptyNamespaceToolDescriptions(payload)

  if (!responsesHandlerDependencies.isResponsesApiWebSearchEnabled()) {
    removeWebSearchTool(payload)
  }

  const sanitizedImageCount = sanitizeOversizedInputImages(
    payload,
    selectedModel?.capabilities.limits.vision?.max_prompt_image_size,
  )
  if (sanitizedImageCount > 0) {
    logger.warn(
      `Omitted ${sanitizedImageCount} oversized input image(s) before forwarding to Copilot Responses`,
    )
  }

  // Smaller than the client compaction threshold, use server-side compaction to maintain cache hit rate
  const maxPromptTokens = selectedModel?.capabilities.limits.max_prompt_tokens
  const shouldCompactInput = applyResponsesApiContextManagement(
    payload,
    maxPromptTokens,
    {
      compactThresholdRatio: 0.8,
      source: "responses",
    },
  )
  if (shouldCompactInput) {
    compactInputByLatestCompaction(payload)
  }
  replayMessagesCompactionForResponses(payload)

  debugJson(logger, "Translated Responses payload:", payload)

  const imageLimitMessage = getInputImageLimitMessage(payload)
  let response: CreateResponsesReturn
  if (imageLimitMessage) {
    logger.warn(
      `Rejected Copilot Responses request locally (context_length_exceeded): ${imageLimitMessage}`,
    )
    if (!isStreamingRequested(payload)) {
      return c.json(
        {
          error: {
            code: "context_length_exceeded",
            message: imageLimitMessage,
            param: "input",
            type: "invalid_request_error",
          },
        },
        400,
      )
    }
    response = streamContextLengthExceeded(imageLimitMessage)
  } else {
    const { vision, initiator } = getResponsesRequestOptions(payload)
    response = await responsesHandlerDependencies.createResponses(payload, {
      vision,
      initiator: subagentMarker ? "agent" : initiator,
      subagentMarker,
      requestId,
      sessionId: fallbackSessionId,
      clientSignal: c.req.raw.signal,
      transport: responsesTransport,
      allowCompactionHttpFallback:
        selectedModel?.supported_endpoints?.includes(RESPONSES_ENDPOINT)
        && hasTerminalCompactionTrigger(payload),
    })
  }

  if (isStreamingRequested(payload) && isResponsesStream(response)) {
    logger.debug("Forwarding native Responses stream")
    const shouldPeekEarlyWebSocketError =
      !imageLimitMessage
      && hasFallbackTargets
      && responsesTransport === "websocket"
    const iterator = response[Symbol.asyncIterator]()
    type StreamChunk =
      Awaited<ReturnType<typeof iterator.next>> extends (
        IteratorResult<infer T>
      ) ?
        T
      : never
    const prefetchedChunks: Array<{
      chunk: StreamChunk
      parsedEvent?: ReturnType<typeof readResponsesStreamEvent>
    }> = []
    let iteratorDone = false

    if (shouldPeekEarlyWebSocketError) {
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

        let parsedEvent: ReturnType<typeof readResponsesStreamEvent>
        try {
          parsedEvent = readResponsesStreamEvent(chunk)
        } catch {
          prefetchedChunks.push({ chunk })
          break
        }
        if (!parsedEvent) {
          prefetchedChunks.push({ chunk, parsedEvent })
          break
        }
        if (parsedEvent.type === "error") {
          const earlyError = extractEarlyStreamHttpError(parsedEvent)
          if (earlyError) {
            await iterator.return?.()
            const headers = buildForwardedProviderResponseHeaders(
              earlyError.headers,
            )
            headers.set("content-type", "application/json; charset=UTF-8")
            return new Response(
              JSON.stringify({
                error: {
                  message: earlyError.message,
                  ...earlyError.error,
                },
              }),
              {
                status: earlyError.statusCode,
                headers,
              },
            )
          }
          prefetchedChunks.push({ chunk, parsedEvent })
          break
        }
        if (
          typeof parsedEvent.type === "string"
          && !parsedEvent.type.startsWith("response.")
        ) {
          prefetchedChunks.push({ chunk, parsedEvent })
          continue
        }
        prefetchedChunks.push({ chunk, parsedEvent })
        break
      }
    }

    const streamResponse = streamSSE(c, async (stream) => {
      const idTracker = createStreamIdTracker()
      const terminalTracker = createResponsesStreamTerminalTracker(publicModel)
      let usage: UsageTokens = {}

      const processChunk = async (
        chunk: StreamChunk,
        predecodedEvent?: ReturnType<typeof readResponsesStreamEvent>,
      ): Promise<void> => {
        debugJson(logger, "Responses stream chunk:", chunk)
        const parsedEvent =
          predecodedEvent !== undefined ? predecodedEvent : (
            readResponsesStreamEvent(chunk)
          )
        terminalTracker.observe(parsedEvent)
        recordResponsesFirstToken(parsedEvent)
        if (
          parsedEvent?.type === "response.completed"
          || parsedEvent?.type === "response.failed"
          || parsedEvent?.type === "response.incomplete"
        ) {
          usage = {
            ...normalizeResponsesUsage(parsedEvent.response.usage),
            total_nano_aiu: normalizeOptionalToken(
              parsedEvent.copilot_usage?.total_nano_aiu,
            ),
          }
        }

        await writeSSEIfConnected(
          stream,
          createCopilotResponsesSseMessage(chunk, parsedEvent, idTracker),
          parsedEvent?.type,
        )
      }

      try {
        for (const entry of prefetchedChunks) {
          await processChunk(entry.chunk, entry.parsedEvent)
        }
        if (!iteratorDone) {
          for await (const chunk of {
            [Symbol.asyncIterator]: () => iterator,
          }) {
            await processChunk(chunk)
          }
        }
      } finally {
        await iterator.return?.()
        recordUsage(usage)

        const failure = terminalTracker.finalize(idTracker.responseId)
        if (failure) {
          const sent = await writeSSEIfConnected(stream, failure.sse)
          if (sent && !imageLimitMessage) {
            logger.warn(
              `Responses stream ended without a terminal event; sent response.failed (${failure.code}: ${failure.message})`,
            )
          }
        }
      }
    })
    return withUpstreamResponseHeaders(
      streamResponse,
      "github-copilot",
      payload.model,
    )
  }

  debugJsonTail(logger, "Forwarding native Responses result:", {
    value: response,
    tailLength: 400,
  })
  const result = response as ResponsesResult
  recordUsage({
    ...normalizeResponsesUsage(result.usage),
    total_nano_aiu: normalizeOptionalToken(
      result.copilot_usage?.total_nano_aiu,
    ),
  })
  return withUpstreamResponseHeaders(
    c.json(result),
    "github-copilot",
    payload.model,
  )
}

const isStreamingRequested = (payload: ResponsesPayload): boolean =>
  Boolean(payload.stream)

// Some Copilot models reject requests above 50 images, counting earlier turns.
// Reporting a full context earlier makes clients such as Codex compact, and
// compaction requests pass so the images they carry still fit.
const INPUT_IMAGE_SOFT_LIMIT = 45

const getInputImageLimitMessage = (
  payload: ResponsesPayload,
): string | undefined => {
  const imageCount = countInputImages(payload)
  if (
    imageCount < INPUT_IMAGE_SOFT_LIMIT
    || hasTerminalCompactionTrigger(payload)
  ) {
    return undefined
  }

  return `The Responses request has ${imageCount} images, close to the 50-image limit of some GitHub Copilot models. Compact the conversation or start a new one.`
}

const streamContextLengthExceeded = async function* (
  message: string,
): ResponsesStream {
  await Promise.resolve()
  yield createResponsesErrorServerSentEventChunk(
    message,
    "context_length_exceeded",
  )
}

const shouldFallbackToMessages = (
  c: Context,
  modelId: string,
  selectedModel: { supported_endpoints?: Array<string> } | undefined,
  responsesTransport: ResponsesTransport | null,
): boolean => {
  if (isCodexUserAgent(c.req.header("user-agent"))) {
    return !(modelId.startsWith("gpt") || modelId.startsWith("codex"))
  }

  if (responsesTransport) {
    return false
  }

  const supportedEndpoints = selectedModel?.supported_endpoints ?? []
  return (
    supportedEndpoints.includes("/v1/messages")
    || supportedEndpoints.includes("/chat/completions")
  )
}

const removeWebSearchTool = (payload: ResponsesPayload): void => {
  if (!Array.isArray(payload.tools) || payload.tools.length === 0) return

  payload.tools = payload.tools.filter((t) => {
    return t.type !== "web_search"
  })
}

const COPILOT_UNSUPPORTED_TOOL_TYPES = new Set(["image_generation"])
const COPILOT_UNSUPPORTED_TOOL_NAMESPACES = new Set(["image_gen"])

export const removeUnsupportedTools = (payload: ResponsesPayload): void => {
  if (!Array.isArray(payload.tools) || payload.tools.length === 0) return

  const dropped: Array<string> = []
  payload.tools = payload.tools.filter((t) => {
    const type = t.type as string
    const name = "name" in t && typeof t.name === "string" ? t.name : undefined
    const isUnsupportedNamespace =
      type === "namespace"
      && name !== undefined
      && COPILOT_UNSUPPORTED_TOOL_NAMESPACES.has(name)
    if (COPILOT_UNSUPPORTED_TOOL_TYPES.has(type) || isUnsupportedNamespace) {
      dropped.push(isUnsupportedNamespace ? `${type}:${name}` : type)
      return false
    }
    return true
  })
  if (dropped.length > 0) {
    logger.debug("Removed unsupported tools:", dropped)
  }
}

export const fillEmptyNamespaceToolDescriptions = (
  payload: ResponsesPayload,
): void => {
  fillEmptyNamespaceDescriptions(payload.tools)

  if (!Array.isArray(payload.input)) return

  for (const item of payload.input) {
    if (!item || typeof item !== "object") continue
    fillEmptyNamespaceDescriptions((item as Record<string, unknown>).tools)
  }
}

const fillEmptyNamespaceDescriptions = (tools: unknown): void => {
  if (!Array.isArray(tools)) return

  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue

    const namespaceTool = tool as Record<string, unknown>
    if (
      namespaceTool.type === "namespace"
      && namespaceTool.description === ""
      && typeof namespaceTool.name === "string"
    ) {
      namespaceTool.description = namespaceTool.name
    }
  }
}
