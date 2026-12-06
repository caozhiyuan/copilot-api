import consola from "consola"
import { randomUUID } from "node:crypto"
import {
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
} from "undici"

import {
  getUpstreamTransportConfig,
  normalizeProviderBaseUrl,
  type ResolvedProviderConfig,
} from "~/lib/config"
import { getGrokBuildVersion } from "~/lib/providers/grok-build"
import {
  getProviderUpstreamCredential,
  rememberUpstreamCredential,
} from "~/lib/providers/upstream-credential"
import { XAI_API_BASE_URL } from "~/lib/auth/oauth/xai"
import {
  requestContext,
  setPluginRequestActualModel,
} from "~/lib/http/request-context"
import { createTimeoutDispatcher } from "~/lib/http/timeout-dispatcher"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import type { ChatCompletionsPayload } from "~/lib/types/chat-completions"
import type { ResponsesPayload } from "~/lib/types/responses"
import type { GoogleModelsResponse } from "~/lib/types/google"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"
import { executeWithProviderKeyFailover } from "~/services/upstream-failover"
import { recordNativeAlphaSearchUsage } from "~/lib/token-usage/alpha-search"

const OPENCODE_GO_PROVIDER_NAME = "opencode-go"
const OPENCODE_SESSION_HEADER = "x-opencode-session"

const SHARED_FORWARDABLE_HEADERS = ["accept", "user-agent"] as const

const ANTHROPIC_FORWARDABLE_HEADERS = [
  "anthropic-version",
  "anthropic-beta",
] as const

const STRIPPED_RESPONSE_HEADERS = [
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const

export function supportsNativeDeepSeekAlphaSearch(
  providerConfig: ResolvedProviderConfig,
): boolean {
  return (
    providerConfig.name === "deepseek"
    && /^https:\/\/api\.deepseek\.com(?:\/anthropic)?(?:\/v1)?\/?$/u.test(
      providerConfig.baseUrl,
    )
  )
}

export function resolveProviderEndpointUrl(
  providerConfig: ResolvedProviderConfig,
  endpoint: string,
): string {
  if (
    endpoint === "alpha/search"
    && supportsNativeDeepSeekAlphaSearch(providerConfig)
  ) {
    return new URL(`/${endpoint}`, providerConfig.baseUrl).toString()
  }
  if (providerConfig.name === OPENCODE_GO_PROVIDER_NAME) {
    const base = normalizeProviderBaseUrl(providerConfig.baseUrl)
    const apiBase = /\/v\d+(?:alpha|beta)?$/u.test(base) ? base : `${base}/v1`
    return `${apiBase}/${endpoint}`
  }
  if (providerConfig.type === "google") {
    const base = providerConfig.baseUrl.replace(/\/+$/u, "")
    const apiBase =
      /\/v\d+(?:alpha|beta)?$/u.test(base) ? base : `${base}/v1beta`
    return `${apiBase}/${endpoint}`
  }
  if (providerConfig.modelsDevProviderId) {
    const base = providerConfig.baseUrl.replace(
      /\/(?:chat\/completions|responses)$/u,
      "",
    )
    return `${base}/${endpoint}`
  }
  const base = normalizeProviderBaseUrl(providerConfig.baseUrl)
  const apiBase = base.endsWith("/v1") ? base : `${base}/v1`
  return `${apiBase}/${endpoint}`
}

export function buildProviderUpstreamHeaders(
  providerConfig: ResolvedProviderConfig,
  requestHeaders: Headers,
): Record<string, string> {
  rememberUpstreamCredential(
    providerConfig.name,
    getProviderUpstreamCredential(providerConfig),
  )
  const authHeaders: Record<string, string> = {}
  if (
    providerConfig.authType === "x-api-key"
    || providerConfig.authType === "x-goog-api-key"
  ) {
    authHeaders[providerConfig.authType] = providerConfig.apiKey
  } else {
    authHeaders.authorization = `Bearer ${providerConfig.apiKey}`
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    ...authHeaders,
  }

  for (const headerName of SHARED_FORWARDABLE_HEADERS) {
    const headerValue = requestHeaders.get(headerName)
    if (headerValue) {
      headers[headerName] = headerValue
    }
  }

  if (providerConfig.type !== "anthropic") {
    return headers
  }

  if (providerConfig.modelsDevProviderId) {
    headers["anthropic-version"] = "2023-06-01"
  }

  for (const headerName of ANTHROPIC_FORWARDABLE_HEADERS) {
    const headerValue = requestHeaders.get(headerName)
    if (headerValue) {
      headers[headerName] = headerValue
    }
  }

  return headers
}

export const resolveOpencodeMessagesSession = (): string | undefined => {
  const store = requestContext.getStore()
  // Keep sibling subagents on the root session so opencode-go routes them to the
  // same prompt cache group, matching the chat completions/responses flows.
  const rootSessionId = store?.rootSessionId?.trim()
  if (rootSessionId) {
    return rootSessionId
  }

  const sessionAffinity = store?.sessionAffinity?.trim()
  if (sessionAffinity) {
    return sessionAffinity
  }

  return undefined
}

export const applyOpencodeSessionHeader = (
  providerConfig: ResolvedProviderConfig,
  headers: Record<string, string>,
  session: string | undefined,
): void => {
  if (providerConfig.name !== OPENCODE_GO_PROVIDER_NAME || !session) {
    return
  }
  headers[OPENCODE_SESSION_HEADER] = session
}

async function applyXaiGrokBuildHeaders(
  providerConfig: ResolvedProviderConfig,
  headers: Record<string, string>,
  payload: ResponsesPayload,
): Promise<void> {
  if (
    providerConfig.name !== "xai"
    || providerConfig.authType !== "oauth2"
    || new URL(providerConfig.baseUrl).origin !== XAI_API_BASE_URL
  ) {
    return
  }

  const cacheKey = payload.prompt_cache_key
  const sessionId =
    cacheKey?.trim() ?
      cacheKey
    : requestContext.getStore()?.sessionAffinity?.trim()
  if (!sessionId) {
    throw new Error(
      "xAI OAuth Responses requests require prompt_cache_key or session affinity",
    )
  }
  headers["x-xai-token-auth"] = "xai-grok-cli"
  headers["x-authenticateresponse"] = "authenticate-response"
  headers["x-grok-client-version"] = await getGrokBuildVersion()
  headers["x-grok-client-identifier"] = "grok-shell"
  headers["x-grok-client-mode"] = "headless"
  headers["x-grok-model-override"] = payload.model
  headers["x-grok-conv-id"] = sessionId
  headers["x-grok-session-id"] = sessionId
  headers["x-grok-req-id"] = randomUUID()
}

export function createProviderProxyResponse(
  upstreamResponse: Response,
  body?: ReadableStream<Uint8Array> | null,
): Response {
  return new Response(body ?? upstreamResponse.body, {
    headers: createProviderProxyResponseHeaders(upstreamResponse.headers),
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
  })
}

export function createProviderProxyResponseHeaders(
  upstreamHeaders: Headers,
): Headers {
  const headers = new Headers(upstreamHeaders)

  for (const headerName of STRIPPED_RESPONSE_HEADERS) {
    headers.delete(headerName)
  }

  return headers
}

export async function forwardProviderMessages(
  providerConfig: ResolvedProviderConfig,
  payload: AnthropicMessagesPayload,
  requestHeaders: Headers,
  options: { clientSignal?: AbortSignal } = {},
): Promise<Response> {
  consola.log(`<-- model: ${payload.model}`)
  const session = resolveOpencodeMessagesSession()
  const transportConfig = getUpstreamTransportConfig()
  const url = resolveProviderEndpointUrl(providerConfig, "messages")
  const body = JSON.stringify(payload)
  setPluginRequestActualModel(payload.model, providerConfig)
  return await executeWithProviderKeyFailover(
    providerConfig,
    async (attemptConfig) => {
      const headers = buildProviderUpstreamHeaders(
        attemptConfig,
        requestHeaders,
      )
      applyOpencodeSessionHeader(attemptConfig, headers, session)
      return await fetchUpstreamWithLifecycle(
        url,
        {
          method: "POST",
          headers,
          body,
        },
        {
          clientSignal: options.clientSignal,
          headersTimeoutMs: transportConfig.headersTimeoutMs,
          streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
        },
      )
    },
    {
      clientSignal: options.clientSignal,
      sessionId: session,
      quotaTarget: { model: payload.model },
    },
  )
}

export async function forwardProviderChatCompletions(
  providerConfig: ResolvedProviderConfig,
  payload: ChatCompletionsPayload,
  requestHeaders: Headers,
  options: { clientSignal?: AbortSignal } = {},
): Promise<Response> {
  consola.log(`<-- model: ${payload.model}`)
  const session = payload.prompt_cache_key?.trim() || undefined
  const transportConfig = getUpstreamTransportConfig()
  const url = resolveProviderEndpointUrl(providerConfig, "chat/completions")
  const body = JSON.stringify(payload)
  setPluginRequestActualModel(payload.model, providerConfig)
  return await executeWithProviderKeyFailover(
    providerConfig,
    async (attemptConfig) => {
      const headers = buildProviderUpstreamHeaders(
        attemptConfig,
        requestHeaders,
      )
      applyOpencodeSessionHeader(attemptConfig, headers, session)
      return await fetchUpstreamWithLifecycle(
        url,
        {
          method: "POST",
          headers,
          body,
        },
        {
          clientSignal: options.clientSignal,
          headersTimeoutMs: transportConfig.headersTimeoutMs,
          streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
        },
      )
    },
    {
      clientSignal: options.clientSignal,
      sessionId: session,
      quotaTarget: { model: payload.model },
    },
  )
}

export async function forwardProviderResponses(
  providerConfig: ResolvedProviderConfig,
  payload: ResponsesPayload,
  requestHeaders: Headers,
  options: { clientSignal?: AbortSignal } = {},
): Promise<Response> {
  consola.log(`<-- model: ${payload.model}`)
  const transportConfig = getUpstreamTransportConfig()
  const session = payload.prompt_cache_key?.trim() || undefined
  const url = resolveProviderEndpointUrl(providerConfig, "responses")
  const body = JSON.stringify(payload)
  setPluginRequestActualModel(payload.model, providerConfig)
  return await executeWithProviderKeyFailover(
    providerConfig,
    async (attemptConfig) => {
      const headers = buildProviderUpstreamHeaders(
        attemptConfig,
        requestHeaders,
      )
      applyOpencodeSessionHeader(attemptConfig, headers, session)
      await applyXaiGrokBuildHeaders(attemptConfig, headers, payload)
      return await fetchUpstreamWithLifecycle(
        url,
        {
          method: "POST",
          headers,
          body,
        },
        {
          headersTimeoutMs: transportConfig.headersTimeoutMs,
          clientSignal: options.clientSignal,
          streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
        },
      )
    },
    {
      clientSignal: options.clientSignal,
      sessionId: session,
      quotaTarget: {
        model: payload.model,
        serviceTier: payload.service_tier ?? undefined,
      },
    },
  )
}

const PROVIDER_MODELS_TIMEOUT_MS = 15_000

export async function forwardProviderModels(
  providerConfig: ResolvedProviderConfig,
  requestHeaders: Headers,
): Promise<Response> {
  return await executeWithProviderKeyFailover(
    providerConfig,
    async (attemptConfig) => {
      if (attemptConfig.type === "google") {
        return await forwardGoogleModels(attemptConfig, requestHeaders)
      }
      return await fetch(resolveProviderEndpointUrl(attemptConfig, "models"), {
        method: "GET",
        headers: buildProviderUpstreamHeaders(attemptConfig, requestHeaders),
        signal: AbortSignal.timeout(PROVIDER_MODELS_TIMEOUT_MS),
      })
    },
  )
}

async function forwardGoogleModels(
  provider: ResolvedProviderConfig,
  requestHeaders: Headers,
): Promise<Response> {
  const data: Array<Record<string, unknown>> = []
  const pageTokens = new Set<string>()
  let pageToken: string | undefined
  const signal = AbortSignal.timeout(PROVIDER_MODELS_TIMEOUT_MS)
  do {
    const url = new URL(resolveProviderEndpointUrl(provider, "models"))
    url.searchParams.set("pageSize", "1000")
    if (pageToken) url.searchParams.set("pageToken", pageToken)
    const upstream = await fetch(url, {
      headers: buildProviderUpstreamHeaders(provider, requestHeaders),
      signal,
    })
    if (!upstream.ok) return upstream
    const body = (await upstream.json()) as GoogleModelsResponse
    for (const model of body.models ?? []) {
      if (!model.supportedGenerationMethods?.includes("generateContent"))
        continue
      data.push({
        id: model.name.replace(/^models\//u, ""),
        object: "model",
        owned_by: provider.name,
        name: model.displayName,
        display_name: model.displayName,
        description: model.description,
        context_window: model.inputTokenLimit,
        max_output_tokens: model.outputTokenLimit,
      })
    }
    pageToken = body.nextPageToken
    if (pageToken && pageTokens.has(pageToken))
      throw new Error("Google models returned a repeated page token")
    if (pageToken) pageTokens.add(pageToken)
  } while (pageToken)
  return Response.json({ object: "list", data, has_more: false })
}

/** Align with Codex images: long-running generation/edits need a generous cap. */
const PROVIDER_IMAGES_TIMEOUT_MS = 15 * 60 * 1000

const providerImagesDispatcher = createTimeoutDispatcher(
  PROVIDER_IMAGES_TIMEOUT_MS,
)

function resolveProviderRequestUrl(
  providerConfig: ResolvedProviderConfig,
  requestUrl: string,
  path: string,
): string {
  const upstreamUrl = new URL(
    resolveProviderEndpointUrl(providerConfig, path.replace(/^\/v1\//u, "")),
  )
  upstreamUrl.search = new URL(requestUrl, "http://localhost").search
  return upstreamUrl.toString()
}

export async function forwardProviderAlphaSearch(
  providerConfig: ResolvedProviderConfig,
  request: Request,
  options: { clientSignal?: AbortSignal } = {},
): Promise<Response> {
  const body = await request.arrayBuffer()
  const transportConfig = getUpstreamTransportConfig()
  const searchPayload: unknown = JSON.parse(new TextDecoder().decode(body))
  const searchModel =
    (
      typeof searchPayload === "object"
      && searchPayload !== null
      && "model" in searchPayload
      && typeof searchPayload.model === "string"
    ) ?
      searchPayload.model
    : "alpha-search"
  setPluginRequestActualModel(searchModel, providerConfig, "alpha_search")

  const upstreamUrl = resolveProviderRequestUrl(
    providerConfig,
    request.url,
    "/v1/alpha/search",
  )
  const response = await executeWithProviderKeyFailover(
    providerConfig,
    async (attemptConfig) => {
      const headers = buildProviderUpstreamHeaders(
        supportsNativeDeepSeekAlphaSearch(attemptConfig) ?
          {
            ...attemptConfig,
            authType: "authorization",
            type: "openai-responses",
          }
        : attemptConfig,
        request.headers,
      )
      return await fetchUpstreamWithLifecycle(
        upstreamUrl,
        {
          method: "POST",
          headers,
          body,
        },
        {
          clientSignal: options.clientSignal,
          headersTimeoutMs: transportConfig.headersTimeoutMs,
          streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
        },
      )
    },
    { clientSignal: options.clientSignal, quotaTarget: { model: searchModel } },
  )
  await recordNativeAlphaSearchUsage(response, {
    providerName: providerConfig.name,
    requestBody: body,
    requestHeaders: request.headers,
    officialDeepSeek: supportsNativeDeepSeekAlphaSearch(providerConfig),
    pricingCurrency: providerConfig.pricingCurrency,
  })
  return response
}

export async function forwardProviderImages(
  providerConfig: ResolvedProviderConfig,
  request: Request,
  operation: "generations" | "edits",
): Promise<Response> {
  const upstreamUrl = resolveProviderRequestUrl(
    providerConfig,
    request.url,
    `/v1/images/${operation}`,
  )
  let attempted = false
  const response = await executeWithProviderKeyFailover(
    providerConfig,
    async (selectedProvider) => {
      attempted = true
      const headers = buildProviderUpstreamHeaders(
        selectedProvider,
        request.headers,
      )
      const contentType = request.headers.get("content-type")
      if (contentType) {
        headers["content-type"] = contentType
      } else if (operation === "edits") {
        delete headers["content-type"]
      }

      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers,
        body: request.body,
        duplex: "half",
        signal: AbortSignal.any([
          request.signal,
          AbortSignal.timeout(PROVIDER_IMAGES_TIMEOUT_MS),
        ]),
      }

      if (typeof Bun !== "undefined") {
        return await fetch(upstreamUrl, init)
      }

      // Node's global fetch keeps Undici's shorter default headers/body timeouts.
      // Use an explicit dispatcher so the documented 15-minute cap applies there.
      return (await undiciFetch(upstreamUrl, {
        ...init,
        dispatcher: providerImagesDispatcher,
      } as unknown as UndiciRequestInit)) as unknown as Response
    },
    { maxAttempts: 1, clientSignal: request.signal },
  )
  if (!attempted) await request.body?.cancel().catch(() => {})
  return response
}
