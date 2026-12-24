import consola from "consola"

import {
  getUpstreamTransportConfig,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import type {
  GoogleGenerateContentPayload,
  GoogleGenerateContentRequest,
} from "~/lib/types/google"
import { prepareUpstreamAttempt } from "~/lib/http/request-context"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"
import { executeWithProviderKeyFailover } from "~/services/upstream-failover"

import {
  applyOpencodeSessionHeader,
  buildProviderUpstreamHeaders,
  resolveProviderEndpointUrl,
} from "./provider-proxy"

export async function forwardGoogleGenerateContent(
  provider: ResolvedProviderConfig,
  model: string,
  payload: GoogleGenerateContentPayload | GoogleGenerateContentRequest,
  requestHeaders: Headers,
  options: { stream: boolean; clientSignal: AbortSignal; sessionId?: string },
): Promise<Response> {
  const upstreamModel = model.replace(/^models\//u, "")
  consola.log(`<-- model: ${upstreamModel}`)
  const modelId = encodeURIComponent(upstreamModel)
  const method = options.stream ? "streamGenerateContent" : "generateContent"
  const url = new URL(
    resolveProviderEndpointUrl(provider, `models/${modelId}:${method}`),
  )
  if (options.stream) url.searchParams.set("alt", "sse")
  const transport = getUpstreamTransportConfig()
  prepareUpstreamAttempt(upstreamModel, provider, "generate_content")
  const body = JSON.stringify(payload)
  return await executeWithProviderKeyFailover(
    provider,
    async (attemptProvider) => {
      const headers = buildProviderUpstreamHeaders(
        attemptProvider,
        requestHeaders,
      )
      applyOpencodeSessionHeader(attemptProvider, headers, options.sessionId)
      headers.accept = options.stream ? "text/event-stream" : "application/json"
      return await fetchUpstreamWithLifecycle(
        url,
        {
          method: "POST",
          headers,
          body,
        },
        {
          clientSignal: options.clientSignal,
          headersTimeoutMs: transport.headersTimeoutMs,
          streamInactivityTimeoutMs: transport.streamInactivityTimeoutMs,
        },
      )
    },
    {
      clientSignal: options.clientSignal,
      sessionId: options.sessionId,
      quotaTarget: { model: upstreamModel },
    },
  )
}
