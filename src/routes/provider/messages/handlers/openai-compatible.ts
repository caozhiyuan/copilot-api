import type { Context } from "hono"

import { events } from "fetch-event-stream"

import type {
  AnthropicMessagesPayload,
  AnthropicStreamState,
} from "~/lib/types/anthropic"
import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/lib/types/chat-completions"

import {
  type ModelConfig,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import { getProviderModelConfig } from "@copilot-api/runtime/catalog/provider-model-catalog"
import {
  applyDashScopePreserveThinkingDefault,
  applyOpenAICompatibleContextCache,
  isDashScopeAliyunProvider,
} from "~/lib/providers/dashscope"
import { HTTPError } from "~/lib/http/error"
import { recordChatCompletionFirstToken } from "~/lib/http/first-token"
import { streamGeneratedMessages } from "~/lib/http/messages-safeguards"
import { debugJson, debugLazy } from "~/lib/logger"
import { getProviderModelPdfSupport } from "~/lib/catalog/model-pdf-support"
import { writeSSEIfConnected } from "~/lib/http/sse"
import {
  normalizeOpenAIUsage,
  type TokenUsageEndpoint,
  type UsageTokens,
} from "~/lib/token-usage"
import { translateToOpenAI } from "~/services/routing/translate-request"
import { translateToAnthropic } from "~/protocols/messages-chat/translation"
import {
  flushPendingAnthropicStreamEvents,
  translateChunkToAnthropicEvents,
  translateErrorToAnthropicErrorEvent,
} from "~/protocols/messages-chat/stream"

import { forwardProviderChatCompletions } from "~/services/providers/provider-proxy"
import { applyMissingExtraBody } from "~/routes/provider/utils"

import { logger } from "./log"
import { createProviderMessagesUsageRecorder } from "./usage"

export const getRequestThinkingBudget = (
  payload: AnthropicMessagesPayload,
): number | undefined => {
  const budget = payload.thinking?.budget_tokens
  if (typeof budget !== "number" || !Number.isFinite(budget)) {
    return undefined
  }
  return budget
}

export const applyOpenAICompatibleThinkingBudget = (
  payload: ChatCompletionsPayload,
  source: AnthropicMessagesPayload,
): void => {
  const thinkingBudget = getRequestThinkingBudget(source)
  if (thinkingBudget !== undefined) {
    payload.thinking_budget = thinkingBudget
    return
  }

  if (payload.thinking_budget === undefined) {
    delete payload.thinking_budget
  }
}

export const applyOpenAICompatibleExtraBodyThinkingBudget = (
  payload: ChatCompletionsPayload,
  options: { extraBody: Record<string, unknown> | undefined },
): void => {
  const { extraBody } = options
  if (!extraBody || !Object.hasOwn(extraBody, "thinking_budget")) {
    return
  }

  const rawPayload = payload as Record<string, unknown>
  rawPayload.thinking_budget = extraBody.thinking_budget
}

export const handleOpenAICompatibleProviderMessages = async (
  c: Context,
  options: {
    forwardStructuredOutput?: boolean
    modelConfig: ModelConfig | undefined
    omitTrailingThinkingSignature?: boolean
    payload: AnthropicMessagesPayload
    provider: string
    providerConfig: ResolvedProviderConfig
    usageEndpoint?: TokenUsageEndpoint
  },
): Promise<Response> => {
  const {
    forwardStructuredOutput,
    modelConfig,
    omitTrailingThinkingSignature,
    payload,
    provider,
    providerConfig,
    usageEndpoint,
  } = options
  const openAIPayload = createOpenAICompatiblePayload(
    payload,
    modelConfig,
    providerConfig,
    forwardStructuredOutput,
  )
  debugJson(logger, "provider.messages.openai_compatible.request", {
    payload: openAIPayload,
    provider,
  })

  const upstreamResponse = await forwardProviderChatCompletions(
    providerConfig,
    openAIPayload,
    c.req.raw.headers,
    { clientSignal: c.req.raw.signal },
  )

  if (!upstreamResponse.ok) {
    logger.error(
      "Failed to create openai-compatible responses",
      upstreamResponse,
    )
    throw new HTTPError(
      "Failed to create openai-compatible responses",
      upstreamResponse,
    )
  }

  const contentType = upstreamResponse.headers.get("content-type") ?? ""
  const isStreamingResponse =
    Boolean(openAIPayload.stream) && contentType.includes("text/event-stream")

  if (isStreamingResponse) {
    return streamOpenAICompatibleProviderMessages({
      baseUrl: providerConfig.baseUrl,
      c,
      modelConfig,
      modelsDevProviderId: providerConfig.modelsDevProviderId,
      omitTrailingThinkingSignature,
      payload,
      pricingCurrency: providerConfig.pricingCurrency,
      provider,
      upstreamResponse,
      usageEndpoint,
    })
  }

  const jsonBody = (await upstreamResponse.json()) as ChatCompletionResponse
  return respondOpenAICompatibleProviderMessagesJson(c, {
    baseUrl: providerConfig.baseUrl,
    body: jsonBody,
    modelConfig,
    modelsDevProviderId: providerConfig.modelsDevProviderId,
    payload,
    pricingCurrency: providerConfig.pricingCurrency,
    provider,
    usageEndpoint,
  })
}

export const createOpenAICompatiblePayload = (
  payload: AnthropicMessagesPayload,
  modelConfig: ModelConfig | undefined,
  providerConfig: ResolvedProviderConfig,
  forwardStructuredOutput?: boolean,
): ChatCompletionsPayload => {
  const openAIPayload = translateToOpenAI(payload, {
    forwardStructuredOutput,
    supportPdf: getProviderModelPdfSupport(payload.model, providerConfig),
    toolContentSupportType: modelConfig?.toolContentSupportType ?? [],
  })

  const isDashScopeProvider = isDashScopeAliyunProvider(providerConfig)

  if (isDashScopeProvider) {
    applyOpenAICompatibleThinkingBudget(openAIPayload, payload)
  } else {
    delete openAIPayload.thinking_budget
  }

  if (payload.top_k !== undefined) {
    openAIPayload.top_k = payload.top_k
  }

  if (openAIPayload.stream) {
    openAIPayload.stream_options = {
      include_usage: true,
    }
  }

  normalizeOpenAICompatibleReasoningContent(openAIPayload, {
    modelConfig,
    providerConfig,
  })

  applyOpenAICompatibleRequestOverrides(openAIPayload, {
    extraBody: modelConfig?.extraBody,
    source: payload as unknown as Record<string, unknown>,
  })

  applyMissingExtraBody(openAIPayload, {
    extraBody: modelConfig?.extraBody,
  })

  applyOpenAICompatibleExtraBodyThinkingBudget(openAIPayload, {
    extraBody: modelConfig?.extraBody,
  })

  applyMiMoThinking(openAIPayload, payload)

  applyDashScopePreserveThinkingDefault(
    openAIPayload as unknown as Record<string, unknown>,
    providerConfig,
  )

  if (
    Array.isArray(openAIPayload.tools)
    && openAIPayload.tools.length > 0
    && !Object.hasOwn(openAIPayload, "parallel_tool_calls")
  ) {
    openAIPayload.parallel_tool_calls = true
  }

  const contextCacheEnabled = modelConfig?.contextCache ?? isDashScopeProvider
  if (contextCacheEnabled) {
    applyOpenAICompatibleContextCache(openAIPayload)
  }

  return openAIPayload
}

export const applyMiMoThinking = (
  payload: ChatCompletionsPayload,
  source: AnthropicMessagesPayload,
): void => {
  if (!/(?:^|\/)mimo(?:[-_.]|$)/i.test(payload.model)) {
    return
  }

  const sourceThinkingType = source.thinking?.type
  const shouldEnableThinking = Boolean(
    payload.reasoning_effort || sourceThinkingType,
  )
  delete payload.reasoning_effort

  if (sourceThinkingType === "disabled") {
    payload.thinking = { type: "disabled" }
    delete payload.thinking_budget
    return
  }

  if (shouldEnableThinking) {
    payload.thinking = { type: "enabled" }
  }
}

export const normalizeOpenAICompatibleReasoningContent = (
  payload: ChatCompletionsPayload,
  options: {
    modelConfig: ModelConfig | undefined
    providerConfig: ResolvedProviderConfig
  },
): void => {
  // Some models (e.g. opencode-go hy3/hy4) follow the OpenRouter convention
  // and expect the reasoning text in the "reasoning" field of assistant
  // history messages instead of the default "reasoning_content" field
  const reasoningField =
    options.modelConfig?.reasoningField
    ?? getProviderModelConfig(
      options.providerConfig.name,
      payload.model,
      options.providerConfig,
    )?.reasoningField
    ?? "reasoning_content"

  for (const message of payload.messages) {
    if (message.role !== "assistant") {
      continue
    }

    const reasoningText =
      message.reasoning_text ?? message.reasoning_content ?? message.reasoning
    if (reasoningText && reasoningText.length > 0) {
      if (reasoningField === "reasoning") {
        message.reasoning ??= reasoningText
      } else {
        message.reasoning_content ??= reasoningText
      }
    }

    // Send exactly one reasoning field upstream, even when the history
    // message carries an empty value in the field this model does not use
    if (reasoningField === "reasoning") {
      delete message.reasoning_content
    } else {
      delete message.reasoning
    }

    delete message.reasoning_text
    delete message.reasoning_opaque
  }
}

export const applyOpenAICompatibleRequestOverrides = (
  payload: ChatCompletionsPayload,
  options: {
    extraBody: Record<string, unknown> | undefined
    source: Record<string, unknown>
  },
): void => {
  const allowedKeys = new Set(Object.keys(options.extraBody ?? {}))
  for (const key of allowedKeys) {
    if (Object.hasOwn(options.source, key)) {
      payload[key] = options.source[key]
    }
  }
}

export const streamOpenAICompatibleProviderMessages = ({
  baseUrl,
  c,
  modelConfig,
  modelsDevProviderId,
  omitTrailingThinkingSignature,
  payload,
  pricingCurrency,
  provider,
  upstreamResponse,
  usageEndpoint,
}: {
  baseUrl?: string
  c: Context
  modelConfig: ModelConfig | undefined
  modelsDevProviderId?: string
  omitTrailingThinkingSignature?: boolean
  payload: AnthropicMessagesPayload
  pricingCurrency: string | undefined
  provider: string
  upstreamResponse: Response
  usageEndpoint?: TokenUsageEndpoint
}): Response => {
  logger.debug("provider.messages.openai_compatible.streaming")
  if (omitTrailingThinkingSignature) {
    logger.debug(
      "provider.messages.openai_compatible.omit_trailing_thinking_signature",
    )
  }
  const recordUsage = createProviderMessagesUsageRecorder(
    payload,
    provider,
    modelConfig,
    pricingCurrency,
    usageEndpoint,
    { baseUrl, modelsDevProviderId },
  )
  return streamGeneratedMessages(c, async (stream) => {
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
      for await (const chunk of events(upstreamResponse)) {
        logger.debug(
          "provider.messages.openai_compatible.raw_stream_event:",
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

        const parsed = parseOpenAICompatibleStreamChunk(chunk.data)
        recordChatCompletionFirstToken(parsed)
        if (!parsed) {
          continue
        }

        if (parsed.usage) {
          usage = normalizeOpenAIUsage(parsed.usage)
        }

        const events = translateChunkToAnthropicEvents(parsed, streamState, {
          omitTrailingThinkingSignature,
        })
        for (const event of events) {
          const eventData = JSON.stringify(event)
          debugLazy(logger, () => [
            "provider.messages.openai_compatible.translated_event:",
            eventData,
          ])
          await writeSSEIfConnected(stream, {
            event: event.type,
            data: eventData,
          })
        }
      }
    } catch (error) {
      logger.warn("provider.messages.openai_compatible.stream_interrupted:", {
        error,
        provider,
      })
    }

    for (const event of flushPendingAnthropicStreamEvents(streamState)) {
      const eventData = JSON.stringify(event)
      debugLazy(logger, () => [
        "provider.messages.openai_compatible.translated_event:",
        eventData,
      ])
      await writeSSEIfConnected(stream, {
        event: event.type,
        data: eventData,
      })
    }

    if (!streamState.messageCompleted) {
      logger.warn("provider.messages.openai_compatible.stream_incomplete:", {
        provider,
      })
      const errorEvent = translateErrorToAnthropicErrorEvent()
      await writeSSEIfConnected(stream, {
        event: errorEvent.type,
        data: JSON.stringify(errorEvent),
      })
    }

    recordUsage(usage)
  })
}

export const parseOpenAICompatibleStreamChunk = (
  data: string,
): ChatCompletionChunk | null => {
  try {
    return JSON.parse(data) as ChatCompletionChunk
  } catch (error) {
    logger.error("provider.messages.openai_compatible.parse_chunk_error", {
      data,
      error,
    })
    return null
  }
}

export const respondOpenAICompatibleProviderMessagesJson = (
  c: Context,
  options: {
    baseUrl?: string
    body: ChatCompletionResponse
    modelConfig: ModelConfig | undefined
    modelsDevProviderId?: string
    payload: AnthropicMessagesPayload
    pricingCurrency: string | undefined
    provider: string
    usageEndpoint?: TokenUsageEndpoint
  },
): Response => {
  const {
    baseUrl,
    body,
    modelConfig,
    modelsDevProviderId,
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
    { baseUrl, modelsDevProviderId },
  )
  recordUsage(normalizeOpenAIUsage(body.usage))

  const anthropicResponse = translateToAnthropic(body)
  debugJson(
    logger,
    "provider.messages.openai_compatible.no_stream result:",
    anthropicResponse,
  )
  return c.json(anthropicResponse)
}
