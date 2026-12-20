import {
  prepareNativeReasoning,
  compactNativeInput,
  type ResponsesExecution,
} from "./native"
import { streamNativeResponses, settleResponsesUsage } from "./stream"
import consola from "consola"

import {
  getResponsesImageSoftLimit,
  isResponsesApiWebSearchEnabled as isConfiguredResponsesApiWebSearchEnabled,
  resolveMappedModelTargets,
} from "@copilot-api/runtime/config"
import { createHandlerLogger, debugJson, debugJsonTail } from "~/lib/logger"
import { findEndpointModel } from "~/lib/catalog/models"
import { getCopilotEndpoints } from "~/lib/catalog/model-capabilities"
import { resolveConfiguredProviderModelAlias } from "~/lib/providers/provider-resolver"
import { requestContext } from "~/lib/http/request-context"
import {
  executeProviderResponses,
  providerResponsesHandlerDependencies,
} from "./provider"
import { createCopilotTokenUsageRecorder } from "~/lib/token-usage"
import {
  generateRequestIdFromPayload,
  getUUID,
  hasTerminalCompactionTrigger,
  isResponsesStream,
} from "~/lib/utils"
import type {
  CreateResponsesReturn,
  ResponsesPayload,
  ResponsesResult,
  ResponsesStream,
} from "~/lib/types/responses"
import { createResponses as createCopilotResponses } from "~/services/copilot/create-responses"
import { resolveCopilotRequestRuntime } from "~/services/copilot/runtime"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import { createResponsesErrorServerSentEventChunk } from "~/services/responses-websocket-helpers"
import { dispatchGeneration } from "~/services/routing/dispatch"
import { planCopilotResponses } from "~/services/routing/plan"
import { withUpstreamResponseHeaders } from "~/services/upstream-failover"
import { getCodexTaskTitleModel } from "./task-title"
import {
  countInputImages,
  filterReasoningForTransport,
  getResponsesRequestOptions,
  normalizeGuardianAgentMessages,
  normalizeInputImageDetails,
  normalizeResponsesReasoningEffort,
  responsesUtilsDependencies,
  sanitizeOversizedInputImages,
  sanitizeUnsupportedInputFields,
} from "./utils"

const logger = createHandlerLogger("responses-handler")

export const responsesHandlerDependencies = {
  createResponses: createCopilotResponses,
  findEndpointModel,
  getResponsesImageSoftLimit,
  isResponsesApiWebSearchEnabled: isConfiguredResponsesApiWebSearchEnabled,
  resolveMappedModelTargets,
}

export const executeResponses = async (
  execution: ResponsesExecution,
  originalPayload: ResponsesPayload,
) => {
  return dispatchGeneration({
    client: "responses",
    requestedModel: originalPayload.model,
    payload: originalPayload,
    clientSignal: execution.signal,
    targets: responsesHandlerDependencies.resolveMappedModelTargets(
      originalPayload.model,
    ),
    serviceTier: originalPayload.service_tier ?? undefined,
    execute: ({ payload, targetModel, requestedModel, hasFallbackTargets }) =>
      handleResponsesForTarget(
        execution,
        { ...payload, model: targetModel },
        requestedModel,
        hasFallbackTargets,
      ),
  })
}

const handleResponsesForTarget = async (
  execution: ResponsesExecution,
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
    const response = await executeProviderResponses(execution, {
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
    execution.headers.get("user-agent") ?? undefined,
    payload.input,
    "copilot",
  )
  if (taskTitleModel) payload.model = taskTitleModel
  setRequestUpstreamQuotaTarget(payload.model)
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
  await resolveCopilotRequestRuntime()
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
  const endpoints = getCopilotEndpoints(selectedModel)
  const plan = planCopilotResponses(
    endpoints,
    payload.model,
    execution.headers.get("user-agent") ?? undefined,
    responsesUtilsDependencies.isResponsesApiWebSocketEnabled(),
  )
  if (plan.kind === "via-messages") {
    filterReasoningForTransport(payload, true)
    const messagesResponse = await execution.viaMessages({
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

  if (plan.kind === "unsupported") {
    return execution.json(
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

  const responsesTransport = plan.endpoint.transport
  prepareNativeReasoning(payload, logger)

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

  compactNativeInput(
    payload,
    selectedModel?.capabilities.limits.max_prompt_tokens,
  )

  debugJson(logger, "Translated Responses payload:", payload)

  const imageLimitMessage = getInputImageLimitMessage(payload)
  let response: CreateResponsesReturn
  if (imageLimitMessage) {
    logger.warn(
      `Rejected Copilot Responses request locally (context_length_exceeded): ${imageLimitMessage}`,
    )
    if (!isStreamingRequested(payload)) {
      return execution.json(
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
      clientSignal: execution.signal,
      transport: responsesTransport,
      allowCompactionHttpFallback:
        endpoints.some(
          (e) => e.protocol === "responses" && e.transport === "http",
        ) && hasTerminalCompactionTrigger(payload),
    })
  }

  if (isStreamingRequested(payload) && isResponsesStream(response)) {
    logger.debug("Forwarding native Responses stream")
    const shouldPeekEarlyWebSocketError =
      !imageLimitMessage
      && hasFallbackTargets
      && responsesTransport === "websocket"
    const streamResponse = await streamNativeResponses(execution, response, {
      source: "copilot",
      publicModel,
      recordUsage,
      logger,
      peek: shouldPeekEarlyWebSocketError,
      localError: Boolean(imageLimitMessage),
    })
    if (!streamResponse.ok) return streamResponse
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
  await settleResponsesUsage(recordUsage, result, true)
  return withUpstreamResponseHeaders(
    execution.json(result),
    "github-copilot",
    payload.model,
  )
}

const isStreamingRequested = (payload: ResponsesPayload): boolean =>
  Boolean(payload.stream)

// Leave room for clients such as Codex to compact the same image history.
const getInputImageLimitMessage = (
  payload: ResponsesPayload,
): string | undefined => {
  const imageCount = countInputImages(payload)
  const limit = responsesHandlerDependencies.getResponsesImageSoftLimit()
  if (imageCount < limit || hasTerminalCompactionTrigger(payload)) {
    return undefined
  }

  return `The Responses request has ${imageCount} images, reaching the local image threshold (responsesImageSoftLimit: ${limit}). Compact the conversation or start a new one.`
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
