import type { Context } from "hono"

import type { Model } from "@copilot-api/core/types/models"

import { COMPACT_REQUEST } from "@copilot-api/runtime/http/compact"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { setPluginRequestModel } from "~/lib/http/request-events"
import { withoutMessagesSafeguards } from "~/lib/http/messages-safeguards"
import {
  getClaudeAutoModel,
  getSmallModel,
  isMessagesApiEnabled,
  resolveMappedModelTargets,
} from "@copilot-api/runtime/config"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import {
  fromClaudeDiscoveryModelId,
  isClaudePrintUserAgent,
} from "~/lib/catalog/claude-models"
import { findEndpointModel } from "~/lib/catalog/models"
import { parseProviderModelAlias } from "~/lib/catalog/provider-model"
import { resolveConfiguredProviderModelAlias } from "~/lib/providers/provider-resolver"
import { resolveCopilotRequestRuntime } from "~/services/copilot/runtime"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import { requestContext } from "~/lib/http/request-context"
import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import type { TokenUsageEndpoint } from "~/lib/token-usage"
import {
  generateRequestIdFromPayload,
  getRootSessionId,
  getUUID,
} from "~/lib/utils"
import {
  handleProviderMessagesForProvider,
  providerMessagesHandlerDependencies,
} from "~/routes/provider/messages/handler"
import { getResponsesTransportForModel } from "~/routes/responses/utils"
import {
  executeWithModelTargetFailover,
  withUpstreamResponseHeaders,
} from "~/services/upstream-failover"

import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import {
  handleWithChatCompletions,
  handleWithMessagesApi,
  handleWithResponsesApi,
} from "./api-flows"
import {
  appendClaudeContinuationMessage,
  applyClaudeNoToolsEffort,
  applyLastMessageCacheControl,
  getCompactType,
  getLastMessageContentCacheControl,
  isClaudeAutoModelRequest,
  mergeToolResultForClaude,
  normalizeSystemMessages,
  sanitizeIdeTools,
  stripToolReferenceTurnBoundary,
} from "./preprocess"
import { tryHandleWebSearch } from "./web-search/fulfill"
import consola from "consola"

const logger = createHandlerLogger("messages-handler")

export const messagesFlowHandlers = {
  handleWithChatCompletions,
  handleWithMessagesApi,
  handleWithResponsesApi,
}

export async function handleCompletion(c: Context) {
  const anthropicPayload = await c.req.json<AnthropicMessagesPayload>()
  setPluginRequestModel(anthropicPayload.model)
  anthropicPayload.model = fromClaudeDiscoveryModelId(anthropicPayload.model)
  const userAgent = c.req.header("user-agent")
  applyClaudeNoToolsEffort(anthropicPayload, userAgent)

  return await handleCompletionPayload(c, anthropicPayload, {
    omitTrailingThinkingSignature: isClaudePrintUserAgent(userAgent),
  })
}

export interface CompletionPayloadOptions {
  compactType?: ReturnType<typeof getCompactType>
  forwardStructuredOutput?: boolean
  hasFallbackTargets?: boolean
  isClaudeAutoModel?: boolean
  omitTrailingThinkingSignature?: boolean
  skipClaudeAutoModel?: boolean
  skipModelMapping?: boolean
  skipWebSearch?: boolean
  usageEndpoint?: TokenUsageEndpoint
  subagentMarker?: SubagentMarker | null
  sessionId?: string
  requestId?: string
}

export async function handleCompletionPayload(
  c: Context,
  anthropicPayload: AnthropicMessagesPayload,
  dispatchOptions: CompletionPayloadOptions = {},
): Promise<Response> {
  c.set("nativeMessagesSafeguards", false)
  const requestedModel = anthropicPayload.model
  const requestedTargets =
    dispatchOptions.skipModelMapping ?
      [requestedModel]
    : resolveMappedModelTargets(requestedModel)

  if (!dispatchOptions.skipWebSearch) {
    const primaryMappedModel = requestedTargets[0] ?? requestedModel
    const webSearchPayload =
      primaryMappedModel === requestedModel ? anthropicPayload : (
        { ...anthropicPayload, model: primaryMappedModel }
      )
    const webSearchResult = await tryHandleWebSearch(c, webSearchPayload, {
      logger,
      forwardToProvider: (ctx, payload, provider) =>
        handleProviderMessagesForProvider(ctx, {
          payload,
          provider,
          usageEndpoint: dispatchOptions.usageEndpoint,
        }),
    })
    if (webSearchResult) return webSearchResult
    if (webSearchPayload !== anthropicPayload) {
      anthropicPayload.tools = webSearchPayload.tools
      anthropicPayload.system = webSearchPayload.system
    }
  }

  const claudeAutoModel = getClaudeAutoModel(true)
  const shouldUseClaudeAutoModel = Boolean(
    !dispatchOptions.skipClaudeAutoModel
    && claudeAutoModel
    && isClaudeAutoModelRequest(anthropicPayload),
  )
  const isClaudeAutoModel = Boolean(
    dispatchOptions.isClaudeAutoModel || shouldUseClaudeAutoModel,
  )
  const modelToMap =
    claudeAutoModel && shouldUseClaudeAutoModel ? claudeAutoModel : (
      requestedModel
    )

  if (!dispatchOptions.skipModelMapping) {
    const targets =
      modelToMap === requestedModel ? requestedTargets : (
        resolveMappedModelTargets(modelToMap)
      )
    if (claudeAutoModel && shouldUseClaudeAutoModel) {
      consola.debug(
        `Claude auto model override: ${requestedModel} -> ${targets[0] ?? modelToMap}`,
      )
    }
    if (targets.length > 1) {
      const { response } = await executeWithModelTargetFailover({
        requestedModel: modelToMap,
        targets,
        clientSignal: c.req.raw.signal,
        execute: (targetModel) =>
          handleCompletionPayload(
            c,
            { ...structuredClone(anthropicPayload), model: targetModel },
            {
              ...dispatchOptions,
              hasFallbackTargets: true,
              isClaudeAutoModel,
              skipClaudeAutoModel: true,
              skipModelMapping: true,
              skipWebSearch: true,
            },
          ),
      })
      return response
    }
    anthropicPayload.model = targets[0] ?? modelToMap
  } else if (claudeAutoModel && shouldUseClaudeAutoModel) {
    consola.debug(
      `Claude auto model override: ${anthropicPayload.model} -> ${claudeAutoModel}`,
    )
    anthropicPayload.model = claudeAutoModel
  }
  if (anthropicPayload.model !== requestedModel) {
    consola.debug(
      `Resolved model mapping: ${requestedModel} -> ${anthropicPayload.model}`,
    )
  }

  setRequestUpstreamQuotaTarget(anthropicPayload.model)
  const safeguardsReview = requestContext.getStore()?.safeguardsReview
  // A configured reviewer alias must resolve through its own provider.
  const providerModelAlias =
    safeguardsReview ?
      parseProviderModelAlias(anthropicPayload.model)
    : await resolveConfiguredProviderModelAlias(
        anthropicPayload.model,
        providerMessagesHandlerDependencies.resolveProviderConfig,
      )
  if (
    safeguardsReview
    && providerModelAlias?.provider === GITHUB_COPILOT_PROVIDER
  ) {
    anthropicPayload.model = providerModelAlias.model
    setRequestUpstreamQuotaTarget(anthropicPayload.model)
  } else if (providerModelAlias) {
    anthropicPayload.model = providerModelAlias.model
    const response = await handleProviderMessagesForProvider(c, {
      payload: anthropicPayload,
      provider: providerModelAlias.provider,
      forwardStructuredOutput: dispatchOptions.forwardStructuredOutput,
      hasFallbackTargets: dispatchOptions.hasFallbackTargets,
      omitTrailingThinkingSignature:
        dispatchOptions.omitTrailingThinkingSignature,
      usageEndpoint: dispatchOptions.usageEndpoint,
    })
    return withUpstreamResponseHeaders(
      response,
      providerModelAlias.provider,
      anthropicPayload.model,
    )
  } else if (safeguardsReview && anthropicPayload.model.includes("/")) {
    throw new Error("Invalid safeguards reviewer model")
  }

  debugJson(
    logger,
    "Anthropic request payload:",
    withoutMessagesSafeguards(anthropicPayload),
  )

  c.set("safeguardsProvider", GITHUB_COPILOT_PROVIDER)
  const runtime = await resolveCopilotRequestRuntime()
  normalizeSystemMessages(anthropicPayload)

  sanitizeIdeTools(anthropicPayload)

  const subagentMarker =
    dispatchOptions.subagentMarker
    ?? requestContext.getStore()?.subagent
    ?? null
  if (subagentMarker) {
    debugJson(logger, "Detected subagent session:", subagentMarker)
  }

  let sessionId = dispatchOptions.sessionId ?? getRootSessionId()

  // claude code and opencode compact / auto-continue detection
  const compactType =
    dispatchOptions.compactType ?? getCompactType(anthropicPayload)

  // fix claude code 2.0.28+ warmup request consume premium request, forcing small model if no tools are used
  // set "CLAUDE_CODE_SUBAGENT_MODEL": "you small model" also can avoid this
  const anthropicBeta = c.req.header("anthropic-beta")
  logger.debug("Anthropic Beta header:", anthropicBeta)
  if (!runtime.tokenBasedBilling && !isClaudeAutoModel) {
    const tools = anthropicPayload.tools
    const noTools = !tools || tools.length === 0
    if (anthropicBeta && noTools && compactType === 0) {
      const smallModel = getSmallModel()
      consola.debug(
        `Claude Code warmup small model: ${anthropicPayload.model} -> ${smallModel}`,
      )
      anthropicPayload.model = smallModel
    }
  }

  if (compactType) {
    logger.debug("Compact request type:", compactType)
  }

  if (!runtime.tokenBasedBilling) {
    const lastMessageCacheControl = getLastMessageContentCacheControl(
      anthropicPayload.messages.at(-1),
    )

    stripToolReferenceTurnBoundary(anthropicPayload)

    // Merge tool_result and text blocks into tool_result to avoid consuming premium requests
    // (caused by skill invocations, edit hooks, plan or to do reminders)
    // e.g. {"role":"user","content":[{"type":"tool_result","content":"Launching skill: xxx"},{"type":"text","text":"xxx"}]}
    // not only for claude, but also for opencode
    // compact requests still run this processing, except for the final compact message itself
    mergeToolResultForClaude(anthropicPayload, {
      skipLastMessage: compactType === COMPACT_REQUEST,
    })

    applyLastMessageCacheControl(anthropicPayload, lastMessageCacheControl)
  }

  const requestId =
    dispatchOptions.requestId
    ?? generateRequestIdFromPayload(anthropicPayload, sessionId)
  logger.debug("Generated request ID:", requestId)

  if (!sessionId) {
    sessionId = getUUID(requestId)
  }
  logger.debug("Extracted session ID:", sessionId)

  const selectedModel = findEndpointModel(anthropicPayload.model)
  anthropicPayload.model = selectedModel?.id ?? anthropicPayload.model
  appendClaudeContinuationMessage(anthropicPayload)

  if (shouldUseMessagesApi(selectedModel)) {
    const response = await messagesFlowHandlers.handleWithMessagesApi(
      c,
      anthropicPayload,
      {
        anthropicBetaHeader: anthropicBeta,
        subagentMarker,
        selectedModel,
        requestId,
        sessionId,
        compactType,
        logger,
        forwardStructuredOutput: dispatchOptions.forwardStructuredOutput,
        usageEndpoint: dispatchOptions.usageEndpoint,
      },
    )
    return withUpstreamResponseHeaders(
      response,
      "github-copilot",
      anthropicPayload.model,
    )
  }

  if (shouldUseResponsesApi(selectedModel, compactType)) {
    const response = await messagesFlowHandlers.handleWithResponsesApi(
      c,
      anthropicPayload,
      {
        subagentMarker,
        selectedModel,
        requestId,
        sessionId,
        compactType,
        logger,
        forwardStructuredOutput: dispatchOptions.forwardStructuredOutput,
        usageEndpoint: dispatchOptions.usageEndpoint,
      },
    )
    return withUpstreamResponseHeaders(
      response,
      "github-copilot",
      anthropicPayload.model,
    )
  }

  const response = await messagesFlowHandlers.handleWithChatCompletions(
    c,
    anthropicPayload,
    {
      subagentMarker,
      selectedModel,
      requestId,
      sessionId,
      compactType,
      logger,
      forwardStructuredOutput: dispatchOptions.forwardStructuredOutput,
      omitTrailingThinkingSignature:
        dispatchOptions.omitTrailingThinkingSignature,
      usageEndpoint: dispatchOptions.usageEndpoint,
    },
  )
  return withUpstreamResponseHeaders(
    response,
    "github-copilot",
    anthropicPayload.model,
  )
}

const MESSAGES_ENDPOINT = "/v1/messages"

const shouldUseResponsesApi = (
  selectedModel: Model | undefined,
  compactType: ReturnType<typeof getCompactType>,
): boolean => {
  return Boolean(getResponsesTransportForModel(selectedModel, { compactType }))
}

const shouldUseMessagesApi = (selectedModel: Model | undefined): boolean => {
  const useMessagesApi = isMessagesApiEnabled()
  if (!useMessagesApi) {
    return false
  }
  return (
    selectedModel?.supported_endpoints?.includes(MESSAGES_ENDPOINT) ?? false
  )
}
