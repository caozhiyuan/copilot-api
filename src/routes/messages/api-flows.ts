import type { ConsolaInstance } from "consola"
import type { Context } from "hono"

import { streamSSE } from "hono/streaming"

import type { CompactType } from "@copilot-api/runtime/http/compact"
import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import type { Model } from "@copilot-api/core/types/models"

import { getRawProviderConfig } from "@copilot-api/runtime/config"
import { HTTPError } from "~/lib/http/error"
import {
  streamGeneratedMessages,
  withoutMessagesSafeguards,
} from "~/lib/http/messages-safeguards"
import {
  recordAnthropicFirstToken,
  recordChatCompletionFirstToken,
  recordResponsesFirstToken,
} from "~/lib/http/first-token"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { debugJson, debugLazy } from "~/lib/logger"
import { writeSSEIfConnected } from "~/lib/http/sse"
import { resolveResponsesToolSearchName } from "~/lib/cli/tool-search"
import {
  createCopilotTokenUsageRecorder,
  mergeAnthropicUsage,
  normalizeAnthropicUsage,
  normalizeOpenAIUsage,
  normalizeOptionalToken,
  normalizeResponsesUsage,
  type TokenUsageEndpoint,
  type UsageTokens,
} from "~/lib/token-usage"
import { isAsyncIterable, isResponsesStream } from "~/lib/utils"
import {
  buildErrorEvent,
  createResponsesStreamState,
  translateResponsesStreamEvent,
} from "~/protocols/messages-responses/responses-stream-to-messages"
import { translateResponsesResultToAnthropic } from "~/protocols/messages-responses/responses-adapter"
import {
  applyResponsesApiContextManagement,
  compactInputByLatestCompaction,
  getResponsesTransportForModel,
  getResponsesRequestOptions,
} from "~/routes/responses/utils"
import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionsPayload,
  Message,
} from "~/lib/types/chat-completions"
import type {
  ResponsesTransport,
  ResponsesResult,
  ResponseStreamEvent,
} from "~/lib/types/responses"
import { isCodexUserAgent } from "~/lib/cli/user-agent"
import { createChatCompletions as createCopilotChatCompletions } from "~/services/copilot/create-chat-completions"
import {
  createMessages as createCopilotMessages,
  hasThinkingDisplayUpdatesBeta,
} from "~/services/copilot/create-messages"
import { createResponses as createCopilotResponses } from "~/services/copilot/create-responses"
import { peekResponsesStreamForFailover } from "~/services/upstream-failover"

import {
  type AnthropicMessagesPayload,
  type AnthropicStreamEventData,
  type AnthropicStreamState,
  type CopilotUsage,
} from "~/lib/types/anthropic"
import {
  translateAnthropicMessagesToResponsesPayload,
  translateToOpenAI,
} from "~/services/routing/translate-request"
import { translateToAnthropic } from "~/protocols/messages-chat/translation"
import { prepareMessagesApiPayload } from "./preprocess"
import {
  flushPendingAnthropicStreamEvents,
  translateChunkToAnthropicEvents,
  translateErrorToAnthropicErrorEvent,
} from "~/protocols/messages-chat/stream"

const COPILOT_CONTEXT_CACHE_SYSTEM_MARKER_LIMIT = 2
const COPILOT_CONTEXT_CACHE_NON_SYSTEM_MARKER_LIMIT = 1
const COPILOT_CONTEXT_CACHE_CONTROL = {
  type: "ephemeral",
} as const

export const messagesApiFlowDependencies = {
  createChatCompletions: createCopilotChatCompletions,
  createMessages: createCopilotMessages,
  createResponses: createCopilotResponses,
  getRawProviderConfig,
}

export interface FlowBaseOptions {
  logger: ConsolaInstance
  subagentMarker?: SubagentMarker | null
  requestId: string
  sessionId?: string
  compactType?: CompactType
  forwardStructuredOutput?: boolean
  usageEndpoint?: TokenUsageEndpoint
}

interface ResponsesFlowOptions extends FlowBaseOptions {
  transport?: ResponsesTransport
  selectedModel?: Model
}

interface MessagesFlowOptions extends FlowBaseOptions {
  anthropicBetaHeader?: string
  selectedModel?: Model
}

interface ChatCompletionsFlowOptions extends FlowBaseOptions {
  selectedModel?: Model
  omitTrailingThinkingSignature?: boolean
  renderStream?: RenderChatMessagesStream
}

type ProduceChatMessages = (
  emit: (event: AnthropicStreamEventData) => Promise<void>,
) => Promise<void>

export type RenderChatMessagesStream = (
  produce: ProduceChatMessages,
) => Response

const assertStructuredOutputSupport = (
  payload: AnthropicMessagesPayload,
  selectedModel: Model | undefined,
  forwardStructuredOutput: boolean | undefined,
): void => {
  if (
    forwardStructuredOutput
    && payload.output_config?.format
    && selectedModel?.capabilities.supports.structured_outputs === false
  ) {
    const message = `Model '${selectedModel.id}' does not support structured JSON schema output`
    throw new HTTPError(
      message,
      Response.json(
        {
          error: {
            type: "invalid_request_error",
            message,
          },
        },
        { status: 400 },
      ),
    )
  }
}

// Copilot's /chat/completions endpoint rejects `file` content parts even when
// model metadata advertises `application/pdf`, so only enable PDF files when
// explicitly opted in via per-model config.
const getCopilotChatCompletionsPdfSupport = (
  modelId: string,
  selectedModel?: Model,
): boolean => {
  const copilotConfig = messagesApiFlowDependencies.getRawProviderConfig(
    GITHUB_COPILOT_PROVIDER,
  )
  const rawId = selectedModel?.id ?? modelId
  const modelConfig =
    copilotConfig?.models?.[rawId] ?? copilotConfig?.models?.[modelId]
  return modelConfig?.supportPdf === true
}

export const handleWithChatCompletions = async (
  c: Context,
  anthropicPayload: AnthropicMessagesPayload,
  options: ChatCompletionsFlowOptions,
) => {
  const {
    logger,
    selectedModel,
    subagentMarker,
    requestId,
    sessionId,
    compactType,
    forwardStructuredOutput,
    omitTrailingThinkingSignature,
  } = options
  assertStructuredOutputSupport(
    anthropicPayload,
    selectedModel,
    forwardStructuredOutput,
  )
  const openAIPayload = translateToOpenAI(anthropicPayload, {
    forwardStructuredOutput,
    supportPdf: getCopilotChatCompletionsPdfSupport(
      anthropicPayload.model,
      selectedModel,
    ),
    validateReasoningEffort: true,
    reasoningEffortSupport:
      selectedModel?.capabilities.supports.reasoning_effort,
  })
  prepareCopilotChatCompletionsPayload(openAIPayload)
  const recordUsage = createCopilotUsageRecorder({
    endpoint: options.usageEndpoint ?? "chat_completions",
    fallbackSessionId: sessionId,
    model: openAIPayload.model,
  })
  debugJson(logger, "Translated OpenAI request payload:", openAIPayload)

  const response = await messagesApiFlowDependencies.createChatCompletions(
    openAIPayload,
    {
      clientSignal: c.req?.raw?.signal,
      subagentMarker,
      requestId,
      sessionId,
      compactType,
      applyResponsesBodyLimit:
        options.usageEndpoint === "responses"
        && isCodexUserAgent(c.req.header("user-agent")),
    },
  )

  if (isNonStreaming(response)) {
    debugJson(logger, "Non-streaming response from Copilot:", response)
    recordUsage({
      ...normalizeOpenAIUsage(response.usage),
      total_nano_aiu: normalizeOptionalToken(
        response.copilot_usage?.total_nano_aiu,
      ),
    })
    const anthropicResponse = translateToAnthropic(response)
    debugJson(logger, "Translated Anthropic response:", anthropicResponse)
    return c.json(anthropicResponse)
  }

  logger.debug("Streaming response from Copilot")
  if (omitTrailingThinkingSignature) {
    logger.debug(
      "Omitting trailing finish-chunk thinking signature for Claude print-mode stream",
    )
  }
  const produce: ProduceChatMessages = async (emit) => {
    let usage: UsageTokens = {}
    const streamState: AnthropicStreamState = {
      messageStartSent: false,
      messageCompleted: false,
      contentBlockIndex: 0,
      contentBlockOpen: false,
      toolCalls: {},
      thinkingBlockOpen: false,
    }

    try {
      for await (const rawEvent of response) {
        debugJson(logger, "Copilot raw stream event:", rawEvent)
        if (rawEvent.data === "[DONE]") {
          break
        }

        if (!rawEvent.data) {
          continue
        }

        const chunk = JSON.parse(rawEvent.data) as ChatCompletionChunk
        recordChatCompletionFirstToken(chunk)
        if (chunk.usage || chunk.copilot_usage) {
          usage = {
            ...normalizeOpenAIUsage(chunk.usage),
            total_nano_aiu: normalizeOptionalToken(
              chunk.copilot_usage?.total_nano_aiu,
            ),
          }
        }
        const events = translateChunkToAnthropicEvents(chunk, streamState, {
          omitTrailingThinkingSignature,
        })

        for (const event of events) await emit(event)
      }
    } catch (error) {
      logger.warn("Chat completions stream interrupted:", error)
    }

    for (const event of flushPendingAnthropicStreamEvents(streamState)) {
      await emit(event)
    }

    if (!streamState.messageCompleted) {
      logger.warn(
        "Chat completions stream ended without completion; sending error event",
      )
      await emit(translateErrorToAnthropicErrorEvent())
    }

    recordUsage(usage)
  }
  if (options.renderStream) return options.renderStream(produce)

  return streamGeneratedMessages(c, (stream) =>
    produce(async (event) => {
      const data = JSON.stringify(event)
      debugLazy(logger, () => ["Translated Anthropic event:", data])
      await writeSSEIfConnected(stream, { event: event.type, data })
    }),
  )
}

export const handleWithResponsesApi = async (
  c: Context,
  anthropicPayload: AnthropicMessagesPayload,
  options: ResponsesFlowOptions,
) => {
  const {
    logger,
    selectedModel,
    forwardStructuredOutput,
    transport: plannedTransport,
    ...requestOptions
  } = options
  assertStructuredOutputSupport(
    anthropicPayload,
    selectedModel,
    forwardStructuredOutput,
  )

  const responsesPayload = translateAnthropicMessagesToResponsesPayload(
    anthropicPayload,
    { forwardStructuredOutput },
  )
  const recordUsage = createCopilotUsageRecorder({
    endpoint: options.usageEndpoint ?? "responses",
    fallbackSessionId: requestOptions.sessionId,
    model: responsesPayload.model,
  })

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

  debugJson(logger, "Translated Responses payload:", responsesPayload)

  const { vision, initiator } = getResponsesRequestOptions(responsesPayload)
  const transport =
    plannedTransport
    ?? getResponsesTransportForModel(selectedModel, {
      compactType: requestOptions.compactType,
    })
    ?? "http"
  const response = await messagesApiFlowDependencies.createResponses(
    responsesPayload,
    {
      vision,
      initiator,
      clientSignal: c.req?.raw?.signal,
      transport,
      ...requestOptions,
    },
  )

  if (responsesPayload.stream && isResponsesStream(response)) {
    logger.debug("Streaming response from Copilot (Responses API)")
    const prepared =
      transport === "websocket" ?
        await peekResponsesStreamForFailover(response)
      : { stream: response }
    if ("error" in prepared) {
      const { message, statusCode, headers } = prepared.error
      throw new HTTPError(
        message,
        Response.json(buildErrorEvent(message), {
          status: statusCode,
          headers,
        }),
      )
    }
    return streamGeneratedMessages(c, async (stream) => {
      const streamState = createResponsesStreamState({
        toolSearchName: resolveResponsesToolSearchName({
          model: anthropicPayload.model,
          tools: anthropicPayload.tools,
        }),
      })
      let usage: UsageTokens = {}

      try {
        for await (const chunk of prepared.stream) {
          const eventName = chunk.event
          if (eventName === "ping") {
            await writeSSEIfConnected(stream, {
              event: "ping",
              data: '{"type":"ping"}',
            })
            continue
          }

          const data = chunk.data
          if (!data || data === "[DONE]") {
            continue
          }

          debugLazy(logger, () => ["Responses raw stream event:", data])

          let responseEvent: ResponseStreamEvent
          try {
            responseEvent = JSON.parse(data) as ResponseStreamEvent
          } catch (error) {
            logger.warn(
              "Responses stream event is not valid JSON; stopping translation",
              error,
            )
            break
          }

          recordResponsesFirstToken(responseEvent)
          const nextUsage = usageFromResponsesStreamEvent(responseEvent)
          if (nextUsage) {
            usage = nextUsage
          }

          const events = translateResponsesStreamEvent(
            responseEvent,
            streamState,
          )
          for (const event of events) {
            const eventData = JSON.stringify(event)
            debugLazy(logger, () => ["Translated Anthropic event:", eventData])
            await writeSSEIfConnected(stream, {
              event: event.type,
              data: eventData,
            })
          }

          if (streamState.messageCompleted) {
            logger.debug("Message completed, ending stream")
            break
          }
        }
      } finally {
        try {
          if (!streamState.messageCompleted) {
            logger.warn(
              "Responses stream ended without completion; sending error event",
            )
            const errorEvent = buildErrorEvent(
              "Responses stream ended without completion, retry your request.",
            )
            await writeSSEIfConnected(stream, {
              event: errorEvent.type,
              data: JSON.stringify(errorEvent),
            })
          }
        } finally {
          recordUsage(usage)
        }
      }
    })
  }

  debugJson(logger, "Non-streaming Responses result:", response)
  const anthropicResponse = translateResponsesResultToAnthropic(
    response as ResponsesResult,
    {
      toolSearchName: resolveResponsesToolSearchName({
        model: anthropicPayload.model,
        tools: anthropicPayload.tools,
      }),
    },
  )
  const responsesResult = response as ResponsesResult
  recordUsage({
    ...normalizeResponsesUsage(responsesResult.usage),
    total_nano_aiu: normalizeOptionalToken(
      responsesResult.copilot_usage?.total_nano_aiu,
    ),
  })
  debugJson(logger, "Translated Anthropic response:", anthropicResponse)
  return c.json(anthropicResponse)
}

export const handleWithMessagesApi = async (
  c: Context,
  anthropicPayload: AnthropicMessagesPayload,
  options: MessagesFlowOptions,
) => {
  const {
    logger,
    anthropicBetaHeader,
    subagentMarker,
    selectedModel,
    requestId,
    sessionId,
    compactType,
    forwardStructuredOutput,
  } = options

  assertStructuredOutputSupport(
    anthropicPayload,
    selectedModel,
    forwardStructuredOutput,
  )
  prepareMessagesApiPayload(
    anthropicPayload,
    selectedModel,
    hasThinkingDisplayUpdatesBeta(anthropicBetaHeader),
  )
  const recordUsage = createCopilotUsageRecorder({
    endpoint: options.usageEndpoint ?? "messages",
    fallbackSessionId: sessionId,
    model: anthropicPayload.model,
  })

  debugJson(
    logger,
    "Translated Messages payload:",
    withoutMessagesSafeguards(anthropicPayload),
  )

  const response = await messagesApiFlowDependencies.createMessages(
    anthropicPayload,
    anthropicBetaHeader,
    {
      anthropicVersionHeader: c.req?.header("anthropic-version"),
      clientSignal: c.req?.raw?.signal,
      subagentMarker,
      requestId,
      sessionId,
      compactType,
    },
  )

  if (isAsyncIterable(response)) {
    logger.debug("Streaming response from Copilot (Messages API)")
    return streamSSE(c, async (stream) => {
      let usage: UsageTokens = {}
      let messageStopSeen = false
      let errorSeen = false

      try {
        for await (const event of response) {
          const eventName = event.event
          const data = event.data ?? ""
          if (data === "[DONE]") {
            break
          }
          if (!data) {
            continue
          }
          debugLazy(logger, () => ["Messages raw stream event:", data])
          const parsedEvent = parseAnthropicStreamEvent(data)
          recordAnthropicFirstToken(parsedEvent)
          if (parsedEvent?.type === "message_start") {
            usage = mergeAnthropicUsage(usage, {
              ...normalizeAnthropicUsage(parsedEvent.message.usage),
              ...normalizeCopilotUsage(parsedEvent.message.copilot_usage),
            })
          } else if (parsedEvent?.type === "message_delta") {
            usage = mergeAnthropicUsage(usage, {
              ...normalizeAnthropicUsage(parsedEvent.usage),
              ...normalizeCopilotUsage(parsedEvent.copilot_usage),
            })
          }
          if (
            parsedEvent?.type === "message_stop"
            || eventName === "message_stop"
          ) {
            messageStopSeen = true
          } else if (parsedEvent?.type === "error" || eventName === "error") {
            errorSeen = true
          }
          await writeSSEIfConnected(
            stream,
            {
              event: eventName,
              data,
            },
            parsedEvent?.type,
          )
        }
      } catch (error) {
        logger.warn("Messages stream interrupted:", error)
      }

      if (!messageStopSeen && !errorSeen) {
        logger.warn(
          "Messages stream ended without completion; sending error event",
        )
        const errorEvent = translateErrorToAnthropicErrorEvent()
        await writeSSEIfConnected(stream, {
          event: errorEvent.type,
          data: JSON.stringify(errorEvent),
        })
      }

      recordUsage(usage)
    })
  }

  debugJson(logger, "Non-streaming Messages result:", response)
  recordUsage({
    ...normalizeAnthropicUsage(response.usage),
    ...normalizeCopilotUsage(response.copilot_usage),
  })
  return c.json(response)
}

export const prepareCopilotChatCompletionsPayload = (
  payload: ChatCompletionsPayload,
): void => {
  applyCopilotContextCache(payload)
}

const applyCopilotContextCache = (payload: ChatCompletionsPayload): void => {
  const messageIndexes = selectCopilotContextCacheMessageIndexes(
    payload.messages,
  )
  for (const messageIndex of messageIndexes) {
    const message = payload.messages[messageIndex]
    message.copilot_cache_control = { ...COPILOT_CONTEXT_CACHE_CONTROL }
  }
}

const selectCopilotContextCacheMessageIndexes = (
  messages: Array<Message>,
): Array<number> => {
  const systemIndexes = messages
    .flatMap((message, index) =>
      message.role === "system" && isCopilotContextCacheEligible(message) ?
        [index]
      : [],
    )
    .slice(0, COPILOT_CONTEXT_CACHE_SYSTEM_MARKER_LIMIT)
  const reverseNonSystemIndexes = messages
    .flatMap((message, index) =>
      message.role !== "system" && isCopilotContextCacheEligible(message) ?
        [index]
      : [],
    )
    .reverse()
    .slice(0, COPILOT_CONTEXT_CACHE_NON_SYSTEM_MARKER_LIMIT)

  return uniqueIndexes([...systemIndexes, ...reverseNonSystemIndexes]).sort(
    (a, b) => a - b,
  )
}

const isCopilotContextCacheEligible = (message: Message): boolean => {
  if (typeof message.content === "string") {
    return message.content.length > 0
  }

  return Array.isArray(message.content) && message.content.length > 0
}

const uniqueIndexes = (indexes: Array<number>): Array<number> => [
  ...new Set(indexes),
]

const isNonStreaming = (
  response: Awaited<ReturnType<typeof createCopilotChatCompletions>>,
): response is ChatCompletionResponse => Object.hasOwn(response, "choices")

const createCopilotUsageRecorder = (options: {
  endpoint: TokenUsageEndpoint
  fallbackSessionId?: string
  model: string
}): ((usage: UsageTokens) => void) =>
  createCopilotTokenUsageRecorder({
    endpoint: options.endpoint,
    fallbackSessionId: options.fallbackSessionId,
    model: options.model,
  })

const normalizeCopilotUsage = (
  copilotUsage: CopilotUsage | null | undefined,
): UsageTokens => ({
  total_nano_aiu: normalizeOptionalToken(copilotUsage?.total_nano_aiu),
})

const parseAnthropicStreamEvent = (
  data: string,
): AnthropicStreamEventData | null => {
  try {
    return JSON.parse(data) as AnthropicStreamEventData
  } catch {
    return null
  }
}

const usageFromResponsesStreamEvent = (
  event: ResponseStreamEvent,
): UsageTokens | null => {
  if (!("response" in event)) {
    return null
  }

  const copilotUsage =
    "copilot_usage" in event ? event.copilot_usage : undefined
  if (!event.response.usage && !copilotUsage) {
    return null
  }

  const usage: UsageTokens = {
    ...normalizeResponsesUsage(event.response.usage),
    total_nano_aiu: normalizeOptionalToken(copilotUsage?.total_nano_aiu),
  }
  if (
    !usage.input_tokens
    && !usage.output_tokens
    && !usage.total_tokens
    && !usage.cache_read_input_tokens
    && !usage.cache_creation_input_tokens
    && usage.total_nano_aiu === undefined
  ) {
    return null
  }

  return usage
}
