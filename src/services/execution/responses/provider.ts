import { buildForwardedProviderResponseHeaders } from "~/lib/http/proxy-response"
import {
  prepareNativeReasoning,
  compactNativeInput,
  type ResponsesExecution,
} from "./native"
import { streamNativeResponses, settleResponsesUsage } from "./stream"
import { planProviderAttempt } from "~/services/routing/plan"

import {
  type ModelConfig,
  type ResolvedProviderConfig,
  resolveProviderConfigForModel,
} from "@copilot-api/runtime/config"
import { HTTPError } from "~/lib/http/error"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import {
  observeProviderResponsesQuota,
  setRequestUpstreamQuotaTarget,
} from "~/lib/providers/upstream-quota-cooldown"
import { requestContext } from "~/lib/http/request-context"
import {
  createProviderTokenUsageRecorder,
  type UsageTokens,
} from "~/lib/token-usage"
import { hasAnyToken } from "~/lib/token-usage/normalize"
import { isResponsesStream } from "~/lib/utils"
import {
  filterReasoningForTransport,
  normalizeProviderResponsesReasoningEffort,
} from "~/services/execution/responses/utils"
import { getCodexTaskTitleModel } from "~/services/execution/responses/task-title"
import type {
  ResponsesPayload,
  ResponsesResult,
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

const logger = createHandlerLogger("provider-responses-handler")

export const providerResponsesHandlerDependencies = {
  resolveProviderConfig,
}

export async function executeProviderResponses(
  execution: ResponsesExecution,
  options: {
    payload: ResponsesPayload
    provider: string
    publicModel?: string
  },
): Promise<Response> {
  const { payload, provider } = options
  const taskTitleModel = getCodexTaskTitleModel(
    execution.headers.get("user-agent") ?? undefined,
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
    return execution.json(
      {
        error: {
          message: `Provider '${provider}' does not support the /v1/responses endpoint`,
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  const normalizedReasoningEffort = normalizeProviderResponsesReasoningEffort(
    payload,
    providerConfig,
  )
  if (normalizedReasoningEffort) {
    logger.debug(
      `Normalized reasoning effort from ${normalizedReasoningEffort.from} to ${normalizedReasoningEffort.to} based on the provider model configuration`,
    )
  }

  const plan = planProviderAttempt(
    "responses",
    providerConfig.type,
    payload.model,
    execution.headers.get("user-agent") ?? undefined,
    providerConfig.name === "codex" ? resolveCodexResponsesTransport() : "http",
  )
  if (plan.kind === "via-messages") {
    filterReasoningForTransport(payload, true)
    return await execution.viaMessages({
      payload,
      publicModel,
      targetModel: `${provider}/${payload.model}`,
    })
  }

  if (plan.kind === "unsupported") {
    return execution.json(
      {
        error: {
          message: `Provider '${provider}' does not support the /v1/responses endpoint`,
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  prepareNativeReasoning(payload, logger)

  const model =
    providerConfig.name === "codex" ?
      getCodexModels().data.find((model) => model.id === payload.model)
    : undefined

  compactNativeInput(payload, model?.capabilities.limits.max_prompt_tokens)

  debugJson(logger, "Translated Responses request payload:", {
    contextManagement: payload.context_management,
    provider,
  })

  const modelConfig = providerConfig.models?.[payload.model]

  if (providerConfig.name === "codex") {
    const transport = plan.endpoint.transport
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
    const responseHeaders = new Headers()
    const upstreamResponse = await forwardCodexResponses(
      payload,
      execution.headers,
      providerConfig.baseUrl,
      {
        auth,
        transport,
        clientSignal:
          streamAbort ?
            AbortSignal.any([execution.signal, streamAbort.signal])
          : execution.signal,
        onResponseHeaders: (headers) => {
          // A WebSocket response can deliver metadata in multiple frames.
          for (const [name, value] of buildForwardedProviderResponseHeaders(
            headers,
          )) {
            responseHeaders.set(name, value)
          }
        },
      },
    )
    const recordUsage = createProviderResponsesUsageRecorder(
      payload,
      provider,
      modelConfig,
      providerConfig,
      planType,
    )

    let response: Response
    if (payload.stream && isResponsesStream(upstreamResponse)) {
      response = await streamNativeResponses(execution, upstreamResponse, {
        source: "codex",
        logger,
        provider,
        publicModel,
        recordUsage,
        streamAbort,
      })
    } else {
      const responseBody = upstreamResponse as ResponsesResult
      await settleResponsesUsage(recordUsage, responseBody, false)
      response = execution.json(responseBody)
    }

    if (response.ok) {
      responseHeaders.forEach((value, name) => {
        if (!response.headers.has(name)) response.headers.set(name, value)
      })
    }
    return response
  }

  const upstreamResponse = await forwardProviderResponses(
    providerConfig,
    payload,
    execution.headers,
    { clientSignal: execution.signal },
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
    return streamNativeResponses(
      execution,
      getResponsesEvents(upstreamResponse),
      {
        source: "provider",
        logger,
        provider,
        publicModel,
        recordUsage,
      },
    )
  }

  const responseBody = (await upstreamResponse
    .clone()
    .json()) as ResponsesResult
  await settleResponsesUsage(recordUsage, responseBody, false)

  return createProviderProxyResponse(upstreamResponse)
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
    if (!hasAnyToken(usage)) {
      recordUsage(usage)
      return
    }
    recordUsage(usage, await codexPlanType)
  }
}

const getResponsesEvents = (response: Response): ResponsesStream =>
  createResponsesSafeStream(
    observeProviderResponsesQuota(
      createResponsesHttpEventStream(response),
      response,
    ),
  )
