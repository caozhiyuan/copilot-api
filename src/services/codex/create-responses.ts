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

import {
  listCodexFailoverAccountIds,
  resolveCodexAuthForAccount,
  toCodexRefreshHttpError,
  type CodexAuthContext,
} from "~/lib/auth/token"
import { isAntigravityUserAgent } from "~/lib/cli/antigravity"
import {
  getUpstreamTransportConfig,
  isResponsesApiWebSocketEnabled as isConfiguredResponsesApiWebSocketEnabled,
} from "~/lib/config"
import { HTTPError } from "~/lib/http/error"
import { getResponsesContinuationSession } from "~/lib/responses-continuation"
import {
  decodedResponsesEvent,
  readResponsesStreamEvent,
  type ResponsesStreamChunk,
} from "~/lib/http/responses-stream-event"
import { FULL_MODEL_CATALOG_HEADER } from "~/lib/http/internal-headers"
import {
  classifyUpstreamError,
  classifyUpstreamResponse,
  parseRetryAfterMs,
  resolveActiveSessionId,
  upstreamCooldownTracker,
  type UpstreamFailure,
} from "~/lib/providers/upstream-cooldown"
import { state } from "~/lib/state"
import {
  createWebSocketUrl,
  type PooledWebSocketRequest,
} from "~/services/responses-websocket"
import { CODEX_API_BASE_URL } from "~/services/codex/constants"
import { createContinuableResponsesWebSocketStream } from "~/services/responses-websocket-continuation"
import {
  createResponsesErrorServerSentEventChunk,
  createResponsesSafeStream,
  decodeResponsesWebSocketChunk,
  encodePoolKeyPart,
  getErrorMessage,
  getResponsesStreamTerminalDisposition,
} from "~/services/responses-websocket-helpers"
import { createResponsesHttpEventStream } from "~/services/responses-http"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"
import { DEFAULT_MAX_FAILOVER_ATTEMPTS } from "~/services/upstream-failover"
import {
  requestContext,
  setPluginRequestActualModel,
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
const CODEX_ACCOUNT_POOL_SCOPE = "codex:accounts"
const CODEX_WS_OPEN_ERROR_MESSAGE = "Failed to create codex responses websocket"

type CodexResponsesWebSocketPayload = ResponsesPayload & {
  type: "response.create"
}

type CodexResponsesWebSocketRequest =
  PooledWebSocketRequest<CodexResponsesWebSocketPayload>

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

const requireCodexAuthContext = (auth?: CodexAuthContext): CodexAuthContext => {
  const accessToken = auth?.accessToken ?? state.codexAccessToken
  const accountId = auth?.accountId ?? state.codexAccountId

  if (!accessToken) {
    throw new Error("Codex access token is not loaded")
  }

  if (!accountId) {
    throw new Error("Codex account id is not loaded")
  }

  return { accessToken, accountId }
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
  auth?: CodexAuthContext,
): Headers {
  const { accessToken, accountId } = requireCodexAuthContext(auth)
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
  listCodexFailoverAccountIds,
  resolveCodexAuthForAccount,
  cooldownTracker: upstreamCooldownTracker,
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
  auth?: CodexAuthContext,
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

async function resolveOrderedCodexAccountIds(
  sessionId: string | undefined,
): Promise<Array<string>> {
  let accountIds: Array<string>
  try {
    accountIds = await codexResponsesDependencies.listCodexFailoverAccountIds()
  } catch {
    accountIds = state.codexAccountId ? [state.codexAccountId] : []
  }
  if (accountIds.length <= 1) {
    return accountIds
  }
  return codexResponsesDependencies.cooldownTracker
    .orderCandidates(
      CODEX_ACCOUNT_POOL_SCOPE,
      accountIds.map((accountId) => ({ id: accountId, value: accountId })),
      sessionId,
    )
    .map((candidate) => candidate.value)
}

async function forwardCodexResponsesOverHttp(
  normalizedPayload: ResponsesPayload,
  requestHeaders: Headers,
  baseUrl: string,
  options: {
    auth?: CodexAuthContext
    clientSignal?: AbortSignal
    onResponseHeaders?: (headers: Headers) => void
  },
): Promise<CreateResponsesReturn> {
  const headers = buildCodexResponsesHeaders(requestHeaders, {
    auth: options.auth,
    payload: normalizedPayload,
    stream: normalizedPayload.stream,
  })

  const transportConfig = getUpstreamTransportConfig()
  const response = await fetchUpstreamWithLifecycle(
    resolveCodexResponsesUrl(baseUrl),
    {
      method: "POST",
      headers,
      body: JSON.stringify(normalizedPayload),
    },
    {
      clientSignal: options.clientSignal,
      headersTimeoutMs: transportConfig.headersTimeoutMs,
      streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    },
  )

  if (!response.ok) {
    throw new HTTPError("Failed to create codex responses", response)
  }

  options.onResponseHeaders?.(response.headers)

  if (normalizedPayload.stream) {
    return createResponsesSafeStream(createResponsesHttpEventStream(response))
  }

  return (await response.json()) as ResponsesResult
}

function buildHeadersFromRecord(record: unknown): Headers | undefined {
  if (typeof record !== "object" || record === null) {
    return undefined
  }
  const headers = new Headers()
  for (const [name, value] of Object.entries(record)) {
    if (typeof value === "string") {
      try {
        headers.set(name, value)
      } catch {
        // Ignore invalid header entries.
      }
    }
  }
  return headers
}

function classifyCodexWebSocketErrorChunk(
  chunk: ResponsesStreamChunk,
): { failure: UpstreamFailure; isOpenError: boolean } | null {
  if (getCodexStreamChunkEventType(chunk) !== "error") return null
  const parsed = readResponsesStreamEvent(chunk) as {
    headers?: unknown
    status?: unknown
    status_code?: unknown
    message?: unknown
    error?: {
      code?: unknown
      message?: unknown
      status?: unknown
      status_code?: unknown
      type?: unknown
    }
  } | null
  const message =
    (typeof parsed?.error?.message === "string" ? parsed.error.message : "")
    || (typeof parsed?.message === "string" ? parsed.message : "")
  if (
    message.startsWith(CODEX_WS_OPEN_ERROR_MESSAGE)
    || message.startsWith("Responses websocket did not open within ")
  ) {
    return { failure: { kind: "transient" }, isOpenError: true }
  }

  const status =
    typeof parsed?.status === "number" ? parsed.status
    : typeof parsed?.status_code === "number" ? parsed.status_code
    : typeof parsed?.error?.status === "number" ? parsed.error.status
    : typeof parsed?.error?.status_code === "number" ? parsed.error.status_code
    : undefined
  const code =
    `${typeof parsed?.error?.code === "string" ? parsed.error.code : ""} ${typeof parsed?.error?.type === "string" ? parsed.error.type : ""}`.toLowerCase()
  if (
    status === 429
    || status === 402
    || code.includes("rate_limit")
    || code.includes("usage_limit")
    || code.includes("insufficient_quota")
  ) {
    const errorHeaders = buildHeadersFromRecord(parsed?.headers)
    const retryAfterMs =
      errorHeaders ? parseRetryAfterMs(errorHeaders) : undefined
    return {
      failure: { kind: "rate_limit", status, retryAfterMs },
      isOpenError: false,
    }
  }
  if (
    status === 401
    || status === 403
    || code.includes("invalid_api_key")
    || code.includes("token_expired")
    || code.includes("authentication")
  ) {
    return { failure: { kind: "auth", status }, isOpenError: false }
  }
  if (
    (status !== undefined && status >= 500)
    || code.includes("server_error")
    || code.includes("overloaded")
  ) {
    return { failure: { kind: "transient", status }, isOpenError: false }
  }
  return null
}

async function resolveCodexAttemptAuth(
  accountId: string | undefined,
  multiAccount: boolean,
): Promise<CodexAuthContext> {
  if (!multiAccount || !accountId) {
    return requireCodexAuthContext()
  }
  return await codexResponsesDependencies.resolveCodexAuthForAccount(accountId)
}

export async function forwardCodexResponses(
  payload: ResponsesPayload,
  requestHeaders: Headers,
  baseUrl: string = CODEX_API_BASE_URL,
  options: {
    clientSignal?: AbortSignal
    onResponseHeaders?: (headers: Headers) => void
    transport?: ResponsesTransport
  } = {},
): Promise<CreateResponsesReturn> {
  consola.log(`<-- model: ${payload.model}`)
  options.clientSignal?.throwIfAborted()
  setPluginRequestActualModel(payload.model, "codex")
  const transport = resolveCodexResponsesTransport(options.transport)
  const sessionId = resolveActiveSessionId()
  const orderedAccountIds = await resolveOrderedCodexAccountIds(sessionId)
  const multiAccount = orderedAccountIds.length > 1

  if (payload.stream && transport === "websocket") {
    if (!multiAccount) {
      requireCodexAuthContext()
    }
    if (!multiAccount && options.transport === "websocket") {
      return forwardCodexResponsesOverWebSocket(
        payload,
        requestHeaders,
        baseUrl,
        options.clientSignal,
        options.onResponseHeaders,
      )
    }

    return createResponsesSafeStream(
      createFailoverCodexWebSocketStream({
        allowHttpFallback: options.transport === undefined,
        baseUrl,
        clientSignal: options.clientSignal,
        multiAccount,
        onResponseHeaders: options.onResponseHeaders,
        orderedAccountIds,
        payload,
        requestHeaders,
        sessionId,
      }),
      { signal: options.clientSignal },
    )
  }

  const normalizedPayload = normalizeCodexResponsesPayload(payload)
  if (!multiAccount) {
    return await forwardCodexResponsesOverHttp(
      normalizedPayload,
      requestHeaders,
      baseUrl,
      options,
    )
  }

  const maxAttempts = Math.min(
    orderedAccountIds.length,
    DEFAULT_MAX_FAILOVER_ATTEMPTS,
  )
  for (let index = 0; index < maxAttempts; index++) {
    const accountId = orderedAccountIds[index]
    const hasNextAttempt = index + 1 < maxAttempts
    let auth: CodexAuthContext
    try {
      auth = await resolveCodexAttemptAuth(accountId, true)
    } catch (error) {
      if (options.clientSignal?.aborted) {
        throw error
      }
      const cooldownMs =
        codexResponsesDependencies.cooldownTracker.recordFailure(
          CODEX_ACCOUNT_POOL_SCOPE,
          accountId,
          { kind: "auth" },
        )
      if (!hasNextAttempt) {
        throw toCodexRefreshHttpError(error) ?? error
      }
      consola.warn(
        `Codex account '${accountId}' auth failed, cooling down ${Math.round(cooldownMs / 1000)}s and trying next account`,
      )
      continue
    }

    try {
      const result = await forwardCodexResponsesOverHttp(
        normalizedPayload,
        requestHeaders,
        baseUrl,
        {
          ...options,
          auth,
        },
      )
      codexResponsesDependencies.cooldownTracker.recordSuccess(
        CODEX_ACCOUNT_POOL_SCOPE,
        accountId,
        sessionId,
      )
      return result
    } catch (error) {
      const failure =
        error instanceof HTTPError ?
          classifyUpstreamResponse(error.response)
        : classifyUpstreamError(error, options.clientSignal)
      if (!failure) {
        throw error
      }
      const cooldownMs =
        codexResponsesDependencies.cooldownTracker.recordFailure(
          CODEX_ACCOUNT_POOL_SCOPE,
          accountId,
          failure,
        )
      if (!hasNextAttempt || options.clientSignal?.aborted) {
        throw error
      }
      if (error instanceof HTTPError) {
        void error.response.body?.cancel().catch(() => undefined)
      }
      consola.warn(
        `Codex account '${accountId}' failed (${failure.kind}${failure.status ? ` ${failure.status}` : ""}), cooling down ${Math.round(cooldownMs / 1000)}s and trying next account`,
      )
    }
  }

  throw new Error("Exhausted Codex failover accounts")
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
  auth?: CodexAuthContext,
): string => {
  const accessToken = auth?.accessToken ?? state.codexAccessToken
  const accountId = auth?.accountId ?? state.codexAccountId
  const authFingerprint = createHash("sha256")
    .update(
      `${accessToken ?? "missing-token"}:${accountId ?? "missing-account"}`,
    )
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
  clientSignal?: AbortSignal,
  onResponseHeaders?: (headers: Headers) => void,
  auth?: CodexAuthContext,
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

interface FailoverCodexWebSocketOptions {
  allowHttpFallback: boolean
  baseUrl: string
  clientSignal?: AbortSignal
  multiAccount: boolean
  onResponseHeaders?: (headers: Headers) => void
  orderedAccountIds: Array<string>
  payload: ResponsesPayload
  requestHeaders: Headers
  sessionId?: string
}

function attachHeadersToErrorChunk(
  chunk: ResponsesStreamChunk,
  bufferedHeaders: Array<Headers>,
): ResponsesStreamChunk {
  if (
    bufferedHeaders.length === 0
    || getCodexStreamChunkEventType(chunk) !== "error"
  ) {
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

interface ParsedHttpErrorBody {
  error?: {
    code?: unknown
    message?: unknown
    param?: unknown
    type?: unknown
  }
  message?: unknown
}

async function createCodexHttpFallbackErrorChunk(
  error: unknown,
): Promise<ResponsesStreamChunk> {
  const httpError =
    error instanceof HTTPError ? error
    : error instanceof TypeError && error.cause instanceof HTTPError ?
      error.cause
    : undefined
  if (!httpError) {
    return createResponsesErrorServerSentEventChunk(getErrorMessage(error))
  }

  const bodyText = await httpError.response.text().catch(() => "")
  let parsedBody: ParsedHttpErrorBody | null = null
  if (bodyText) {
    try {
      const raw: unknown = JSON.parse(bodyText)
      if (typeof raw === "object" && raw !== null) {
        parsedBody = raw as ParsedHttpErrorBody
      }
    } catch {
      parsedBody = null
    }
  }
  const nestedError = parsedBody?.error
  const message =
    (typeof nestedError?.message === "string" && nestedError.message)
    || (typeof parsedBody?.message === "string" && parsedBody.message)
    || bodyText
    || httpError.message
  const code = typeof nestedError?.code === "string" ? nestedError.code : null
  const param =
    typeof nestedError?.param === "string" ? nestedError.param : null
  const type = typeof nestedError?.type === "string" ? nestedError.type : null
  const headers = Object.fromEntries(httpError.response.headers)

  const errorEvent: ResponseErrorEvent = {
    code,
    message,
    param,
    sequence_number: 0,
    type: "error",
    status_code: httpError.response.status,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(nestedError ?
      {
        error: {
          code,
          message,
          ...(param !== null ? { param } : {}),
          ...(type !== null ? { type } : {}),
        },
      }
    : {}),
  }
  return {
    event: "error",
    data: JSON.stringify(errorEvent),
    [decodedResponsesEvent]: errorEvent,
  }
}

const createFailoverCodexWebSocketStream = async function* (
  options: FailoverCodexWebSocketOptions,
): AsyncGenerator<ResponsesStreamChunk, void, unknown> {
  const accountSlots: Array<string | undefined> =
    options.multiAccount ?
      options.orderedAccountIds.slice(0, DEFAULT_MAX_FAILOVER_ATTEMPTS)
    : [options.orderedAccountIds[0]]

  for (let index = 0; index < accountSlots.length; index++) {
    const accountId = accountSlots[index]
    const hasNextAttempt = index + 1 < accountSlots.length
    let auth: CodexAuthContext
    try {
      auth = await resolveCodexAttemptAuth(accountId, options.multiAccount)
    } catch (error) {
      if (
        options.clientSignal?.aborted
        || !options.multiAccount
        || !accountId
      ) {
        throw error
      }
      const cooldownMs =
        codexResponsesDependencies.cooldownTracker.recordFailure(
          CODEX_ACCOUNT_POOL_SCOPE,
          accountId,
          { kind: "auth" },
        )
      if (!hasNextAttempt) {
        const refreshHttpError = toCodexRefreshHttpError(error)
        if (refreshHttpError) {
          yield await createCodexHttpFallbackErrorChunk(refreshHttpError)
          return
        }
        throw error
      }
      consola.warn(
        `Codex account '${accountId}' auth failed, cooling down ${Math.round(cooldownMs / 1000)}s and trying next account`,
      )
      continue
    }

    const bufferedHeaders: Array<Headers> = []
    const wsStream = forwardCodexResponsesOverWebSocket(
      options.payload,
      options.requestHeaders,
      options.baseUrl,
      options.clientSignal,
      (headers) => {
        bufferedHeaders.push(headers)
      },
      auth,
    )

    let responseStarted = false
    let retryNextAccount = false
    let lastErrorChunk: ResponsesStreamChunk | undefined
    const pendingPreResponseChunks: Array<ResponsesStreamChunk> = []

    for await (const chunk of wsStream) {
      const eventType = getCodexStreamChunkEventType(chunk)
      if (!responseStarted && eventType === "error") {
        pendingPreResponseChunks.length = 0
        const enrichedChunk = attachHeadersToErrorChunk(chunk, bufferedHeaders)
        const classified = classifyCodexWebSocketErrorChunk(enrichedChunk)
        if (classified && !options.clientSignal?.aborted) {
          if (classified.isOpenError && options.allowHttpFallback) {
            consola.warn(
              `Codex websocket open failed for account '${auth.accountId}', falling back to HTTP transport`,
            )
            try {
              const httpStream = await forwardCodexResponsesOverHttp(
                normalizeCodexResponsesPayload(options.payload),
                options.requestHeaders,
                options.baseUrl,
                {
                  auth,
                  clientSignal: options.clientSignal,
                  onResponseHeaders: options.onResponseHeaders,
                },
              )
              if (options.multiAccount && accountId) {
                codexResponsesDependencies.cooldownTracker.recordSuccess(
                  CODEX_ACCOUNT_POOL_SCOPE,
                  accountId,
                  options.sessionId,
                )
              }
              if (Symbol.asyncIterator in httpStream) {
                yield* httpStream
                return
              }
            } catch (httpError) {
              if (
                options.clientSignal?.aborted
                || (httpError instanceof Error
                  && httpError.name === "AbortError")
              ) {
                if (httpError instanceof HTTPError) {
                  void httpError.response.body?.cancel().catch(() => undefined)
                }
                return
              }
              const httpFailure =
                httpError instanceof HTTPError ?
                  classifyUpstreamResponse(httpError.response)
                : classifyUpstreamError(httpError, options.clientSignal)
              if (options.multiAccount && accountId && httpFailure) {
                codexResponsesDependencies.cooldownTracker.recordFailure(
                  CODEX_ACCOUNT_POOL_SCOPE,
                  accountId,
                  httpFailure,
                )
                if (hasNextAttempt) {
                  if (httpError instanceof HTTPError) {
                    void httpError.response.body
                      ?.cancel()
                      .catch(() => undefined)
                  }
                  retryNextAccount = true
                  break
                }
              }
              lastErrorChunk =
                await createCodexHttpFallbackErrorChunk(httpError)
              break
            }
          }

          if (options.multiAccount && accountId) {
            const cooldownMs =
              codexResponsesDependencies.cooldownTracker.recordFailure(
                CODEX_ACCOUNT_POOL_SCOPE,
                accountId,
                classified.failure,
              )
            if (hasNextAttempt) {
              consola.warn(
                `Codex account '${accountId}' websocket failed (${classified.failure.kind}), cooling down ${Math.round(cooldownMs / 1000)}s and trying next account`,
              )
              retryNextAccount = true
              break
            }
          }
        }

        yield enrichedChunk
        return
      }

      if (!responseStarted) {
        if (!isCodexResponseStartedChunk(chunk)) {
          pendingPreResponseChunks.push(chunk)
          continue
        }

        responseStarted = true
        for (const headers of bufferedHeaders) {
          options.onResponseHeaders?.(headers)
        }
        bufferedHeaders.length = 0
        if (options.multiAccount && accountId) {
          codexResponsesDependencies.cooldownTracker.recordSuccess(
            CODEX_ACCOUNT_POOL_SCOPE,
            accountId,
            options.sessionId,
          )
        }
        for (const pendingChunk of pendingPreResponseChunks) {
          yield pendingChunk
        }
        pendingPreResponseChunks.length = 0
      }
      yield chunk
    }

    if (retryNextAccount) {
      continue
    }
    if (lastErrorChunk) {
      yield lastErrorChunk
      return
    }
    if (!responseStarted && pendingPreResponseChunks.length > 0) {
      for (const headers of bufferedHeaders) {
        options.onResponseHeaders?.(headers)
      }
      bufferedHeaders.length = 0
      for (const pendingChunk of pendingPreResponseChunks) {
        yield pendingChunk
      }
    }
    return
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

function isCodexResponseStartedChunk(chunk: ResponsesStreamChunk): boolean {
  const eventType = getCodexStreamChunkEventType(chunk)
  return (
    typeof eventType === "string" && eventType.startsWith(RESPONSE_EVENT_PREFIX)
  )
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
  )
}

const filterCodexResponsesWebSocketMetadata = async function* (
  source: AsyncIterable<ResponsesStreamChunk>,
  onResponseHeaders?: (headers: Headers) => void,
): AsyncGenerator<ResponsesStreamChunk, void, unknown> {
  const pendingChunks: Array<ResponsesStreamChunk> = []
  let responseStarted = false

  for await (const chunk of source) {
    const metadataHeaders = getCodexResponseMetadataHeaders(chunk)
    if (metadataHeaders !== undefined) {
      if (!responseStarted) {
        onResponseHeaders?.(metadataHeaders)
      }
      continue
    }

    if (!responseStarted) {
      const eventType = getCodexStreamChunkEventType(chunk)
      if (eventType === "error") {
        pendingChunks.length = 0
        yield chunk
        return
      }
      if (!isCodexResponseStartedChunk(chunk)) {
        pendingChunks.push(chunk)
        continue
      }

      responseStarted = true
      for (const pendingChunk of pendingChunks) {
        yield pendingChunk
      }
      pendingChunks.length = 0
    }

    yield chunk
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
