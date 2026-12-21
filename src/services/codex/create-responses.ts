import { usesSharedOAuth } from "@copilot-api/runtime/auth/shared-oauth"
import { createHash } from "node:crypto"

import type {
  CreateResponsesReturn,
  ResponseErrorEvent,
  ResponseInputContent,
  ResponseInputItem,
  ResponseInputMessage,
  ResponsesPayload,
  ResponsesResult,
  ResponsesStream,
  ResponsesTransport,
  ResponseStreamEvent,
} from "~/lib/types/responses"

import { isAntigravityUserAgent } from "~/lib/cli/antigravity"
import { rememberUpstreamCredential } from "@copilot-api/runtime/providers/upstream-credential"
import {
  getUpstreamTransportConfig,
  isResponsesApiWebSocketEnabled as isConfiguredResponsesApiWebSocketEnabled,
} from "@copilot-api/runtime/config"
import { HTTPError } from "~/lib/http/error"
import { getResponsesContinuationSession } from "~/lib/responses-continuation"
import {
  decodedResponsesEvent,
  readResponsesStreamEvent,
  type ResponsesStreamChunk,
} from "~/lib/http/responses-stream-event"
import { FULL_MODEL_CATALOG_HEADER } from "~/lib/http/internal-headers"
import { getCodexSessionCredentials } from "~/lib/auth/codex-session-auth"
import {
  managedOAuthQuotaCredential,
  observeHttpQuota,
  observeResponsesQuota,
  type UpstreamQuotaCredential,
} from "~/lib/providers/upstream-quota-cooldown"
import { state } from "@copilot-api/runtime/state"
import {
  createWebSocketUrl,
  type PooledWebSocketRequest,
} from "~/services/responses-websocket"
import { CODEX_API_BASE_URL } from "~/services/codex/constants"
import { createContinuableResponsesWebSocketStream } from "~/services/responses-websocket-continuation"
import {
  createResponsesSafeStream,
  decodeResponsesWebSocketChunk,
  encodePoolKeyPart,
  getResponsesStreamTerminalDisposition,
} from "~/services/responses-websocket-helpers"
import { createResponsesHttpEventStream } from "~/services/responses-http"
import { collectResponsesStreamResult } from "~/routes/messages/responses-stream-collection"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"
import {
  requestContext,
  prepareUpstreamAttempt,
} from "~/lib/http/request-context"
import consola from "consola"

export { CODEX_API_BASE_URL }

const CODEX_RESPONSE_METADATA_EVENT = "codex.response.metadata"
const RESPONSE_EVENT_PREFIX = "response."
const CODEX_USER_AGENT_VERSION_PATTERN =
  /\bcodex(?:[-_ ][a-z0-9]+)*\/(\d+\.\d+\.\d+)(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?(?=$|[\s;)])/iu
const CODEX_RESPONSES_LITE_HEADER = "x-openai-internal-codex-responses-lite"
const CODEX_RESPONSES_LITE_METADATA_KEY =
  "ws_request_header_x_openai_internal_codex_responses_lite"
const CODEX_WS_OPEN_ERROR_MESSAGE = "Failed to create codex responses websocket"

type CodexResponsesWebSocketPayload = ResponsesPayload & {
  type: "response.create"
}

type CodexResponsesWebSocketRequest =
  PooledWebSocketRequest<CodexResponsesWebSocketPayload>

export interface CodexAuthContext {
  accessToken: string
  accountId: string
}

interface CodexForwardOptions {
  auth: CodexAuthContext
  quotaCredential?: UpstreamQuotaCredential
  clientSignal?: AbortSignal
  onResponseHeaders?: (headers: Headers) => void
}

interface CodexResponsesHeaderOptions {
  auth?: CodexAuthContext
  payload?: Pick<ResponsesPayload, "model" | "service_tier">
  stream?: boolean | null
}

const STRIPPED_CODEX_REQUEST_HEADERS = new Set([
  FULL_MODEL_CATALOG_HEADER,
  "accept-encoding",
  "authorization",
  "cdn-loop",
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "true-client-ip",
  "upgrade",
  "x-api-key",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-goog-api-key",
])

const STRIPPED_CODEX_WEBSOCKET_HEADERS = new Set([
  "accept",
  "content-type",
  CODEX_RESPONSES_LITE_HEADER,
  "x-codex-turn-state",
])

const shouldForwardCodexRequestHeader = (headerName: string): boolean => {
  const headerNameLower = headerName.toLowerCase()
  return (
    !STRIPPED_CODEX_REQUEST_HEADERS.has(headerNameLower)
    && !headerNameLower.includes("trace")
    && !headerNameLower.startsWith("cf-")
  )
}

const buildForwardedCodexRequestHeaders = (
  requestHeaders: Headers,
): Headers => {
  const headers = new Headers()
  for (const [headerName, headerValue] of requestHeaders) {
    if (shouldForwardCodexRequestHeader(headerName)) {
      headers.set(headerName, headerValue)
    }
  }
  return headers
}

const setDefaultCodexHeader = (
  headers: Headers,
  headerName: string,
  headerValue: string,
): void => {
  if (!headers.has(headerName)) {
    headers.set(headerName, headerValue)
  }
}

const applyOpencodeCodexHeaders = (headers: Headers): void => {
  if (!headers.get("user-agent")?.startsWith("opencode")) {
    return
  }

  headers.set("originator", "opencode")
  const sessionId = requestContext.getStore()?.sessionAffinity
  if (sessionId) {
    headers.set("session-id", sessionId)
  }
}

export const requireCodexAuthContext = (): CodexAuthContext => {
  if (usesSharedOAuth()) {
    throw new Error(
      "Shared Codex requests require an explicit OAuth credential",
    )
  }
  const { codexAccessToken: accessToken, codexAccountId: accountId } = state

  if (!accessToken) {
    throw new Error("Codex access token is not loaded")
  }

  if (!accountId) {
    throw new Error("Codex account id is not loaded")
  }

  return { accessToken, accountId }
}

export async function getCodexRequestAuth(): Promise<CodexAuthContext> {
  return (await getCodexSessionCredentials()) ?? requireCodexAuthContext()
}

export function resolveCodexResponsesUrl(
  baseUrl: string = CODEX_API_BASE_URL,
): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "")
  if (!normalized) {
    return `${CODEX_API_BASE_URL}/codex/responses`
  }

  if (normalized.endsWith("/codex/responses")) {
    return normalized
  }

  if (normalized.endsWith("/codex")) {
    return `${normalized}/responses`
  }

  return `${normalized}/codex/responses`
}

export function buildCodexResponsesHeaders(
  requestHeaders: Headers,
  options: CodexResponsesHeaderOptions = {},
): Headers {
  const headers = buildCodexRequestHeaders(requestHeaders, options.auth)

  setDefaultCodexHeader(
    headers,
    "accept",
    options.stream ? "text/event-stream" : "application/json",
  )
  setDefaultCodexHeader(headers, "content-type", "application/json")
  if (options.payload) {
    const { model, service_tier: serviceTier } = options.payload
    const routingHint = `model=${model}`
    headers.set(
      "x-codex-routing-hint",
      serviceTier ? `${routingHint};tier=${serviceTier}` : routingHint,
    )
  }
  return headers
}

export function buildCodexRequestHeaders(
  requestHeaders: Headers,
  auth: CodexAuthContext = requireCodexAuthContext(),
): Headers {
  const { accessToken, accountId } = auth
  rememberUpstreamCredential("codex", accountId)
  const headers = buildForwardedCodexRequestHeaders(requestHeaders)

  headers.set("authorization", `Bearer ${accessToken}`)
  headers.set("chatgpt-account-id", accountId)
  setDefaultCodexHeader(headers, "originator", "copilot-api")
  setDefaultCodexHeader(headers, "user-agent", "copilot-api")
  if (!headers.has("version")) {
    const version = headers
      .get("user-agent")
      ?.match(CODEX_USER_AGENT_VERSION_PATTERN)?.[1]
    if (version) {
      headers.set("version", version)
    }
  }
  applyOpencodeCodexHeaders(headers)
  return headers
}

export const codexResponsesDependencies = {
  isResponsesApiWebSocketEnabled: () =>
    isConfiguredResponsesApiWebSocketEnabled(),
}

export function resolveCodexResponsesTransport(
  transport?: ResponsesTransport,
): ResponsesTransport {
  return (
    transport
    ?? (codexResponsesDependencies.isResponsesApiWebSocketEnabled() ?
      "websocket"
    : "http")
  )
}

export function buildCodexResponsesWebSocketHeaders(
  requestHeaders: Headers,
  options: CodexResponsesHeaderOptions = {},
): Record<string, string> {
  const headers = buildCodexResponsesHeaders(requestHeaders, options)
  setDefaultCodexHeader(
    headers,
    "openai-beta",
    "responses_websockets=2026-02-06",
  )
  for (const headerName of STRIPPED_CODEX_WEBSOCKET_HEADERS) {
    headers.delete(headerName)
  }
  return Object.fromEntries(headers)
}

export function buildCodexResponsesWebSocketPayload(
  payload: ResponsesPayload,
): CodexResponsesWebSocketPayload {
  const websocketPayload: CodexResponsesWebSocketPayload = {
    type: "response.create",
    ...normalizeCodexResponsesPayload(payload),
  }

  delete websocketPayload.stream

  return websocketPayload
}

export function buildCodexResponsesWebSocketUrl(
  baseUrl: string = CODEX_API_BASE_URL,
): string {
  return createWebSocketUrl(resolveCodexResponsesUrl(baseUrl))
}

export function prepareCodexResponsesWebSocketRequest(
  payload: ResponsesPayload,
  requestHeaders: Headers,
  baseUrl: string = CODEX_API_BASE_URL,
  auth: CodexAuthContext = requireCodexAuthContext(),
): CodexResponsesWebSocketRequest {
  const headers = buildCodexResponsesWebSocketHeaders(requestHeaders, {
    auth,
    payload,
  })
  // websocket need not x-codex-turn-state, https need this.
  return {
    headers,
    payload: buildCodexResponsesWebSocketPayload(payload),
    preparePayload: (websocketPayload) => {
      const clientMetadata: Record<string, string> = {
        ...websocketPayload.client_metadata,
        "x-codex-ws-stream-request-start-ms": Date.now().toString(),
      }
      const responsesLite = requestHeaders.get(CODEX_RESPONSES_LITE_HEADER)
      if (responsesLite) {
        clientMetadata[CODEX_RESPONSES_LITE_METADATA_KEY] = responsesLite
      } else {
        delete clientMetadata[CODEX_RESPONSES_LITE_METADATA_KEY]
      }
      return { ...websocketPayload, client_metadata: clientMetadata }
    },
    poolKey: buildCodexResponsesWebSocketPoolKey(
      payload,
      headers,
      baseUrl,
      auth,
    ),
    url: buildCodexResponsesWebSocketUrl(baseUrl),
  }
}

async function forwardCodexResponsesOverHttp(
  normalizedPayload: ResponsesPayload,
  requestHeaders: Headers,
  baseUrl: string,
  options: CodexForwardOptions,
): Promise<CreateResponsesReturn> {
  const clientRequestedStream = normalizedPayload.stream === true
  const upstreamPayload: ResponsesPayload =
    clientRequestedStream ? normalizedPayload : (
      { ...normalizedPayload, stream: true }
    )
  const headers = buildCodexResponsesHeaders(requestHeaders, {
    auth: options.auth,
    payload: upstreamPayload,
    stream: true,
  })
  if (!clientRequestedStream) {
    headers.set("accept", "text/event-stream")
  }

  const transportConfig = getUpstreamTransportConfig()
  const response = await fetchUpstreamWithLifecycle(
    resolveCodexResponsesUrl(baseUrl),
    {
      method: "POST",
      headers,
      body: JSON.stringify(upstreamPayload),
    },
    {
      clientSignal: options.clientSignal,
      headersTimeoutMs: transportConfig.headersTimeoutMs,
      streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    },
  )

  if (!response.ok) {
    if (options.quotaCredential)
      await observeHttpQuota(options.quotaCredential, response)
    throw new HTTPError("Failed to create codex responses", response)
  }

  const isEventStream =
    response.headers
      .get("content-type")
      ?.toLowerCase()
      .includes("text/event-stream") ?? false

  if (clientRequestedStream || isEventStream) {
    const stream = bufferCodexHttpResponseHeaders(
      createResponsesHttpEventStream(response),
      response.headers,
      options.onResponseHeaders,
    )
    const safeStream = createResponsesSafeStream(
      options.quotaCredential ?
        observeResponsesQuota(stream, options.quotaCredential)
      : stream,
      { signal: options.clientSignal },
    )
    if (clientRequestedStream) {
      return safeStream
    }
    return await collectResponsesStreamResult({
      errorMessagePrefix: "Codex responses stream",
      logger: consola,
      upstreamResponse: safeStream,
    })
  }

  const result = (await response.json()) as ResponsesResult
  options.onResponseHeaders?.(response.headers)
  return result
}

const bufferCodexHttpResponseHeaders = async function* (
  source: AsyncIterable<ResponsesStreamChunk>,
  responseHeaders: Headers,
  onResponseHeaders?: (headers: Headers) => void,
): AsyncGenerator<ResponsesStreamChunk, void, unknown> {
  const bufferedHeaders = [responseHeaders]
  let firstChunk = true

  for await (const chunk of source) {
    if (firstChunk) {
      firstChunk = false
      if (getCodexStreamChunkEventType(chunk) === "error") {
        yield attachHeadersToErrorChunk(chunk, bufferedHeaders)
        return
      }
      flushBufferedHeaders(bufferedHeaders, onResponseHeaders)
    }

    yield chunk
  }
}

export async function forwardCodexResponses(
  payload: ResponsesPayload,
  requestHeaders: Headers,
  baseUrl: string = CODEX_API_BASE_URL,
  options: {
    auth?: CodexAuthContext
    clientSignal?: AbortSignal
    onResponseHeaders?: (headers: Headers) => void
    transport?: ResponsesTransport
  } = {},
): Promise<CreateResponsesReturn> {
  consola.log(`<-- model: ${payload.model}`)
  options.clientSignal?.throwIfAborted()
  prepareUpstreamAttempt(payload.model, "codex")
  const auth = options.auth ?? (await getCodexRequestAuth())
  const forwarding = {
    ...options,
    auth,
    quotaCredential: managedOAuthQuotaCredential("codex", auth.accountId, {
      model: payload.model,
      serviceTier: payload.service_tier ?? undefined,
    }),
  }
  const transport = resolveCodexResponsesTransport(options.transport)

  if (payload.stream && transport === "websocket") {
    const stream = forwardCodexResponsesOverWebSocket(
      payload,
      requestHeaders,
      baseUrl,
      forwarding,
    )
    return forwarding.quotaCredential ?
        observeResponsesQuota(stream, forwarding.quotaCredential)
      : stream
  }

  return await forwardCodexResponsesOverHttp(
    normalizeCodexResponsesPayload(payload),
    requestHeaders,
    baseUrl,
    forwarding,
  )
}

const normalizeCodexResponsesPayload = (
  payload: ResponsesPayload,
): ResponsesPayload => {
  const normalizedPayload: ResponsesPayload = {
    ...payload,
    store: false,
  }

  delete normalizedPayload.temperature
  delete normalizedPayload.top_p
  delete normalizedPayload.max_output_tokens
  delete normalizedPayload.metadata

  if (typeof normalizedPayload.input === "string") {
    normalizedPayload.input = [
      {
        role: "user",
        content: normalizedPayload.input,
      },
    ]
  }

  if (
    (typeof normalizedPayload.instructions === "string"
      && normalizedPayload.instructions.trim().length > 0)
    || !Array.isArray(normalizedPayload.input)
  ) {
    return normalizedPayload
  }

  const instructions: Array<string> = []
  let messageCount = 0
  const remainingInput = normalizedPayload.input.filter((inputItem) => {
    const message = getResponseInputMessage(inputItem)
    if (!message) {
      return true
    }

    messageCount += 1
    if (message.role !== "system" || messageCount > 3) {
      return true
    }

    const systemPrompt = getTextContent(message.content)
    if (systemPrompt === undefined) {
      return true
    }
    if (systemPrompt.trim().length > 0) {
      instructions.push(systemPrompt)
    }

    return false
  })

  if (remainingInput.length === normalizedPayload.input.length) {
    return normalizedPayload
  }

  if (instructions.length > 0) {
    // Codex expects system prompts in instructions instead of input messages.
    normalizedPayload.instructions = instructions.join("\n\n")
  }

  if (remainingInput.length > 0) {
    normalizedPayload.input = remainingInput
  } else {
    delete normalizedPayload.input
  }

  return normalizedPayload
}

const getResponseInputMessage = (
  inputItem: ResponseInputItem,
): ResponseInputMessage | undefined => {
  if (typeof inputItem !== "object" || inputItem === null) {
    return undefined
  }

  const { role, type } = inputItem as {
    role?: unknown
    type?: unknown
  }
  if (typeof role !== "string" || (type !== undefined && type !== "message")) {
    return undefined
  }

  return inputItem as ResponseInputMessage
}

const getTextContent = (
  content: ResponseInputMessage["content"],
): string | undefined => {
  if (typeof content === "string") {
    return content
  }

  if (content === undefined) {
    return ""
  }

  if (!Array.isArray(content)) {
    return undefined
  }

  const textBlocks: Array<string> = []
  for (const contentBlock of content) {
    const text = getTextBlock(contentBlock)
    if (text === undefined) {
      return undefined
    }

    if (text.length > 0) {
      textBlocks.push(text)
    }
  }

  return textBlocks.join("\n\n")
}

const getTextBlock = (
  contentBlock: ResponseInputContent,
): string | undefined => {
  if (typeof contentBlock !== "object" || contentBlock === null) {
    return undefined
  }

  const { text, type } = contentBlock as {
    text?: unknown
    type?: unknown
  }

  if (type !== undefined && type !== "input_text" && type !== "output_text") {
    return undefined
  }

  return typeof text === "string" ? text : undefined
}

const resolveCodexResponsesWebSocketAffinity = (
  headers: Record<string, string>,
): string | undefined => {
  const userAgent = headers["user-agent"] ?? ""
  if (isAntigravityUserAgent(userAgent)) {
    const sessionId = getResponsesContinuationSession()
    if (sessionId) return `antigravity:${sessionId}`
  } else if (/codex/iu.test(userAgent)) {
    const threadId = headers["thread-id"]?.trim()
    if (threadId) return `thread:${threadId}`
  }
  return undefined
}

const buildCodexResponsesWebSocketPoolKey = (
  payload: ResponsesPayload,
  headers: Record<string, string>,
  baseUrl: string,
  auth: CodexAuthContext,
): string => {
  const { accessToken, accountId } = auth
  const authFingerprint = createHash("sha256")
    .update(`${accessToken}:${accountId}`)
    .digest("hex")
    .slice(0, 16)
  const affinityKey =
    resolveCodexResponsesWebSocketAffinity(headers)
    ?? createHash("sha256")
      .update(
        JSON.stringify(
          Object.entries(headers)
            .filter(([headerName]) => shouldIncludeHeader(headerName))
            .sort(([left], [right]) => left.localeCompare(right)),
        ),
      )
      .digest("hex")
      .slice(0, 16)

  return [
    "codex",
    resolveCodexResponsesUrl(baseUrl),
    payload.model,
    authFingerprint,
    affinityKey,
  ]
    .map(encodePoolKeyPart)
    .join("|")
}

const forwardCodexResponsesOverWebSocket = (
  payload: ResponsesPayload,
  requestHeaders: Headers,
  baseUrl: string,
  { auth, clientSignal, onResponseHeaders }: CodexForwardOptions,
): ResponsesStream => {
  const continuationSession = getResponsesContinuationSession()
  const websocketRequest = prepareCodexResponsesWebSocketRequest(
    payload,
    requestHeaders,
    baseUrl,
    auth,
  )
  // The Codex client uses the interrupt frame with Responses Lite.
  if (
    continuationSession
    && requestHeaders.get(CODEX_RESPONSES_LITE_HEADER) === "true"
  ) {
    websocketRequest.interruptSignal = clientSignal
  }

  return createCodexResponsesWebSocketStream(
    websocketRequest,
    clientSignal,
    onResponseHeaders,
    continuationSession,
  )
}

function attachHeadersToErrorChunk(
  chunk: ResponsesStreamChunk,
  bufferedHeaders: Array<Headers>,
): ResponsesStreamChunk {
  if (bufferedHeaders.length === 0) {
    return chunk
  }
  const parsed = readResponsesStreamEvent(chunk)
  if (!parsed || parsed.type !== "error") {
    return chunk
  }
  const mergedHeaders: Record<string, string> = {}
  for (const headers of bufferedHeaders) {
    for (const [name, value] of headers) {
      mergedHeaders[name] = value
    }
  }
  if (parsed.headers) {
    Object.assign(mergedHeaders, parsed.headers)
  }
  const updatedEvent: ResponseErrorEvent = {
    ...parsed,
    headers: mergedHeaders,
  }
  return {
    ...chunk,
    data: JSON.stringify(updatedEvent),
    [decodedResponsesEvent]: updatedEvent,
  }
}

function getCodexStreamChunkEventType(
  chunk: ResponsesStreamChunk,
): string | undefined {
  if (typeof chunk.event === "string" && chunk.event.length > 0) {
    return chunk.event
  }
  try {
    const parsed = readResponsesStreamEvent(chunk) as {
      type?: unknown
    } | null
    return typeof parsed?.type === "string" ? parsed.type : undefined
  } catch {
    return undefined
  }
}

const createCodexResponsesWebSocketStream = (
  request: CodexResponsesWebSocketRequest,
  clientSignal?: AbortSignal,
  onResponseHeaders?: (headers: Headers) => void,
  continuationSession?: string,
): ResponsesStream => {
  const transportConfig = getUpstreamTransportConfig()
  return createResponsesSafeStream(
    createClientPreflightStream(
      filterCodexResponsesWebSocketMetadata(
        createContinuableResponsesWebSocketStream(
          request,
          {
            createChunk: createCodexResponsesWebSocketStreamChunk,
            maxBufferedBytes: transportConfig.websocketMaxBufferedBytes,
            maxBufferedMessages: transportConfig.websocketMaxBufferedMessages,
            getTerminalDisposition: getResponsesStreamTerminalDisposition,
            openErrorMessage: CODEX_WS_OPEN_ERROR_MESSAGE,
            openTimeoutMs: transportConfig.websocketOpenTimeoutMs,
            poolIdleTimeoutMs: transportConfig.websocketPoolIdleTimeoutMs,
            streamInactivityTimeoutMs:
              transportConfig.streamInactivityTimeoutMs,
            streamErrorMessage:
              "Upstream connection lost, Codex responses websocket stream error",
            terminalChunkMissingMessage:
              "Codex responses websocket ended without a terminal response, retry your request.",
          },
          {
            sessionId: continuationSession,
            clientSignal,
          },
        ),
        onResponseHeaders,
      ),
      clientSignal,
    ),
    { signal: clientSignal },
  )
}

function flushBufferedHeaders(
  bufferedHeaders: Array<Headers>,
  onResponseHeaders?: (headers: Headers) => void,
): void {
  for (const headers of bufferedHeaders) {
    onResponseHeaders?.(headers)
  }
  bufferedHeaders.length = 0
}

const filterCodexResponsesWebSocketMetadata = async function* (
  source: AsyncIterable<ResponsesStreamChunk>,
  onResponseHeaders?: (headers: Headers) => void,
): AsyncGenerator<ResponsesStreamChunk, void, unknown> {
  const bufferedHeaders: Array<Headers> = []
  const pendingChunks: Array<ResponsesStreamChunk> = []
  let responseStarted = false

  for await (const chunk of source) {
    const metadataHeaders = getCodexResponseMetadataHeaders(chunk)
    if (metadataHeaders !== undefined) {
      if (!responseStarted) {
        bufferedHeaders.push(metadataHeaders)
      }
      continue
    }

    if (!responseStarted) {
      const eventType = getCodexStreamChunkEventType(chunk)
      if (eventType === "error") {
        pendingChunks.length = 0
        yield attachHeadersToErrorChunk(chunk, bufferedHeaders)
        return
      }
      if (!eventType?.startsWith(RESPONSE_EVENT_PREFIX)) {
        pendingChunks.push(chunk)
        continue
      }

      responseStarted = true
      flushBufferedHeaders(bufferedHeaders, onResponseHeaders)
      for (const pendingChunk of pendingChunks) {
        yield pendingChunk
      }
      pendingChunks.length = 0
    }

    yield chunk
  }

  if (pendingChunks.length > 0) {
    flushBufferedHeaders(bufferedHeaders, onResponseHeaders)
  }
  for (const pendingChunk of pendingChunks) {
    yield pendingChunk
  }
}

const getCodexResponseMetadataHeaders = (
  chunk: ResponsesStreamChunk,
): Headers | undefined => {
  if (chunk.event !== CODEX_RESPONSE_METADATA_EVENT) return undefined

  const parsed = readResponsesStreamEvent(chunk) as { headers?: unknown } | null
  const metadataHeaders = parsed?.headers
  const headers = new Headers()
  if (typeof metadataHeaders !== "object" || metadataHeaders === null) {
    return headers
  }

  for (const [headerName, headerValue] of Object.entries(metadataHeaders)) {
    if (typeof headerValue === "string") {
      try {
        headers.set(headerName, headerValue)
      } catch {
        // Ignore malformed metadata headers without exposing the internal event.
      }
    }
  }
  return headers
}

const createClientPreflightStream = async function* <T>(
  source: AsyncIterable<T>,
  clientSignal?: AbortSignal,
): AsyncGenerator<T, void, unknown> {
  if (clientSignal?.aborted) return
  yield* source
}

export const createCodexResponsesWebSocketStreamChunk = (
  data: string,
): ResponsesStreamChunk =>
  decodeResponsesWebSocketChunk(data, normalizeCodexWebSocketEvent)

const normalizeCodexWebSocketEvent = (event: ResponseStreamEvent): boolean => {
  if (event.type !== "error" || !event.error) return false

  consola.warn("Codex responses websocket stream error:", event.error)
  event.message = event.error.message
  return true
}

function shouldIncludeHeader(headerName: string): boolean {
  const header = headerName.toLowerCase()
  return (
    header !== "b3"
    && header !== "baggage"
    && !header.startsWith("x-b3-")
    && !header.includes("trace")
    && !header.startsWith("x-codex-turn")
  )
}
