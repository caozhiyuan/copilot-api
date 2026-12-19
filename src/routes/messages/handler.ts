import type { Context } from "hono"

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
import { getCopilotEndpoints } from "~/lib/catalog/model-capabilities"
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
import { responsesUtilsDependencies } from "~/routes/responses/utils"
import { dispatchGeneration } from "~/services/routing/dispatch"
import { planCopilotMessages } from "~/services/routing/plan"
import { withUpstreamResponseHeaders } from "~/services/upstream-failover"

import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import {
  handleWithChatCompletions,
  handleWithMessagesApi,
  handleWithResponsesApi,
  type RenderChatMessagesStream,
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
  omitTrailingThinkingSignature?: boolean
  usageEndpoint?: TokenUsageEndpoint
  subagentMarker?: SubagentMarker | null
  sessionId?: string
  requestId?: string
}

async function tryMessagesSearch(
  c: Context,
  anthropicPayload: AnthropicMessagesPayload,
  primaryMappedModel: string,
  usageEndpoint?: TokenUsageEndpoint,
) {
  const requestedModel = anthropicPayload.model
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
        usageEndpoint,
      }),
  })
  if (webSearchResult) return webSearchResult
  if (webSearchPayload !== anthropicPayload) {
    anthropicPayload.tools = webSearchPayload.tools
    anthropicPayload.system = webSearchPayload.system
  }
}

// Gemini has already selected its model, but still supports Messages search.
export async function executeMessagesTargetWithSearch(
  c: Context,
  payload: AnthropicMessagesPayload,
  options: CompletionPayloadOptions = {},
): Promise<Response> {
  c.set("nativeMessagesSafeguards", false)
  const result = await tryMessagesSearch(
    c,
    payload,
    payload.model,
    options.usageEndpoint,
  )
  return result ?? executeMessagesTarget(c, payload, options)
}

export async function handleCompletionPayload(
  c: Context,
  anthropicPayload: AnthropicMessagesPayload,
  options: CompletionPayloadOptions = {},
): Promise<Response> {
  c.set("nativeMessagesSafeguards", false)
  const requestedModel = anthropicPayload.model
  const requestedTargets = resolveMappedModelTargets(requestedModel)
  // The reviewer must honor its own model mapping, even for auto-like prompts.
  const review = requestContext.getStore()?.safeguardsReview === true
  if (!review) {
    const result = await tryMessagesSearch(
      c,
      anthropicPayload,
      requestedTargets[0] ?? requestedModel,
      options.usageEndpoint,
    )
    if (result) return result
  }
  const autoModel = review ? undefined : getClaudeAutoModel(true)
  const useAuto = Boolean(
    autoModel && isClaudeAutoModelRequest(anthropicPayload),
  )
  const mappingSource = autoModel && useAuto ? autoModel : requestedModel
  const targets =
    mappingSource === requestedModel ? requestedTargets : (
      resolveMappedModelTargets(mappingSource)
    )
  return dispatchGeneration({
    client: "messages",
    requestedModel: mappingSource,
    payload: anthropicPayload,
    clientSignal: c.req.raw.signal,
    targets,
    execute: ({ payload, targetModel, hasFallbackTargets }) => {
      if (targetModel !== requestedModel) {
        consola.debug(
          `Resolved model mapping: ${requestedModel} -> ${targetModel}`,
        )
      }
      payload.model = targetModel
      return executeMessagesTarget(c, payload, {
        ...options,
        hasFallbackTargets: hasFallbackTargets || options.hasFallbackTargets,
        preserveModel: review || useAuto,
      })
    },
  })
}

// Selected targets enter here directly. Never map an alias or re-run search
// after a caller has already chosen a candidate.
export async function executeMessagesTarget(
  c: Context,
  anthropicPayload: AnthropicMessagesPayload,
  dispatchOptions: CompletionPayloadOptions & {
    preserveModel?: boolean
    renderChatMessagesStream?: RenderChatMessagesStream
  } = {},
): Promise<Response> {
  c.set("nativeMessagesSafeguards", false)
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
  if (!runtime.tokenBasedBilling && !dispatchOptions.preserveModel) {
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

  const endpoint = planCopilotMessages(getCopilotEndpoints(selectedModel), {
    allowMessages: isMessagesApiEnabled(),
    allowWebSocket:
      compactType !== COMPACT_REQUEST
      && responsesUtilsDependencies.isResponsesApiWebSocketEnabled(),
  })
  const options = {
    subagentMarker,
    selectedModel,
    requestId,
    sessionId,
    compactType,
    logger,
    forwardStructuredOutput: dispatchOptions.forwardStructuredOutput,
    usageEndpoint: dispatchOptions.usageEndpoint,
  }
  const response =
    endpoint.protocol === "messages" ?
      await messagesFlowHandlers.handleWithMessagesApi(c, anthropicPayload, {
        ...options,
        anthropicBetaHeader: anthropicBeta,
      })
    : endpoint.protocol === "responses" ?
      await messagesFlowHandlers.handleWithResponsesApi(c, anthropicPayload, {
        ...options,
        transport: endpoint.transport,
      })
    : await messagesFlowHandlers.handleWithChatCompletions(
        c,
        anthropicPayload,
        {
          ...options,
          omitTrailingThinkingSignature:
            dispatchOptions.omitTrailingThinkingSignature,
          renderStream: dispatchOptions.renderChatMessagesStream,
        },
      )
  return withUpstreamResponseHeaders(
    response,
    GITHUB_COPILOT_PROVIDER,
    anthropicPayload.model,
  )
}
