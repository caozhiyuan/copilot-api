import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type {
  ResponseInputItem,
  ResponsesPayload,
  ResponsesResult,
} from "~/lib/types/responses"

import {
  replayedCopilotInput,
  replayedCopilotInputWithoutState,
} from "./fixtures/responses"

type ListenerEvent = {
  data?: unknown
  error?: unknown
  message?: string
}

type Listener = (event: ListenerEvent) => void

type MockWebSocketInit = {
  headers?: Record<string, string>
  proxy?: string
}

const originalClearTimeout = globalThis.clearTimeout
const originalSetTimeout = globalThis.setTimeout
const proxyEnvKeys = [
  "http_proxy",
  "HTTP_PROXY",
  "https_proxy",
  "HTTPS_PROXY",
  "npm_config_http_proxy",
  "NPM_CONFIG_HTTP_PROXY",
  "npm_config_https_proxy",
  "NPM_CONFIG_HTTPS_PROXY",
  "npm_config_proxy",
  "NPM_CONFIG_PROXY",
  "all_proxy",
  "ALL_PROXY",
  "no_proxy",
  "NO_PROXY",
  "npm_config_no_proxy",
  "NPM_CONFIG_NO_PROXY",
] as const

type ProxyEnvKey = (typeof proxyEnvKeys)[number]

class MockWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static continuationError: { code: string; param?: string } | null = null
  static errorAfterCreated = false
  static autoComplete = true
  static closeAfterComplete = false
  static failOpen = false
  static failOpenEvent: ListenerEvent | null = null
  static neverOpen = false
  static openDelayMs = 0
  static instances: Array<MockWebSocket> = []

  readonly sent: Array<string> = []
  readonly init: MockWebSocketInit
  readonly url: string
  readyState = MockWebSocket.CONNECTING

  private readonly listeners = new Map<string, Set<Listener>>()

  constructor(url: string, init: MockWebSocketInit) {
    this.init = init
    this.url = url
    MockWebSocket.instances.push(this)
    originalSetTimeout(() => {
      if (MockWebSocket.neverOpen) return
      if (MockWebSocket.failOpen) {
        this.readyState = MockWebSocket.CLOSED
        this.emit("error", MockWebSocket.failOpenEvent ?? {})
        return
      }

      this.readyState = MockWebSocket.OPEN
      this.emit("open", {})
    }, MockWebSocket.openDelayMs)
  }

  addEventListener(event: string, listener: Listener): void {
    const listeners = this.listeners.get(event) ?? new Set<Listener>()
    listeners.add(listener)
    this.listeners.set(event, listeners)
  }

  removeEventListener(event: string, listener: Listener): void {
    this.listeners.get(event)?.delete(listener)
  }

  send(data: string): void {
    this.sent.push(data)

    if (MockWebSocket.autoComplete) {
      const payload = JSON.parse(data) as ResponsesPayload & { type?: string }
      if (payload.type === "response.interrupt") return
      originalSetTimeout(() => {
        if (payload.previous_response_id && MockWebSocket.continuationError) {
          if (MockWebSocket.errorAfterCreated)
            this.emitMessage(JSON.stringify({ type: "response.created" }))
          this.emitMessage(
            JSON.stringify({
              type: "error",
              error: {
                ...MockWebSocket.continuationError,
                message: "continuation unavailable",
              },
            }),
          )
        } else this.completeLatestResponse()
      }, 0)
    }
  }

  close(): void {
    if (this.readyState === MockWebSocket.CLOSED) {
      return
    }

    this.readyState = MockWebSocket.CLOSED
    this.emit("close", {})
  }

  emitError(payload: ListenerEvent): void {
    this.emit("error", payload)
  }

  emitMessage(data: unknown): void {
    this.emit("message", { data })
  }

  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0
  }

  completeLatestResponse(): void {
    const latestSent = this.sent.at(-1)
    if (!latestSent) {
      throw new Error("No websocket request to complete")
    }

    const parsed = JSON.parse(latestSent) as { model: string }
    if (parsed.model === "gpt-continuation") {
      for (const [outputIndex, item] of continuationOutput.entries()) {
        this.emitMessage(
          JSON.stringify({
            type: "response.output_item.done",
            sequence_number: outputIndex + 1,
            output_index: outputIndex,
            item,
          }),
        )
      }
    }
    this.emit("message", {
      data: JSON.stringify({
        response: createResponsesResult(
          parsed.model,
          `resp-${this.sent.length}`,
        ),
        sequence_number: 1,
        type: "response.completed",
      }),
    })

    if (MockWebSocket.closeAfterComplete) {
      originalSetTimeout(() => {
        this.close()
      }, 0)
    }
  }

  private emit(event: string, payload: ListenerEvent): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(payload)
    }
  }
}

class MockAgent {
  close(): Promise<void> {
    return Promise.resolve()
  }

  destroy(): void {}
}

class MockProxyAgent extends MockAgent {
  readonly proxyUrl: string

  constructor(proxyUrl: string) {
    super()
    this.proxyUrl = proxyUrl
  }
}

const setGlobalDispatcherMock = mock((_dispatcher: unknown) => {})
const actualUndici = await import("undici")
const originalWebSocket = globalThis.WebSocket

await mock.module("undici", () => ({
  ...actualUndici,
  Agent: MockAgent,
  ProxyAgent: MockProxyAgent,
  setGlobalDispatcher: setGlobalDispatcherMock,
  WebSocket: MockWebSocket,
}))

const { state } = await import("@copilot-api/runtime/state")
const { getConfig, invalidateConfigCache } =
  await import("@copilot-api/runtime/config")
const { PATHS } = await import("@copilot-api/runtime/storage/paths")
const { createResponses, COPILOT_RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES } =
  await import("~/services/copilot/create-responses")
const {
  closeAllPooledWebSockets,
  createPooledWebSocketStream,
  getResponsesWebSocketPoolDiagnostics,
  MAX_POOLED_WEBSOCKET_AGE_MS,
  ResponsesWebSocketInactivityTimeoutError,
  ResponsesWebSocketMessageTooLargeError,
  ResponsesWebSocketOpenTimeoutError,
  WebSocketMessageBuffer,
} = await import("~/services/responses-websocket")
const {
  createResponsesSafeStream,
  decodeResponsesWebSocketChunk,
  getResponsesStreamTerminalDisposition,
} = await import("~/services/responses-websocket-helpers")
const { createContinuableResponsesWebSocketStream } =
  await import("~/services/responses-websocket-continuation")

const originalState = {
  accountType: state.accountType,
  copilotApiUrl: state.copilotApiUrl,
  copilotToken: state.copilotToken,
  vsCodeDeviceId: state.vsCodeDeviceId,
  vsCodeVersion: state.vsCodeVersion,
}
const { requestContext } = await import("~/lib/http/request-context")
const originalConfigPath = PATHS.CONFIG_PATH
let configDir: string

const createResponsesResult = (
  model: string,
  id = "resp-test",
): ResponsesResult => ({
  created_at: 0,
  error: null,
  id,
  incomplete_details: null,
  instructions: null,
  metadata: null,
  model,
  object: "response",
  output:
    model === "gpt-continuation" ?
      continuationOutput.map((item) =>
        item.type === "reasoning" ?
          { ...item, encrypted_content: "completed-cipher" }
        : item,
      )
    : model === "gpt-text-continuation" ? [continuationOutput[1]]
    : [],
  output_text: "",
  parallel_tool_calls: false,
  status: "completed",
  temperature: null,
  tool_choice: "auto",
  tools: [],
  top_p: null,
  usage: null,
})

beforeEach(() => {
  configDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "responses-websocket-config-"),
  )
  PATHS.CONFIG_PATH = path.join(configDir, "config.json")
  fs.writeFileSync(PATHS.CONFIG_PATH, "{}")
  invalidateConfigCache()
  globalThis.WebSocket = MockWebSocket as unknown as typeof globalThis.WebSocket
  MockWebSocket.autoComplete = true
  MockWebSocket.continuationError = null
  MockWebSocket.errorAfterCreated = false
  MockWebSocket.closeAfterComplete = false
  MockWebSocket.failOpen = false
  MockWebSocket.failOpenEvent = null
  MockWebSocket.neverOpen = false
  MockWebSocket.openDelayMs = 0
  MockWebSocket.instances = []
  state.accountType = "individual"
  state.copilotApiUrl = "https://api.githubcopilot.com"
  state.copilotToken = "test-token"
  state.vsCodeDeviceId = "device-1"
  state.vsCodeVersion = "1.120.0"
})

afterEach(() => {
  PATHS.CONFIG_PATH = originalConfigPath
  invalidateConfigCache()
  fs.rmSync(configDir, { recursive: true, force: true })
  globalThis.WebSocket = originalWebSocket
  MockWebSocket.autoComplete = true
  MockWebSocket.closeAfterComplete = false
  MockWebSocket.failOpen = false
  MockWebSocket.failOpenEvent = null
  MockWebSocket.neverOpen = false
  MockWebSocket.openDelayMs = 0
  for (const websocket of MockWebSocket.instances) {
    websocket.close()
  }

  state.accountType = originalState.accountType
  state.copilotApiUrl = originalState.copilotApiUrl
  state.copilotToken = originalState.copilotToken
  state.vsCodeDeviceId = originalState.vsCodeDeviceId
  state.vsCodeVersion = originalState.vsCodeVersion
  ;(
    globalThis as unknown as { clearTimeout: typeof clearTimeout }
  ).clearTimeout = originalClearTimeout
  ;(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout =
    originalSetTimeout
})

test.each([
  { models: undefined },
  { models: [] },
  { models: ["gpt-6-astra"] },
  { models: ["gpt-6-luna-preview"] },
])(
  "Responses websocket preserves output token replay include for unlisted models with config %j",
  async ({ models }) => {
    getConfig().noEncryptedOutputModels = models ? [...models] : undefined
    const payload: ResponsesPayload = {
      include: ["reasoning.encrypted_content", "output.encrypted_content"],
      input: "hello",
      model: "gpt-6-luna",
      stream: true,
    }

    const response = await createResponses(payload, {
      initiator: "user",
      requestId: "request-output-replay",
      transport: "websocket",
      vision: false,
    })
    await collectStreamChunks(response as AsyncIterable<unknown>)

    const sent = JSON.parse(
      MockWebSocket.instances[0]?.sent[0] ?? "",
    ) as ResponsesPayload
    expect(sent.include).toEqual([
      "reasoning.encrypted_content",
      "output.encrypted_content",
    ])
    expect(payload.include).toEqual(sent.include)
  },
)

test("Responses websocket removes output token replay include for configured models", async () => {
  getConfig().noEncryptedOutputModels = ["gpt-6-astra"]
  const payload: ResponsesPayload = {
    include: ["reasoning.encrypted_content", "output.encrypted_content"],
    input: "hello",
    model: "gpt-6-astra",
    stream: true,
  }

  const response = await createResponses(payload, {
    initiator: "user",
    requestId: "request-output-replay",
    transport: "websocket",
    vision: false,
  })
  await collectStreamChunks(response as AsyncIterable<unknown>)

  const sent = JSON.parse(MockWebSocket.instances[0]?.sent[0] ?? "") as {
    include?: Array<string>
    type?: string
  }
  expect(sent.type).toBe("response.create")
  expect(sent.include).toEqual(["reasoning.encrypted_content"])
  expect(payload.include).toEqual([
    "reasoning.encrypted_content",
    "output.encrypted_content",
  ])
})

test("Responses websocket omits include when only disabled output token replay is requested", async () => {
  getConfig().noEncryptedOutputModels = ["gpt-6-astra"]
  const payload: ResponsesPayload = {
    include: ["output.encrypted_content"],
    input: "hello",
    model: "gpt-6-astra",
    stream: true,
  }

  const response = await createResponses(payload, {
    initiator: "user",
    requestId: "request-output-replay-only",
    transport: "websocket",
    vision: false,
  })
  await collectStreamChunks(response as AsyncIterable<unknown>)

  const sent = JSON.parse(
    MockWebSocket.instances[0]?.sent[0] ?? "",
  ) as ResponsesPayload
  expect(sent).not.toHaveProperty("include")
  expect(payload.include).toEqual(["output.encrypted_content"])
})

test("Responses websocket raises low positive integer output limits to the Copilot minimum", async () => {
  const payload: ResponsesPayload = {
    input: "hello",
    model: "gpt-6-astra",
    max_output_tokens: 1,
    stream: true,
  }

  const response = await createResponses(payload, {
    initiator: "user",
    requestId: "request-output-limit",
    transport: "websocket",
    vision: false,
  })
  await collectStreamChunks(response as AsyncIterable<unknown>)

  const sent = JSON.parse(
    MockWebSocket.instances[0]?.sent[0] ?? "",
  ) as ResponsesPayload
  expect(sent.max_output_tokens).toBe(16)
})

test("Responses websocket pool reuses the same connection for matching pool keys", async () => {
  await collectResponsesStream("request-1")
  await collectResponsesStream("request-1")

  expect(MockWebSocket.instances).toHaveLength(1)
  expect(MockWebSocket.instances[0]?.sent).toHaveLength(2)
})

test("Responses websocket pool replaces a connection once it reaches the maximum age", async () => {
  let now = Date.now()
  const dateNow = spyOn(Date, "now").mockImplementation(() => now)
  try {
    await collectResponsesStream("request-max-age")
    now += MAX_POOLED_WEBSOCKET_AGE_MS - 1
    await collectResponsesStream("request-max-age")
    expect(MockWebSocket.instances).toHaveLength(1)

    now += 1
    await collectResponsesStream("request-max-age")

    expect(MockWebSocket.instances).toHaveLength(2)
    expect(MockWebSocket.instances[0]?.sent).toHaveLength(2)
    expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)
    expect(MockWebSocket.instances[1]?.sent).toHaveLength(1)
  } finally {
    dateNow.mockRestore()
  }
})

test("Responses websocket pool closes a connection that reaches the maximum age during a request", async () => {
  let now = Date.now()
  const dateNow = spyOn(Date, "now").mockImplementation(() => now)
  MockWebSocket.autoComplete = false
  try {
    const request = collectResponsesStream("request-aged-in-flight")
    await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)
    now += MAX_POOLED_WEBSOCKET_AGE_MS
    MockWebSocket.instances[0]?.completeLatestResponse()
    await request

    expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)
    await expectNextRequestUsesNewConnection("request-aged-in-flight")
  } finally {
    dateNow.mockRestore()
  }
})

test("Responses websocket discards a connection after a server error event", async () => {
  MockWebSocket.autoComplete = false
  const chunksPromise = collectStreamChunks(
    await startResponsesStream("request-error"),
  )
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  MockWebSocket.instances[0]?.emitMessage(
    JSON.stringify({
      error: {
        code: "invalid_request_body",
        message:
          "Encrypted function output content could not be decrypted or decoded.",
      },
      type: "error",
    }),
  )

  const chunks = await chunksPromise
  expect(chunks.map((chunk) => chunk.event)).toEqual(["error"])
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)

  await expectNextRequestUsesNewConnection("request-error")
})

const emitRejectedInputItemError = (websocket?: MockWebSocket): void => {
  websocket?.emitMessage(
    JSON.stringify({
      error: {
        code: "bad_request",
        message: "input item ID does not belong to this connection",
      },
      type: "error",
    }),
  )
}

test("Responses websocket retries explicit compaction once without rejected item state", async () => {
  MockWebSocket.autoComplete = false
  const trigger = { type: "compaction_trigger" }
  const input = [...replayedCopilotInput, trigger]
  const payload: ResponsesPayload = {
    input: structuredClone(input),
    model: "gpt-test",
    stream: true,
  }
  const chunksPromise = collectStreamChunks(
    (await createResponses(payload, {
      initiator: "user",
      requestId: "request-rejected-items",
      transport: "websocket",
      vision: false,
    })) as AsyncIterable<unknown>,
  )
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)
  emitRejectedInputItemError(MockWebSocket.instances[0])
  await waitFor(() => MockWebSocket.instances[1]?.sent.length === 1)
  MockWebSocket.instances[1]?.completeLatestResponse()

  const chunks = await chunksPromise
  expect(chunks.map((chunk) => chunk.event)).toEqual(["response.completed"])
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)
  const [first, retry] = MockWebSocket.instances.map(
    (websocket) => JSON.parse(websocket.sent[0] ?? "") as ResponsesPayload,
  )
  expect(first?.input).toEqual(input)
  expect(retry?.input).toEqual([...replayedCopilotInputWithoutState, trigger])
  expect(payload.input).toEqual(input)
})

test.each([
  {
    name: "ordinary turn with a previous summary",
    input: replayedCopilotInput,
    hinted: true,
  },
  {
    name: "nonterminal trigger",
    input: [{ type: "compaction_trigger" }, ...replayedCopilotInput],
    hinted: true,
  },
  {
    name: "compaction without item state",
    input: [
      ...replayedCopilotInputWithoutState,
      { type: "compaction_trigger" },
    ],
    hinted: false,
  },
])(
  "Responses websocket forwards rejected input without retry for $name",
  async ({ input, hinted }) => {
    MockWebSocket.autoComplete = false
    const chunksPromise = collectStreamChunks(
      await startResponsesStream("request-rejected-input", [...input]),
    )
    await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)
    MockWebSocket.autoComplete = true
    emitRejectedInputItemError(MockWebSocket.instances[0])

    const chunks = await chunksPromise
    expect(chunks.map((chunk) => chunk.event)).toEqual(["error"])
    const event = JSON.parse(chunks[0].data ?? "") as {
      error: { message: string }
      message: string
    }
    const expected =
      hinted ?
        "input item ID does not belong to this connection. Copilot no longer accepts earlier items in this conversation, for example after about 30 days or an account switch. Run /compact, then retry."
      : "input item ID does not belong to this connection"
    expect(event.error.message).toBe(expected)
    expect(event.message).toBe(expected)
    expect(MockWebSocket.instances).toHaveLength(1)
  },
)

test("Responses websocket discards a connection after a response.failed event", async () => {
  MockWebSocket.autoComplete = false
  const chunksPromise = collectStreamChunks(
    await startResponsesStream("request-failed"),
  )
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  const failedResponse = {
    ...createResponsesResult("gpt-test", "resp-failed"),
    status: "failed",
  }
  MockWebSocket.instances[0]?.emitMessage(
    JSON.stringify({
      response: { ...failedResponse, status: "in_progress" },
      sequence_number: 0,
      type: "response.created",
    }),
  )
  MockWebSocket.instances[0]?.emitMessage(
    JSON.stringify({
      response: failedResponse,
      sequence_number: 1,
      type: "response.failed",
    }),
  )

  const chunks = await chunksPromise
  expect(chunks.map((chunk) => chunk.event)).toEqual([
    "response.created",
    "response.failed",
  ])
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)

  await expectNextRequestUsesNewConnection("request-failed")
})

test("Responses websocket keeps a connection pooled after response.incomplete", async () => {
  MockWebSocket.autoComplete = false
  const chunksPromise = collectStreamChunks(
    await startResponsesStream("request-incomplete"),
  )
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  MockWebSocket.instances[0]?.emitMessage(
    JSON.stringify({
      response: {
        ...createResponsesResult("gpt-test", "resp-incomplete"),
        incomplete_details: { reason: "max_output_tokens" },
        status: "incomplete",
      },
      sequence_number: 1,
      type: "response.incomplete",
    }),
  )

  const chunks = await chunksPromise
  expect(chunks.map((chunk) => chunk.event)).toEqual(["response.incomplete"])
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.OPEN)

  const nextRequest = collectResponsesStream("request-incomplete")
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 2)
  MockWebSocket.instances[0]?.completeLatestResponse()
  await nextRequest

  expect(MockWebSocket.instances).toHaveLength(1)
})

test("Responses stream terminal disposition only reuses successful terminal events", () => {
  const dispositionOf = (data?: string) =>
    getResponsesStreamTerminalDisposition({ data })

  expect(dispositionOf()).toBe("continue")
  expect(dispositionOf("[DONE]")).toBe("continue")
  expect(dispositionOf("not json")).toBe("continue")
  expect(dispositionOf('{"type":"response.created"}')).toBe("continue")
  expect(dispositionOf('{"type":"response.output_text.delta"}')).toBe(
    "continue",
  )
  expect(dispositionOf('{"type":"response.completed"}')).toBe("reuse")
  expect(dispositionOf('{"type":"response.incomplete"}')).toBe("reuse")
  expect(dispositionOf('{"type":"response.failed"}')).toBe("discard")
  expect(dispositionOf('{"type":"error"}')).toBe("discard")
})

test("Responses websocket remains reusable when the consumer stops after the terminal chunk", async () => {
  const stream = createResponsesSafeStream(
    createTestPooledStream("terminal-break"),
  )
  for await (const chunk of stream) {
    expect(chunk.event).toBe("response.completed")
    break
  }

  await collectStreamChunks(createTestPooledStream("terminal-break"))

  expect(MockWebSocket.instances).toHaveLength(1)
  expect(MockWebSocket.instances[0]?.sent).toHaveLength(2)
})

test("Responses websocket does not reuse a pooled connection for an already aborted request", async () => {
  await collectStreamChunks(createTestPooledStream("already-aborted"))
  const controller = new AbortController()
  controller.abort(new Error("cancelled before start"))

  expect(
    await getRejectedError(
      collectStreamChunks(
        createTestPooledStream("already-aborted", {
          signal: controller.signal,
        }),
      ),
    ),
  ).toHaveProperty("message", "cancelled before start")
  expect(MockWebSocket.instances).toHaveLength(1)
  expect(MockWebSocket.instances[0]?.sent).toHaveLength(1)
})

test("Responses websocket open failure includes the underlying reason", async () => {
  MockWebSocket.failOpen = true
  MockWebSocket.failOpenEvent = {
    error: new Error("tls handshake failed"),
  }

  const response = await createResponses(
    {
      input: "hello",
      model: "gpt-test",
      stream: true,
    },
    {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    },
  )

  const chunks = await collectStreamChunks(response as AsyncIterable<unknown>)

  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.event).toBe("error")
  expect(chunks[0]?.data).toContain(
    '"message":"Failed to create responses websocket: tls handshake failed"',
  )
})

test("Responses websocket pool separates different request IDs", async () => {
  await collectResponsesStream("request-1")
  await collectResponsesStream("request-2")

  expect(MockWebSocket.instances).toHaveLength(2)
  expect(MockWebSocket.instances[0]?.sent).toHaveLength(1)
  expect(MockWebSocket.instances[1]?.sent).toHaveLength(1)
})

test("Responses websocket does not open until the stream is consumed", async () => {
  MockWebSocket.autoComplete = false

  const response = await createResponses(
    {
      input: "hello",
      model: "gpt-test",
      stream: true,
    },
    {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    },
  )

  expect(MockWebSocket.instances).toHaveLength(0)

  const iterator = (response as AsyncIterable<unknown>)[Symbol.asyncIterator]()
  const firstChunk = iterator.next()

  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  expect(MockWebSocket.instances).toHaveLength(1)
  expect(MockWebSocket.instances[0]?.sent).toHaveLength(1)

  MockWebSocket.instances[0]?.completeLatestResponse()
  await firstChunk
  await iterator.next()
})

test("Responses websocket delayed concurrent streams still use dedicated connections", async () => {
  MockWebSocket.autoComplete = false

  const firstResponse = await createResponses(
    {
      input: "hello",
      model: "gpt-test",
      stream: true,
    },
    {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    },
  )
  const secondResponse = await createResponses(
    {
      input: "hello",
      model: "gpt-test",
      stream: true,
    },
    {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    },
  )

  expect(MockWebSocket.instances).toHaveLength(0)

  const firstIterator = (firstResponse as AsyncIterable<unknown>)[
    Symbol.asyncIterator
  ]()
  const secondIterator = (secondResponse as AsyncIterable<unknown>)[
    Symbol.asyncIterator
  ]()
  const firstChunk = firstIterator.next()

  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  const secondChunk = secondIterator.next()

  await waitFor(
    () =>
      MockWebSocket.instances.length === 2
      && MockWebSocket.instances[1]?.sent.length === 1,
  )

  expect(MockWebSocket.instances[0]?.sent).toHaveLength(1)
  expect(MockWebSocket.instances[1]?.sent).toHaveLength(1)

  MockWebSocket.instances[1]?.completeLatestResponse()
  await secondChunk
  await secondIterator.next()

  MockWebSocket.instances[0]?.completeLatestResponse()
  await firstChunk
  await firstIterator.next()
})

test("Responses websocket concurrent request bypasses the pool without closing the previous websocket", async () => {
  MockWebSocket.autoComplete = false

  const firstResponse = await createResponses(
    {
      input: "hello",
      model: "gpt-test",
      stream: true,
    },
    {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    },
  )
  const firstIterator = (firstResponse as AsyncIterable<unknown>)[
    Symbol.asyncIterator
  ]()
  const firstChunk = firstIterator.next()

  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  const secondPromise = collectResponsesStream("request-1")

  await waitFor(
    () =>
      MockWebSocket.instances.length === 2
      && MockWebSocket.instances[1]?.sent.length === 1,
  )

  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.OPEN)
  expect(MockWebSocket.instances[0]?.sent).toHaveLength(1)
  expect(MockWebSocket.instances[1]?.sent).toHaveLength(1)

  MockWebSocket.instances[1]?.completeLatestResponse()
  await secondPromise

  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.OPEN)

  MockWebSocket.instances[0]?.completeLatestResponse()
  await firstChunk
  await firstIterator.next()
})

test("Responses websocket multiple concurrent requests each use a dedicated connection", async () => {
  MockWebSocket.autoComplete = false

  const firstResponse = await createResponses(
    {
      input: "hello",
      model: "gpt-test",
      stream: true,
    },
    {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    },
  )
  const firstIterator = (firstResponse as AsyncIterable<unknown>)[
    Symbol.asyncIterator
  ]()
  const firstChunk = firstIterator.next()

  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  const secondPromise = collectResponsesStream("request-1")
  const thirdPromise = collectResponsesStream("request-1")

  await waitFor(
    () =>
      MockWebSocket.instances.length === 3
      && MockWebSocket.instances[1]?.sent.length === 1,
  )

  expect(MockWebSocket.instances[2]?.sent).toHaveLength(1)

  MockWebSocket.instances[1]?.completeLatestResponse()
  await secondPromise

  expect(MockWebSocket.instances[0]?.sent).toHaveLength(1)
  expect(MockWebSocket.instances[1]?.sent).toHaveLength(1)
  expect(MockWebSocket.instances[2]?.sent).toHaveLength(1)

  MockWebSocket.instances[2]?.completeLatestResponse()
  await thirdPromise

  MockWebSocket.instances[0]?.completeLatestResponse()
  await firstChunk
  await firstIterator.next()
})

test("Responses websocket sequential request reuses the pooled connection after concurrent work completes", async () => {
  MockWebSocket.autoComplete = false

  const firstResponse = await createResponses(
    {
      input: "hello",
      model: "gpt-test",
      stream: true,
    },
    {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    },
  )
  const firstIterator = (firstResponse as AsyncIterable<unknown>)[
    Symbol.asyncIterator
  ]()
  const firstChunk = firstIterator.next()

  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  const secondPromise = collectResponsesStream("request-1")

  await waitFor(
    () =>
      MockWebSocket.instances.length === 2
      && MockWebSocket.instances[1]?.sent.length === 1,
  )

  MockWebSocket.instances[1]?.completeLatestResponse()
  await secondPromise

  MockWebSocket.instances[0]?.completeLatestResponse()
  await firstChunk
  await firstIterator.next()

  const thirdPromise = collectResponsesStream("request-1")
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 2)

  expect(MockWebSocket.instances).toHaveLength(2)
  expect(MockWebSocket.instances[1]?.sent).toHaveLength(1)

  MockWebSocket.instances[0]?.completeLatestResponse()
  await thirdPromise
})

test("Responses websocket stream failure includes the underlying reason", async () => {
  MockWebSocket.autoComplete = false

  const response = await createResponses(
    {
      input: "hello",
      model: "gpt-test",
      stream: true,
    },
    {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    },
  )
  const chunksPromise = collectStreamChunks(response as AsyncIterable<unknown>)

  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  MockWebSocket.instances[0]?.emitError({
    error: new Error("socket hang up"),
  })

  const chunks = await chunksPromise

  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.event).toBe("error")
  expect(chunks[0]?.data).toContain(
    '"message":"Upstream connection lost, Responses websocket stream error: socket hang up"',
  )
})

const largeRequestInput = "x".repeat(1024 * 1024)

test("Responses websocket explains a large request that gets no reply before the connection is lost", async () => {
  MockWebSocket.autoComplete = false
  let now = 1_000_000
  const dateNow = spyOn(Date, "now").mockImplementation(() => now)

  try {
    const response = await createResponses(
      { input: largeRequestInput, model: "gpt-test", stream: true },
      {
        initiator: "user",
        requestId: "request-1",
        transport: "websocket",
        vision: false,
      },
    )
    const chunksPromise = collectStreamChunks(
      response as AsyncIterable<unknown>,
    )

    await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)
    now += 64_000
    MockWebSocket.instances[0]?.emitError({ error: new Error("") })

    const chunks = await chunksPromise

    expect(chunks).toHaveLength(1)
    expect(chunks[0]?.event).toBe("error")
    expect(chunks[0]?.data).toContain(
      '"message":"Upstream connection lost, Responses websocket stream error (no response in the 64 s after sending this 1.0 MiB request; a large request on a slow upload can take longer than the upstream allows, so retry on a faster network or with a smaller conversation)"',
    )
  } finally {
    dateNow.mockRestore()
  }
})

test("Responses websocket keeps the original error when the connection is lost after a reply", async () => {
  MockWebSocket.autoComplete = false

  const response = await createResponses(
    { input: largeRequestInput, model: "gpt-test", stream: true },
    {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    },
  )
  const chunksPromise = collectStreamChunks(response as AsyncIterable<unknown>)

  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)
  MockWebSocket.instances[0]?.emitMessage(
    JSON.stringify({ type: "response.created", sequence_number: 0 }),
  )
  MockWebSocket.instances[0]?.emitError({ error: new Error("") })

  const chunks = await chunksPromise

  expect(chunks.at(-1)?.event).toBe("error")
  expect(chunks.at(-1)?.data).toContain(
    '"message":"Upstream connection lost, Responses websocket stream error: "',
  )
})

test("Responses websocket emits an error event when the websocket closes without a terminal response", async () => {
  MockWebSocket.autoComplete = false

  const response = await createResponses(
    {
      input: "hello",
      model: "gpt-test",
      stream: true,
    },
    {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    },
  )
  const chunksPromise = collectStreamChunks(response as AsyncIterable<unknown>)

  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  MockWebSocket.instances[0]?.close()

  const chunks = await chunksPromise

  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.event).toBe("error")
  expect(chunks[0]?.data).toContain(
    '"message":"Responses websocket ended without a terminal response, retry your request."',
  )
})

test("Responses websocket passes HTTPS proxy env to Bun websocket init", async () => {
  const proxyEnv = clearProxyEnv()
  process.env.HTTPS_PROXY = "http://127.0.0.1:8080"

  try {
    await collectResponsesStream("proxy-request")

    expect(MockWebSocket.instances[0]?.init.proxy).toBe("http://127.0.0.1:8080")
  } finally {
    restoreProxyEnv(proxyEnv)
  }
})

test("Responses websocket honors NO_PROXY when resolving Bun websocket proxy", async () => {
  const proxyEnv = clearProxyEnv()
  process.env.HTTPS_PROXY = "http://127.0.0.1:8080"
  process.env.NO_PROXY = "api.githubcopilot.com"

  try {
    await collectResponsesStream("no-proxy-request")

    expect(MockWebSocket.instances[0]?.init.proxy).toBeUndefined()
  } finally {
    restoreProxyEnv(proxyEnv)
  }
})

test("Responses websocket opening has a real deadline", async () => {
  MockWebSocket.neverOpen = true
  const stream = createTestPooledStream("never-opens", {
    openTimeoutMs: 5,
  })

  expect(await getRejectedError(collectStreamChunks(stream))).toBeInstanceOf(
    ResponsesWebSocketOpenTimeoutError,
  )
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)
})

test("Responses websocket can open just before its deadline", async () => {
  MockWebSocket.openDelayMs = 5
  const stream = createTestPooledStream("opens-in-time", {
    openTimeoutMs: 25,
  })

  const chunksPromise = collectStreamChunks(stream)
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)
  MockWebSocket.instances[0]?.completeLatestResponse()

  const chunks = await chunksPromise
  expect(chunks).toHaveLength(1)
})

test("Responses websocket active streams time out independently", async () => {
  MockWebSocket.autoComplete = false
  const stalled = createTestPooledStream("stalled", {
    streamInactivityTimeoutMs: 5,
  })
  const healthy = createTestPooledStream("healthy", {
    streamInactivityTimeoutMs: 100,
  })
  const stalledResult = collectStreamChunks(stalled)
  const healthyResult = collectStreamChunks(healthy)

  await waitFor(
    () =>
      MockWebSocket.instances.length === 2
      && MockWebSocket.instances.every(
        (websocket) => websocket.sent.length > 0,
      ),
  )
  MockWebSocket.instances[1]?.completeLatestResponse()

  expect(await getRejectedError(stalledResult)).toBeInstanceOf(
    ResponsesWebSocketInactivityTimeoutError,
  )
  expect(await healthyResult).toHaveLength(1)
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)
  expect(MockWebSocket.instances[1]?.readyState).toBe(MockWebSocket.OPEN)
})

test("Responses websocket messages reset the active-stream deadline", async () => {
  MockWebSocket.autoComplete = false
  const chunksPromise = collectStreamChunks(
    createTestPooledStream("periodic", { streamInactivityTimeoutMs: 15 }),
  )
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  MockWebSocket.instances[0]?.emitMessage(
    '{"type":"response.output_text.delta"}',
  )
  await delay(8)
  MockWebSocket.instances[0]?.emitMessage(
    '{"type":"response.output_text.delta"}',
  )
  await delay(8)
  MockWebSocket.instances[0]?.completeLatestResponse()

  expect(await chunksPromise).toHaveLength(3)
})

test("Responses websocket terminal events clear active timers", async () => {
  MockWebSocket.autoComplete = false
  const chunksPromise = collectStreamChunks(
    createTestPooledStream("terminal-clears", {
      streamInactivityTimeoutMs: 5,
    }),
  )
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)
  MockWebSocket.instances[0]?.completeLatestResponse()

  expect(await chunksPromise).toHaveLength(1)
  await delay(10)
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.OPEN)
})

test("Responses websocket late idle events invalidate pooled connections", async () => {
  await collectStreamChunks(createTestPooledStream("late-event"))
  expect(MockWebSocket.instances).toHaveLength(1)
  expect(MockWebSocket.instances[0]?.listenerCount("message")).toBe(1)

  MockWebSocket.instances[0]?.emitMessage(
    '{"type":"response.output_text.delta"}',
  )
  await Promise.resolve()
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)

  await collectStreamChunks(createTestPooledStream("late-event"))
  expect(MockWebSocket.instances).toHaveLength(2)
})

test("Responses websocket cancellation is quiet when wrapped as a Responses stream", async () => {
  MockWebSocket.autoComplete = false
  const controller = new AbortController()
  const source = createTestPooledStream("cancelled", {
    signal: controller.signal,
  })
  const chunksPromise = collectStreamChunks(
    createResponsesSafeStream(source, { signal: controller.signal }),
  )
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  controller.abort()

  expect(await chunksPromise).toEqual([])
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)
})

test("Responses websocket cancellation while connecting closes the socket", async () => {
  MockWebSocket.neverOpen = true
  const controller = new AbortController()
  const chunksPromise = collectStreamChunks(
    createResponsesSafeStream(
      createTestPooledStream("cancel-connect", {
        signal: controller.signal,
      }),
      { signal: controller.signal },
    ),
  )
  await waitFor(() => MockWebSocket.instances.length === 1)

  controller.abort()

  expect(await chunksPromise).toEqual([])
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)
})

test("Responses websocket buffer tracks bytes, binary data, and dequeue order", async () => {
  const buffer = new WebSocketMessageBuffer(8, 4)
  const binary = new TextEncoder().encode("bc")

  expect(buffer.enqueue("中文")).toBe(true)
  expect(buffer.enqueue(binary)).toBe(true)
  expect(buffer.bufferedBytes).toBe(8)
  expect(buffer.bufferedMessages).toBe(2)
  expect(buffer.enqueue("x")).toBe(false)
  expect(await buffer.dequeue()).toBe("中文")
  expect(buffer.bufferedBytes).toBe(2)
  expect(buffer.enqueue({ toString: () => "😀" })).toBe(true)
  expect(buffer.bufferedBytes).toBe(6)
  expect(await buffer.dequeue()).toBe("bc")
  expect(await buffer.dequeue()).toBe("😀")
  expect(buffer.bufferedBytes).toBe(0)
  expect(buffer.bufferedMessages).toBe(0)
})

test("Responses websocket buffer overflow emits one error and invalidates the socket", async () => {
  MockWebSocket.autoComplete = false
  const source = createTestPooledStream("overflow", {
    maxBufferedBytes: 8,
    maxBufferedMessages: 2,
  })
  const chunksPromise = collectStreamChunks(createResponsesSafeStream(source))
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  MockWebSocket.instances[0]?.emitMessage("1234")
  MockWebSocket.instances[0]?.emitMessage("5678")
  MockWebSocket.instances[0]?.emitMessage("overflow")

  const chunks = await chunksPromise
  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.event).toBe("error")
  expect(chunks[0]?.data).toContain("websocket buffer exceeded")
  expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED)

  const nextChunksPromise = collectStreamChunks(
    createTestPooledStream("overflow"),
  )
  await waitFor(() => MockWebSocket.instances[1]?.sent.length === 1)
  MockWebSocket.instances[1]?.completeLatestResponse()
  await nextChunksPromise
  expect(MockWebSocket.instances).toHaveLength(2)
})

const createTestPooledStream = (
  poolKey: string,
  overrides: {
    maxBufferedBytes?: number
    maxBufferedMessages?: number
    maxMessageBytes?: number
    openTimeoutMs?: number
    payload?: Record<string, unknown>
    preparePayload?: () => Record<string, unknown>
    signal?: AbortSignal
    streamInactivityTimeoutMs?: number
  } = {},
): AsyncIterable<{ data?: string; event?: string }> =>
  createPooledWebSocketStream(
    {
      headers: {},
      payload: overrides.payload ?? { model: "gpt-test" },
      poolKey: `test-${poolKey}`,
      preparePayload: overrides.preparePayload,
      signal: overrides.signal,
      url: "wss://api.githubcopilot.com/responses",
    },
    {
      createChunk: (data) => {
        const parsed = JSON.parse(data) as { type?: string }
        return { data, event: parsed.type }
      },
      getTerminalDisposition: (chunk) =>
        chunk.event === "response.completed" ? "reuse" : "continue",
      maxBufferedBytes: overrides.maxBufferedBytes ?? 1024,
      maxBufferedMessages: overrides.maxBufferedMessages ?? 32,
      maxMessageBytes: overrides.maxMessageBytes,
      openErrorMessage: "open failed",
      openTimeoutMs: overrides.openTimeoutMs ?? 100,
      poolIdleTimeoutMs: 1000,
      streamErrorMessage: "stream failed",
      streamInactivityTimeoutMs: overrides.streamInactivityTimeoutMs ?? 100,
      terminalChunkMissingMessage: "terminal missing",
    },
  )

const delay = async (milliseconds: number): Promise<void> =>
  await new Promise<void>((resolve) => {
    originalSetTimeout(resolve, milliseconds)
  })

const getRejectedError = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  throw new Error("Expected promise to reject")
}

const startResponsesStream = async (
  requestId: string,
  input: ResponsesPayload["input"] = "hello",
): Promise<AsyncIterable<unknown>> =>
  (await createResponses(
    {
      input,
      model: "gpt-test",
      stream: true,
    },
    {
      initiator: "user",
      requestId,
      transport: "websocket",
      vision: false,
    },
  )) as AsyncIterable<unknown>

const collectResponsesStream = async (requestId: string): Promise<void> => {
  for await (const _chunk of await startResponsesStream(requestId)) {
    // consume stream
  }
}

const expectNextRequestUsesNewConnection = async (
  requestId: string,
): Promise<void> => {
  const nextRequest = collectResponsesStream(requestId)
  await waitFor(() => MockWebSocket.instances[1]?.sent.length === 1)
  MockWebSocket.instances[1]?.completeLatestResponse()
  await nextRequest

  expect(MockWebSocket.instances).toHaveLength(2)
  expect(MockWebSocket.instances[0]?.sent).toHaveLength(1)
}

const collectStreamChunks = async (
  stream: AsyncIterable<unknown>,
): Promise<Array<{ data?: string; event?: string; id?: string | number }>> => {
  const chunks: Array<{ data?: string; event?: string; id?: string | number }> =
    []

  for await (const chunk of stream as AsyncIterable<{
    data?: string
    event?: string
    id?: string | number
  }>) {
    chunks.push(chunk)
  }

  return chunks
}

const waitFor = async (predicate: () => boolean): Promise<void> => {
  const deadline = performance.now() + 500
  while (performance.now() < deadline) {
    if (predicate()) {
      return
    }

    await new Promise<void>((resolve) => {
      originalSetTimeout(resolve, 1)
    })
  }

  throw new Error("Timed out waiting for condition")
}

const clearProxyEnv = (): Map<ProxyEnvKey, string | undefined> => {
  const originalValues = new Map<ProxyEnvKey, string | undefined>()

  for (const key of proxyEnvKeys) {
    originalValues.set(key, process.env[key])
    delete process.env[key]
  }

  return originalValues
}

const restoreProxyEnv = (
  originalValues: Map<ProxyEnvKey, string | undefined>,
): void => {
  for (const key of proxyEnvKeys) {
    const value = originalValues.get(key)
    if (value === undefined) {
      delete process.env[key]
      continue
    }

    process.env[key] = value
  }
}

const continuationRequest = (
  socketIndex: number,
  requestIndex: number,
): ResponsesPayload =>
  JSON.parse(
    MockWebSocket.instances[socketIndex].sent[requestIndex],
  ) as ResponsesPayload

const withAffinity = <T>(affinity: string, callback: () => T): T =>
  requestContext.run(
    {
      traceId: "continuation",
      startTime: Date.now(),
      userAgent: "claude-code",
      rootSessionId: "shared-root",
      sessionAffinity: affinity,
      parentSessionId: undefined,
    },
    callback,
  )
const continuationInput = [
  { type: "message", role: "user", content: "hello" },
] as const
const continuationOutput = [
  {
    type: "reasoning",
    id: "server-reasoning",
    encrypted_content: "cipher",
    summary: [],
  },
  {
    type: "message",
    id: "server-message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "answer", annotations: [] }],
  },
] satisfies ResponsesResult["output"]
const continuationHistory = () => [
  ...continuationInput,
  ...continuationOutput,
  ...continuationInput,
]
const getContinuationRequestId = () =>
  requestContext.getStore()?.sessionAffinity ?? "continuation"
const sendContinuationTurn = async (
  input: ResponsesPayload["input"],
  clientSignal = new AbortController().signal,
  model = "gpt-continuation",
) =>
  collectStreamChunks(
    (await createResponses(
      { model, stream: true, input },
      {
        requestId: getContinuationRequestId(),
        initiator: "user",
        transport: "websocket",
        vision: false,
        clientSignal,
      },
    )) as AsyncIterable<unknown>,
  )

test("Copilot websocket continues text-only answers and retries a missing ID with full input", async () => {
  await withAffinity("text-only-continuation", async () => {
    const history: Array<ResponseInputItem> = [...continuationInput]
    const send = () =>
      sendContinuationTurn(history, undefined, "gpt-text-continuation")
    for (let turn = 0; turn < 3; turn++) {
      await send()
      const sent = continuationRequest(0, turn)
      if (turn === 0) expect(sent.previous_response_id).toBeUndefined()
      else {
        expect(sent.previous_response_id).toBe(`resp-${turn}`)
        expect(sent.input).toEqual(history.slice(-1))
      }
      history.push(continuationOutput[1], {
        ...continuationInput[0],
        content: `question ${turn + 1}`,
      })
    }
    MockWebSocket.continuationError = { code: "previous_response_not_found" }
    const chunks = await send()
    expect(continuationRequest(0, 3).previous_response_id).toBe("resp-3")
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(continuationRequest(1, 0).previous_response_id).toBeUndefined()
    expect(continuationRequest(1, 0).input).toEqual(history)
    expect(chunks.at(-1)?.event).toBe("response.completed")
  })
})

test("Copilot websocket continues an existing stable pool key and isolates agents", async () => {
  await withAffinity("agent-a", async () => {
    await sendContinuationTurn([...continuationInput])
    await sendContinuationTurn(continuationHistory())
  })
  expect(MockWebSocket.instances).toHaveLength(1)
  expect(continuationRequest(0, 1)).toMatchObject({
    previous_response_id: "resp-1",
    input: [...continuationInput],
  })
  await withAffinity("agent-b", () =>
    sendContinuationTurn(continuationHistory()),
  )
  expect(MockWebSocket.instances).toHaveLength(2)
  expect(continuationRequest(1, 0).previous_response_id).toBeUndefined()
})

test("Copilot cancellation drains the old stream, then reuses its socket without the stale parent", async () => {
  await withAffinity("copilot-cancel", async () => {
    await sendContinuationTurn([...continuationInput])
    MockWebSocket.autoComplete = false
    const controller = new AbortController()
    const socket = MockWebSocket.instances[0]
    const input = continuationHistory()
    const cancelled = sendContinuationTurn(input, controller.signal)
    await waitFor(() => socket.sent.length === 2)
    socket.emitMessage(
      JSON.stringify({ type: "response.created", response: { id: "resp-2" } }),
    )
    controller.abort()

    MockWebSocket.autoComplete = true
    await sendContinuationTurn(input)
    expect(socket.sent).toHaveLength(2)
    expect(socket.readyState).toBe(MockWebSocket.OPEN)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(continuationRequest(1, 0).previous_response_id).toBeUndefined()

    socket.completeLatestResponse()
    await cancelled
    await sendContinuationTurn(input)
    // The drained response replaced resp-1 as the socket's latest response.
    expect(continuationRequest(0, 2).previous_response_id).toBeUndefined()
    expect(continuationRequest(0, 2).input).toEqual(input)
    expect(MockWebSocket.instances).toHaveLength(2)
  })
})

test("a response that ends incomplete without an interruption drops the stale parent", async () => {
  await withAffinity("incomplete", async () => {
    await sendContinuationTurn([...continuationInput])
    MockWebSocket.autoComplete = false
    const socket = MockWebSocket.instances[0]
    const turn = sendContinuationTurn(continuationHistory())
    await waitFor(() => socket.sent.length === 2)
    socket.emitMessage(
      JSON.stringify({
        response: {
          ...createResponsesResult("gpt-continuation", "resp-2"),
          incomplete_details: { reason: "max_output_tokens" },
          output: continuationOutput,
          status: "incomplete",
        },
        sequence_number: 1,
        type: "response.incomplete",
      }),
    )
    await turn

    MockWebSocket.autoComplete = true
    const input = [
      ...continuationHistory(),
      ...continuationOutput,
      ...continuationInput,
    ]
    await sendContinuationTurn(input)
    expect(continuationRequest(0, 1).previous_response_id).toBe("resp-1")
    expect(continuationRequest(0, 2).previous_response_id).toBeUndefined()
    expect(continuationRequest(0, 2).input).toEqual(input)
  })
})

test.each([
  { code: "previous_response_not_found" },
  { code: "unsupported_parameter", param: "previous_response_id" },
  { code: "unknown_parameter", param: "previous_response_id" },
  { code: "invalid_request_body", param: "previous_response_id" },
])(
  "retries a rejected automatic continuation once with full input (%j)",
  async (error) => {
    await withAffinity("retry", async () => {
      await sendContinuationTurn([...continuationInput])
      MockWebSocket.continuationError = error
      const chunks = await sendContinuationTurn(continuationHistory())
      expect(chunks.some((chunk) => chunk.event === "error")).toBe(false)
    })
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(continuationRequest(0, 1).previous_response_id).toBe("resp-1")
    expect(continuationRequest(1, 0)).toMatchObject({
      input: continuationHistory(),
    })
    expect(continuationRequest(1, 0).previous_response_id).toBeUndefined()
  },
)

test.each(["response-started", "other-error"])(
  "does not replay a continuation after %s",
  async (mode) => {
    await withAffinity("no-retry", async () => {
      await sendContinuationTurn([...continuationInput])
      MockWebSocket.errorAfterCreated = mode === "response-started"
      MockWebSocket.continuationError = {
        code:
          mode === "other-error" ? "server_error" : (
            "previous_response_not_found"
          ),
      }
      const chunks = await sendContinuationTurn(continuationHistory())
      expect(chunks.some((chunk) => chunk.event === "error")).toBe(true)
    })
    expect(MockWebSocket.instances).toHaveLength(1)
  },
)

test("reconnected sockets send full history", async () => {
  await withAffinity("reconnect", async () => {
    await sendContinuationTurn([...continuationInput])
    MockWebSocket.instances[0].close()
    await sendContinuationTurn(continuationHistory())
  })
  expect(MockWebSocket.instances).toHaveLength(2)
  expect(continuationRequest(1, 0).previous_response_id).toBeUndefined()
})

test("HTTP requests keep full input even when the websocket has a continuation", async () => {
  const fetchBefore = globalThis.fetch
  try {
    await withAffinity("http", async () => {
      await sendContinuationTurn([...continuationInput])
      let body: ResponsesPayload | undefined
      globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
        body = JSON.parse(init?.body as string) as ResponsesPayload
        return Promise.resolve(
          Response.json(createResponsesResult("gpt-continuation")),
        )
      }) as typeof fetch
      await createResponses(
        {
          model: "gpt-continuation",
          input: continuationHistory(),
        },
        {
          requestId: "http",
          initiator: "user",
          transport: "http",
          vision: false,
        },
      )
      expect(body?.previous_response_id).toBeUndefined()
      expect(body?.input).toEqual(continuationHistory())
    })
  } finally {
    globalThis.fetch = fetchBefore
  }
})

// Exercise the shared interrupt-capable transport independently of Copilot.
const sendInterruptibleTurn = (
  input: ResponsesPayload["input"],
  clientSignal = new AbortController().signal,
) =>
  collectStreamChunks(
    createResponsesSafeStream(
      createContinuableResponsesWebSocketStream(
        {
          headers: {},
          payload: {
            type: "response.create",
            model: "gpt-continuation",
            input,
          },
          poolKey: `interrupt-${getContinuationRequestId()}`,
          interruptSignal: clientSignal,
          url: "wss://responses.example/responses",
        },
        {
          createChunk: (data) =>
            decodeResponsesWebSocketChunk(data, () => false),
          getTerminalDisposition: getResponsesStreamTerminalDisposition,
          maxBufferedBytes: 65536,
          maxBufferedMessages: 32,
          openErrorMessage: "open failed",
          openTimeoutMs: 100,
          poolIdleTimeoutMs: 1000,
          streamErrorMessage: "stream failed",
          streamInactivityTimeoutMs: 30000,
          terminalChunkMissingMessage: "terminal missing",
        },
        { sessionId: getContinuationRequestId(), clientSignal },
      ),
    ),
  )

const interruptedResponseId = "resp-interrupted"
const interruptedOutput = [
  {
    type: "reasoning",
    id: "interrupted-reasoning",
    encrypted_content: "interrupted-cipher",
    summary: [],
  },
] satisfies ResponsesResult["output"]
const interruptAcknowledgement = {
  type: "response.interrupt.accepted",
  response_id: interruptedResponseId,
}
const interruptedTerminal = {
  type: "response.incomplete",
  response: {
    ...createResponsesResult("gpt-continuation", interruptedResponseId),
    status: "incomplete",
    incomplete_details: { reason: "interrupted" },
    output: interruptedOutput,
  },
}
const emitInterruptibleResponseCreated = (socket: MockWebSocket) => {
  socket.emitMessage(
    JSON.stringify({
      type: "response.created",
      response: { id: interruptedResponseId },
    }),
  )
}

const startInterruptibleTurn = async () => {
  await sendInterruptibleTurn([...continuationInput])
  MockWebSocket.autoComplete = false
  const controller = new AbortController()
  const socket = MockWebSocket.instances[0]
  const input = continuationHistory()
  const stream = sendInterruptibleTurn(input, controller.signal)
  await waitFor(() => socket.sent.length === 2)
  expect(continuationRequest(0, 1).previous_response_id).toBe("resp-1")
  return { controller, socket, input, stream }
}

test.each(["acknowledgement-first", "terminal-first"] as const)(
  "interrupts on the existing socket and resumes after both events (%s)",
  async (order) => {
    await withAffinity(`interrupt-${order}`, async () => {
      const { controller, socket, input, stream } =
        await startInterruptibleTurn()
      if (order === "acknowledgement-first") {
        emitInterruptibleResponseCreated(socket)
        await delay(0)
      }
      controller.abort()
      const followup = { ...continuationInput[0], content: "follow-up" }
      const resent = sendInterruptibleTurn([
        ...input,
        ...interruptedOutput,
        followup,
      ])
      if (order === "terminal-first") {
        await delay(0)
        expect(socket.sent).toHaveLength(2)
        expect(MockWebSocket.instances).toHaveLength(1)
        emitInterruptibleResponseCreated(socket)
      }
      await waitFor(() => socket.sent.length === 3)
      expect(JSON.parse(socket.sent[2])).toEqual({
        type: "response.interrupt",
        response_id: interruptedResponseId,
        mode: "discard_partial_items",
      })

      const [first, second] =
        order === "acknowledgement-first" ?
          [interruptAcknowledgement, interruptedTerminal]
        : [interruptedTerminal, interruptAcknowledgement]
      socket.emitMessage(JSON.stringify(first))
      await delay(0)
      expect(socket.sent).toHaveLength(3)
      expect(MockWebSocket.instances).toHaveLength(1)
      socket.emitMessage(JSON.stringify(second))

      await waitFor(() => socket.sent.length === 4)
      expect(continuationRequest(0, 3)).toMatchObject({
        previous_response_id: interruptedResponseId,
        input: [followup],
      })
      socket.completeLatestResponse()
      expect((await resent).at(-1)?.data).toContain('"id":"resp-4"')
      expect((await stream).map((chunk) => chunk.event)).toEqual([
        "response.created",
        "response.incomplete",
      ])
      expect(MockWebSocket.instances).toHaveLength(1)
    })
  },
)

test.each(["rejected", "wrong-id", "timeout", "closed", "missing-id"] as const)(
  "falls back to full input when the interrupt cannot release the socket (%s)",
  async (mode) => {
    const timeoutSpy = spyOn(globalThis, "setTimeout")
    await withAffinity(`interrupt-fallback-${mode}`, async () => {
      const { controller, socket, input, stream } =
        await startInterruptibleTurn()
      if (mode !== "missing-id") emitInterruptibleResponseCreated(socket)
      controller.abort()
      if (mode !== "missing-id") await waitFor(() => socket.sent.length === 3)
      MockWebSocket.autoComplete = true
      const resent = sendInterruptibleTurn(input)
      await delay(0)
      expect(MockWebSocket.instances).toHaveLength(1)

      if (mode === "closed") socket.close()
      if (mode === "rejected")
        socket.emitMessage(
          JSON.stringify({
            ...interruptAcknowledgement,
            type: "response.interrupt.failed",
          }),
        )
      if (mode === "wrong-id")
        socket.emitMessage(
          JSON.stringify({
            ...interruptAcknowledgement,
            response_id: "resp-other",
          }),
        )
      if (mode === "timeout") {
        socket.emitMessage(JSON.stringify(interruptAcknowledgement))
        await delay(0)
      }
      if (mode === "timeout" || mode === "missing-id") {
        const deadline = timeoutSpy.mock.calls.find(([, ms]) => ms === 10_000)
        expect(deadline).toBeDefined()
        deadline![0]()
      }

      await resent
      await stream
      expect(socket.readyState).toBe(MockWebSocket.CLOSED)
      expect(socket.sent).toHaveLength(mode === "missing-id" ? 2 : 3)
      expect(MockWebSocket.instances).toHaveLength(2)
      expect(continuationRequest(1, 0).previous_response_id).toBeUndefined()
      expect(continuationRequest(1, 0).input).toEqual(input)
    }).finally(() => timeoutSpy.mockRestore())
  },
)

test("a cancelled interruption waiter releases its slot for the next request", async () => {
  await withAffinity("cancel-interrupt-waiter", async () => {
    const { controller, socket, input, stream } = await startInterruptibleTurn()
    emitInterruptibleResponseCreated(socket)
    controller.abort()
    await waitFor(() => socket.sent.length === 3)

    const waiter = new AbortController()
    const waiting = sendInterruptibleTurn(input, waiter.signal)
    await delay(0)
    waiter.abort()
    const successor = sendInterruptibleTurn([
      ...input,
      ...interruptedOutput,
      ...continuationInput,
    ])
    await delay(0)
    expect(await waiting).toEqual([])
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(socket.sent).toHaveLength(3)
    socket.emitMessage(JSON.stringify(interruptAcknowledgement))
    socket.emitMessage(JSON.stringify(interruptedTerminal))
    await waitFor(() => socket.sent.length === 4)
    expect(continuationRequest(0, 3)).toMatchObject({
      previous_response_id: interruptedResponseId,
      input: [...continuationInput],
    })
    socket.completeLatestResponse()
    await Promise.all([stream, successor])
    expect(MockWebSocket.instances).toHaveLength(1)
  })
})

test.each(["missing-client-anchor", "missing-output-anchor"] as const)(
  "sends full input directly after interruption with %s",
  async (mode) => {
    await withAffinity(`interrupt-full-${mode}`, async () => {
      const { controller, socket, input, stream } =
        await startInterruptibleTurn()
      emitInterruptibleResponseCreated(socket)
      controller.abort()
      await waitFor(() => socket.sent.length === 3)
      const followup = { ...continuationInput[0], content: "follow-up" }
      const full = [...input, followup]
      const resent = sendInterruptibleTurn(full)
      socket.emitMessage(JSON.stringify(interruptAcknowledgement))
      socket.emitMessage(
        JSON.stringify({
          ...interruptedTerminal,
          response: {
            ...interruptedTerminal.response,
            output: mode === "missing-output-anchor" ? [] : interruptedOutput,
          },
        }),
      )

      await waitFor(() => socket.sent.length === 4)
      expect(continuationRequest(0, 3).previous_response_id).toBeUndefined()
      expect(continuationRequest(0, 3).input).toEqual(full)
      socket.completeLatestResponse()
      await Promise.all([stream, resent])
      expect(MockWebSocket.instances).toHaveLength(1)
    })
  },
)

test("retries full input if the interrupted response ID is unavailable", async () => {
  await withAffinity("interrupt-continuation-miss", async () => {
    const { controller, socket, input, stream } = await startInterruptibleTurn()
    emitInterruptibleResponseCreated(socket)
    controller.abort()
    await waitFor(() => socket.sent.length === 3)

    MockWebSocket.continuationError = { code: "previous_response_not_found" }
    MockWebSocket.autoComplete = true
    const full = [...input, ...interruptedOutput, ...continuationInput]
    const resent = sendInterruptibleTurn(full)
    await delay(0)
    expect(MockWebSocket.instances).toHaveLength(1)
    socket.emitMessage(JSON.stringify(interruptAcknowledgement))
    socket.emitMessage(JSON.stringify(interruptedTerminal))

    expect((await resent).some((chunk) => chunk.event === "error")).toBe(false)
    await stream
    expect(continuationRequest(0, 3).previous_response_id).toBe(
      interruptedResponseId,
    )
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(continuationRequest(1, 0).previous_response_id).toBeUndefined()
    expect(continuationRequest(1, 0).input).toEqual(full)
  })
})

test("Responses websocket rejects a message above maxMessageBytes before sending it", async () => {
  const error = await getRejectedError(
    collectStreamChunks(
      createTestPooledStream("too-large", {
        maxMessageBytes: 500,
        payload: { model: "gpt-test", input: "x".repeat(600) },
      }),
    ),
  )

  expect(error).toBeInstanceOf(ResponsesWebSocketMessageTooLargeError)
  expect(error).toMatchObject({ code: "context_length_exceeded" })
  expect(MockWebSocket.instances).toHaveLength(0)
})

test("Responses websocket measures maxMessageBytes in UTF-8 bytes and allows an exact fit", async () => {
  const payload = { model: "gpt-test", input: "€".repeat(400) }
  const messageBytes = Buffer.byteLength(JSON.stringify(payload))
  expect(messageBytes).toBeGreaterThan(1000)

  const error = await getRejectedError(
    collectStreamChunks(
      createTestPooledStream("utf8", {
        maxMessageBytes: messageBytes - 1,
        payload,
      }),
    ),
  )
  expect(error).toBeInstanceOf(ResponsesWebSocketMessageTooLargeError)

  await collectStreamChunks(
    createTestPooledStream("exact-fit", {
      maxMessageBytes: messageBytes,
      payload,
    }),
  )
  expect(MockWebSocket.instances.flatMap((socket) => socket.sent)).toEqual([
    JSON.stringify(payload),
  ])
})

test("Responses websocket applies maxMessageBytes to the prepared payload", async () => {
  await collectStreamChunks(
    createTestPooledStream("prepared", {
      maxMessageBytes: 500,
      payload: { model: "gpt-test", input: "x".repeat(600) },
      preparePayload: () => ({ model: "gpt-test" }),
    }),
  )

  expect(MockWebSocket.instances[0]?.sent).toEqual([
    JSON.stringify({ model: "gpt-test" }),
  ])
})

test("Copilot websocket fails fast with context_length_exceeded above 16 MiB", async () => {
  const chunks = await collectStreamChunks(
    (await createResponses(
      {
        input: "x".repeat(COPILOT_RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES),
        model: "gpt-test",
        stream: true,
      },
      {
        initiator: "user",
        requestId: "request-1",
        transport: "websocket",
        vision: false,
      },
    )) as AsyncIterable<unknown>,
  )

  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.event).toBe("error")
  expect(JSON.parse(chunks[0]?.data ?? "{}")).toMatchObject({
    code: "context_length_exceeded",
    type: "error",
  })
  expect(chunks[0]?.data).toContain("exceeds the 16.0 MiB limit")
  expect(MockWebSocket.instances).toHaveLength(0)
})

test("Copilot websocket applies the 16 MiB limit to the prepared continuation delta", async () => {
  const mib = 1024 * 1024
  const firstInput = [
    {
      type: "message",
      role: "user",
      content: "x".repeat(COPILOT_RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES - mib),
    },
  ] as const
  const delta = [
    { type: "message", role: "user", content: "y".repeat(2 * mib) },
  ] as const
  const fullHistory = [...firstInput, ...continuationOutput, ...delta]

  await withAffinity("oversized-history", async () => {
    await sendContinuationTurn([...firstInput])
    const chunks = await sendContinuationTurn(fullHistory)
    expect(chunks.some((chunk) => chunk.event === "error")).toBe(false)
  })

  expect(MockWebSocket.instances).toHaveLength(1)
  expect(continuationRequest(0, 1)).toMatchObject({
    previous_response_id: "resp-1",
    input: [...delta],
  })

  const cold = await withAffinity("cold-history", () =>
    sendContinuationTurn(fullHistory),
  )
  expect(cold.map((chunk) => chunk.event)).toEqual(["error"])
  expect(JSON.parse(cold[0]?.data ?? "{}")).toMatchObject({
    code: "context_length_exceeded",
  })
  expect(MockWebSocket.instances).toHaveLength(1)
})

test.each([
  {
    name: "completion",
    mib: 17,
    status: 200,
    code: null,
    json413: false,
    failOpen: false,
  },
  {
    name: "completion when websocket open fails",
    mib: 17,
    status: 200,
    code: null,
    json413: false,
    failOpen: true,
  },
  {
    name: "plain-text HTTP 413",
    mib: 17,
    status: 413,
    code: "context_length_exceeded",
    json413: false,
    failOpen: false,
  },
  {
    name: "JSON HTTP 413 with upstream code",
    mib: 17,
    status: 413,
    code: "context_length_exceeded",
    json413: true,
    failOpen: false,
  },
  {
    name: "upstream error",
    mib: 17,
    status: 400,
    code: "invalid_request_body",
    json413: false,
    failOpen: false,
  },
  {
    name: "image limit error",
    mib: 17,
    status: 400,
    code: "invalid_prompt",
    json413: false,
    failOpen: false,
  },
  {
    name: "empty error body",
    mib: 17,
    status: 502,
    code: null,
    json413: false,
    failOpen: false,
  },
  {
    name: "size limit",
    mib: 32,
    status: 200,
    code: "context_length_exceeded",
    json413: false,
    failOpen: false,
  },
])(
  "Copilot oversized compaction handles $name",
  async ({ mib, status, code, json413, failOpen }) => {
    MockWebSocket.failOpen = failOpen
    const input: Array<ResponseInputItem> = [
      { role: "user", content: "x".repeat(mib * 1024 * 1024) },
      { type: "compaction_trigger" },
    ]
    const fetchBefore = globalThis.fetch
    const http = mock((url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.githubcopilot.com/responses")
      const body = JSON.parse(init?.body as string) as ResponsesPayload
      expect(body.input).toEqual(input)
      expect(body.stream).toBe(true)
      expect(body.previous_response_id).toBeUndefined()
      if (status === 400) {
        return Promise.resolve(
          Response.json(
            {
              error: {
                code: "invalid_request_body",
                message:
                  code === "invalid_prompt" ?
                    "Exceeded maximum number of images (50) allowed in the request."
                  : "Invalid input",
              },
            },
            { status },
          ),
        )
      }
      if (status === 413) {
        return Promise.resolve(
          json413 ?
            Response.json(
              {
                error: {
                  code: "request_too_large",
                  message: "Request body exceeds limit",
                },
              },
              { status },
            )
          : new Response("Too large", { status }),
        )
      }
      if (status === 502) {
        return Promise.resolve(new Response("", { status }))
      }

      const completion = JSON.stringify({
        type: "response.completed",
        response: createResponsesResult("gpt-test"),
      })
      return Promise.resolve(
        new Response(`event: response.completed\ndata: ${completion}\n\n`),
      )
    })
    globalThis.fetch = http as unknown as typeof fetch

    try {
      const chunks = await collectStreamChunks(
        (await createResponses(
          { input, model: "gpt-test", stream: true },
          {
            allowCompactionHttpFallback: true,
            initiator: "agent",
            requestId: "oversized-compaction",
            transport: "websocket",
            vision: false,
          },
        )) as AsyncIterable<unknown>,
      )
      expect(chunks.map((chunk) => chunk.event)).toEqual([
        status !== 200 || code ? "error" : "response.completed",
      ])
      if (status !== 200 || code) {
        const parsed = JSON.parse(chunks[0]?.data ?? "{}") as {
          code: string | null
          message: string
        }
        expect(parsed.code).toBe(code)
        if (json413) expect(parsed.message).toBe("Request body exceeds limit")
        if (status === 502) expect(parsed.message).toContain("HTTP 502")
      }
      if (mib === 32) expect(chunks[0]?.data).toContain("32.0 MiB")
      expect(http).toHaveBeenCalledTimes(mib === 32 ? 0 : 1)
      expect(MockWebSocket.instances).toHaveLength(0)
    } finally {
      globalThis.fetch = fetchBefore
    }
  },
)

test("Copilot oversized compaction keeps the original host paired with its token snapshot", async () => {
  const input: Array<ResponseInputItem> = [
    { role: "user", content: "x".repeat(17 * 1024 * 1024) },
    { type: "compaction_trigger" },
  ]
  const fetchBefore = globalThis.fetch
  const http = mock((url: string, init?: RequestInit) => {
    expect(url).toBe("https://api.enterprise-old.githubcopilot.com/responses")
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer old-copilot-token",
    )
    const completion = JSON.stringify({
      type: "response.completed",
      response: createResponsesResult("gpt-test"),
    })
    return Promise.resolve(
      new Response(`event: response.completed\ndata: ${completion}\n\n`),
    )
  })
  globalThis.fetch = http as unknown as typeof fetch

  try {
    state.copilotApiUrl = "https://api.enterprise-old.githubcopilot.com"
    state.copilotToken = "old-copilot-token"
    const stream = (await createResponses(
      { input, model: "gpt-test", stream: true },
      {
        allowCompactionHttpFallback: true,
        initiator: "agent",
        requestId: "host-snapshot",
        transport: "websocket",
        vision: false,
      },
    )) as AsyncIterable<unknown>

    // Simulate a background token refresh switching host before stream consumption.
    state.copilotApiUrl = "https://api.enterprise-new.githubcopilot.com"
    state.copilotToken = "new-copilot-token"

    const chunks = await collectStreamChunks(stream)
    expect(chunks.map((chunk) => chunk.event)).toEqual(["response.completed"])
    expect(http).toHaveBeenCalledTimes(1)
  } finally {
    globalThis.fetch = fetchBefore
  }
})

test("Copilot oversized compaction does not fall back to HTTP when previous_response_id is explicit", async () => {
  const input: Array<ResponseInputItem> = [
    { role: "user", content: "x".repeat(17 * 1024 * 1024) },
    { type: "compaction_trigger" },
  ]
  const fetchBefore = globalThis.fetch
  const http = mock(() => Promise.resolve(new Response("unexpected")))
  globalThis.fetch = http as unknown as typeof fetch

  try {
    const chunks = await collectStreamChunks(
      (await createResponses(
        {
          input,
          model: "gpt-test",
          previous_response_id: "resp-client",
          stream: true,
        },
        {
          allowCompactionHttpFallback: true,
          initiator: "agent",
          requestId: "explicit-parent",
          transport: "websocket",
          vision: false,
        },
      )) as AsyncIterable<unknown>,
    )
    expect(chunks.map((chunk) => chunk.event)).toEqual(["error"])
    expect(JSON.parse(chunks[0]?.data ?? "{}")).toMatchObject({
      code: "context_length_exceeded",
    })
    expect(chunks[0]?.data).toContain("16.0 MiB")
    expect(http).toHaveBeenCalledTimes(0)
    expect(MockWebSocket.instances).toHaveLength(0)
  } finally {
    globalThis.fetch = fetchBefore
  }
})

test("Copilot oversized compaction on a warm socket preserves the socket and falls back to HTTP on oversized delta or continuation miss", async () => {
  const mib = 1024 * 1024
  const firstInput: Array<ResponseInputItem> = [
    { role: "user", content: "x".repeat(5 * mib) },
  ]
  const oversizedDeltaCompact: Array<ResponseInputItem> = [
    ...firstInput,
    ...continuationOutput,
    { role: "user", content: "y".repeat(17 * mib) },
    { type: "compaction_trigger" },
  ]
  const fetchBefore = globalThis.fetch
  const receivedBodies: Array<ResponsesPayload> = []
  const http = mock((_url: string, init?: RequestInit) => {
    receivedBodies.push(JSON.parse(init?.body as string) as ResponsesPayload)
    const completion = JSON.stringify({
      type: "response.completed",
      response: createResponsesResult("gpt-continuation"),
    })
    return Promise.resolve(
      new Response(`event: response.completed\ndata: ${completion}\n\n`),
    )
  })
  globalThis.fetch = http as unknown as typeof fetch

  try {
    await withAffinity("warm-compaction-fallback", async () => {
      await sendContinuationTurn(firstInput)
      const fallbackChunks = await collectStreamChunks(
        (await createResponses(
          {
            input: oversizedDeltaCompact,
            model: "gpt-continuation",
            stream: true,
          },
          {
            allowCompactionHttpFallback: true,
            initiator: "agent",
            requestId: getContinuationRequestId(),
            transport: "websocket",
            vision: false,
          },
        )) as AsyncIterable<unknown>,
      )
      expect(fallbackChunks.map((chunk) => chunk.event)).toEqual([
        "response.completed",
      ])
      expect(http).toHaveBeenCalledTimes(1)
      expect(receivedBodies[0]?.previous_response_id).toBeUndefined()
      expect(receivedBodies[0]?.input).toEqual(oversizedDeltaCompact)
      // The existing pooled socket stays open and reusable after local rejection.
      expect(MockWebSocket.instances).toHaveLength(1)
      expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.OPEN)

      // On continuation miss, retry full (>16 MiB) falls back to HTTP without opening a second socket.
      const missInput: Array<ResponseInputItem> = [
        ...firstInput,
        ...continuationOutput,
        { role: "user", content: "z".repeat(12 * mib) },
        { type: "compaction_trigger" },
      ]
      MockWebSocket.continuationError = { code: "previous_response_not_found" }
      const missChunks = await collectStreamChunks(
        (await createResponses(
          {
            input: missInput,
            model: "gpt-continuation",
            stream: true,
          },
          {
            allowCompactionHttpFallback: true,
            initiator: "agent",
            requestId: getContinuationRequestId(),
            transport: "websocket",
            vision: false,
          },
        )) as AsyncIterable<unknown>,
      )
      expect(missChunks.map((chunk) => chunk.event)).toEqual([
        "response.completed",
      ])
      expect(http).toHaveBeenCalledTimes(2)
      expect(receivedBodies[1]?.previous_response_id).toBeUndefined()
      expect(receivedBodies[1]?.input).toEqual(missInput)
      expect(MockWebSocket.instances).toHaveLength(1)
    })
  } finally {
    globalThis.fetch = fetchBefore
  }
})

test("Copilot oversized compaction skips HTTP fallback when client aborts before fallback starts", async () => {
  const mib = 1024 * 1024
  const firstInput: Array<ResponseInputItem> = [
    { role: "user", content: "x".repeat(16 * mib - mib) },
  ]
  const oversizedDeltaCompact: Array<ResponseInputItem> = [
    ...firstInput,
    ...continuationOutput,
    { role: "user", content: "y".repeat(18 * mib) },
    { type: "compaction_trigger" },
  ]
  const fetchBefore = globalThis.fetch
  const http = mock(() => Promise.resolve(new Response("unexpected")))
  globalThis.fetch = http as unknown as typeof fetch

  try {
    await withAffinity("abort-before-fallback", async () => {
      await sendContinuationTurn(firstInput)
      const controller = new AbortController()
      const stream = (await createResponses(
        {
          input: oversizedDeltaCompact,
          model: "gpt-continuation",
          stream: true,
        },
        {
          allowCompactionHttpFallback: true,
          clientSignal: controller.signal,
          initiator: "agent",
          requestId: getContinuationRequestId(),
          transport: "websocket",
          vision: false,
        },
      )) as AsyncIterable<unknown>
      const iterator = stream[Symbol.asyncIterator]()
      const firstChunk = iterator.next()
      // Abort while runPooledWebSocketRequest is suspended on the pooled socket promise.
      controller.abort()
      expect(await firstChunk).toEqual({ done: true, value: undefined })
      expect(http).toHaveBeenCalledTimes(0)
    })
  } finally {
    globalThis.fetch = fetchBefore
  }
})

test("Copilot preserves the pooled checkpoint after a local oversized delta rejection", async () => {
  const mib = 1024 * 1024
  const firstInput: Array<ResponseInputItem> = [
    { role: "user", content: "x".repeat(15 * mib) },
  ]
  const inputWithDelta = (size: number): Array<ResponseInputItem> => [
    ...firstInput,
    ...continuationOutput,
    { role: "user", content: "y".repeat(size * mib) },
  ]

  await withAffinity("after-size-rejection", async () => {
    await sendContinuationTurn(firstInput)
    const rejected = await sendContinuationTurn(inputWithDelta(17))
    expect(rejected[0]?.data).toContain("context_length_exceeded")
    expect(MockWebSocket.instances[0].sent).toHaveLength(1)

    const compactInput: Array<ResponseInputItem> = [
      ...inputWithDelta(2),
      { type: "compaction_trigger" },
    ]
    await collectStreamChunks(
      (await createResponses(
        { input: compactInput, model: "gpt-continuation", stream: true },
        {
          allowCompactionHttpFallback: true,
          initiator: "agent",
          requestId: getContinuationRequestId(),
          transport: "websocket",
          vision: false,
        },
      )) as AsyncIterable<unknown>,
    )
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(continuationRequest(0, 1)).toMatchObject({
      previous_response_id: "resp-1",
      input: compactInput.slice(-2),
    })
  })
})

test("evicts least recently used idle pooled websockets when maxIdleConnections is exceeded and closes all on shutdown", async () => {
  let maxObservedActiveRequests = 0
  const runPooledTurn = async (poolKey: string, maxIdleConnections: number) => {
    const stream = createPooledWebSocketStream(
      {
        headers: {},
        payload: { model: "gpt-test" },
        poolKey,
        url: "wss://api.githubcopilot.com/responses",
      },
      {
        createChunk: (data) => {
          maxObservedActiveRequests = Math.max(
            maxObservedActiveRequests,
            getResponsesWebSocketPoolDiagnostics().activeRequests,
          )
          const parsed = JSON.parse(data) as { type?: string }
          return { data, event: parsed.type }
        },
        getTerminalDisposition: (chunk) =>
          chunk.event === "response.completed" ? "reuse" : "continue",
        maxBufferedBytes: 1024 * 64,
        maxBufferedMessages: 32,
        maxIdleConnections,
        openErrorMessage: "open error",
        openTimeoutMs: 500,
        poolIdleTimeoutMs: 60_000,
        streamErrorMessage: "stream error",
        streamInactivityTimeoutMs: 500,
        terminalChunkMissingMessage: "missing terminal",
      },
    )
    await collectStreamChunks(stream)
  }

  try {
    await runPooledTurn("lru-a", 2)
    await runPooledTurn("lru-b", 2)
    // Touch lru-a so lru-b becomes the least recently used idle connection.
    await runPooledTurn("lru-a", 2)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(MockWebSocket.instances[0].readyState).toBe(MockWebSocket.OPEN)
    expect(MockWebSocket.instances[1].readyState).toBe(MockWebSocket.OPEN)
    expect(maxObservedActiveRequests).toBe(1)
    expect(getResponsesWebSocketPoolDiagnostics()).toMatchObject({
      activeRequests: 0,
      idleConnections: 2,
      totalPooledRequests: 3,
    })

    // Adding a third idle socket evicts lru-b (instances[1]), keeping lru-a and lru-c open.
    await runPooledTurn("lru-c", 2)
    expect(MockWebSocket.instances).toHaveLength(3)
    expect(MockWebSocket.instances[0].readyState).toBe(MockWebSocket.OPEN)
    expect(MockWebSocket.instances[1].readyState).toBe(MockWebSocket.CLOSED)
    expect(MockWebSocket.instances[2].readyState).toBe(MockWebSocket.OPEN)

    // maxIdleConnections = 0 closes the connection immediately after completion.
    await runPooledTurn("lru-zero", 0)
    expect(MockWebSocket.instances[3].readyState).toBe(MockWebSocket.CLOSED)

    // Shutdown cleanup closes all remaining pooled sockets.
    closeAllPooledWebSockets()
    expect(MockWebSocket.instances[0].readyState).toBe(MockWebSocket.CLOSED)
    expect(MockWebSocket.instances[2].readyState).toBe(MockWebSocket.CLOSED)
    expect(getResponsesWebSocketPoolDiagnostics()).toMatchObject({
      activeRequests: 0,
      idleConnections: 0,
      totalPooledRequests: 0,
    })
  } finally {
    closeAllPooledWebSockets()
  }
})
