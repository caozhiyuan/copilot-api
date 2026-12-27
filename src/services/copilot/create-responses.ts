import consola from "consola"
import { createHash } from "node:crypto"

import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import {
  decodedResponsesEvent,
  readResponsesStreamEvent,
  type ResponsesStreamChunk,
} from "~/lib/http/responses-stream-event"
import type {
  CreateResponsesReturn,
  ResponseInputItem,
  ResponsesPayload,
  ResponsesResult,
  ResponsesStream,
  ResponsesTransport,
  ResponseStreamEvent,
} from "~/lib/types/responses"
import type { PooledWebSocketRequest } from "~/services/responses-websocket"

import {
  copilotBaseUrl,
  copilotHeaders,
  copilotWebSocketHeaders,
  prepareForCompact,
  prepareInteractionHeaders,
} from "@copilot-api/runtime/providers/api-config"
import {
  COMPACT_REQUEST,
  type CompactType,
} from "@copilot-api/runtime/http/compact"
import {
  getConfig,
  getUpstreamTransportConfig,
  isOutputEncryptedContentDisabled,
} from "@copilot-api/runtime/config"
import {
  logCopilotQuotaSnapshots,
  logCopilotRateLimits,
} from "@copilot-api/runtime/providers/copilot-rate-limit"
import { HTTPError } from "~/lib/http/error"
import { getResponsesContinuationSession } from "~/lib/responses-continuation"
import { prepareUpstreamAttempt } from "~/lib/http/request-context"
import { hasTerminalCompactionTrigger } from "~/lib/utils"
import { state } from "@copilot-api/runtime/state"
import {
  discardCopilotAttachments,
  discardRejectedCopilotChatAttachments,
  getSentCopilotResponsesAttachments,
  hasChangedCopilotAttachments,
  isRejectedCopilotAttachmentError,
  prepareCopilotResponsesAttachments,
  type PreparedCopilotAttachments,
  type PreparedResponsesAttachments,
} from "~/services/copilot/chat-attachments"
import {
  getCopilotQuotaCredential,
  observeCopilotHttpQuota,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { observeResponsesQuota } from "~/lib/providers/upstream-quota-cooldown"
import {
  createWebSocketUrl,
  ResponsesWebSocketMessageTooLargeError,
} from "~/services/responses-websocket"
import { createContinuableResponsesWebSocketStream } from "~/services/responses-websocket-continuation"
import {
  createResponsesErrorServerSentEventChunk,
  createResponsesSafeStream,
  decodeResponsesWebSocketChunk,
  encodePoolKeyPart,
  getResponsesStreamTerminalDisposition,
} from "~/services/responses-websocket-helpers"
import { createResponsesHttpEventStream } from "~/services/responses-http"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"

// Copilot can return a generic internal_error for messages above 16 MiB.
export const COPILOT_RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES = 16 * 1024 * 1024
const COPILOT_RESPONSES_HTTP_MAX_REQUEST_BYTES = 32 * 1024 * 1024
const COPILOT_RESPONSES_MIN_OUTPUT_TOKENS = 16
// Some models reject requests above an image count, earlier turns included,
// with invalid_request_body, which Codex retries with the same input.
const COPILOT_IMAGE_LIMIT_ERROR = /^Exceeded maximum number of images \(\d+\)/u

// Copilot rejects replayed item IDs and encrypted_content about a month after
// issuing them, or when another account issued them, and clients resend the
// same history on every retry.
const COPILOT_REJECTED_INPUT_ITEM_ERROR =
  /^input item (?:ID )?does not belong to this connection/u
const COPILOT_REJECTED_INPUT_ITEM_HINT =
  "Copilot no longer accepts earlier items in this conversation, for example after about 30 days or an account switch. Run /compact, then retry."
// These items exist only as Copilot ciphertext.
const COPILOT_CIPHERTEXT_INPUT_ITEM_TYPES = new Set(["reasoning", "compaction"])

// Codex trims history during compaction only for context_length_exceeded.
// Other invalid_request_body errors must not cause history to be discarded.
const isContextOverflow = (code: unknown, message: string) =>
  code === "invalid_request_body"
  && /^Your input exceeds the context window of this model\b/iu.test(message)

const normalizeCopilotErrorCode = (
  code: string | null,
  message: string,
): string | null => {
  if (isContextOverflow(code, message)) return "context_length_exceeded"
  return COPILOT_IMAGE_LIMIT_ERROR.test(message) ? "invalid_prompt" : code
}

interface ResponsesRequestOptions {
  vision: boolean
  initiator: "agent" | "user"
  subagentMarker?: SubagentMarker | null
  requestId: string
  sessionId?: string
  compactType?: CompactType
  transport?: ResponsesTransport
  clientSignal?: AbortSignal
  allowCompactionHttpFallback?: boolean
}

export const createResponses = async (
  payload: ResponsesPayload,
  {
    vision,
    initiator,
    subagentMarker,
    requestId,
    sessionId,
    compactType,
    transport = "http",
    clientSignal,
    allowCompactionHttpFallback,
  }: ResponsesRequestOptions,
): Promise<CreateResponsesReturn> => {
  // Attachment uploads can run while another account is being selected.
  const runtime = { ...(await resolveCopilotRequestRuntime()) }
  if (!runtime.copilotToken) throw new Error("Copilot token not found")

  // Capture baseUrl alongside the auth headers so fallback never pairs an old
  // token with a refreshed host.
  const baseUrl = copilotBaseUrl(runtime)
  const headers: Record<string, string> = {
    ...copilotHeaders(runtime, requestId, vision),
    "x-initiator": initiator,
  }

  prepareInteractionHeaders(sessionId, Boolean(subagentMarker), headers)

  prepareForCompact(headers, compactType)

  // service_tier is not supported by github copilot
  payload.service_tier = undefined
  let upstreamPayload = omitUnsupportedCopilotInclude(payload)
  const maxOutputTokens = upstreamPayload.max_output_tokens
  if (
    typeof maxOutputTokens === "number"
    && Number.isInteger(maxOutputTokens)
    && maxOutputTokens > 0
    && maxOutputTokens < COPILOT_RESPONSES_MIN_OUTPUT_TOKENS
  ) {
    upstreamPayload = {
      ...upstreamPayload,
      max_output_tokens: COPILOT_RESPONSES_MIN_OUTPUT_TOKENS,
    }
  }

  const transportConfig = getUpstreamTransportConfig()
  const prepareAttachments = () =>
    prepareCopilotResponsesAttachments(upstreamPayload, {
      baseUrl,
      runtime,
      timeoutMs: transportConfig.headersTimeoutMs,
      clientSignal,
    })
  const preparedAttachments =
    vision && getConfig().useCopilotResponsesImageUploads === true ?
      await prepareAttachments()
    : undefined
  const outgoingPayload = preparedAttachments?.payload ?? upstreamPayload

  consola.log(`<-- model: ${payload.model}`)

  const effectiveTransport =
    compactType === COMPACT_REQUEST ? "http" : transport
  // Only an explicit compaction can replace the discarded state with a new summary.
  const isCompaction =
    compactType === COMPACT_REQUEST
    || hasTerminalCompactionTrigger(upstreamPayload)

  prepareUpstreamAttempt(
    payload.model,
    undefined,
    "responses",
    payload.stream ? effectiveTransport : "http",
  )
  if (payload.stream === true && effectiveTransport === "websocket") {
    clientSignal?.throwIfAborted()
    // A client-supplied parent may refer to history only the socket can see.
    const canFallBack =
      allowCompactionHttpFallback
      && upstreamPayload.previous_response_id == null
    const continuationSession = getResponsesContinuationSession()
    let sentPayload: ResponsesPayload | undefined
    const onSentPayload =
      preparedAttachments ?
        (sent: ResponsesPayload | undefined) => {
          sentPayload = sent
        }
      : undefined
    const createStream = (streamPayload: ResponsesPayload) =>
      createPooledResponsesWebSocketStream(
        {
          ...prepareResponsesWebSocketRequest(streamPayload, headers, {
            baseUrl,
            copilotToken: runtime.copilotToken,
            requestId,
            subagentMarker,
          }),
          onSentPayload,
        },
        clientSignal,
        continuationSession,
        canFallBack ?
          () =>
            streamOversizedCompactionOverHttp(
              baseUrl,
              streamPayload,
              headers,
              clientSignal,
              onSentPayload,
            )
        : undefined,
      )
    const createAttemptStream = (streamPayload: ResponsesPayload) => {
      const source = createStream(streamPayload)
      return isCompaction ?
          retryRejectedInputItemState(
            source,
            () => {
              const retryPayload = omitCopilotInputItemState(streamPayload)
              return retryPayload && createStream(retryPayload)
            },
            clientSignal,
          )
        : hintRejectedInputItemState(source)
    }
    const source = createAttemptStream(outgoingPayload)
    const stream =
      preparedAttachments ?
        retryRejectedAttachmentStream(
          source,
          () =>
            getSentCopilotResponsesAttachments(
              preparedAttachments,
              sentPayload,
            ),
          async (rejected) => {
            if (!(await discardCopilotAttachments(rejected))) return undefined
            const retried = await prepareAttachments()
            if (!hasChangedCopilotAttachments(rejected, retried)) {
              return undefined
            }
            return createAttemptStream(retried?.payload ?? upstreamPayload)
          },
          clientSignal,
        )
      : source
    const credential = await getCopilotQuotaCredential(payload.model)
    return credential ? observeResponsesQuota(stream, credential) : stream
  }

  return await createHttpResponses(
    baseUrl,
    outgoingPayload,
    headers,
    clientSignal,
    {
      canRetryRejectedInputItems: isCompaction,
      hintRejectedInputItems: !isCompaction,
      attachmentRetry:
        preparedAttachments ?
          {
            originalPayload: upstreamPayload,
            prepared: preparedAttachments,
            reprepare: prepareAttachments,
          }
        : undefined,
    },
  )
}

// Keeps the visible history, so the rest of the conversation still applies.
const omitCopilotInputItemState = (
  payload: ResponsesPayload,
): ResponsesPayload | undefined => {
  if (!Array.isArray(payload.input)) return undefined

  let changed = false
  const input: Array<ResponseInputItem> = []
  for (const item of payload.input) {
    if (
      typeof item.type === "string"
      && COPILOT_CIPHERTEXT_INPUT_ITEM_TYPES.has(item.type)
    ) {
      changed = true
      continue
    }
    if (
      !Object.hasOwn(item, "id")
      && !Object.hasOwn(item, "encrypted_content")
    ) {
      input.push(item)
      continue
    }

    const stripped: Record<string, unknown> = { ...item }
    delete stripped.id
    delete stripped.encrypted_content
    input.push(stripped)
    changed = true
  }

  return changed ? { ...payload, input } : undefined
}

const isRejectedInputItemMessage = (message: unknown): message is string =>
  typeof message === "string" && COPILOT_REJECTED_INPUT_ITEM_ERROR.test(message)

const withRejectedInputItemHint = (message: string): string =>
  `${message.replace(/[.\s]+$/u, "")}. ${COPILOT_REJECTED_INPUT_ITEM_HINT}`

const isRejectedInputItemChunk = (chunk: ResponsesStreamChunk): boolean => {
  if (chunk.event !== "error") return false
  try {
    const event = readResponsesStreamEvent(chunk)
    return (
      event?.type === "error"
      && isRejectedInputItemMessage(event.error?.message ?? event.message)
    )
  } catch {
    return false
  }
}

interface CopilotBadRequestBody {
  [key: string]: unknown
  error: { [key: string]: unknown; message: string; code?: unknown }
}

const readBadRequestBody = async (
  response: Response,
): Promise<CopilotBadRequestBody | undefined> => {
  if (response.status !== 400) return undefined
  try {
    const body = (await response.clone().json()) as {
      error?: { message?: unknown }
    } | null
    return typeof body?.error?.message === "string" ?
        (body as CopilotBadRequestBody)
      : undefined
  } catch {
    return undefined
  }
}

const normalizeBadRequest = async (
  response: Response,
  body: CopilotBadRequestBody | undefined,
  hintRejectedItems: boolean,
): Promise<Response> => {
  if (!body) return response
  const { code, message } = body.error
  if (isContextOverflow(code, message)) {
    body.error.code = "context_length_exceeded"
  } else if (hintRejectedItems && isRejectedInputItemMessage(message)) {
    body.error.message = withRejectedInputItemHint(message)
  } else {
    return response
  }

  await response.body?.cancel().catch(() => {})
  const headers = new Headers(response.headers)
  headers.delete("content-encoding")
  headers.delete("content-length")
  return new Response(JSON.stringify(body), {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
}

const addRejectedInputItemHint = (
  chunk: ResponsesStreamChunk,
): ResponsesStreamChunk => {
  const event = readResponsesStreamEvent(chunk)
  if (event?.type !== "error") return chunk
  const message = withRejectedInputItemHint(
    event.error?.message ?? event.message,
  )
  const hinted = {
    ...event,
    message,
    ...(event.error ? { error: { ...event.error, message } } : {}),
  }
  return {
    ...chunk,
    data: JSON.stringify(hinted),
    [decodedResponsesEvent]: hinted,
  }
}

// A normal turn keeps Copilot's rejection and says how to recover from it.
const hintRejectedInputItemState = async function* (
  source: ResponsesStream,
): ResponsesStream {
  for await (const chunk of source) {
    yield isRejectedInputItemChunk(chunk) ?
      addRejectedInputItemHint(chunk)
    : chunk
  }
}

const warnRejectedInputItemStateRetry = () => {
  consola.warn(
    "Copilot rejected replayed input item state; retrying once without item IDs, encrypted content, reasoning, and compaction items",
  )
}

const warnRejectedAttachmentRetry = () => {
  consola.warn(
    "Copilot rejected cached Responses image attachment; retrying once",
  )
}

const isRejectedAttachmentChunk = (chunk: ResponsesStreamChunk): boolean => {
  if (chunk.event !== "error" && chunk.event !== "response.failed") return false
  try {
    const event = readResponsesStreamEvent(chunk)
    if (event?.type === "error") {
      return isRejectedCopilotAttachmentError(
        `${event.error?.code ?? event.code ?? ""} ${event.error?.message ?? event.message ?? ""}`,
      )
    }
    if (event?.type === "response.failed") {
      return isRejectedCopilotAttachmentError(
        `${event.response?.error?.code ?? ""} ${event.response?.error?.message ?? ""}`,
      )
    }
    return false
  } catch {
    return false
  }
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError"

const retryRejectedAttachmentStream = async function* (
  source: ResponsesStream,
  getSentAttachments: () => PreparedCopilotAttachments | undefined,
  createRetry: (
    rejected: PreparedCopilotAttachments,
  ) => Promise<ResponsesStream | undefined>,
  clientSignal?: AbortSignal,
): ResponsesStream {
  let rejectedChunk: ResponsesStreamChunk | undefined
  let rejected: PreparedCopilotAttachments | undefined
  let first = true
  for await (const chunk of source) {
    const sent =
      isRejectedAttachmentChunk(chunk) ? getSentAttachments() : undefined
    if (first) {
      first = false
      if (!clientSignal?.aborted && sent) {
        rejectedChunk = chunk
        rejected = sent
        // Leaving the loop releases the failed socket before discarding and retrying.
        break
      }
    } else if (sent) {
      await discardCopilotAttachments(sent)
    }
    yield chunk
  }
  if (!rejectedChunk || !rejected) return

  let retry: ResponsesStream | undefined
  try {
    retry = clientSignal?.aborted ? undefined : await createRetry(rejected)
  } catch (error) {
    if (clientSignal?.aborted || isAbortError(error)) return
    consola.debug("Could not retry Copilot Responses attachments:", error)
  }
  if (clientSignal?.aborted) return
  if (!retry) {
    yield rejectedChunk
    return
  }

  warnRejectedAttachmentRetry()
  yield* retry
}

// Copilot reports the rejection as the first event, before any output.
const retryRejectedInputItemState = async function* (
  source: ResponsesStream,
  createRetry: () => ResponsesStream | undefined,
  clientSignal?: AbortSignal,
): ResponsesStream {
  let retry: ResponsesStream | undefined
  let first = true
  for await (const chunk of source) {
    if (first) {
      first = false
      if (!clientSignal?.aborted && isRejectedInputItemChunk(chunk)) {
        retry = createRetry()
        // Leaving the loop releases the failed socket before the retry starts.
        if (retry) break
      }
    }
    yield chunk
  }
  if (!retry) return

  warnRejectedInputItemStateRetry()
  yield* retry
}

const omitUnsupportedCopilotInclude = (
  payload: ResponsesPayload,
): ResponsesPayload => {
  if (
    !payload.include?.includes("output.encrypted_content")
    || !isOutputEncryptedContentDisabled(payload.model)
  ) {
    return payload
  }

  const include = payload.include.filter(
    (item) => item !== "output.encrypted_content",
  )
  const upstreamPayload = { ...payload }
  if (include.length === 0) {
    delete upstreamPayload.include
  } else {
    upstreamPayload.include = include
  }
  return upstreamPayload
}

interface HttpAttachmentRetryOptions {
  originalPayload: ResponsesPayload
  prepared: PreparedResponsesAttachments
  reprepare: () => Promise<PreparedResponsesAttachments | undefined>
}

const createHttpResponses = async (
  baseUrl: string,
  payload: ResponsesPayload,
  headers: Record<string, string>,
  clientSignal: AbortSignal | undefined,
  options: {
    canRetryRejectedInputItems: boolean
    hintRejectedInputItems?: boolean
    attachmentRetry?: HttpAttachmentRetryOptions
  },
): Promise<CreateResponsesReturn> => {
  const response = await fetchHttpResponses(
    baseUrl,
    JSON.stringify(payload),
    headers,
    clientSignal,
  )
  if (!response.ok) {
    await observeCopilotHttpQuota(response, payload.model)
    const attachmentRetry = options.attachmentRetry
    const sent =
      attachmentRetry && !clientSignal?.aborted ?
        getSentCopilotResponsesAttachments(attachmentRetry.prepared, payload)
      : undefined
    if (
      attachmentRetry
      && sent
      && (await discardRejectedCopilotChatAttachments(response, sent))
    ) {
      const retried = await attachmentRetry.reprepare()
      if (hasChangedCopilotAttachments(sent, retried)) {
        await response.body?.cancel().catch(() => {})
        warnRejectedAttachmentRetry()
        return await createHttpResponses(
          baseUrl,
          retried?.payload ?? attachmentRetry.originalPayload,
          headers,
          clientSignal,
          {
            canRetryRejectedInputItems: options.canRetryRejectedInputItems,
            hintRejectedInputItems: options.hintRejectedInputItems,
          },
        )
      }
    }
    const badRequest = await readBadRequestBody(response)
    const retryPayload =
      (
        options.canRetryRejectedInputItems
        && !clientSignal?.aborted
        && isRejectedInputItemMessage(badRequest?.error.message)
      ) ?
        omitCopilotInputItemState(payload)
      : undefined
    if (retryPayload) {
      await response.body?.cancel()
      warnRejectedInputItemStateRetry()
      return await createHttpResponses(
        baseUrl,
        retryPayload,
        headers,
        clientSignal,
        { canRetryRejectedInputItems: false },
      )
    }
    consola.error("Failed to create responses", response)
    throw new HTTPError(
      "Failed to create responses",
      await normalizeBadRequest(
        response,
        badRequest,
        options.hintRejectedInputItems === true,
      ),
    )
  }

  if (payload.stream) {
    const source = createCopilotHttpEventStream(response)
    const credential = await getCopilotQuotaCredential(payload.model)
    return createResponsesSafeStream(
      credential ? observeResponsesQuota(source, credential) : source,
    )
  }

  return (await response.json()) as ResponsesResult
}

const fetchHttpResponses = async (
  baseUrl: string,
  body: string,
  headers: Record<string, string>,
  clientSignal?: AbortSignal,
): Promise<Response> => {
  const transportConfig = getUpstreamTransportConfig()
  const response = await fetchUpstreamWithLifecycle(
    `${baseUrl}/responses`,
    {
      method: "POST",
      headers,
      body,
    },
    {
      clientSignal,
      headersTimeoutMs: transportConfig.headersTimeoutMs,
      streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    },
  )

  logCopilotRateLimits(response.headers)
  return response
}

const streamOversizedCompactionOverHttp = async function* (
  baseUrl: string,
  payload: ResponsesPayload,
  headers: Record<string, string>,
  clientSignal?: AbortSignal,
  onSentPayload?: (payload: ResponsesPayload) => void,
): ResponsesStream {
  const body = JSON.stringify(payload)
  if (Buffer.byteLength(body) > COPILOT_RESPONSES_HTTP_MAX_REQUEST_BYTES) {
    yield createResponsesErrorServerSentEventChunk(
      "The Responses compaction request exceeds the 32.0 MiB GitHub Copilot HTTP limit. Reduce the conversation size or start a new one.",
      "context_length_exceeded",
    )
    return
  }

  const response = await fetchHttpResponses(
    baseUrl,
    body,
    headers,
    clientSignal,
  )
  onSentPayload?.(payload)
  if (response.ok) {
    yield* createCopilotHttpEventStream(response)
    return
  }

  await observeCopilotHttpQuota(response, payload.model)
  const text = (await response.text()).trim()
  let error: { code?: unknown; message?: unknown } | undefined
  try {
    error = (JSON.parse(text) as { error?: typeof error } | null)?.error
  } catch {
    // Copilot may return a plain-text error.
  }
  const message =
    (typeof error?.message === "string" && error.message.trim())
    || text
    || `Copilot Responses compaction failed (HTTP ${response.status}).`
  // HTTP 413 always indicates an oversized request; normalize unknown upstream
  // codes (such as request_too_large) so clients do not retry the same body.
  const code =
    response.status === 413 ?
      "context_length_exceeded"
    : normalizeCopilotErrorCode(
        (typeof error?.code === "string" && error.code.trim()) || null,
        message,
      )
  consola.warn(
    `Copilot Responses compaction HTTP fallback failed (status=${response.status}, code=${code ?? "none"})`,
  )
  yield createResponsesErrorServerSentEventChunk(message, code)
}

type ResponsesWebSocketPayload = ResponsesPayload & {
  type: "response.create"
  initiator: "agent" | "user"
}

type ResponsesWebSocketRequest =
  PooledWebSocketRequest<ResponsesWebSocketPayload>

export const prepareResponsesWebSocketRequest = (
  payload: ResponsesPayload,
  preparedHeaders: Record<string, string>,
  options: {
    baseUrl?: string
    copilotToken?: string
    requestId: string
    subagentMarker?: SubagentMarker | null
  },
): ResponsesWebSocketRequest => {
  const initiator = getResponsesWebSocketInitiator(preparedHeaders)

  return {
    headers: copilotWebSocketHeaders(preparedHeaders),
    poolKey: buildResponsesWebSocketPoolKey(payload, options),
    payload: buildResponsesWebSocketPayload(payload, initiator),
    url: buildResponsesWebSocketUrl(options.baseUrl ?? copilotBaseUrl(state)),
  }
}

export const buildResponsesWebSocketPoolKey = (
  payload: ResponsesPayload,
  {
    copilotToken = state.copilotToken,
    requestId,
    subagentMarker,
  }: {
    copilotToken?: string
    requestId: string
    subagentMarker?: SubagentMarker | null
  },
): string => {
  const tokenFingerprint =
    copilotToken ?
      createHash("sha256").update(copilotToken).digest("hex").slice(0, 16)
    : "missing-token"
  const subagentKey =
    subagentMarker ?
      [
        subagentMarker.session_id,
        subagentMarker.agent_id,
        subagentMarker.agent_type,
      ].join(":")
    : "main"

  return [tokenFingerprint, payload.model, requestId, subagentKey]
    .map(encodePoolKeyPart)
    .join("|")
}

export const getResponsesWebSocketInitiator = (
  preparedHeaders: Record<string, string>,
): "agent" | "user" => {
  const initiator = getHeaderValue(preparedHeaders, "x-initiator")
  return initiator?.toLowerCase() === "agent" ? "agent" : "user"
}

const createPooledResponsesWebSocketStream = (
  request: ResponsesWebSocketRequest,
  clientSignal?: AbortSignal,
  continuationSession?: string,
  httpFallback?: () => ResponsesStream,
): ResponsesStream =>
  createResponsesSafeStream(
    streamWithCompactionHttpFallback(
      createContinuableResponsesWebSocketStream(
        request,
        {
          ...getResponsesWebSocketOptions(),
        },
        {
          sessionId: continuationSession,
          clientSignal,
        },
      ),
      clientSignal,
      httpFallback,
    ),
    { signal: clientSignal },
  )

const getResponsesWebSocketOptions = () => {
  const transportConfig = getUpstreamTransportConfig()
  return {
    createChunk: createResponsesWebSocketStreamChunk,
    maxBufferedBytes: transportConfig.websocketMaxBufferedBytes,
    maxBufferedMessages: transportConfig.websocketMaxBufferedMessages,
    maxMessageBytes: COPILOT_RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES,
    getTerminalDisposition: getResponsesStreamTerminalDisposition,
    openErrorMessage: "Failed to create responses websocket",
    openTimeoutMs: transportConfig.websocketOpenTimeoutMs,
    poolIdleTimeoutMs: transportConfig.websocketPoolIdleTimeoutMs,
    streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    streamErrorMessage:
      "Upstream connection lost, Responses websocket stream error",
    terminalChunkMissingMessage:
      "Responses websocket ended without a terminal response, retry your request.",
  }
}

const streamWithCompactionHttpFallback = async function* (
  source: ResponsesStream,
  clientSignal?: AbortSignal,
  httpFallback?: () => ResponsesStream,
): ResponsesStream {
  if (clientSignal?.aborted) return
  try {
    yield* source
  } catch (error) {
    if (
      !httpFallback
      || !(error instanceof ResponsesWebSocketMessageTooLargeError)
    ) {
      throw error
    }
    if (clientSignal?.aborted) return
    consola.debug(
      "Copilot Responses compaction message exceeded WebSocket limit; falling back to HTTP",
    )
    yield* httpFallback()
  }
}

export const buildResponsesWebSocketPayload = (
  payload: ResponsesPayload,
  initiator: "agent" | "user",
): ResponsesWebSocketPayload => {
  const websocketPayload: ResponsesWebSocketPayload = {
    ...payload,
    type: "response.create",
    initiator,
  }

  delete websocketPayload.stream
  delete websocketPayload["background"]
  delete websocketPayload.service_tier

  return websocketPayload
}

export const buildResponsesWebSocketUrl = (baseUrl: string): string => {
  return createWebSocketUrl(`${baseUrl.replace(/\/+$/u, "")}/responses`)
}

const getHeaderValue = (
  headers: Record<string, string>,
  headerName: string,
): string | undefined => {
  const normalizedHeaderName = headerName.toLowerCase()
  const match = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === normalizedHeaderName,
  )

  return match?.[1]
}

export const createResponsesWebSocketStreamChunk = (
  data: string,
): ResponsesStreamChunk =>
  decodeResponsesWebSocketChunk(data, normalizeCopilotWebSocketEvent)

const normalizeCopilotWebSocketEvent = (
  event: ResponseStreamEvent,
): boolean => {
  if (event.type === "response.completed") {
    logCopilotQuotaSnapshots(event.copilot_quota_snapshots)
  }
  if (event.type !== "error" || !event.error) {
    return normalizeContextOverflow(event)
  }

  consola.warn("Copilot responses websocket stream error:", event.error)
  event.error.code = normalizeCopilotErrorCode(
    event.error.code,
    event.error.message,
  )
  event.code = event.error.code
  event.message = event.error.message
  return true
}

const normalizeContextOverflow = (event: ResponseStreamEvent): boolean => {
  const error =
    event.type === "response.failed" ? event.response?.error
    : event.type === "error" ? (event.error ?? event)
    : null
  if (!error || !isContextOverflow(error.code, error.message)) return false
  error.code = "context_length_exceeded"
  if (event.type === "error") event.code = error.code
  return true
}

const createCopilotHttpEventStream = async function* (
  response: Response,
): ResponsesStream {
  for await (const chunk of createResponsesHttpEventStream(response)) {
    // Keep ordinary SSE chunks intact, including data-only events.
    if (chunk.data?.includes("invalid_request_body")) {
      const event = readResponsesStreamEvent(chunk)
      if (event && normalizeContextOverflow(event)) {
        yield { ...chunk, data: JSON.stringify(event) }
        continue
      }
    }
    yield chunk
  }
}
