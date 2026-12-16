import consola from "consola"
import { randomUUID } from "node:crypto"
import { getProxyForUrl } from "proxy-from-env"
import { WebSocket } from "undici"

import type { ResponsesStreamChunk } from "~/lib/http/responses-stream-event"
import { registerProcessCleanup } from "~/lib/process-cleanup"
import type { PooledWebSocketConnection } from "~/lib/types/responses-websocket"
import { createResponsesWebSocketInterruption } from "~/services/responses-websocket-interrupt"

export type { PooledWebSocketConnection }

export const DEFAULT_MAX_POOLED_IDLE_WEBSOCKETS = 64
// Responses WebSocket servers end connections after 60 minutes. A request
// sent on an older socket fails with "connection limit reached", so pooled
// sockets are retired with a margin for responses still in flight.
export const MAX_POOLED_WEBSOCKET_AGE_MS = 55 * 60 * 1000

export interface PooledWebSocketRequest<TPayload> {
  headers: Record<string, string>
  // A downstream disconnect can interrupt an active response on a pooled socket.
  interruptSignal?: AbortSignal
  payload: TPayload
  // Clear on each attempt, then report the actual payload after a successful send.
  onSentPayload?: (payload: TPayload | undefined) => void
  // Refresh request metadata after the socket is ready, immediately before send.
  preparePayload?: (
    payload: TPayload,
    connection?: PooledWebSocketConnection,
  ) => TPayload
  poolKey: string
  // Transport cancellation closes the underlying socket.
  signal?: AbortSignal
  url: string
}

// "continue": not a terminal chunk. "reuse": terminal, the socket may return to
// the pool. "discard": terminal, the socket must be closed instead of pooled.
export type PooledWebSocketTerminalDisposition =
  "continue" | "discard" | "reuse"

export interface PooledWebSocketStreamOptions<TChunk> {
  createChunk: (data: string) => TChunk
  getTerminalDisposition: (chunk: TChunk) => PooledWebSocketTerminalDisposition
  maxBufferedBytes: number
  maxBufferedMessages: number
  maxIdleConnections?: number
  openErrorMessage: string
  openTimeoutMs: number
  poolIdleTimeoutMs: number
  streamErrorMessage: string
  streamInactivityTimeoutMs: number
  terminalChunkMissingMessage: string
  unavailableErrorMessage?: string
  // Largest outbound message, in bytes, that the upstream accepts. A bigger
  // message is rejected before it is sent instead of being closed upstream
  // without a terminal event.
  maxMessageBytes?: number
}

type WebSocketInstance = InstanceType<typeof WebSocket>
type WebSocketErrorEvent = Parameters<
  NonNullable<WebSocketInstance["onerror"]>
>[0]
type WebSocketMessageListener = (event: { data: unknown }) => void

const websocketPool = new Map<string, PooledWebSocketEntry>()
const websocketActiveRequests = new Map<string, number>()
const textDecoder = new TextDecoder()
let poolCleanupRegistered = false

interface PooledWebSocketEntry {
  id: string
  closed: boolean
  createdAt: number
  interruption?: ReturnType<typeof createResponsesWebSocketInterruption>
  idleMessageListener: WebSocketMessageListener | null
  idleTimer: ReturnType<typeof setTimeout> | null
  maxIdleConnections: number
  poolIdleTimeoutMs: number
  requestCount: number
  servedRequestCount: number
  websocket: WebSocketInstance | null
  websocketPromise: Promise<WebSocketInstance>
}

interface PooledWebSocketRequestTarget {
  entry: PooledWebSocketEntry
  pooled: boolean
}

interface BufferedWebSocketMessage {
  data: Promise<string>
  size: number
}

export class ResponsesWebSocketOpenTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Responses websocket did not open within ${timeoutMs}ms`)
    this.name = "ResponsesWebSocketOpenTimeoutError"
  }
}

export class ResponsesWebSocketInactivityTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Responses websocket stream was inactive for ${timeoutMs}ms`)
    this.name = "ResponsesWebSocketInactivityTimeoutError"
  }
}

export class ResponsesWebSocketBufferOverflowError extends Error {
  constructor(maxBufferedBytes: number, maxBufferedMessages: number) {
    super(
      `Responses websocket buffer exceeded ${maxBufferedBytes} bytes or ${maxBufferedMessages} messages; downstream consumption is too slow`,
    )
    this.name = "ResponsesWebSocketBufferOverflowError"
  }
}

export class ResponsesWebSocketMessageTooLargeError extends Error {
  // Clients such as Codex treat this code as a context-window error and stop
  // retrying the identical request.
  readonly code = "context_length_exceeded"

  constructor(messageBytes: number, maxMessageBytes: number) {
    super(
      `The Responses request is ${formatMiB(messageBytes)} MiB, which exceeds the ${formatMiB(maxMessageBytes)} MiB limit of the GitHub Copilot Responses WebSocket. Compact the conversation or start a new one.`,
    )
    this.name = "ResponsesWebSocketMessageTooLargeError"
  }
}

const formatMiB = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1)

class ResponsesWebSocketConnectionLostError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "ResponsesWebSocketConnectionLostError"
  }
}

// Below this size a slow upload is an unlikely reason for a dropped request.
const UNANSWERED_REQUEST_DETAIL_MIN_BYTES = 1024 * 1024

export class WebSocketMessageBuffer {
  private readonly entries: Array<BufferedWebSocketMessage | undefined> = []
  private head = 0
  private readonly maxBufferedBytes: number
  private readonly maxBufferedMessages: number
  private sizeBytes = 0

  constructor(maxBufferedBytes: number, maxBufferedMessages: number) {
    this.maxBufferedBytes = maxBufferedBytes
    this.maxBufferedMessages = maxBufferedMessages
  }

  get bufferedBytes(): number {
    return this.sizeBytes
  }

  get bufferedMessages(): number {
    return this.entries.length - this.head
  }

  enqueue(data: unknown): boolean {
    const size = getWebSocketMessageSize(data)
    if (
      this.sizeBytes + size > this.maxBufferedBytes
      || this.bufferedMessages + 1 > this.maxBufferedMessages
    ) {
      return false
    }

    this.entries.push({
      data: normalizeWebSocketMessageData(data),
      size,
    })
    this.sizeBytes += size
    return true
  }

  dequeue(): Promise<string> | undefined {
    const entry = this.entries[this.head]
    if (!entry) return undefined

    this.entries[this.head] = undefined
    this.head += 1
    this.sizeBytes -= entry.size
    this.compactIfNeeded()
    return entry.data
  }

  clear(): void {
    this.entries.length = 0
    this.head = 0
    this.sizeBytes = 0
  }

  private compactIfNeeded(): void {
    if (this.head < 256 || this.head * 2 < this.entries.length) return
    this.entries.splice(0, this.head)
    this.head = 0
  }
}

export const createWebSocketUrl = (url: string): string => {
  const websocketUrl = new URL(url)

  if (websocketUrl.protocol === "https:") {
    websocketUrl.protocol = "wss:"
  } else if (websocketUrl.protocol === "http:") {
    websocketUrl.protocol = "ws:"
  }

  return websocketUrl.toString()
}

export const createPooledWebSocketStream = <
  TPayload,
  TChunk extends ResponsesStreamChunk,
>(
  request: PooledWebSocketRequest<TPayload>,
  options: PooledWebSocketStreamOptions<TChunk>,
): AsyncIterable<TChunk> => runPooledWebSocketRequest(request, options)

const runPooledWebSocketRequest = async function* <
  TPayload,
  TChunk extends ResponsesStreamChunk,
>(
  request: PooledWebSocketRequest<TPayload>,
  options: PooledWebSocketStreamOptions<TChunk>,
): AsyncIterable<TChunk> {
  const { interruptSignal, poolKey } = request
  request.onSentPayload?.(undefined)
  if (interruptSignal?.aborted) return
  if (interruptSignal && getPooledWebSocketActiveRequestCount(poolKey) === 1) {
    const waiting = websocketPool
      .get(poolKey)
      ?.interruption?.waitForRelease(interruptSignal)
    if (waiting) {
      await waiting
      if (interruptSignal.aborted) return
    }
  }
  throwIfAborted(request.signal)
  const previousEntry = websocketPool.get(poolKey)
  const reusableExisting =
    (
      getPooledWebSocketActiveRequestCount(poolKey) === 0
      && previousEntry
      && isReusablePooledWebSocketEntry(previousEntry)
    ) ?
      previousEntry
    : undefined
  let preflight: { payload: TPayload; message: string } | undefined
  if (!reusableExisting && options.maxMessageBytes !== undefined) {
    // A brand-new connection has no continuation state, so check size before opening it.
    const prepared =
      request.preparePayload?.(request.payload) ?? request.payload
    const message = JSON.stringify(prepared)
    const sizeError = getMessageSizeError(message, options.maxMessageBytes)
    if (sizeError) throw sizeError
    preflight = { payload: prepared, message }
  }
  const { entry, pooled } = getPooledWebSocketRequestTarget(request, options)
  const release = acquirePooledWebSocketEntry(poolKey, entry, pooled)
  let interruption: PooledWebSocketEntry["interruption"]
  let messageStream: WebSocketMessageStream | null = null
  let reusable = false
  let sent: { message: string; at: number } | undefined
  let terminalPendingAck = false

  try {
    const websocket = await getReadyPooledWebSocket(
      poolKey,
      entry,
      pooled,
      options,
    )
    throwIfAborted(request.signal)
    if (interruptSignal?.aborted) {
      reusable = true
      return
    }
    const payload =
      request.preparePayload?.(request.payload, entry) ?? request.payload
    const message =
      preflight && payload === preflight.payload ?
        preflight.message
      : JSON.stringify(payload)
    const sizeError =
      preflight && payload === preflight.payload ?
        undefined
      : getMessageSizeError(message, options.maxMessageBytes)
    if (sizeError) {
      // An unsent request leaves the existing socket and its checkpoint intact.
      reusable = entry === previousEntry
      throw sizeError
    }
    if (pooled && interruptSignal) {
      interruption = createResponsesWebSocketInterruption(
        interruptSignal,
        (message) => websocket.send(message),
      )
    }
    const failureSignal = interruption?.failureSignal
    const streamSignal =
      request.signal && failureSignal ?
        AbortSignal.any([request.signal, failureSignal])
      : (request.signal ?? failureSignal)
    messageStream = createWebSocketMessageStream(
      websocket,
      streamSignal,
      options,
    )
    messageStream.start()
    websocket.send(message)
    request.onSentPayload?.(payload)
    sent = { message, at: Date.now() }
    entry.interruption = interruption
    interruption?.start()

    for await (const data of messageStream.iterable) {
      if (failureSignal?.aborted) return
      const chunk = options.createChunk(data)
      if (interruption?.observe(chunk)) {
        if (failureSignal?.aborted) return
        if (terminalPendingAck && !interruption.awaitingAcknowledgement) {
          reusable = true
          return
        }
        continue
      }
      const disposition = options.getTerminalDisposition(chunk)
      const isTerminal = disposition !== "continue"
      if (isTerminal) {
        messageStream.complete()
        interruption?.complete()
        terminalPendingAck =
          disposition === "reuse"
          && interruption?.awaitingAcknowledgement === true
        reusable = disposition === "reuse" && !terminalPendingAck
        // Drop the socket from the pool before yielding so no later request
        // can pick it up while the consumer is still handling this chunk.
        if (disposition === "discard")
          removePooledWebSocketEntry(poolKey, entry)
      }

      yield chunk

      if (isTerminal && !terminalPendingAck) {
        return
      }
    }

    throw new Error(options.terminalChunkMissingMessage)
  } catch (error) {
    throw describeUnansweredRequest(toError(error), messageStream, sent)
  } finally {
    messageStream?.dispose()
    if (interruption?.failureSignal.aborted) reusable = false
    entry.interruption = undefined
    if (!reusable) removePooledWebSocketEntry(poolKey, entry)
    release(reusable)
    interruption?.dispose()
  }
}

const getMessageSizeError = (
  message: string,
  maxMessageBytes: number | undefined,
): ResponsesWebSocketMessageTooLargeError | undefined => {
  if (maxMessageBytes === undefined) return

  const messageBytes = Buffer.byteLength(message)
  if (messageBytes > maxMessageBytes) {
    return new ResponsesWebSocketMessageTooLargeError(
      messageBytes,
      maxMessageBytes,
    )
  }
}

// The upstream answers a fully received request at once, so a connection lost
// with no reply suggests a large request was still uploading.
const describeUnansweredRequest = (
  error: Error,
  messageStream: WebSocketMessageStream | null,
  sent: { message: string; at: number } | undefined,
): Error => {
  if (
    !(error instanceof ResponsesWebSocketConnectionLostError)
    || !sent
    || !messageStream
    || messageStream.hasReceivedMessage()
  ) {
    return error
  }
  const messageBytes = Buffer.byteLength(sent.message)
  if (messageBytes < UNANSWERED_REQUEST_DETAIL_MIN_BYTES) return error

  const seconds = Math.round((Date.now() - sent.at) / 1000)
  return new ResponsesWebSocketConnectionLostError(
    `${error.message.replace(/[\s:]+$/u, "")} (no response in the ${seconds} s after sending this ${formatMiB(messageBytes)} MiB request; a large request on a slow upload can take longer than the upstream allows, so retry on a faster network or with a smaller conversation)`,
    { cause: error.cause },
  )
}

const getPooledWebSocketRequestTarget = <TPayload, TChunk>(
  request: PooledWebSocketRequest<TPayload>,
  options: PooledWebSocketStreamOptions<TChunk>,
): PooledWebSocketRequestTarget => {
  if (getPooledWebSocketActiveRequestCount(request.poolKey) > 0) {
    return {
      entry: createPooledWebSocketEntry(request, options),
      pooled: false,
    }
  }

  const existing = websocketPool.get(request.poolKey)
  if (existing && isReusablePooledWebSocketEntry(existing)) {
    consola.debug("websocket from pool")
    clearPooledWebSocketIdleState(existing)
    return { entry: existing, pooled: true }
  }
  if (existing) removePooledWebSocketEntry(request.poolKey, existing)

  const entry = createPooledWebSocketEntry(request, options)
  ensurePoolCleanupRegistered()
  websocketPool.set(request.poolKey, entry)
  return { entry, pooled: true }
}

const createPooledWebSocketEntry = <TPayload, TChunk>(
  request: PooledWebSocketRequest<TPayload>,
  options: PooledWebSocketStreamOptions<TChunk>,
): PooledWebSocketEntry => {
  const websocketPromise = openWebSocket({
    headers: request.headers,
    openErrorMessage: options.openErrorMessage,
    openTimeoutMs: options.openTimeoutMs,
    signal: request.signal,
    url: request.url,
  })
  const entry: PooledWebSocketEntry = {
    id: randomUUID(),
    closed: false,
    createdAt: Date.now(),
    idleMessageListener: null,
    idleTimer: null,
    maxIdleConnections: normalizeMaxIdleConnections(options.maxIdleConnections),
    poolIdleTimeoutMs: options.poolIdleTimeoutMs,
    requestCount: 0,
    servedRequestCount: 0,
    websocket: null,
    websocketPromise,
  }

  entry.websocketPromise
    .then((websocket) => {
      entry.websocket = websocket
      websocket.addEventListener("close", () => {
        removePooledWebSocketEntry(request.poolKey, entry)
      })
      websocket.addEventListener("error", () => {
        removePooledWebSocketEntry(request.poolKey, entry)
      })
    })
    .catch((error: unknown) => {
      removePooledWebSocketEntry(request.poolKey, entry)
      if (!request.signal?.aborted) {
        consola.warn("", error)
      }
    })

  return entry
}

const acquirePooledWebSocketEntry = (
  poolKey: string,
  entry: PooledWebSocketEntry,
  pooled: boolean,
): ((reusable: boolean) => void) => {
  clearPooledWebSocketIdleState(entry)
  incrementPooledWebSocketActiveRequestCount(poolKey)
  entry.requestCount += 1
  entry.servedRequestCount += 1

  let released = false
  return (reusable) => {
    if (released) return
    released = true
    entry.requestCount -= 1
    decrementPooledWebSocketActiveRequestCount(poolKey)

    if (!reusable) {
      removePooledWebSocketEntry(poolKey, entry)
      return
    }
    if (entry.closed || entry.requestCount > 0) return

    if (pooled && websocketPool.get(poolKey) === entry) {
      schedulePooledWebSocketIdleClose(poolKey, entry)
      return
    }

    removePooledWebSocketEntry(poolKey, entry)
  }
}

const getReadyPooledWebSocket = async <TChunk>(
  poolKey: string,
  entry: PooledWebSocketEntry,
  pooled: boolean,
  options: PooledWebSocketStreamOptions<TChunk>,
): Promise<WebSocketInstance> => {
  const unavailableErrorMessage =
    options.unavailableErrorMessage
    ?? "Websocket connection became unavailable before the request started"

  if (entry.closed) throw new Error(unavailableErrorMessage)

  const websocket = await entry.websocketPromise
  if (entry.closed || (pooled && websocketPool.get(poolKey) !== entry)) {
    throw new Error(unavailableErrorMessage)
  }
  if (websocket.readyState !== WebSocket.OPEN) {
    removePooledWebSocketEntry(poolKey, entry)
    throw new Error(unavailableErrorMessage)
  }

  return websocket
}

const schedulePooledWebSocketIdleClose = (
  poolKey: string,
  entry: PooledWebSocketEntry,
): void => {
  clearPooledWebSocketIdleState(entry)
  const websocket = entry.websocket
  if (
    entry.maxIdleConnections === 0
    || !websocket
    || websocket.readyState !== WebSocket.OPEN
    || !isReusablePooledWebSocketEntry(entry)
  ) {
    removePooledWebSocketEntry(poolKey, entry)
    return
  }

  // Refresh Map order so the least recently used idle socket is evicted first.
  if (websocketPool.get(poolKey) === entry) {
    websocketPool.delete(poolKey)
    websocketPool.set(poolKey, entry)
  }

  entry.idleMessageListener = () => {
    removePooledWebSocketEntry(poolKey, entry)
  }
  websocket.addEventListener("message", entry.idleMessageListener)

  entry.idleTimer = setTimeout(() => {
    removePooledWebSocketEntry(poolKey, entry)
  }, entry.poolIdleTimeoutMs)
  unrefTimer(entry.idleTimer)

  evictExcessIdleWebSockets(entry.maxIdleConnections)
}

const evictExcessIdleWebSockets = (maxIdleConnections: number): void => {
  let idleCount = 0
  for (const candidate of websocketPool.values()) {
    if (!candidate.closed && candidate.requestCount === 0) {
      idleCount += 1
    }
  }
  if (idleCount <= maxIdleConnections) return

  for (const [candidateKey, candidate] of websocketPool) {
    if (idleCount <= maxIdleConnections) break
    if (candidate.closed || candidate.requestCount > 0) continue
    removePooledWebSocketEntry(candidateKey, candidate)
    idleCount -= 1
  }
}

const ensurePoolCleanupRegistered = (): void => {
  if (poolCleanupRegistered) return
  poolCleanupRegistered = true
  registerProcessCleanup(closeAllPooledWebSockets)
}

export const closeAllPooledWebSockets = (): void => {
  for (const [poolKey, entry] of Array.from(websocketPool.entries())) {
    removePooledWebSocketEntry(poolKey, entry)
  }
}

export const getResponsesWebSocketPoolDiagnostics = (): {
  idleConnections: number
  activeRequests: number
  maxIdleConnections: number
  totalPooledRequests: number
} => {
  let idleConnections = 0
  let totalPooledRequests = 0
  for (const entry of websocketPool.values()) {
    if (entry.closed) continue
    if (entry.requestCount === 0) {
      idleConnections += 1
    }
    totalPooledRequests += entry.servedRequestCount
  }

  let activeRequests = 0
  for (const count of websocketActiveRequests.values()) {
    if (count > 0) activeRequests += count
  }

  return {
    idleConnections,
    activeRequests,
    maxIdleConnections: DEFAULT_MAX_POOLED_IDLE_WEBSOCKETS,
    totalPooledRequests,
  }
}

const isReusablePooledWebSocketEntry = (entry: PooledWebSocketEntry): boolean =>
  !entry.closed && Date.now() - entry.createdAt < MAX_POOLED_WEBSOCKET_AGE_MS

const clearPooledWebSocketIdleState = (entry: PooledWebSocketEntry): void => {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = null
  }
  if (entry.websocket && entry.idleMessageListener) {
    entry.websocket.removeEventListener("message", entry.idleMessageListener)
    entry.idleMessageListener = null
  }
}

const getPooledWebSocketActiveRequestCount = (poolKey: string): number =>
  websocketActiveRequests.get(poolKey) ?? 0

const incrementPooledWebSocketActiveRequestCount = (poolKey: string): void => {
  websocketActiveRequests.set(
    poolKey,
    getPooledWebSocketActiveRequestCount(poolKey) + 1,
  )
}

const decrementPooledWebSocketActiveRequestCount = (poolKey: string): void => {
  const nextCount = getPooledWebSocketActiveRequestCount(poolKey) - 1
  if (nextCount <= 0) {
    websocketActiveRequests.delete(poolKey)
  } else {
    websocketActiveRequests.set(poolKey, nextCount)
  }
}

const normalizeMaxIdleConnections = (value: number | undefined): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAX_POOLED_IDLE_WEBSOCKETS
  }
  return Math.max(0, Math.floor(value))
}

const removePooledWebSocketEntry = (
  poolKey: string,
  entry: PooledWebSocketEntry,
): void => {
  if (websocketPool.get(poolKey) === entry) websocketPool.delete(poolKey)
  if (entry.closed) return

  entry.closed = true
  clearPooledWebSocketIdleState(entry)
  if (entry.websocket) closeWebSocket(entry.websocket)
  else entry.websocketPromise.then(closeWebSocket).catch(() => {})
}

const createWebSocketError = (
  message: string,
  event?: Pick<WebSocketErrorEvent, "error" | "message">,
): Error => {
  const reason = event?.error ?? event?.message
  if (reason === undefined || reason === "") return new Error(message)

  const cause = toError(reason)
  return new Error(`${message}: ${cause.message}`, { cause })
}

const openWebSocket = async ({
  headers,
  openErrorMessage,
  openTimeoutMs,
  signal,
  url,
}: {
  headers: Record<string, string>
  openErrorMessage: string
  openTimeoutMs: number
  signal?: AbortSignal
  url: string
}): Promise<WebSocketInstance> =>
  await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(toAbortReason(signal.reason))
      return
    }

    const proxy = typeof Bun === "undefined" ? undefined : getProxyUrl(url)
    const init = { headers, ...(proxy ? { proxy } : {}) }
    // Desktop bundles inline undici, bypassing Bun's native module replacement.
    // Select Bun's native client explicitly so compression and proxy work there.
    const WebSocketClient =
      typeof Bun === "undefined" ? WebSocket : (
        (globalThis.WebSocket as unknown as typeof WebSocket)
      )
    const websocket = new WebSocketClient(url, init)
    let settled = false
    const timer = setTimeout(() => {
      fail(new ResponsesWebSocketOpenTimeoutError(openTimeoutMs))
    }, openTimeoutMs)

    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      websocket.removeEventListener("open", onOpen)
      websocket.removeEventListener("close", onClose)
      websocket.removeEventListener("error", onError)
    }

    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      closeWebSocket(websocket)
      reject(error)
    }

    const onAbort = () => fail(toAbortReason(signal?.reason))
    const onOpen = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(websocket)
    }
    const onClose = () => fail(new Error(openErrorMessage))
    const onError = (event: WebSocketErrorEvent) => {
      fail(createWebSocketError(openErrorMessage, event))
    }

    signal?.addEventListener("abort", onAbort, { once: true })
    websocket.addEventListener("open", onOpen)
    websocket.addEventListener("close", onClose)
    websocket.addEventListener("error", onError)
  })

interface WebSocketMessageStream {
  complete: () => void
  dispose: () => void
  hasReceivedMessage: () => boolean
  iterable: AsyncIterable<string>
  start: () => void
}

const createWebSocketMessageStream = <TChunk>(
  websocket: WebSocketInstance,
  signal: AbortSignal | undefined,
  options: PooledWebSocketStreamOptions<TChunk>,
): WebSocketMessageStream => {
  const buffer = new WebSocketMessageBuffer(
    options.maxBufferedBytes,
    options.maxBufferedMessages,
  )
  let closed = false
  let disposed = false
  let error: Error | null = null
  let inactivityTimer: ReturnType<typeof setTimeout> | null = null
  let notify: (() => void) | null = null
  let receivedMessage = false

  const wake = () => {
    notify?.()
    notify = null
  }

  const clearInactivityTimer = () => {
    if (!inactivityTimer) return
    clearTimeout(inactivityTimer)
    inactivityTimer = null
  }

  const fail = (nextError: Error, close = true) => {
    if (error || disposed) return
    error = nextError
    clearInactivityTimer()
    buffer.clear()
    if (close) closeWebSocket(websocket)
    wake()
  }

  const resetInactivityTimer = () => {
    clearInactivityTimer()
    if (disposed || closed || error) return
    inactivityTimer = setTimeout(() => {
      fail(
        new ResponsesWebSocketInactivityTimeoutError(
          options.streamInactivityTimeoutMs,
        ),
      )
    }, options.streamInactivityTimeoutMs)
  }

  const onMessage = (event: { data: unknown }) => {
    receivedMessage = true
    resetInactivityTimer()
    if (!buffer.enqueue(event.data)) {
      fail(
        new ResponsesWebSocketBufferOverflowError(
          options.maxBufferedBytes,
          options.maxBufferedMessages,
        ),
      )
      return
    }
    wake()
  }

  const onClose = (event: CloseEvent) => {
    consola.debug("WebSocket closed", {
      code: event.code,
      reason: event.reason,
      wasClean: event.wasClean,
    })
    closed = true
    clearInactivityTimer()
    wake()
  }

  const onError = (event: WebSocketErrorEvent) => {
    consola.error("WebSocket error:", event, event.error)
    const lost = createWebSocketError(options.streamErrorMessage, event)
    fail(
      new ResponsesWebSocketConnectionLostError(lost.message, {
        cause: lost.cause,
      }),
      false,
    )
  }

  const onAbort = () => fail(toAbortReason(signal?.reason))

  websocket.addEventListener("message", onMessage)
  websocket.addEventListener("close", onClose)
  websocket.addEventListener("error", onError)
  signal?.addEventListener("abort", onAbort, { once: true })

  const dispose = () => {
    if (disposed) return
    disposed = true
    clearInactivityTimer()
    buffer.clear()
    websocket.removeEventListener("message", onMessage)
    websocket.removeEventListener("close", onClose)
    websocket.removeEventListener("error", onError)
    signal?.removeEventListener("abort", onAbort)
    wake()
  }

  const iterable = (async function* (): AsyncIterable<string> {
    try {
      while (true) {
        const item = buffer.dequeue()
        if (item) {
          yield await item
          continue
        }
        if (error) throw toError(error)
        if (closed) return

        await new Promise<void>((resolve) => {
          notify = resolve
        })
      }
    } finally {
      dispose()
    }
  })()

  return {
    complete: clearInactivityTimer,
    dispose,
    hasReceivedMessage: () => receivedMessage,
    iterable,
    start: resetInactivityTimer,
  }
}

const normalizeWebSocketMessageData = async (
  data: unknown,
): Promise<string> => {
  if (typeof data === "string") return data
  if (data instanceof ArrayBuffer) return textDecoder.decode(data)
  if (ArrayBuffer.isView(data)) {
    return textDecoder.decode(
      new Uint8Array(
        data.buffer as ArrayBuffer,
        data.byteOffset,
        data.byteLength,
      ),
    )
  }
  if (isTextReadable(data)) return await data.text()
  return String(data)
}

const getWebSocketMessageSize = (data: unknown): number => {
  if (typeof data === "string") return Buffer.byteLength(data, "utf8")
  if (data instanceof ArrayBuffer) return data.byteLength
  if (ArrayBuffer.isView(data)) return data.byteLength
  if (isSized(data)) return data.size
  return Buffer.byteLength(String(data), "utf8")
}

const isTextReadable = (
  value: unknown,
): value is { text: () => Promise<string> } =>
  Boolean(
    value
    && typeof value === "object"
    && "text" in value
    && typeof (value as { text?: unknown }).text === "function",
  )

const isSized = (value: unknown): value is { size: number } =>
  Boolean(
    value
    && typeof value === "object"
    && "size" in value
    && typeof (value as { size?: unknown }).size === "number",
  )

const toAbortReason = (reason: unknown): Error => {
  if (reason instanceof Error) return reason
  const error = new Error("The operation was aborted")
  error.name = "AbortError"
  return error
}

const throwIfAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw toAbortReason(signal.reason)
}

const toError = (value: unknown): Error => {
  if (value instanceof Error) return value
  return new Error(String(value))
}

const closeWebSocket = (websocket: WebSocketInstance): void => {
  if (
    websocket.readyState !== WebSocket.CONNECTING
    && websocket.readyState !== WebSocket.OPEN
  ) {
    return
  }
  try {
    websocket.close()
  } catch {
    // Some implementations reject close() while CONNECTING. The open
    // listeners have already been detached, so the socket cannot be reused.
  }
}

const getProxyUrl = (url: string): string =>
  getProxyForUrl(url.replace(/^wss:/u, "https:").replace(/^ws:/u, "http:"))

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
  if (
    typeof timer === "object"
    && "unref" in timer
    && typeof timer.unref === "function"
  ) {
    timer.unref()
  }
}
