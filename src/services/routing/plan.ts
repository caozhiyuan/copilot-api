import type { ProviderType } from "@copilot-api/core/types/config"
import type { ResponsesTransport } from "~/lib/types/responses"
import { isCodexClient, isOpencodeUserAgent } from "~/lib/cli/user-agent"
import {
  providerEndpoints,
  type NativeEndpoint,
  type Protocol,
} from "~/lib/catalog/model-capabilities"

// Only plan the next step. A Messages adapter can select its own upstream
// after request translation (e.g. a compaction or a search-only request).
export type AttemptPlan =
  | { readonly kind: "native"; readonly endpoint: NativeEndpoint }
  | { readonly kind: "via-messages" }
  | { readonly kind: "unsupported" }

function prefersMessages(model: string, headers?: Headers): boolean {
  return (
    (isCodexClient(headers)
      || isOpencodeUserAgent(headers?.get("user-agent") ?? undefined))
    && !model.startsWith("gpt")
    && !model.startsWith("codex")
  )
}

export function planProviderAttempt(
  client: Exclude<Protocol, "messages">,
  type: ProviderType,
  model: string,
  headers?: Headers,
  responsesTransport: ResponsesTransport = "http",
): AttemptPlan {
  const endpoint = providerEndpoints[type]
  if (!endpoint) return { kind: "unsupported" }
  if (client === "chat" && endpoint.protocol !== "chat")
    return { kind: "unsupported" }
  if (
    (client === "gemini" && endpoint.protocol !== "gemini")
    || (client === "responses"
      && (endpoint.protocol !== "responses" || prefersMessages(model, headers)))
  )
    return { kind: "via-messages" }
  return {
    kind: "native",
    endpoint:
      endpoint.protocol === "responses" ?
        { ...endpoint, transport: responsesTransport }
      : endpoint,
  }
}

export function selectResponsesTransport(
  endpoints: readonly NativeEndpoint[],
  allowWebSocket: boolean,
): ResponsesTransport | null {
  if (allowWebSocket && endpoints.some((e) => e.transport === "websocket"))
    return "websocket"
  return (
      endpoints.some(
        (e) => e.protocol === "responses" && e.transport === "http",
      )
    ) ?
      "http"
    : null
}

export function planCopilotResponses(
  endpoints: readonly NativeEndpoint[],
  model: string,
  headers: Headers | undefined,
  allowWebSocket: boolean,
): AttemptPlan {
  if (prefersMessages(model, headers)) return { kind: "via-messages" }
  const transport = selectResponsesTransport(endpoints, allowWebSocket)
  if (transport)
    return { kind: "native", endpoint: { protocol: "responses", transport } }
  // Codex expects native Responses for gpt/codex models even when only
  // chat or Messages is advertised. OpenCode can use those fallbacks.
  if (
    !isCodexClient(headers)
    && endpoints.some((e) => e.protocol === "messages" || e.protocol === "chat")
  )
    return { kind: "via-messages" }
  return { kind: "unsupported" }
}

export function planCopilotMessages(
  endpoints: readonly NativeEndpoint[],
  options: { allowMessages: boolean; allowWebSocket: boolean },
): NativeEndpoint {
  if (
    options.allowMessages
    && endpoints.some((e) => e.protocol === "messages")
  ) {
    return providerEndpoints.anthropic
  }
  const transport = selectResponsesTransport(endpoints, options.allowWebSocket)
  return transport ?
      { protocol: "responses", transport }
    : providerEndpoints["openai-compatible"]
}
