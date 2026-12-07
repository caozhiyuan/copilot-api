import {
  getUpstreamTransportConfig,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import {
  buildProviderUpstreamHeaders,
  resolveProviderEndpointUrl,
} from "~/services/providers/provider-proxy"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"
import { executeWithProviderKeyFailover } from "~/services/upstream-failover"

export class XaiVideosRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "XaiVideosRequestError"
  }
}

export type XaiVideoRequest =
  | {
      operation: "generations"
      payload: Record<string, unknown> & { model: string }
    }
  | { operation: "result"; requestId: string; signal?: AbortSignal }

function encodeRequestId(requestId: string): string {
  if (
    !requestId.trim()
    || requestId === "."
    || requestId === ".."
    || /[/\\]/u.test(requestId)
  ) {
    throw new XaiVideosRequestError("request_id must be a single path segment")
  }
  return encodeURIComponent(requestId)
}

/** Submits or queries a native xAI video job without polling or retrying. */
export async function forwardXaiVideos(
  providerConfig: ResolvedProviderConfig,
  request: Request,
  videoRequest: XaiVideoRequest,
): Promise<Response> {
  const endpoint =
    videoRequest.operation === "generations" ?
      "videos/generations"
    : `videos/${encodeRequestId(videoRequest.requestId)}`
  const upstreamUrl = new URL(
    resolveProviderEndpointUrl(providerConfig, endpoint),
  )
  upstreamUrl.search = new URL(request.url).search

  const transport = getUpstreamTransportConfig()
  const execute = (config: ResolvedProviderConfig) =>
    fetchUpstreamWithLifecycle(
      upstreamUrl,
      {
        method: videoRequest.operation === "generations" ? "POST" : "GET",
        headers: buildProviderUpstreamHeaders(config, request.headers),
        body:
          videoRequest.operation === "generations" ?
            JSON.stringify(videoRequest.payload)
          : undefined,
        ...(videoRequest.operation === "result" && videoRequest.signal ?
          { signal: videoRequest.signal }
        : {}),
      },
      {
        clientSignal: request.signal,
        headersTimeoutMs: transport.headersTimeoutMs,
        streamInactivityTimeoutMs: transport.streamInactivityTimeoutMs,
      },
    )
  if (videoRequest.operation === "result") return await execute(providerConfig)
  return await executeWithProviderKeyFailover(providerConfig, execute, {
    maxAttempts: 1,
    clientSignal: request.signal,
    quotaTarget: { model: videoRequest.payload.model },
  })
}
