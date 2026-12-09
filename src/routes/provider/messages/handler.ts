import type { Context, Env } from "hono"

import type {
  AnthropicMessagesPayload,
  AnthropicResponse,
} from "~/lib/types/anthropic"

import {
  getClaudeAutoModel,
  resolveProviderConfigForModel,
} from "@copilot-api/runtime/config"
import {
  fromClaudeDiscoveryModelId,
  isClaudePrintUserAgent,
} from "~/lib/catalog/claude-models"

import { HTTPError } from "~/lib/http/error"
import { requestContext } from "~/lib/http/request-context"

import { debugJson } from "~/lib/logger"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import { type TokenUsageEndpoint } from "~/lib/token-usage"
import { setPluginRequestModel } from "~/lib/http/request-events"
import {
  supportsNativeMessagesSafeguards,
  withoutMessagesSafeguards,
} from "~/lib/http/messages-safeguards"

import {
  hasWebSearchServerTool,
  isWebSearchOnlyRequest,
  stripWebSearchServerTool,
} from "~/routes/messages/web-search/fulfill"
import {
  appendClaudeContinuationMessage,
  applyClaudeNoToolsEffort,
  isClaudeAutoModelRequest,
  normalizeSystemMessages,
} from "~/routes/messages/preprocess"

import {
  forwardProviderMessages,
  resolveProviderEndpointUrl,
} from "~/services/providers/provider-proxy"
import {
  applyMissingExtraBody,
  applyModelDefaults,
} from "~/routes/provider/utils"
import consola from "consola"
import { handleGoogleProviderMessages } from "./google-handler"
import {
  respondProviderMessagesJson,
  streamProviderMessages,
} from "./handlers/anthropic"
import { logger } from "./handlers/log"
import { handleOpenAICompatibleProviderMessages } from "./handlers/openai-compatible"
import {
  handleOpenAIResponsesProviderMessages,
  handleOpenAIResponsesProviderWebSearchMessages,
} from "./handlers/openai-responses"

export const providerMessagesHandlerDependencies = {
  resolveProviderConfig,
}

export async function handleProviderMessages(
  c: Context<Env, "/:provider">,
): Promise<Response> {
  const provider = c.req.param("provider")
  const payload = await c.req.json<AnthropicMessagesPayload>()
  setPluginRequestModel(payload.model)
  payload.model = fromClaudeDiscoveryModelId(payload.model)
  const userAgent = c.req.header("user-agent")
  applyClaudeNoToolsEffort(payload, userAgent)

  const claudeAutoModel = getClaudeAutoModel()
  if (claudeAutoModel && isClaudeAutoModelRequest(payload)) {
    consola.debug(
      `Claude auto model override (${provider}): ${payload.model} -> ${claudeAutoModel}`,
    )
    payload.model = claudeAutoModel
  }

  return await handleProviderMessagesForProvider(c, {
    omitTrailingThinkingSignature: isClaudePrintUserAgent(userAgent),
    payload,
    provider,
  })
}

export async function handleProviderMessagesForProvider(
  c: Context,
  options: {
    payload: AnthropicMessagesPayload
    provider: string
    forwardStructuredOutput?: boolean
    hasFallbackTargets?: boolean
    omitTrailingThinkingSignature?: boolean
    usageEndpoint?: TokenUsageEndpoint
  },
): Promise<Response> {
  const {
    payload: requestPayload,
    provider,
    forwardStructuredOutput,
    hasFallbackTargets,
    omitTrailingThinkingSignature,
    usageEndpoint,
  } = options
  c.set("nativeMessagesSafeguards", false)
  setRequestUpstreamQuotaTarget(requestPayload.model)
  const configuredProvider =
    await providerMessagesHandlerDependencies.resolveProviderConfig(provider)
  if (!configuredProvider) {
    return c.json(
      {
        error: {
          message: `Provider '${provider}' not found or disabled`,
          type: "invalid_request_error",
        },
      },
      404,
    )
  }

  try {
    const providerConfig = resolveProviderConfigForModel(
      configuredProvider,
      requestPayload.model,
    )
    const effectiveType = providerConfig.type
    const nativeSafeguards =
      effectiveType === "anthropic"
      && supportsNativeMessagesSafeguards(
        resolveProviderEndpointUrl(providerConfig, "messages"),
      )
    const payload =
      nativeSafeguards ? requestPayload : (
        withoutMessagesSafeguards(requestPayload)
      )
    const modelConfig = providerConfig.models?.[payload.model]
    c.set("nativeMessagesSafeguards", nativeSafeguards)
    const logRequest = !requestContext.getStore()?.safeguardsReview
    if (logRequest)
      debugJson(logger, "provider.messages.request", {
        payload: { ...payload, safeguards: undefined },
        provider,
      })

    normalizeSystemMessages(payload)

    applyModelDefaults(payload, modelConfig)
    appendClaudeContinuationMessage(payload)

    if (effectiveType === "google") {
      stripWebSearchServerTool(payload)
      return await handleGoogleProviderMessages(
        c,
        payload,
        providerConfig,
        usageEndpoint,
      )
    }

    if (effectiveType === "openai-responses") {
      if (hasWebSearchServerTool(payload)) {
        if (isWebSearchOnlyRequest(payload)) {
          return await handleOpenAIResponsesProviderWebSearchMessages(c, {
            modelConfig,
            payload,
            provider,
            providerConfig,
            usageEndpoint,
          })
        }

        stripWebSearchServerTool(payload)
      }

      return await handleOpenAIResponsesProviderMessages(c, {
        forwardStructuredOutput,
        hasFallbackTargets,
        modelConfig,
        payload,
        provider,
        providerConfig,
        usageEndpoint,
      })
    }

    if (effectiveType === "openai-compatible") {
      stripWebSearchServerTool(payload)

      return await handleOpenAICompatibleProviderMessages(c, {
        forwardStructuredOutput,
        modelConfig,
        omitTrailingThinkingSignature,
        payload,
        provider,
        providerConfig,
        usageEndpoint,
      })
    }

    applyMissingExtraBody(payload as unknown as Record<string, unknown>, {
      extraBody: modelConfig?.extraBody,
    })

    if (logRequest)
      debugJson(logger, "Translated provider.messages.request", {
        payload: { ...payload, safeguards: undefined },
        provider,
      })
    const upstreamResponse = await forwardProviderMessages(
      providerConfig,
      payload,
      c.req.raw.headers,
      { clientSignal: c.req.raw.signal },
    )

    if (!upstreamResponse.ok) {
      logger.error("Failed to create responses", upstreamResponse)
      throw new HTTPError("Failed to create responses", upstreamResponse)
    }

    const contentType = upstreamResponse.headers.get("content-type") ?? ""
    const isStreamingResponse =
      Boolean(payload.stream) && contentType.includes("text/event-stream")

    if (isStreamingResponse) {
      return streamProviderMessages({
        baseUrl: providerConfig.baseUrl,
        c,
        modelConfig,
        modelsDevProviderId: providerConfig.modelsDevProviderId,
        payload,
        pricingCurrency: providerConfig.pricingCurrency,
        provider,
        upstreamResponse,
        usageEndpoint,
      })
    }

    const jsonBody = (await upstreamResponse.json()) as AnthropicResponse
    return respondProviderMessagesJson(c, {
      baseUrl: providerConfig.baseUrl,
      body: jsonBody,
      modelConfig,
      modelsDevProviderId: providerConfig.modelsDevProviderId,
      payload,
      pricingCurrency: providerConfig.pricingCurrency,
      provider,
      usageEndpoint,
    })
  } catch (error) {
    logger.error("provider.messages.error", {
      provider,
      error,
    })
    throw error
  }
}
