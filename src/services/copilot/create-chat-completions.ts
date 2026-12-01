import consola from "consola"
import { events } from "fetch-event-stream"

import type { CompactType } from "~/lib/http/compact"
import type { SubagentMarker } from "~/lib/http/subagent"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/lib/types/chat-completions"

import {
  copilotBaseUrl,
  copilotHeaders,
  prepareForCompact,
  prepareInteractionHeaders,
} from "~/lib/providers/api-config"
import { getUpstreamTransportConfig } from "~/lib/config"
import { logCopilotRateLimits } from "~/lib/providers/copilot-rate-limit"
import { HTTPError } from "~/lib/http/error"
import { setPluginRequestActualModel } from "~/lib/http/request-context"
import { state } from "~/lib/state"
import {
  ChatCompletionsPayloadTooLargeError,
  COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
  fitCopilotChatCompletionsPayload,
} from "~/services/copilot/chat-completions-budget"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"

export const createChatCompletions = async (
  payload: ChatCompletionsPayload,
  options: {
    clientSignal?: AbortSignal
    subagentMarker?: SubagentMarker | null
    requestId: string
    sessionId?: string
    compactType?: CompactType
    maxPromptImageSize?: number
    preparedBody?: string
  },
) => {
  if (!state.copilotToken) throw new Error("Copilot token not found")

  let requestBody = options.preparedBody
  if (requestBody === undefined) {
    const fitResult = fitCopilotChatCompletionsPayload(payload, {
      compactType: options.compactType,
      maxPromptImageSize: options.maxPromptImageSize,
    })
    if (
      fitResult.sanitizedOversizedImages > 0
      || fitResult.trimmedImages > 0
      || fitResult.strippedReasoningFields > 0
    ) {
      consola.warn(
        `Adjusted Copilot Chat Completions payload to fit 5 MiB limit (sanitized_images=${fitResult.sanitizedOversizedImages}, trimmed_images=${fitResult.trimmedImages}, stripped_reasoning=${fitResult.strippedReasoningFields}, final_bytes=${fitResult.finalBytes})`,
      )
    }
    if (fitResult.exceededLimit) {
      throw new ChatCompletionsPayloadTooLargeError(
        fitResult.finalBytes,
        COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
      )
    }
    requestBody = fitResult.serializedBody
  }

  const enableVision = payload.messages.some(
    (x) =>
      typeof x.content !== "string"
      && x.content?.some((x) => x.type === "image_url"),
  )

  // Agent/user check for x-initiator header
  // Determine if any message is from an agent ("assistant" or "tool")
  // Refactor `isAgentCall` logic to check only the last message in the history rather than any message. This prevents valid user messages from being incorrectly flagged as agent calls due to previous assistant history, ensuring proper credit consumption for multi-turn conversations.
  let isAgentCall = false
  if (payload.messages.length > 0) {
    const lastMessage = payload.messages.at(-1)
    if (lastMessage) {
      isAgentCall = ["assistant", "tool"].includes(lastMessage.role)
    }
  }

  // Build headers and add x-initiator
  const headers: Record<string, string> = {
    ...copilotHeaders(state, options.requestId, enableVision),
    "x-initiator": isAgentCall ? "agent" : "user",
  }

  prepareInteractionHeaders(
    options.sessionId,
    Boolean(options.subagentMarker),
    headers,
  )

  prepareForCompact(headers, options.compactType)

  consola.log(`<-- model: ${payload.model}`)

  const transportConfig = getUpstreamTransportConfig()
  setPluginRequestActualModel(payload.model)
  const response = await fetchUpstreamWithLifecycle(
    `${copilotBaseUrl(state)}/chat/completions`,
    {
      method: "POST",
      headers,
      body: requestBody,
    },
    {
      clientSignal: options.clientSignal,
      headersTimeoutMs: transportConfig.headersTimeoutMs,
      streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    },
  )

  logCopilotRateLimits(response.headers)

  if (!response.ok) {
    consola.error("Failed to create chat completions", response)
    throw new HTTPError("Failed to create chat completions", response)
  }

  if (payload.stream) {
    return events(response)
  }

  return (await response.json()) as ChatCompletionResponse
}
