import { planProviderAttempt } from "~/services/routing/plan"
import { events } from "fetch-event-stream"
import type { Context } from "hono"

import { streamSSE } from "hono/streaming"

import { guardChatCompletionsStream } from "~/lib/http/chat-completions-stream"
import {
  type ModelConfig,
  type ResolvedProviderConfig,
  resolveProviderConfigForModel,
} from "@copilot-api/runtime/config"
import {
  applyDashScopePreserveThinkingDefault,
  applyOpenAICompatibleContextCache,
  isDashScopeAliyunProvider,
} from "~/lib/providers/dashscope"
import { HTTPError } from "~/lib/http/error"
import { recordChatCompletionFirstToken } from "~/lib/http/first-token"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import { writeSSEIfConnected } from "~/lib/http/sse"
import {
  createProviderTokenUsageRecorder,
  normalizeOpenAIUsage,
  type UsageTokens,
} from "~/lib/token-usage"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/lib/types/chat-completions"
import {
  createProviderProxyResponse,
  forwardProviderChatCompletions,
} from "~/services/providers/provider-proxy"
import {
  applyMissingExtraBody,
  applyModelDefaults,
} from "~/routes/provider/utils"

const logger = createHandlerLogger("provider-chat-completions-handler")

export async function handleProviderChatCompletionsForProvider(
  c: Context,
  options: {
    payload: ChatCompletionsPayload
    provider: string
  },
): Promise<Response> {
  const { payload, provider } = options
  setRequestUpstreamQuotaTarget(payload.model)
  const configuredProvider = await resolveProviderConfig(provider)
  const providerConfig =
    configuredProvider
    && resolveProviderConfigForModel(configuredProvider, payload.model)
  if (
    !providerConfig
    || planProviderAttempt("chat", providerConfig.type, payload.model).kind
      !== "native"
  ) {
    return c.json(
      {
        error: {
          message: `Provider '${provider}' does not support the /v1/chat/completions endpoint`,
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  const modelConfig = providerConfig.models?.[payload.model]
  applyModelDefaults(payload, modelConfig)
  applyMissingExtraBody(payload, {
    extraBody: modelConfig?.extraBody,
  })
  applyProviderStreamOptions(payload)
  applyDashScopePreserveThinkingDefault(
    payload as unknown as Record<string, unknown>,
    providerConfig,
  )
  applyProviderContextCache(payload, modelConfig, providerConfig)

  debugJson(logger, "provider.chat_completions.request", {
    payload,
    provider,
  })

  const upstreamResponse = await forwardProviderChatCompletions(
    providerConfig,
    payload,
    c.req.raw.headers,
    { clientSignal: c.req.raw.signal },
  )

  if (!upstreamResponse.ok) {
    logger.error("Failed to create provider chat completions", {
      provider,
      statusCode: upstreamResponse.status,
    })
    throw new HTTPError(
      `Failed to create ${provider} chat completions`,
      upstreamResponse,
    )
  }

  const recordUsage = createProviderChatCompletionsUsageRecorder(
    payload,
    provider,
    modelConfig,
    providerConfig,
  )
  const contentType = upstreamResponse.headers.get("content-type") ?? ""
  const isStreamingResponse =
    Boolean(payload.stream) && contentType.includes("text/event-stream")

  if (isStreamingResponse) {
    return streamProviderChatCompletions(c, upstreamResponse, {
      provider,
      recordUsage,
    })
  }

  const responseBody = (await upstreamResponse
    .clone()
    .json()) as ChatCompletionResponse
  recordUsage(normalizeOpenAIUsage(responseBody.usage))

  debugJson(logger, "provider.chat_completions.response", responseBody)
  return createProviderProxyResponse(upstreamResponse)
}

const applyProviderStreamOptions = (payload: ChatCompletionsPayload): void => {
  if (!payload.stream) {
    return
  }

  payload.stream_options = {
    ...(payload.stream_options ?? {}),
    include_usage: true,
  }
}

const applyProviderContextCache = (
  payload: ChatCompletionsPayload,
  modelConfig: ModelConfig | undefined,
  providerConfig: ResolvedProviderConfig,
): void => {
  const isDashScopeProvider = isDashScopeAliyunProvider(providerConfig)
  const contextCacheEnabled = modelConfig?.contextCache ?? isDashScopeProvider
  if (contextCacheEnabled) {
    applyOpenAICompatibleContextCache(payload)
  }
}

const createProviderChatCompletionsUsageRecorder = (
  payload: ChatCompletionsPayload,
  provider: string,
  modelConfig: ModelConfig | undefined,
  providerConfig: Pick<
    ResolvedProviderConfig,
    "baseUrl" | "modelsDevProviderId" | "pricingCurrency"
  >,
) =>
  createProviderTokenUsageRecorder({
    baseUrl: providerConfig.baseUrl,
    endpoint: "chat_completions",
    model: payload.model,
    modelsDevProviderId: providerConfig.modelsDevProviderId,
    pricing: modelConfig?.pricing,
    pricingCurrency: providerConfig.pricingCurrency,
    providerName: provider,
  })

const streamProviderChatCompletions = (
  c: Context,
  upstreamResponse: Response,
  options: {
    provider: string
    recordUsage: (usage: UsageTokens) => void
  },
): Response => {
  logger.debug("provider.chat_completions.streaming", {
    provider: options.provider,
  })
  return streamSSE(c, async (stream) => {
    let usage: UsageTokens = {}

    try {
      for await (const {
        message: chunk,
        completion: parsedChunk,
      } of guardChatCompletionsStream(events(upstreamResponse))) {
        debugJson(logger, "provider.chat_completions.stream_chunk", chunk)
        recordChatCompletionFirstToken(parsedChunk)
        if (parsedChunk?.usage) {
          usage = normalizeOpenAIUsage(parsedChunk.usage)
        }

        await writeSSEIfConnected(stream, {
          event: chunk.event,
          data: chunk.data ?? "",
        })
      }
    } finally {
      options.recordUsage(usage)
    }
  })
}
