import type { Context } from "hono"
import { streamSSE, type SSEStreamingApi } from "hono/streaming"

import type {
  AnthropicMessagesPayload,
  AnthropicSafeguard,
} from "~/lib/types/anthropic"

export const DANGEROUS_TOOL_USE = "dangerous_tool_use"
const SAFEGUARDS_BETA = "dangerous-tool-use-2026-09-03"

declare module "hono" {
  interface ContextVariableMap {
    generatedMessagesBody: Response["body"]
    nativeMessagesSafeguards: boolean
    safeguardsProvider?: string
  }
}

// Generated Messages streams use the same type in the event name and JSON data.
export function streamGeneratedMessages(
  c: Context,
  encode: (stream: SSEStreamingApi) => Promise<void>,
): Response {
  const response = streamSSE(c, encode)
  c.set("generatedMessagesBody", response.body)
  return response
}

export function hasSafeguardsBeta(header: string | undefined): boolean {
  return (
    header?.split(",").some((value) => value.trim() === SAFEGUARDS_BETA)
    ?? false
  )
}

export function removeSafeguardsBeta(
  header: string | undefined,
): string | undefined {
  const betas = header?.split(",").map((value) => value.trim())
  if (!betas?.includes(SAFEGUARDS_BETA)) return header
  return (
    betas.filter((value) => value && value !== SAFEGUARDS_BETA).join(",")
    || undefined
  )
}

export function withoutMessagesSafeguards(
  payload: AnthropicMessagesPayload,
): AnthropicMessagesPayload {
  if (!("safeguards" in payload)) return payload
  const { safeguards, ...upstream } = payload
  return upstream
}

export function isDangerousToolUseSafeguard(
  value: unknown,
): value is AnthropicSafeguard {
  return (
    typeof value === "object"
    && value !== null
    && "type" in value
    && value.type === DANGEROUS_TOOL_USE
  )
}

export function supportsNativeMessagesSafeguards(endpoint: string): boolean {
  const url = URL.parse(endpoint)
  return (
    url?.origin === "https://api.anthropic.com"
    && url.pathname === "/v1/messages"
  )
}
