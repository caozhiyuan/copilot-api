import consola from "consola"
import { events } from "fetch-event-stream"

import {
  COMPACT_REQUEST,
  type CompactType,
} from "@copilot-api/runtime/http/compact"
import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/lib/types/chat-completions"

import {
  copilotBaseUrl,
  copilotHeaders,
  prepareForCompact,
  prepareInteractionHeaders,
} from "@copilot-api/runtime/providers/api-config"
import {
  getConfig,
  getUpstreamTransportConfig,
} from "@copilot-api/runtime/config"
import { logCopilotRateLimits } from "@copilot-api/runtime/providers/copilot-rate-limit"
import { HTTPError } from "~/lib/http/error"
import { prepareUpstreamAttempt } from "~/lib/http/request-context"
import {
  discardRejectedCopilotChatAttachments,
  getEvictableCopilotChatAttachments,
  hasChangedCopilotAttachments,
  prepareCopilotChatAttachments,
} from "~/services/copilot/chat-attachments"
import {
  observeCopilotHttpQuota,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"

const MIB = 1024 * 1024

export class CopilotChatCompletionsContextLengthError extends Error {}

export const createChatCompletions = async (
  payload: ChatCompletionsPayload,
  options: {
    clientSignal?: AbortSignal
    subagentMarker?: SubagentMarker | null
    requestId: string
    sessionId?: string
    compactType?: CompactType
    applyResponsesBodyLimit?: boolean
  },
) => {
  // Attachment uploads can run while another account is being selected.
  const runtime = { ...(await resolveCopilotRequestRuntime()) }
  if (!runtime.copilotToken) throw new Error("Copilot token not found")

  const enableVision = payload.messages.some(
    (x) =>
      typeof x.content !== "string"
      && x.content?.some((x) => x.type === "image_url"),
  )
  const baseUrl = copilotBaseUrl(runtime)
  const transportConfig = getUpstreamTransportConfig()
  const limitMiB =
    options.applyResponsesBodyLimit && options.compactType !== COMPACT_REQUEST ?
      4
    : 5
  const bodyLimitBytes = limitMiB * MIB
  let originalBody: string | undefined
  const getOriginalBody = () => (originalBody ??= JSON.stringify(payload))
  const prepareAttachments = () =>
    prepareCopilotChatAttachments(payload, {
      baseUrl,
      runtime,
      timeoutMs: transportConfig.headersTimeoutMs,
      clientSignal: options.clientSignal,
    })
  const prepared =
    enableVision && getConfig().useCopilotChatImageUploads === true ?
      await prepareAttachments()
    : undefined
  const body = prepared?.body ?? getOriginalBody()
  if (
    options.applyResponsesBodyLimit
    && Buffer.byteLength(body) > bodyLimitBytes
  ) {
    throw new CopilotChatCompletionsContextLengthError(
      `The GitHub Copilot Chat Completions request exceeds ${limitMiB} MiB. Compact the conversation or start a new one with fewer images.`,
    )
  }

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
    ...copilotHeaders(runtime, options.requestId, enableVision),
    "x-initiator": isAgentCall ? "agent" : "user",
  }

  prepareInteractionHeaders(
    options.sessionId,
    Boolean(options.subagentMarker),
    headers,
  )

  prepareForCompact(headers, options.compactType)

  consola.log(`<-- model: ${payload.model}`)

  prepareUpstreamAttempt(payload.model, undefined, "chat_completions")
  const send = (requestBody: string) =>
    fetchUpstreamWithLifecycle(
      `${baseUrl}/chat/completions`,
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
  let response = await send(body)
  const evictableAttachments = getEvictableCopilotChatAttachments(prepared)
  if (
    evictableAttachments
    && (await discardRejectedCopilotChatAttachments(
      response,
      evictableAttachments,
    ))
  ) {
    const retried = await prepareAttachments()
    const retryBody = retried?.body ?? getOriginalBody()
    if (
      hasChangedCopilotAttachments(evictableAttachments, retried)
      && retryBody !== body
      && (!options.applyResponsesBodyLimit
        || Buffer.byteLength(retryBody) <= bodyLimitBytes)
    ) {
      await response.body?.cancel().catch(() => {})
      response = await send(retryBody)
    }
  }

  logCopilotRateLimits(response.headers)

  if (!response.ok) {
    await observeCopilotHttpQuota(response, payload.model)
    consola.error("Failed to create chat completions", response)
    throw new HTTPError("Failed to create chat completions", response)
  }

  if (payload.stream) {
    return events(response)
  }

  return (await response.json()) as ChatCompletionResponse
}
