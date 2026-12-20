import {
  COMPACT_REQUEST,
  type CompactType,
} from "@copilot-api/runtime/http/compact"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { withoutMessagesSafeguards } from "~/lib/http/messages-safeguards"
import {
  getClaudeAutoModel,
  getSmallModel,
  isMessagesApiEnabled,
  resolveMappedModelTargets,
} from "@copilot-api/runtime/config"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import { getCopilotEndpoints } from "~/lib/catalog/model-capabilities"
import { findEndpointModel } from "~/lib/catalog/models"
import { parseProviderModelAlias } from "~/lib/catalog/provider-model"
import {
  resolveConfiguredProviderModelAlias,
  type ProviderConfigResolver,
} from "~/lib/providers/provider-resolver"
import { usesSharedOAuth } from "@copilot-api/runtime/auth/shared-oauth"
import {
  isCopilotAvailableForDefaultRouting,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import { requestContext } from "~/lib/http/request-context"
import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import type { TokenUsageEndpoint } from "~/lib/token-usage"
import {
  generateRequestIdFromPayload,
  getRootSessionId,
  getUUID,
} from "~/lib/utils"
import { dispatchGeneration } from "~/services/routing/dispatch"
import { planCopilotMessages } from "~/services/routing/plan"
import { withUpstreamResponseHeaders } from "~/services/upstream-failover"

import type {
  AnthropicMessagesPayload,
  AnthropicStreamEventData,
} from "~/lib/types/anthropic"
import {
  appendClaudeContinuationMessage,
  applyLastMessageCacheControl,
  getCompactType,
  getLastMessageContentCacheControl,
  isClaudeAutoModelRequest,
  mergeToolResultForClaude,
  normalizeSystemMessages,
  sanitizeIdeTools,
  stripToolReferenceTurnBoundary,
} from "./messages-preprocess"
import consola, { type ConsolaInstance } from "consola"
import type { Model } from "@copilot-api/core/types/models"
import type { ResponsesTransport } from "~/lib/types/responses"

const logger = createHandlerLogger("messages-handler")

interface FlowBaseOptions {
  selectedModel?: Model
  logger: ConsolaInstance
  subagentMarker?: SubagentMarker | null
  requestId: string
  sessionId?: string
  compactType?: CompactType
  forwardStructuredOutput?: boolean
  usageEndpoint?: TokenUsageEndpoint
}

export interface ResponsesFlowOptions extends FlowBaseOptions {
  transport?: ResponsesTransport
}

export interface MessagesFlowOptions extends FlowBaseOptions {
  anthropicBetaHeader?: string
}

export interface ChatCompletionsFlowOptions extends FlowBaseOptions {
  omitTrailingThinkingSignature?: boolean
  renderStream?: RenderChatMessagesStream
}

export type ProduceChatMessages = (
  emit: (event: AnthropicStreamEventData) => Promise<void>,
) => Promise<void>

export type RenderChatMessagesStream = (
  produce: ProduceChatMessages,
) => Response

export interface CompletionPayloadOptions {
  compactType?: CompactType
  forwardStructuredOutput?: boolean
  hasFallbackTargets?: boolean
  omitTrailingThinkingSignature?: boolean
  usageEndpoint?: TokenUsageEndpoint
  subagentMarker?: SubagentMarker | null
  sessionId?: string
  requestId?: string
}

export interface MessagesTargetOptions extends CompletionPayloadOptions {
  preserveModel?: boolean
  renderChatMessagesStream?: RenderChatMessagesStream
}

export interface ProviderMessagesOptions {
  payload: AnthropicMessagesPayload
  provider: string
  forwardStructuredOutput?: boolean
  hasFallbackTargets?: boolean
  omitTrailingThinkingSignature?: boolean
  usageEndpoint?: TokenUsageEndpoint
}

type Flow<Options> = (
  payload: AnthropicMessagesPayload,
  options: Options,
) => Promise<Response>

export interface MessagesExecution {
  clientSignal: AbortSignal
  anthropicBeta?: string
  resetSafeguards(): void
  selectCopilot(): void
  resolveProviderConfig: ProviderConfigResolver
  isWebSocketEnabled(): boolean
  search(
    payload: AnthropicMessagesPayload,
    logger: ConsolaInstance,
    usageEndpoint?: TokenUsageEndpoint,
  ): Promise<Response | null>
  provider(options: ProviderMessagesOptions): Promise<Response>
  messages: Flow<MessagesFlowOptions>
  responses: Flow<ResponsesFlowOptions>
  chat: Flow<ChatCompletionsFlowOptions>
}

async function tryMessagesSearch(
  execution: MessagesExecution,
  anthropicPayload: AnthropicMessagesPayload,
  primaryMappedModel: string,
  usageEndpoint?: TokenUsageEndpoint,
) {
  const requestedModel = anthropicPayload.model
  const webSearchPayload =
    primaryMappedModel === requestedModel ? anthropicPayload : (
      { ...anthropicPayload, model: primaryMappedModel }
    )
  const webSearchResult = await execution.search(
    webSearchPayload,
    logger,
    usageEndpoint,
  )
  if (webSearchResult) return webSearchResult
  if (webSearchPayload !== anthropicPayload) {
    anthropicPayload.tools = webSearchPayload.tools
    anthropicPayload.system = webSearchPayload.system
  }
}

// Gemini has already selected its model, but still supports Messages search.
export async function executeMessagesTargetWithSearch(
  execution: MessagesExecution,
  payload: AnthropicMessagesPayload,
  options: CompletionPayloadOptions = {},
): Promise<Response> {
  execution.resetSafeguards()
  const result = await tryMessagesSearch(
    execution,
    payload,
    payload.model,
    options.usageEndpoint,
  )
  return result ?? executeMessagesTarget(execution, payload, options)
}

export async function executeMessages(
  execution: MessagesExecution,
  anthropicPayload: AnthropicMessagesPayload,
  options: CompletionPayloadOptions = {},
): Promise<Response> {
  execution.resetSafeguards()
  const requestedModel = anthropicPayload.model
  const requestedTargets = resolveMappedModelTargets(requestedModel)
  // The reviewer must honor its own model mapping, even for auto-like prompts.
  const review = requestContext.getStore()?.safeguardsReview === true
  if (!review) {
    const result = await tryMessagesSearch(
      execution,
      anthropicPayload,
      requestedTargets[0] ?? requestedModel,
      options.usageEndpoint,
    )
    if (result) return result
  }
  const autoRequested = !review && isClaudeAutoModelRequest(anthropicPayload)
  let autoModel = autoRequested ? getClaudeAutoModel(true) : undefined
  if (autoRequested && !autoModel && usesSharedOAuth()) {
    const sharedDefault = getClaudeAutoModel(true, true)
    if (sharedDefault && (await isCopilotAvailableForDefaultRouting())) {
      autoModel = sharedDefault
    }
  }
  const useAuto = Boolean(autoModel)
  const mappingSource = autoModel && useAuto ? autoModel : requestedModel
  const targets =
    mappingSource === requestedModel ? requestedTargets : (
      resolveMappedModelTargets(mappingSource)
    )
  return dispatchGeneration({
    client: "messages",
    requestedModel: mappingSource,
    payload: anthropicPayload,
    clientSignal: execution.clientSignal,
    targets,
    execute: ({ payload, targetModel, hasFallbackTargets }) => {
      if (targetModel !== requestedModel) {
        consola.debug(
          `Resolved model mapping: ${requestedModel} -> ${targetModel}`,
        )
      }
      payload.model = targetModel
      return executeMessagesTarget(execution, payload, {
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
  execution: MessagesExecution,
  anthropicPayload: AnthropicMessagesPayload,
  dispatchOptions: MessagesTargetOptions = {},
): Promise<Response> {
  execution.resetSafeguards()
  setRequestUpstreamQuotaTarget(anthropicPayload.model)
  const safeguardsReview = requestContext.getStore()?.safeguardsReview
  // A configured reviewer alias must resolve through its own provider.
  const providerModelAlias =
    safeguardsReview ?
      parseProviderModelAlias(anthropicPayload.model)
    : await resolveConfiguredProviderModelAlias(
        anthropicPayload.model,
        execution.resolveProviderConfig,
      )
  if (
    safeguardsReview
    && providerModelAlias?.provider === GITHUB_COPILOT_PROVIDER
  ) {
    anthropicPayload.model = providerModelAlias.model
    setRequestUpstreamQuotaTarget(anthropicPayload.model)
  } else if (providerModelAlias) {
    anthropicPayload.model = providerModelAlias.model
    const response = await execution.provider({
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

  execution.selectCopilot()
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
  const anthropicBeta = execution.anthropicBeta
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
      compactType !== COMPACT_REQUEST && execution.isWebSocketEnabled(),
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
      await execution.messages(anthropicPayload, {
        ...options,
        anthropicBetaHeader: anthropicBeta,
      })
    : endpoint.protocol === "responses" ?
      await execution.responses(anthropicPayload, {
        ...options,
        transport: endpoint.transport,
      })
    : await execution.chat(anthropicPayload, {
        ...options,
        omitTrailingThinkingSignature:
          dispatchOptions.omitTrailingThinkingSignature,
        renderStream: dispatchOptions.renderChatMessagesStream,
      })
  return withUpstreamResponseHeaders(
    response,
    GITHUB_COPILOT_PROVIDER,
    anthropicPayload.model,
  )
}
