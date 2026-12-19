import type { ProviderType } from "@copilot-api/core/types/config"
import type { Model } from "@copilot-api/core/types/models"
import type { ResponsesTransport } from "~/lib/types/responses"

export type Protocol = "chat" | "responses" | "messages" | "gemini"

export type NativeEndpoint =
  | { readonly protocol: "responses"; readonly transport: ResponsesTransport }
  | {
      readonly protocol: Exclude<Protocol, "responses">
      readonly transport: "http"
    }

// Resolve the model-level ProviderType before consulting this table. Only the
// built-in Codex service can change a provider's Responses transport to WS.
export const providerEndpoints = {
  anthropic: { protocol: "messages", transport: "http" },
  "openai-compatible": { protocol: "chat", transport: "http" },
  "openai-responses": { protocol: "responses", transport: "http" },
  google: { protocol: "gemini", transport: "http" },
} as const satisfies Record<ProviderType, NativeEndpoint>

const copilotEndpoints = new Map<string, NativeEndpoint>([
  ["/v1/messages", providerEndpoints.anthropic],
  ["/chat/completions", providerEndpoints["openai-compatible"]],
  ["/responses", providerEndpoints["openai-responses"]],
  ["ws:/responses", { protocol: "responses", transport: "websocket" }],
])

// Preserve advertised pairs. In particular, WS support does not imply HTTP.
export function getCopilotEndpoints(
  model?: Pick<Model, "supported_endpoints">,
): readonly NativeEndpoint[] {
  const endpoints: NativeEndpoint[] = []
  for (const path of model?.supported_endpoints ?? []) {
    const endpoint = copilotEndpoints.get(path)
    if (endpoint) endpoints.push(endpoint)
  }
  return endpoints
}
