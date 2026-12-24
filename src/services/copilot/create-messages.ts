import consola from "consola"
import { withoutMessagesSafeguards } from "~/lib/http/messages-safeguards"
import { events } from "fetch-event-stream"

import type { CompactType } from "@copilot-api/runtime/http/compact"
import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import type {
  AnthropicMessagesPayload,
  AnthropicResponse,
} from "~/lib/types/anthropic"

import {
  copilotBaseUrl,
  copilotHeaders,
  isOpencodeOauthApp,
  prepareForCompact,
  prepareInteractionHeaders,
  prepareMessageProxyHeaders,
} from "@copilot-api/runtime/providers/api-config"
import { getUpstreamTransportConfig } from "@copilot-api/runtime/config"
import { logCopilotRateLimits } from "@copilot-api/runtime/providers/copilot-rate-limit"
import { HTTPError } from "~/lib/http/error"
import {
  requestContext,
  prepareUpstreamAttempt,
} from "~/lib/http/request-context"
import {
  observeCopilotHttpQuota,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"

export type MessagesStream = ReturnType<typeof events>
export type CreateMessagesReturn = AnthropicResponse | MessagesStream

const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14"
const ADVANCED_TOOL_USE_BETA = "advanced-tool-use-2025-11-20"
const EXTENDED_CACHE_TTL_BETA = "extended-cache-ttl-2025-04-11"
const THINKING_DISPLAY_UPDATES_BETA = "thinking-display-updates-2026-08-18"
const allowedAnthropicBetas = new Set([
  THINKING_DISPLAY_UPDATES_BETA,
  INTERLEAVED_THINKING_BETA,
  "context-management-2025-06-27",
  ADVANCED_TOOL_USE_BETA,
  EXTENDED_CACHE_TTL_BETA,
  "mid-conversation-output-config-2026-07-01",
  "mid-conversation-tool-changes-2026-07-01",
  "inline-tools-2026-09-15",
  "per-turn-control-2026-07-01",
])

const parseAnthropicBetas = (header: string) =>
  header.split(",").map((item) => item.trim())

export const hasThinkingDisplayUpdatesBeta = (header?: string): boolean =>
  Boolean(
    header
    && parseAnthropicBetas(header).includes(THINKING_DISPLAY_UPDATES_BETA),
  )

export const buildAnthropicBetaHeader = (
  anthropicBetaHeader: string | undefined,
  thinking: AnthropicMessagesPayload["thinking"],
  _model: string,
): string | undefined => {
  const isAdaptiveThinking = thinking?.type === "adaptive"

  if (anthropicBetaHeader) {
    const filtered = parseAnthropicBetas(anthropicBetaHeader).filter((item) =>
      allowedAnthropicBetas.has(item),
    )
    return filtered.length > 0 ? filtered.join(",") : undefined
  }

  if (thinking?.budget_tokens && !isAdaptiveThinking) {
    return INTERLEAVED_THINKING_BETA
  }

  return undefined
}

export const createMessages = async (
  payload: AnthropicMessagesPayload,
  anthropicBetaHeader: string | undefined,
  options: {
    anthropicVersionHeader?: string
    clientSignal?: AbortSignal
    subagentMarker?: SubagentMarker | null
    requestId: string
    sessionId?: string
    compactType?: CompactType
  },
): Promise<CreateMessagesReturn> => {
  const runtime = await resolveCopilotRequestRuntime()
  if (!runtime.copilotToken) throw new Error("Copilot token not found")

  const enableVision = payload.messages.some((message) => {
    if (!Array.isArray(message.content)) return false
    return message.content.some(
      (block) =>
        block.type === "image"
        || (block.type === "tool_result"
          && Array.isArray(block.content)
          && block.content.some((inner) => inner.type === "image")),
    )
  })

  let isInitiateRequest = false
  const lastMessage = payload.messages.at(-1)
  if (lastMessage?.role === "user") {
    isInitiateRequest =
      Array.isArray(lastMessage.content) ?
        lastMessage.content.some((block) => block.type !== "tool_result")
      : true
  }

  const headers: Record<string, string> = {
    ...copilotHeaders(runtime, options.requestId, enableVision),
    "x-initiator": isInitiateRequest ? "user" : "agent",
  }

  prepareInteractionHeaders(
    options.sessionId,
    Boolean(options.subagentMarker),
    headers,
  )

  prepareForCompact(headers, options.compactType)

  // align with vscode copilot extension anthropic-beta
  const anthropicBeta = buildAnthropicBetaHeader(
    anthropicBetaHeader,
    payload.thinking,
    payload.model,
  )
  if (anthropicBeta) {
    headers["anthropic-beta"] = anthropicBeta
  }

  if (isOpencodeOauthApp()) {
    headers["anthropic-version"] = "2023-06-01"
  } else if (requestContext.getStore()?.isClaudeCode) {
    headers["anthropic-version"] =
      options.anthropicVersionHeader ?? "2023-06-01"
    prepareMessageProxyHeaders(headers, runtime)
  }

  consola.log(`<-- model: ${payload.model}`)

  const transportConfig = getUpstreamTransportConfig()
  prepareUpstreamAttempt(payload.model, undefined, "messages")
  const response = await fetchUpstreamWithLifecycle(
    `${copilotBaseUrl(runtime)}/v1/messages`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(withoutMessagesSafeguards(payload)),
    },
    {
      clientSignal: options.clientSignal,
      headersTimeoutMs: transportConfig.headersTimeoutMs,
      streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    },
  )

  logCopilotRateLimits(response.headers)

  if (!response.ok) {
    await observeCopilotHttpQuota(response, payload.model)
    consola.error("Failed to create messages", response)
    throw new HTTPError("Failed to create messages", response)
  }

  if (payload.stream) {
    return events(response)
  }

  return (await response.json()) as AnthropicResponse
}
