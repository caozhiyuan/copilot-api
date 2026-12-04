import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { Hono } from "hono"

import type { ResolvedProviderConfig } from "~/lib/config"
import type { GoogleContent } from "~/lib/types/google"
import type { ResponsesPayload, ResponsesResult } from "~/lib/types/responses"
import { encodeMessagesCompaction } from "~/routes/responses/messages-translation"
import { COMPACTION_REPLAY_PROMPT } from "~/routes/responses/messages-translation/constants"

type ListenerEvent = {
  data?: string
  error?: unknown
  message?: string
}

type Listener = (event: ListenerEvent) => void

const { requestContext } = await import("~/lib/http/request-context")
const originalFetch = globalThis.fetch
const originalSetTimeout = globalThis.setTimeout

class MockWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static autoComplete = true
  static failOpenForAccounts = new Set<string>()
  static instances: Array<MockWebSocket> = []
  static responseError: { message: string; statusCode: number } | null = null
  static responseErrorForAccounts = new Map<
    string,
    {
      code?: string
      headers?: Record<string, string>
      message: string
      metadataHeaders?: Record<string, string>
      preFrames?: Array<object>
      statusCode: number
    }
  >()
  static responseMetadataHeaders: Record<string, unknown> | null = null
  static responseFrames: Array<string> | null = null

  readonly sent: Array<string> = []
  readonly init: { dispatcher?: unknown; headers?: Record<string, string> }
  readonly url: string
  readyState = MockWebSocket.CONNECTING

  private readonly listeners = new Map<string, Set<Listener>>()

  constructor(
    url: string,
    init: { dispatcher?: unknown; headers?: Record<string, string> },
  ) {
    this.init = init
    this.url = url
    MockWebSocket.instances.push(this)

    const accountId = init.headers?.["chatgpt-account-id"] ?? ""
    originalSetTimeout(() => {
      if (MockWebSocket.failOpenForAccounts.has(accountId)) {
        this.readyState = MockWebSocket.CLOSED
        this.emit("error", { message: "connect failed" })
        this.emit("close", {})
        return
      }
      this.readyState = MockWebSocket.OPEN
      this.emit("open", {})
    }, 0)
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
      originalSetTimeout(() => {
        this.completeLatestResponse()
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

  emitMessage(frame: object): void {
    this.emit("message", { data: JSON.stringify(frame) })
  }

  completeLatestResponse(): void {
    const latestSent = this.sent.at(-1)
    if (!latestSent) {
      throw new Error("No websocket request to complete")
    }

    const parsed = JSON.parse(latestSent) as { model: string }
    const accountId = this.init.headers?.["chatgpt-account-id"] ?? ""
    const accountError = MockWebSocket.responseErrorForAccounts.get(accountId)
    if (accountError) {
      if (accountError.metadataHeaders) {
        this.emit("message", {
          data: JSON.stringify({
            type: "codex.response.metadata",
            headers: accountError.metadataHeaders,
          }),
        })
      }
      if (accountError.preFrames) {
        for (const frame of accountError.preFrames) {
          this.emit("message", {
            data: JSON.stringify(frame),
          })
        }
      }
      this.emit("message", {
        data: JSON.stringify({
          error: {
            code: accountError.code,
            message: accountError.message,
          },
          ...(accountError.headers ? { headers: accountError.headers } : {}),
          status_code: accountError.statusCode,
          type: "error",
        }),
      })
      return
    }
    if (MockWebSocket.responseError) {
      this.emit("message", {
        data: JSON.stringify({
          error: { message: MockWebSocket.responseError.message },
          status_code: MockWebSocket.responseError.statusCode,
          type: "error",
        }),
      })
      return
    }

    if (MockWebSocket.responseMetadataHeaders) {
      this.emit("message", {
        data: JSON.stringify({
          type: "codex.rate_limits",
          plan_type: "plus",
        }),
      })
      this.emit("message", {
        data: JSON.stringify({
          type: "test.pre_response",
        }),
      })
      this.emit("message", {
        data: JSON.stringify({
          type: "codex.response.metadata",
          headers: MockWebSocket.responseMetadataHeaders,
        }),
      })
    }
    if (MockWebSocket.responseFrames) {
      for (const data of MockWebSocket.responseFrames) {
        this.emit("message", { data })
      }
      return
    }
    this.emit("message", {
      data: JSON.stringify({
        type: "response.created",
      }),
    })
    if (parsed.model === "gpt-continuation") {
      for (const [outputIndex, item] of continuationOutput.entries()) {
        this.emit("message", {
          data: JSON.stringify({
            type: "response.output_item.done",
            sequence_number: outputIndex + 1,
            output_index: outputIndex,
            item,
          }),
        })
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

  destroy(): void {
    /* ignore */
  }
}

class MockProxyAgent extends MockAgent {
  readonly proxyUrl: string

  constructor(proxyUrl: string) {
    super()
    this.proxyUrl = proxyUrl
  }
}

const setGlobalDispatcherMock = mock((_dispatcher: unknown) => {})
const fetchMock = mock((_url: string | URL | Request, _init?: RequestInit) =>
  Promise.resolve(new Response("unexpected http", { status: 500 })),
)
const actualUndici = await import("undici")
const originalWebSocket = globalThis.WebSocket

await mock.module("undici", () => ({
  ...actualUndici,
  Agent: MockAgent,
  ProxyAgent: MockProxyAgent,
  setGlobalDispatcher: setGlobalDispatcherMock,
  WebSocket: MockWebSocket,
}))

const { state } = await import("~/lib/state")
const { traceIdMiddleware } = await import("~/lib/http/trace")
const { googleRoutes } = await import("~/routes/google/route")
const { googleHandlerDependencies } = await import("~/routes/google/handler")
const { providerMessagesHandlerDependencies } = await import(
  "~/routes/provider/messages/handler"
)
const { codexResponsesDependencies, forwardCodexResponses } = await import(
  "~/services/codex/create-responses"
)
const { providerResponsesRoutes } = await import(
  "~/routes/provider/responses/route"
)
const { responsesRoutes } = await import("~/routes/responses/route")
const { responsesHandlerDependencies } = await import(
  "~/routes/responses/handler"
)
const { providerResponsesHandlerDependencies } = await import(
  "~/routes/provider/responses/handler"
)

const originalState = {
  codexAccessToken: state.codexAccessToken,
  codexAccountId: state.codexAccountId,
}
const originalIsResponsesApiWebSocketEnabled =
  codexResponsesDependencies.isResponsesApiWebSocketEnabled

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

const mockFetchJsonResponse = (body: unknown): void => {
  fetchMock.mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        status: 200,
      }),
    ),
  )
}

const { UpstreamCooldownTracker } = await import(
  "~/lib/providers/upstream-cooldown"
)
const originalListCodexFailoverAccountIds =
  codexResponsesDependencies.listCodexFailoverAccountIds
const originalResolveCodexAuthForAccount =
  codexResponsesDependencies.resolveCodexAuthForAccount
const originalCooldownTracker = codexResponsesDependencies.cooldownTracker

beforeEach(() => {
  globalThis.WebSocket = MockWebSocket as unknown as typeof globalThis.WebSocket
  MockWebSocket.autoComplete = true
  MockWebSocket.failOpenForAccounts.clear()
  MockWebSocket.instances = []
  MockWebSocket.responseError = null
  MockWebSocket.responseErrorForAccounts.clear()
  MockWebSocket.responseMetadataHeaders = null
  MockWebSocket.responseFrames = null
  // Other test files mock ~/lib/config with websockets disabled, and Bun keeps
  // module mocks for the whole run, so pin the configured transport here.
  codexResponsesDependencies.isResponsesApiWebSocketEnabled = () => true
  codexResponsesDependencies.listCodexFailoverAccountIds =
    originalListCodexFailoverAccountIds
  codexResponsesDependencies.resolveCodexAuthForAccount =
    originalResolveCodexAuthForAccount
  codexResponsesDependencies.cooldownTracker = new UpstreamCooldownTracker()
  state.codexAccessToken = "codex-token"
  state.codexAccountId = "codex-account"
  fetchMock.mockClear()
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
    fetchMock as unknown as typeof fetch
})

afterEach(() => {
  globalThis.WebSocket = originalWebSocket
  for (const websocket of MockWebSocket.instances) {
    websocket.close()
  }

  codexResponsesDependencies.isResponsesApiWebSocketEnabled =
    originalIsResponsesApiWebSocketEnabled
  codexResponsesDependencies.listCodexFailoverAccountIds =
    originalListCodexFailoverAccountIds
  codexResponsesDependencies.resolveCodexAuthForAccount =
    originalResolveCodexAuthForAccount
  codexResponsesDependencies.cooldownTracker = originalCooldownTracker
  state.codexAccessToken = originalState.codexAccessToken
  state.codexAccountId = originalState.codexAccountId
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
})

test("forwardCodexResponses falls back to HTTP for non-streaming responses", async () => {
  mockFetchJsonResponse(createResponsesResult("gpt-5.4", "resp-http"))
  const downstream = new AbortController()

  const response = await forwardCodexResponses(
    {
      input: "hello",
      model: "gpt-5.4",
    },
    new Headers({
      "content-type": "application/json",
      "x-codex-routing-hint": "model=stale-model",
    }),
    undefined,
    {
      clientSignal: downstream.signal,
      transport: "websocket",
    },
  )

  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(response).toMatchObject({
    id: "resp-http",
    model: "gpt-5.4",
    status: "completed",
  })
  expect(MockWebSocket.instances).toHaveLength(0)

  const request = fetchMock.mock.calls[0]?.[0]
  const requestInit = fetchMock.mock.calls[0]?.[1]
  if (typeof request !== "string") {
    throw new Error("Expected codex HTTP request URL to be a string")
  }
  if (typeof requestInit?.body !== "string") {
    throw new Error("Expected codex HTTP request body to be a string")
  }

  expect(request).toBe("https://chatgpt.com/backend-api/codex/responses")
  expect(requestInit?.method).toBe("POST")
  expect(new Headers(requestInit.headers).get("x-codex-routing-hint")).toBe(
    "model=gpt-5.4",
  )
  expect(requestInit?.signal).toBeInstanceOf(AbortSignal)
  expect(requestInit?.signal?.aborted).toBe(false)

  const payload = JSON.parse(requestInit.body) as {
    model?: string
    store?: boolean
    stream?: boolean
    type?: string
  }
  expect(payload).toMatchObject({
    model: "gpt-5.4",
    store: false,
  })
  expect(payload.stream).toBeUndefined()
  expect(payload.type).toBeUndefined()

  expect(response).toMatchObject({
    id: "resp-http",
    model: "gpt-5.4",
    status: "completed",
  })
  downstream.abort()
  expect(requestInit?.signal?.aborted).toBe(false)
})

test("Codex HTTP routes using the requested model and service tier", async () => {
  mockFetchJsonResponse(createResponsesResult("gpt-5.3-codex"))

  await forwardCodexResponses(
    { model: "gpt-5.3-codex", service_tier: "priority" },
    new Headers({ "x-codex-routing-hint": "model=stale-model;tier=default" }),
    undefined,
    { transport: "http" },
  )

  expect(fetchMock).toHaveBeenCalledTimes(1)
  const requestInit = fetchMock.mock.calls[0]?.[1]
  expect(new Headers(requestInit?.headers).get("x-codex-routing-hint")).toBe(
    "model=gpt-5.3-codex;tier=priority",
  )
  expect(requestInit?.body).toContain('"service_tier":"priority"')
})

test("forwardCodexResponses moves system input messages into instructions for HTTP requests", async () => {
  mockFetchJsonResponse(createResponsesResult("gpt-5.4", "resp-http-system"))

  await forwardCodexResponses(
    {
      input: [
        { role: "system", content: "follow the repo style" },
        { role: "user", content: "hello" },
      ],
      instructions: null,
      model: "gpt-5.4",
    },
    new Headers({
      "content-type": "application/json",
    }),
  )

  expect(fetchMock).toHaveBeenCalledTimes(1)

  const requestInit = fetchMock.mock.calls[0]?.[1]
  if (typeof requestInit?.body !== "string") {
    throw new Error("Expected codex HTTP request body to be a string")
  }

  const payload = JSON.parse(requestInit.body) as {
    input?: Array<{ content?: string; role?: string }>
    instructions?: string | null
  }

  expect(payload.instructions).toBe("follow the repo style")
  expect(payload.input).toEqual([{ role: "user", content: "hello" }])
})

test("forwardCodexResponses returns HTTP event streams when stream=true", async () => {
  fetchMock.mockImplementation(() => {
    return Promise.resolve(
      new Response(
        [
          "event: response.completed",
          `data: ${JSON.stringify({
            response: createResponsesResult("gpt-5.4", "resp-http-stream"),
            sequence_number: 1,
            type: "response.completed",
          })}`,
          "",
          "data: [DONE]",
          "",
        ].join("\n"),
        {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
          },
          status: 200,
        },
      ),
    )
  })

  const response = await forwardCodexResponses(
    {
      input: "hello",
      model: "gpt-5.4",
      stream: true,
    },
    new Headers({
      accept: "text/event-stream",
      "content-type": "application/json",
    }),
    undefined,
    {
      transport: "http",
    },
  )

  const chunks = await collectStreamChunks(response as AsyncIterable<unknown>)

  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(
    new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get(
      "x-codex-routing-hint",
    ),
  ).toBe("model=gpt-5.4")
  expect(MockWebSocket.instances).toHaveLength(0)
  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.event).toBe("response.completed")
  expect(chunks[0]?.data).toContain('"type":"response.completed"')
})

test("forwardCodexResponses cancels and unlocks an HTTP body after a terminal event", async () => {
  let cancelledBodies = 0
  const upstreamBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          [
            "event: response.completed",
            `data: ${JSON.stringify({
              response: createResponsesResult("gpt-5.4", "resp-http-terminal"),
              sequence_number: 1,
              type: "response.completed",
            })}`,
            "",
            "",
          ].join("\n"),
        ),
      )
    },
    cancel() {
      cancelledBodies += 1
    },
  })
  fetchMock.mockImplementation(() =>
    Promise.resolve(
      new Response(upstreamBody, {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
        },
        status: 200,
      }),
    ),
  )

  const response = await forwardCodexResponses(
    {
      input: "hello",
      model: "gpt-5.4",
      stream: true,
    },
    new Headers({ accept: "text/event-stream" }),
    undefined,
    { transport: "http" },
  )

  const chunks: Array<{ data?: string; event?: string }> = []
  for await (const chunk of response as AsyncIterable<{
    data?: string
    event?: string
  }>) {
    chunks.push(chunk)
    break
  }

  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.event).toBe("response.completed")
  expect(cancelledBodies).toBe(1)
  expect(upstreamBody.locked).toBe(false)
})

test("forwardCodexResponses preserves response lifecycle events", async () => {
  const response = await forwardCodexResponses(
    {
      input: "hello",
      model: "gpt-5.4",
      stream: true,
    },
    new Headers(),
    undefined,
    {
      transport: "websocket",
    },
  )

  expect(fetchMock).not.toHaveBeenCalled()
  const chunks = await collectStreamChunks(response as AsyncIterable<unknown>)

  expect(MockWebSocket.instances).toHaveLength(1)
  expect(chunks.map((chunk) => chunk.event)).toEqual([
    "response.created",
    "response.completed",
  ])
})

test("Codex reuses a thread across client metadata changes and refreshes send metadata", async () => {
  const now = spyOn(Date, "now").mockReturnValue(1_000)
  const clientMetadata = {
    existing: "preserved",
    "x-codex-ws-stream-request-start-ms": "stale",
  }
  const headers = new Headers({
    "user-agent": "CoDeX-tui/0.155.1 (Linux)",
    "thread-id": "thread-1",
    "x-openai-internal-codex-responses-lite": "false",
    "x-codex-turn-state": "turn-state-websocket-123",
    "x-codex-routing-hint": "model=stale-model",
  })

  try {
    for (const sendTime of [2_000, 4_000]) {
      headers.set("x-client-request-id", `request-${sendTime}`)
      headers.set("session-id", `session-${sendTime}`)
      headers.set("x-codex-window-id", `window-${sendTime}`)
      if (sendTime === 4_000) {
        headers.set("user-agent", "codex-desktop/1.0")
        headers.set("version", "1.0")
      }
      const response = await forwardCodexResponses(
        {
          client_metadata: clientMetadata,
          input: "hello",
          model: "gpt-5.4",
          service_tier: "priority",
          stream: true,
        },
        headers,
        undefined,
        { transport: "websocket" },
      )
      now.mockReturnValue(sendTime)
      await collectStreamChunks(response as AsyncIterable<unknown>)
    }

    expect(MockWebSocket.instances).toHaveLength(1)
    const websocket = MockWebSocket.instances[0]
    expect(websocket?.init.headers?.version).toBe("0.155.1")
    expect(websocket?.init.headers?.["x-codex-routing-hint"]).toBe(
      "model=gpt-5.4;tier=priority",
    )
    expect(websocket?.init.headers).not.toHaveProperty(
      "x-openai-internal-codex-responses-lite",
    )
    expect(websocket?.init.headers).not.toHaveProperty("x-codex-turn-state")
    expect(websocket?.sent).toHaveLength(2)
    const sent = websocket?.sent.map(
      (data) => JSON.parse(data) as ResponsesPayload,
    )
    expect(sent?.map((payload) => payload.client_metadata)).toEqual([
      {
        existing: "preserved",
        "x-codex-ws-stream-request-start-ms": "2000",
        ws_request_header_x_openai_internal_codex_responses_lite: "false",
      },
      {
        existing: "preserved",
        "x-codex-ws-stream-request-start-ms": "4000",
        ws_request_header_x_openai_internal_codex_responses_lite: "false",
      },
    ])
    expect(clientMetadata["x-codex-ws-stream-request-start-ms"]).toBe("stale")
  } finally {
    now.mockRestore()
  }
})

test("Antigravity Gemini turns reuse Codex websockets by cascade ID", async () => {
  const model = "gpt-5.4"
  const provider: ResolvedProviderConfig = {
    name: "codex",
    type: "openai-responses",
    baseUrl: "https://chatgpt.example/backend-api",
    apiKey: "",
    authType: "oauth2",
    models: { [model]: {} },
  }
  const originalGoogleResolver = googleHandlerDependencies.resolveProviderConfig
  const originalMessagesResolver =
    providerMessagesHandlerDependencies.resolveProviderConfig
  googleHandlerDependencies.resolveProviderConfig = () =>
    Promise.resolve(provider)
  providerMessagesHandlerDependencies.resolveProviderConfig = () =>
    Promise.resolve(provider)
  MockWebSocket.responseFrames = [
    JSON.stringify({ type: "response.created" }),
    JSON.stringify({
      type: "response.completed",
      response: {
        ...createResponsesResult(model, "resp-agy"),
        output: [
          {
            id: "msg-agy",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "answer", annotations: [] }],
          },
        ],
      },
    }),
  ]
  const root = "0058a47c-39ed-4dca-91ab-f9ad1e68e524"
  const child = "5fe81afd-2716-4933-8381-072aed9753d4"
  const first: GoogleContent = { role: "user", parts: [{ text: "hello" }] }
  const next: GoogleContent = { role: "user", parts: [{ text: "continue" }] }
  const app = new Hono()
  app.use(traceIdMiddleware)
  app.route("/v1beta/models", googleRoutes)

  const request = async (
    cascadeId: string | undefined,
    contents: Array<GoogleContent> = [first],
    userAgent = "antigravity/cli/1.5.16 (aidev_client; auth_method=gateway)",
  ) => {
    const response = await app.request(
      `/v1beta/models/codex/${model}:generateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": userAgent,
        },
        body: JSON.stringify({
          contents,
          labels: { cascade_id: cascadeId, root_cascade_id: root },
          tools: [{ functionDeclarations: [{ name: "inspect" }] }],
        }),
      },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      candidates: [{ content: { parts: [{ text: "answer" }] } }],
    })
  }

  try {
    await request(root)
    await request(child)
    await request(
      root,
      [first, { role: "model", parts: [{ text: "answer" }] }, next],
      "Antigravity/1.5.16",
    )
    await request(undefined)

    expect(MockWebSocket.instances.map(({ sent }) => sent.length)).toEqual([
      2, 1, 1,
    ])
    const [rootSocket, childSocket] = MockWebSocket.instances
    const childPayload = JSON.parse(childSocket.sent[0]) as ResponsesPayload
    expect(childPayload.prompt_cache_key).toBe(root)
    expect(childPayload.previous_response_id).toBeUndefined()
    const continued = JSON.parse(rootSocket.sent[1]) as ResponsesPayload
    expect(continued.previous_response_id).toBe("resp-agy")
    expect(continued.input).toHaveLength(1)
  } finally {
    googleHandlerDependencies.resolveProviderConfig = originalGoogleResolver
    providerMessagesHandlerDependencies.resolveProviderConfig =
      originalMessagesResolver
  }
})

test("Gemini SSE falls back when the primary Codex websocket returns an early 429", async () => {
  const { getConfig } = await import("~/lib/config")
  const config = getConfig()
  const originalModelMappings = config.modelMappings
  const originalGoogleResolver = googleHandlerDependencies.resolveProviderConfig
  const originalMessagesResolver =
    providerMessagesHandlerDependencies.resolveProviderConfig
  const providers: Record<string, ResolvedProviderConfig> = {
    codex: {
      name: "codex",
      type: "openai-responses",
      baseUrl: "https://chatgpt.example/backend-api",
      apiKey: "",
      authType: "oauth2",
    },
    backup: {
      name: "backup",
      type: "anthropic",
      baseUrl: "https://backup.example",
      apiKey: "backup-key",
      authType: "x-api-key",
    },
  }
  const resolveProviderConfig = (name: string) =>
    Promise.resolve(providers[name] ?? null)

  try {
    config.modelMappings = {
      ...originalModelMappings,
      "gemini-failover": ["codex/gpt-5.4", "backup/backup-model"],
    }
    googleHandlerDependencies.resolveProviderConfig = resolveProviderConfig
    providerMessagesHandlerDependencies.resolveProviderConfig =
      resolveProviderConfig
    MockWebSocket.responseErrorForAccounts.set("codex-account", {
      code: "rate_limit_exceeded",
      message: "Codex rate limited",
      statusCode: 429,
    })
    mockFetchJsonResponse({
      id: "msg-backup",
      type: "message",
      role: "assistant",
      model: "backup-model",
      content: [{ type: "text", text: "answer from backup" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    })

    const app = new Hono()
    app.use(traceIdMiddleware)
    app.route("/v1beta/models", googleRoutes)
    const response = await app.request(
      "/v1beta/models/gemini-failover:streamGenerateContent?alt=sse",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
        }),
      },
    )

    expect(response.status).toBe(200)
    expect(await response.text()).toContain("answer from backup")
    expect(response.headers.get("x-upstream-provider")).toBe("backup")
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  } finally {
    config.modelMappings = originalModelMappings
    googleHandlerDependencies.resolveProviderConfig = originalGoogleResolver
    providerMessagesHandlerDependencies.resolveProviderConfig =
      originalMessagesResolver
  }
})

test("provider Responses forwards Codex websocket metadata as HTTP headers", async () => {
  const originalResolveProviderConfig =
    providerResponsesHandlerDependencies.resolveProviderConfig
  MockWebSocket.responseMetadataHeaders = {
    "content-type": "application/unsafe",
    "proxy-authenticate": "Basic",
    "x-codex-safety-buffering-enabled": "true",
    "x-codex-safety-buffering-faster-model": "gpt-5.6-luna",
    "x-codex-turn-state": "turn-state-websocket-123",
    "x-models-etag": 'W/"cc84b142c478d2fdd3d1257f1a8eefc2"',
    "x-custom-metadata": "forward-me",
  }
  const instructions = "x".repeat(256 * 1024)
  const frames = [
    "response.created",
    "response.in_progress",
    "response.completed",
  ].map(
    (type, sequence_number) =>
      ` ${JSON.stringify({
        type,
        sequence_number,
        response: {
          ...createResponsesResult("gpt-5.4"),
          instructions,
          status: type === "response.completed" ? "completed" : "in_progress",
        },
      })} `,
  )
  MockWebSocket.responseFrames = frames
  providerResponsesHandlerDependencies.resolveProviderConfig = () =>
    Promise.resolve({
      apiKey: "",
      authType: "oauth2",
      baseUrl: "https://chatgpt.example/backend-api",
      models: { "gpt-5.4": {} },
      name: "codex",
      type: "openai-responses",
    })

  const parseSpy = spyOn(JSON, "parse")
  try {
    const app = new Hono()
    app.use(traceIdMiddleware)
    app.route("/:provider/v1/responses", providerResponsesRoutes)
    const response = await app.request("/codex/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-5.4",
        stream: true,
      }),
      headers: {
        "content-type": "application/json",
        "thread-id": "large-lifecycle",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("x-codex-turn-state")).toBe(
      "turn-state-websocket-123",
    )
    expect(response.headers.get("x-codex-safety-buffering-enabled")).toBe(
      "true",
    )
    expect(response.headers.get("x-codex-safety-buffering-faster-model")).toBe(
      "gpt-5.6-luna",
    )
    expect(response.headers.get("x-custom-metadata")).toBe("forward-me")
    expect(response.headers.get("proxy-authenticate")).toBeNull()
    expect(response.headers.get("content-type")).toContain("text/event-stream")

    const body = await response.text()
    const rateLimitsIndex = body.indexOf("codex.rate_limits")
    const preResponseIndex = body.indexOf("test.pre_response")
    const responseCreatedIndex = body.indexOf("response.created")
    const responseCompletedIndex = body.indexOf("response.completed")
    expect(rateLimitsIndex).toBeGreaterThanOrEqual(0)
    expect(preResponseIndex).toBeGreaterThan(rateLimitsIndex)
    expect(responseCreatedIndex).toBeGreaterThan(preResponseIndex)
    expect(responseCompletedIndex).toBeGreaterThan(responseCreatedIndex)
    expect(body).toContain("response.completed")
    expect(body).not.toContain("codex.response.metadata")
    for (const data of frames) {
      expect(body).toContain(`data: ${data}\n`)
      expect(
        parseSpy.mock.calls.filter(([input]) => input === data),
      ).toHaveLength(1)
    }
  } finally {
    parseSpy.mockRestore()
    providerResponsesHandlerDependencies.resolveProviderConfig =
      originalResolveProviderConfig
  }
})

test("provider Responses handles a first Codex websocket error without metadata", async () => {
  const originalResolveProviderConfig =
    providerResponsesHandlerDependencies.resolveProviderConfig
  MockWebSocket.responseError = {
    message: "Codex quota exceeded",
    statusCode: 429,
  }
  providerResponsesHandlerDependencies.resolveProviderConfig = () =>
    Promise.resolve({
      apiKey: "",
      authType: "oauth2",
      baseUrl: "https://chatgpt.example/backend-api",
      models: { "gpt-5.4": {} },
      name: "codex",
      type: "openai-responses",
    })

  try {
    const app = new Hono()
    app.route("/:provider/v1/responses", providerResponsesRoutes)
    const response = await app.request("/codex/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-5.4",
        stream: true,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({
      error: { message: "Codex quota exceeded" },
    })
  } finally {
    providerResponsesHandlerDependencies.resolveProviderConfig =
      originalResolveProviderConfig
  }
})

test("Codex auto-review replays a Messages-backed model's compaction as text over websocket", async () => {
  const originalResolveProviderConfig =
    providerResponsesHandlerDependencies.resolveProviderConfig
  const originalResolveMappedModelTargets =
    responsesHandlerDependencies.resolveMappedModelTargets
  providerResponsesHandlerDependencies.resolveProviderConfig = () =>
    Promise.resolve({
      apiKey: "",
      authType: "oauth2",
      baseUrl: "https://chatgpt.example/backend-api",
      models: { "codex-auto-review": {} },
      name: "codex",
      type: "openai-responses",
    })
  responsesHandlerDependencies.resolveMappedModelTargets = (model) => [
    model === "codex-auto-review" ? "codex/codex-auto-review" : model,
  ]
  const summary =
    "The user approved reading src/main.ts. DeepSeek is inspecting the gateway."
  const review = { role: "developer", content: "Review the pending file read" }
  const action = { role: "user", content: "Get-Content src/main.ts" }

  try {
    const app = new Hono()
    app.route("/responses", responsesRoutes)
    const response = await app.request("/responses", {
      body: JSON.stringify({
        model: "codex-auto-review",
        reasoning: { context: "all_turns", effort: "high" },
        stream: true,
        input: [
          review,
          {
            type: "compaction",
            id: "cmp-deepseek",
            encrypted_content: encodeMessagesCompaction(summary),
          },
          action,
        ],
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-tui/0.167.0",
        "x-openai-internal-codex-responses-lite": "true",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(await response.text()).toContain("response.completed")
    expect(fetchMock).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toHaveLength(1)
    const sent = JSON.parse(
      MockWebSocket.instances[0].sent[0],
    ) as ResponsesPayload
    expect(sent.model).toBe("codex-auto-review")
    expect(sent.reasoning?.context).toBe("all_turns")
    expect(sent.input).toEqual([
      review,
      {
        type: "message",
        role: "user",
        content: `${COMPACTION_REPLAY_PROMPT}${summary}`,
      },
      action,
    ])
    expect(sent.input).not.toContainEqual(
      expect.objectContaining({ type: "compaction" }),
    )
  } finally {
    providerResponsesHandlerDependencies.resolveProviderConfig =
      originalResolveProviderConfig
    responsesHandlerDependencies.resolveMappedModelTargets =
      originalResolveMappedModelTargets
  }
})

test("forwardCodexResponses emits an error event when the websocket closes without a terminal response", async () => {
  MockWebSocket.autoComplete = false

  const response = await forwardCodexResponses(
    {
      input: "hello",
      model: "gpt-5.4",
      stream: true,
    },
    new Headers(),
    undefined,
    {
      transport: "websocket",
    },
  )

  expect(fetchMock).not.toHaveBeenCalled()

  const chunksPromise = collectStreamChunks(response as AsyncIterable<unknown>)

  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  MockWebSocket.instances[0]?.close()

  const chunks = await chunksPromise

  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.event).toBe("error")
  expect(chunks[0]?.data).toContain(
    '"message":"Codex responses websocket ended without a terminal response, retry your request."',
  )
})

test("Codex without Responses Lite drains an active websocket after client cancellation", async () => {
  MockWebSocket.autoComplete = false
  const controller = new AbortController()
  const response = await requestContext.run(
    {
      traceId: "non-lite-abort",
      startTime: Date.now(),
      userAgent: "codex-tui",
      sessionAffinity: "non-lite-thread",
      rootSessionId: "non-lite-thread",
      parentSessionId: undefined,
    },
    () =>
      forwardCodexResponses(
        { input: "hello", model: "gpt-5.4", stream: true },
        new Headers({ "x-openai-internal-codex-responses-lite": "false" }),
        undefined,
        { clientSignal: controller.signal, transport: "websocket" },
      ),
  )
  const chunksPromise = collectStreamChunks(response as AsyncIterable<unknown>)
  await waitFor(() => MockWebSocket.instances[0]?.sent.length === 1)

  const socket = MockWebSocket.instances[0]
  socket.emitMessage({ type: "response.created", response: { id: "resp-1" } })
  controller.abort()
  await delay(0)
  expect(socket.sent).toHaveLength(1)
  expect(socket.readyState).toBe(MockWebSocket.OPEN)

  socket.completeLatestResponse()
  const chunks = await chunksPromise
  expect(chunks.at(-1)?.event).toBe("response.completed")
  expect(socket.readyState).toBe(MockWebSocket.OPEN)
})

test("top-level Codex Responses Lite continues from the interrupted response on the same socket", async () => {
  const originalResolveProviderConfig =
    providerResponsesHandlerDependencies.resolveProviderConfig
  providerResponsesHandlerDependencies.resolveProviderConfig = () =>
    Promise.resolve({
      apiKey: "",
      authType: "oauth2",
      baseUrl: "https://chatgpt.example/backend-api",
      models: { "gpt-continuation": {} },
      name: "codex",
      type: "openai-responses",
    })

  try {
    const app = new Hono()
    app.use(traceIdMiddleware)
    app.route("/responses", responsesRoutes)
    const sendTurn = (input: ResponsesPayload["input"]) =>
      app.request("/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "thread-id": "interrupted-thread",
          "user-agent": "codex-tui/0.167.0",
          "x-openai-internal-codex-responses-lite": "true",
        },
        body: JSON.stringify({
          input,
          model: "codex/gpt-continuation",
          stream: true,
        }),
      })

    const first = { type: "message", role: "user", content: "first" } as const
    const second = { ...first, content: "second" }
    const next = { ...first, content: "follow-up" }
    expect(await (await sendTurn([first])).text()).toContain('"id":"resp-1"')
    const socket = MockWebSocket.instances[0]
    expect(JSON.parse(socket.sent[0])).toMatchObject({
      model: "gpt-continuation",
      client_metadata: {
        ws_request_header_x_openai_internal_codex_responses_lite: "true",
      },
    })

    MockWebSocket.autoComplete = false
    const history = [first, ...continuationOutput, second]
    const interrupted = sendTurn(history)
    await waitFor(() => socket.sent.length === 2)
    expect(JSON.parse(socket.sent[1])).toMatchObject({
      previous_response_id: "resp-1",
      input: [second],
    })
    socket.emitMessage({ type: "response.created", response: { id: "resp-2" } })
    const response = await interrupted
    expect(response.status).toBe(200)
    await response.body?.cancel()
    await waitFor(() => socket.sent.length === 3)
    expect(JSON.parse(socket.sent[2])).toEqual({
      type: "response.interrupt",
      response_id: "resp-2",
      mode: "discard_partial_items",
    })

    MockWebSocket.autoComplete = true
    const interruptedOutput = {
      type: "reasoning" as const,
      id: "interrupted-reasoning",
      encrypted_content: "interrupted-cipher",
      summary: [],
    }
    const followUp = sendTurn([...history, interruptedOutput, next])
    socket.emitMessage({
      type: "response.interrupt.accepted",
      response_id: "resp-2",
    })
    await delay(0)
    expect(socket.sent).toHaveLength(3)
    expect(MockWebSocket.instances).toHaveLength(1)
    socket.emitMessage({
      type: "response.incomplete",
      response: {
        ...createResponsesResult("gpt-continuation", "resp-2"),
        status: "incomplete",
        incomplete_details: { reason: "interrupted" },
        output: [interruptedOutput],
      },
    })

    expect(await (await followUp).text()).toContain('"id":"resp-4"')
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(JSON.parse(socket.sent[3])).toMatchObject({
      type: "response.create",
      previous_response_id: "resp-2",
      input: [next],
    })
  } finally {
    providerResponsesHandlerDependencies.resolveProviderConfig =
      originalResolveProviderConfig
  }
})

const collectStreamChunks = async (
  stream: AsyncIterable<unknown>,
): Promise<Array<{ data?: string; event?: string; id?: string | number }>> => {
  const chunks: Array<{
    data?: string
    event?: string
    id?: string | number
  }> = []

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
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) {
      return
    }

    await new Promise<void>((resolve) => {
      originalSetTimeout(resolve, 0)
    })
  }

  throw new Error("Timed out waiting for condition")
}

const delay = async (milliseconds: number): Promise<void> =>
  await new Promise((resolve) => originalSetTimeout(resolve, milliseconds))

test("Codex websocket automatically continues a stable non-Codex user agent", async () => {
  await requestContext.run(
    {
      traceId: "continuation",
      startTime: Date.now(),
      userAgent: "claude-code",
      sessionAffinity: "root:child",
      rootSessionId: "root",
      parentSessionId: undefined,
    },
    async () => {
      const first = { type: "message", role: "user", content: "hello" } as const
      for (const input of [[first], [first, ...continuationOutput, first]]) {
        const stream = await forwardCodexResponses(
          { model: "gpt-continuation", stream: true, input },
          new Headers({ "user-agent": "claude-code" }),
          undefined,
          { transport: "websocket" },
        )
        for await (const _chunk of stream as AsyncIterable<unknown>) {
          /* consume */
        }
      }
    },
  )
  expect(MockWebSocket.instances).toHaveLength(1)
  expect(JSON.parse(MockWebSocket.instances[0].sent[1])).toMatchObject({
    previous_response_id: "resp-1",
    input: [{ type: "message", role: "user", content: "hello" }],
  })
})

test("Codex websocket fails over to a backup account on pre-response rate limit error", async () => {
  const tracker = new UpstreamCooldownTracker({ now: () => 1_000_000 })
  codexResponsesDependencies.cooldownTracker = tracker
  codexResponsesDependencies.listCodexFailoverAccountIds = () =>
    Promise.resolve(["acc-1", "acc-2"])
  codexResponsesDependencies.resolveCodexAuthForAccount = (accountId) =>
    Promise.resolve({
      accountId,
      accessToken: accountId === "acc-1" ? "token-1" : "token-2",
    })
  MockWebSocket.responseErrorForAccounts.set("acc-1", {
    code: "rate_limit_exceeded",
    message: "Too many requests",
    statusCode: 429,
  })

  const stream = await requestContext.run(
    {
      traceId: "codex-ws-failover",
      startTime: Date.now(),
      userAgent: "codex/1.0.0",
      sessionAffinity: "ws-session-1",
      rootSessionId: "ws-session-1",
      parentSessionId: undefined,
    },
    () =>
      forwardCodexResponses(
        { input: "hello", model: "gpt-5.4", stream: true },
        new Headers(),
        undefined,
        { transport: "websocket" },
      ),
  )

  const chunks = await collectStreamChunks(stream as AsyncIterable<unknown>)
  expect(chunks.some((chunk) => chunk.event === "response.completed")).toBe(
    true,
  )
  expect(chunks.some((chunk) => chunk.event === "error")).toBe(false)
  expect(MockWebSocket.instances).toHaveLength(2)
  expect(MockWebSocket.instances[0].init.headers?.["chatgpt-account-id"]).toBe(
    "acc-1",
  )
  expect(MockWebSocket.instances[1].init.headers?.["chatgpt-account-id"]).toBe(
    "acc-2",
  )
  expect(
    tracker.getCooldownRemainingMs("codex:accounts", "acc-1"),
  ).toBeGreaterThan(0)
})

test("Codex auto-selected websocket falls back to HTTP on open error and fails over to backup account if HTTP fails", async () => {
  const tracker = new UpstreamCooldownTracker({ now: () => 2_000_000 })
  codexResponsesDependencies.cooldownTracker = tracker
  codexResponsesDependencies.listCodexFailoverAccountIds = () =>
    Promise.resolve(["acc-1", "acc-2"])
  codexResponsesDependencies.resolveCodexAuthForAccount = (accountId) =>
    Promise.resolve({
      accountId,
      accessToken: accountId === "acc-1" ? "token-1" : "token-2",
    })
  MockWebSocket.failOpenForAccounts.add("acc-1")

  // First case: acc-1 WS open fails, HTTP fallback on acc-1 succeeds.
  const sseBody =
    'event: response.created\ndata: {"type":"response.created"}\n\n'
    + 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-http-fallback","object":"response","model":"gpt-5.4","output":[],"status":"completed"}}\n\n'
  fetchMock.mockImplementationOnce(() =>
    Promise.resolve(
      new Response(sseBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    ),
  )

  const firstStream = await forwardCodexResponses(
    { input: "hello", model: "gpt-5.4", stream: true },
    new Headers(),
  )
  const firstChunks = await collectStreamChunks(
    firstStream as AsyncIterable<unknown>,
  )
  expect(
    firstChunks.some((chunk) => chunk.event === "response.completed"),
  ).toBe(true)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(
    new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get(
      "chatgpt-account-id",
    ),
  ).toBe("acc-1")

  // Second case: acc-1 WS open fails AND HTTP fallback returns 429 -> fails over to acc-2 WS.
  fetchMock.mockImplementationOnce(() =>
    Promise.resolve(new Response("rate limited", { status: 429 })),
  )
  const secondStream = await forwardCodexResponses(
    { input: "hello again", model: "gpt-5.4", stream: true },
    new Headers(),
  )
  const secondChunks = await collectStreamChunks(
    secondStream as AsyncIterable<unknown>,
  )
  expect(
    secondChunks.some((chunk) => chunk.event === "response.completed"),
  ).toBe(true)
  expect(
    MockWebSocket.instances.at(-1)?.init.headers?.["chatgpt-account-id"],
  ).toBe("acc-2")
  expect(
    tracker.getCooldownRemainingMs("codex:accounts", "acc-1"),
  ).toBeGreaterThan(0)
})

test("Codex websocket fails over to backup account when primary account auth resolution fails", async () => {
  const tracker = new UpstreamCooldownTracker({ now: () => 3_000_000 })
  codexResponsesDependencies.cooldownTracker = tracker
  codexResponsesDependencies.listCodexFailoverAccountIds = () =>
    Promise.resolve(["acc-broken", "acc-ok"])
  codexResponsesDependencies.resolveCodexAuthForAccount = (accountId) => {
    if (accountId === "acc-broken") {
      return Promise.reject(
        new Error("Codex token refresh failed (401): invalid_grant"),
      )
    }
    return Promise.resolve({ accountId, accessToken: "token-ok" })
  }

  const stream = await forwardCodexResponses(
    { input: "hello", model: "gpt-5.4", stream: true },
    new Headers(),
    undefined,
    { transport: "websocket" },
  )
  const chunks = await collectStreamChunks(stream as AsyncIterable<unknown>)
  expect(chunks.some((chunk) => chunk.event === "response.completed")).toBe(
    true,
  )
  expect(MockWebSocket.instances).toHaveLength(1)
  expect(MockWebSocket.instances[0].init.headers?.["chatgpt-account-id"]).toBe(
    "acc-ok",
  )
  expect(
    tracker.getCooldownRemainingMs("codex:accounts", "acc-broken"),
  ).toBeGreaterThan(0)
})

test("provider Responses route falls back from auto Codex WS to HTTP and preserves HTTP 400 status on fallback failure", async () => {
  const originalResolveProviderConfig =
    providerResponsesHandlerDependencies.resolveProviderConfig
  providerResponsesHandlerDependencies.resolveProviderConfig = () =>
    Promise.resolve({
      apiKey: "codex-token",
      authType: "oauth2",
      baseUrl: "https://chatgpt.example/backend-api",
      models: { "gpt-5.4": {} },
      name: "codex",
      type: "openai-responses",
    })
  codexResponsesDependencies.listCodexFailoverAccountIds = () =>
    Promise.resolve(["codex-account"])
  MockWebSocket.failOpenForAccounts.add("codex-account")

  try {
    const app = new Hono()
    app.use(traceIdMiddleware)
    app.route("/:provider/v1/responses", providerResponsesRoutes)

    // 1. Single-account auto-WS open error falls back to HTTP SSE and succeeds
    const sseBody =
      'event: response.created\ndata: {"type":"response.created"}\n\n'
      + 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-route-http","object":"response","model":"gpt-5.4","output":[],"status":"completed"}}\n\n'
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        new Response(sseBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    )

    const okRes = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "hello", model: "gpt-5.4", stream: true }),
    })
    expect(okRes.status).toBe(200)
    expect(await okRes.text()).toContain("resp-route-http")

    // 2. When HTTP fallback returns 400, route preserves HTTP 400 and body (not 500 from WS open error)
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json(
          {
            error: {
              code: "invalid_prompt",
              message: "Input is malformed",
              type: "invalid_request_error",
            },
          },
          { status: 400, headers: { "x-request-id": "req-400" } },
        ),
      ),
    )

    const errRes = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "bad", model: "gpt-5.4", stream: true }),
    })
    expect(errRes.status).toBe(400)
    expect(errRes.headers.get("x-request-id")).toBe("req-400")
    expect(await errRes.json()).toMatchObject({
      error: { code: "invalid_prompt", message: "Input is malformed" },
    })
  } finally {
    providerResponsesHandlerDependencies.resolveProviderConfig =
      originalResolveProviderConfig
  }
})

test("provider Responses route isolates failed Codex WS metadata headers and honors metadata-only Retry-After cooldown", async () => {
  const originalResolveProviderConfig =
    providerResponsesHandlerDependencies.resolveProviderConfig
  const tracker = new UpstreamCooldownTracker({ now: () => 5_000_000 })
  codexResponsesDependencies.cooldownTracker = tracker
  codexResponsesDependencies.listCodexFailoverAccountIds = () =>
    Promise.resolve(["acc-1", "acc-2"])
  codexResponsesDependencies.resolveCodexAuthForAccount = (accountId) =>
    Promise.resolve({
      accountId,
      accessToken: accountId === "acc-1" ? "token-1" : "token-2",
    })
  MockWebSocket.responseErrorForAccounts.set("acc-1", {
    code: "rate_limit_exceeded",
    message: "Too many requests",
    metadataHeaders: {
      "retry-after": "90",
      "x-codex-turn-state": "stale-acc-1-turn-state",
    },
    statusCode: 429,
  })
  providerResponsesHandlerDependencies.resolveProviderConfig = () =>
    Promise.resolve({
      apiKey: "token-1",
      authType: "oauth2",
      baseUrl: "https://chatgpt.example/backend-api",
      models: { "gpt-5.4": {} },
      name: "codex",
      type: "openai-responses",
    })

  try {
    const app = new Hono()
    app.use(traceIdMiddleware)
    app.route("/:provider/v1/responses", providerResponsesRoutes)

    const response = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "hello", model: "gpt-5.4", stream: true }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("x-codex-turn-state")).toBeNull()
    expect(response.headers.get("retry-after")).toBeNull()
    expect(await response.text()).toContain("response.completed")
    expect(tracker.getCooldownRemainingMs("codex:accounts", "acc-1")).toBe(
      90_000,
    )
  } finally {
    providerResponsesHandlerDependencies.resolveProviderConfig =
      originalResolveProviderConfig
  }
})

test("early WebSocket 429 triggers modelMappings fallback on streaming and non-streaming Codex Messages and native Copilot streaming Responses", async () => {
  const { messageRoutes } = await import("~/routes/messages/route")
  const {
    UPSTREAM_MODEL_HEADER,
    UPSTREAM_PROVIDER_HEADER,
    executeWithModelTargetFailover,
  } = await import("~/services/upstream-failover")
  const { handleCompletionPayload } = await import("~/routes/messages/handler")
  const { handleResponses } = await import("~/routes/responses/handler")

  const originalMessagesResolver =
    providerMessagesHandlerDependencies.resolveProviderConfig
  const originalResponsesResolver =
    providerResponsesHandlerDependencies.resolveProviderConfig
  const originalCreateCopilotResponses =
    responsesHandlerDependencies.createResponses
  const originalFindEndpointModel =
    responsesHandlerDependencies.findEndpointModel

  codexResponsesDependencies.listCodexFailoverAccountIds = () =>
    Promise.resolve(["codex-account"])
  MockWebSocket.responseErrorForAccounts.set("codex-account", {
    code: "rate_limit_exceeded",
    headers: { "retry-after": "30" },
    message: "Too many requests",
    statusCode: 429,
  })

  const resolveTestProvider = (providerName: string) => {
    if (providerName === "codex") {
      return Promise.resolve({
        apiKey: "codex-token",
        authType: "oauth2" as const,
        baseUrl: "https://chatgpt.example/backend-api",
        models: { "gpt-5.4": {} },
        name: "codex",
        type: "openai-responses" as const,
      })
    }
    if (providerName === "backup") {
      return Promise.resolve({
        apiKey: "sk-backup",
        authType: "x-api-key" as const,
        baseUrl: "https://backup.example",
        models: {
          "m-msg": { type: "anthropic" as const },
          "m-resp": { type: "openai-responses" as const },
        },
        name: "backup",
        type: "anthropic" as const,
      })
    }
    return Promise.resolve(null)
  }

  providerMessagesHandlerDependencies.resolveProviderConfig =
    resolveTestProvider
  providerResponsesHandlerDependencies.resolveProviderConfig =
    resolveTestProvider

  fetchMock.mockImplementation((input: string | URL | Request) => {
    const url =
      typeof input === "string" ? input
      : input instanceof URL ? input.toString()
      : input.url
    if (url.includes("/v1/messages")) {
      return Promise.resolve(
        Response.json({
          id: "msg_backup",
          type: "message",
          role: "assistant",
          model: "m-msg",
          content: [{ type: "text", text: "from backup" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      )
    }
    if (url.includes("/responses")) {
      const sseBody =
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp-backup","object":"response","model":"m-resp","output":[],"status":"in_progress"}}\n\n'
        + 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-backup","object":"response","model":"m-resp","output":[],"status":"completed"}}\n\n'
      return Promise.resolve(
        new Response(sseBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      )
    }
    return Promise.resolve(new Response("unexpected", { status: 500 }))
  })

  try {
    // 1. Streaming Codex-backed /v1/messages falls back to backup on early WS 429
    const msgStreamTracker = new UpstreamCooldownTracker({
      now: () => 6_000_000,
    })
    const msgApp = new Hono()
    msgApp.use(traceIdMiddleware)
    msgApp.post("/v1/messages", async (c) => {
      const payload =
        await c.req.json<Parameters<typeof handleCompletionPayload>[1]>()
      const { response } = await executeWithModelTargetFailover({
        requestedModel: payload.model,
        targets: ["codex/gpt-5.4", "backup/m-msg"],
        tracker: msgStreamTracker,
        execute: (targetModel) =>
          handleCompletionPayload(
            c,
            { ...structuredClone(payload), model: targetModel },
            { hasFallbackTargets: true, skipModelMapping: true },
          ),
      })
      return response
    })
    msgApp.route("/unused", messageRoutes)

    const streamMsgRes = await msgApp.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "smart-msg",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(streamMsgRes.status).toBe(200)
    expect(streamMsgRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
    expect(streamMsgRes.headers.get(UPSTREAM_MODEL_HEADER)).toBe("m-msg")
    expect(
      msgStreamTracker.getCooldownRemainingMs(
        "route:smart-msg",
        "codex/gpt-5.4",
      ),
    ).toBe(30_000)

    // 2. Non-streaming Codex-backed /v1/messages falls back to backup on early WS 429
    const msgJsonTracker = new UpstreamCooldownTracker({
      now: () => 6_100_000,
    })
    const msgJsonApp = new Hono()
    msgJsonApp.use(traceIdMiddleware)
    msgJsonApp.post("/v1/messages", async (c) => {
      const payload =
        await c.req.json<Parameters<typeof handleCompletionPayload>[1]>()
      const { response } = await executeWithModelTargetFailover({
        requestedModel: payload.model,
        targets: ["codex/gpt-5.4", "backup/m-msg"],
        tracker: msgJsonTracker,
        execute: (targetModel) =>
          handleCompletionPayload(
            c,
            { ...structuredClone(payload), model: targetModel },
            { hasFallbackTargets: true, skipModelMapping: true },
          ),
      })
      return response
    })

    const jsonMsgRes = await msgJsonApp.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "smart-msg-json",
        max_tokens: 16,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(jsonMsgRes.status).toBe(200)
    expect(jsonMsgRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
    expect(jsonMsgRes.headers.get(UPSTREAM_MODEL_HEADER)).toBe("m-msg")
    expect(
      msgJsonTracker.getCooldownRemainingMs(
        "route:smart-msg-json",
        "codex/gpt-5.4",
      ),
    ).toBe(30_000)

    // 3. Native Copilot streaming /v1/responses falls back to backup on early WS 429
    responsesHandlerDependencies.findEndpointModel = () => ({
      capabilities: {
        family: "gpt",
        limits: {},
        object: "model_capabilities",
        supports: {},
        tokenizer: "o200k_base",
        type: "chat",
      },
      id: "gpt-5.4",
      model_picker_enabled: true,
      name: "GPT-5.4",
      object: "model",
      preview: false,
      supported_endpoints: ["/responses", "ws:/responses"],
      vendor: "openai",
      version: "1",
    })
    responsesHandlerDependencies.createResponses = () =>
      Promise.resolve(
        (async function* () {
          await Promise.resolve()
          yield {
            event: "error",
            data: JSON.stringify({
              type: "error",
              code: "rate_limit_exceeded",
              message: "Copilot rate limited",
              param: null,
              sequence_number: 0,
              status_code: 429,
              headers: { "retry-after": "45" },
              error: {
                code: "rate_limit_exceeded",
                message: "Copilot rate limited",
              },
            }),
          }
        })(),
      )

    const { upstreamCooldownTracker: globalTracker } = await import(
      "~/lib/providers/upstream-cooldown"
    )
    globalTracker.clear()
    const respApp = new Hono()
    respApp.use(traceIdMiddleware)
    respApp.post("/v1/responses", async (c) => {
      const originalResolveTargets =
        responsesHandlerDependencies.resolveMappedModelTargets
      responsesHandlerDependencies.resolveMappedModelTargets = () => [
        "gpt-5.4",
        "backup/m-resp",
      ]
      try {
        return await handleResponses(c)
      } finally {
        responsesHandlerDependencies.resolveMappedModelTargets =
          originalResolveTargets
      }
    })

    const copilotFallbackRes = await respApp.request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "smart-resp",
        input: "hi",
        stream: true,
      }),
    })
    expect(copilotFallbackRes.status).toBe(200)
    expect(copilotFallbackRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe(
      "backup",
    )
    expect(copilotFallbackRes.headers.get(UPSTREAM_MODEL_HEADER)).toBe("m-resp")
    expect(await copilotFallbackRes.text()).toContain("resp-backup")
    expect(
      globalTracker.getCooldownRemainingMs("route:smart-resp", "gpt-5.4"),
    ).toBeGreaterThan(30_000)
    globalTracker.clear()
  } finally {
    providerMessagesHandlerDependencies.resolveProviderConfig =
      originalMessagesResolver
    providerResponsesHandlerDependencies.resolveProviderConfig =
      originalResponsesResolver
    responsesHandlerDependencies.createResponses =
      originalCreateCopilotResponses
    responsesHandlerDependencies.findEndpointModel = originalFindEndpointModel
  }
})

test("codex.rate_limits before WebSocket 429 still fails over to backup Codex account and backup modelMappings on /v1/responses and /v1/messages", async () => {
  const {
    UPSTREAM_MODEL_HEADER,
    UPSTREAM_PROVIDER_HEADER,
    executeWithModelTargetFailover,
  } = await import("~/services/upstream-failover")
  const { handleCompletionPayload } = await import("~/routes/messages/handler")
  const { handleResponses } = await import("~/routes/responses/handler")
  const { upstreamCooldownTracker: globalTracker } = await import(
    "~/lib/providers/upstream-cooldown"
  )

  const originalMessagesResolver =
    providerMessagesHandlerDependencies.resolveProviderConfig
  const originalResponsesResolver =
    providerResponsesHandlerDependencies.resolveProviderConfig
  const originalResolveTargets =
    responsesHandlerDependencies.resolveMappedModelTargets

  const resolveTestProvider = (providerName: string) => {
    if (providerName === "codex") {
      return Promise.resolve({
        apiKey: "codex-token",
        authType: "oauth2" as const,
        baseUrl: "https://chatgpt.example/backend-api",
        models: { "gpt-5.4": {} },
        name: "codex",
        type: "openai-responses" as const,
      })
    }
    if (providerName === "backup") {
      return Promise.resolve({
        apiKey: "sk-backup",
        authType: "x-api-key" as const,
        baseUrl: "https://backup.example",
        models: {
          "m-msg": { type: "anthropic" as const },
          "m-resp": { type: "openai-responses" as const },
        },
        name: "backup",
        type: "anthropic" as const,
      })
    }
    return Promise.resolve(null)
  }

  providerMessagesHandlerDependencies.resolveProviderConfig =
    resolveTestProvider
  providerResponsesHandlerDependencies.resolveProviderConfig =
    resolveTestProvider

  fetchMock.mockImplementation((input: string | URL | Request) => {
    const url =
      typeof input === "string" ? input
      : input instanceof URL ? input.toString()
      : input.url
    if (url.includes("/v1/messages")) {
      return Promise.resolve(
        Response.json({
          id: "msg_backup_rate_limits",
          type: "message",
          role: "assistant",
          model: "m-msg",
          content: [{ type: "text", text: "from backup after rate_limits" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      )
    }
    if (url.includes("/responses")) {
      const sseBody =
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp-backup-rate-limits","object":"response","model":"m-resp","output":[],"status":"in_progress"}}\n\n'
        + 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-backup-rate-limits","object":"response","model":"m-resp","output":[],"status":"completed"}}\n\n'
      return Promise.resolve(
        new Response(sseBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      )
    }
    return Promise.resolve(new Response("unexpected", { status: 500 }))
  })

  const rateLimitsFrame = {
    type: "codex.rate_limits",
    plan_type: "plus",
    rate_limits: {
      allowed: false,
      limit_reached: true,
      primary: {
        used_percent: 100,
        window_minutes: 300,
        reset_after_seconds: 120,
        reset_at: 1_900_000_000,
      },
    },
  }

  try {
    // 1. Multi-account Codex WS: acc-1 sends codex.rate_limits then 429 -> fails over to acc-2
    const nowMs = 7_000_000
    const accountTracker = new UpstreamCooldownTracker({ now: () => nowMs })
    codexResponsesDependencies.cooldownTracker = accountTracker
    codexResponsesDependencies.listCodexFailoverAccountIds = () =>
      Promise.resolve(["acc-1", "acc-2"])
    codexResponsesDependencies.resolveCodexAuthForAccount = (
      accountId: string,
    ) =>
      Promise.resolve({
        accessToken: `token-${accountId}`,
        accountId,
      })
    MockWebSocket.responseErrorForAccounts.set("acc-1", {
      code: "rate_limit_exceeded",
      message: "Usage limit reached",
      metadataHeaders: { "retry-after": "35" },
      preFrames: [rateLimitsFrame],
      statusCode: 429,
    })

    const providerRespApp = new Hono()
    providerRespApp.use(traceIdMiddleware)
    providerRespApp.route("/:provider/v1/responses", providerResponsesRoutes)

    const accountFailoverRes = await providerRespApp.request(
      "/codex/v1/responses",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.4",
          input: "hello",
          stream: true,
        }),
      },
    )
    expect(accountFailoverRes.status).toBe(200)
    const accountFailoverBody = await accountFailoverRes.text()
    expect(accountFailoverBody).toContain("response.completed")
    expect(accountFailoverBody).not.toContain("codex.rate_limits")
    expect(accountFailoverBody).not.toContain("Usage limit reached")
    expect(
      accountTracker.getCooldownRemainingMs("codex:accounts", "acc-1"),
    ).toBe(35_000)
    expect(
      MockWebSocket.instances.map(
        (instance) => instance.init.headers?.["chatgpt-account-id"],
      ),
    ).toEqual(["acc-1", "acc-2"])

    // 2. Single Codex account sends codex.rate_limits then 429 -> /v1/responses falls back to backup model
    MockWebSocket.instances = []
    MockWebSocket.responseErrorForAccounts.clear()
    globalTracker.clear()
    codexResponsesDependencies.listCodexFailoverAccountIds = () =>
      Promise.resolve(["codex-account"])
    MockWebSocket.responseErrorForAccounts.set("codex-account", {
      code: "rate_limit_exceeded",
      message: "Usage limit reached",
      metadataHeaders: { "retry-after": "40" },
      preFrames: [rateLimitsFrame],
      statusCode: 429,
    })

    responsesHandlerDependencies.resolveMappedModelTargets = () => [
      "codex/gpt-5.4",
      "backup/m-resp",
    ]
    const respApp = new Hono()
    respApp.use(traceIdMiddleware)
    respApp.post("/v1/responses", (c) => handleResponses(c))

    const respFallbackRes = await respApp.request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "smart-codex-resp",
        input: "hello",
        stream: true,
      }),
    })
    expect(respFallbackRes.status).toBe(200)
    expect(respFallbackRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
    expect(respFallbackRes.headers.get(UPSTREAM_MODEL_HEADER)).toBe("m-resp")
    expect(await respFallbackRes.text()).toContain("resp-backup-rate-limits")
    expect(
      globalTracker.getCooldownRemainingMs(
        "route:smart-codex-resp",
        "codex/gpt-5.4",
      ),
    ).toBeGreaterThan(30_000)

    // 3. Single Codex account sends codex.rate_limits then 429 -> streaming /v1/messages falls back to backup model
    const msgTracker = new UpstreamCooldownTracker({ now: () => 7_100_000 })
    const msgApp = new Hono()
    msgApp.use(traceIdMiddleware)
    msgApp.post("/v1/messages", async (c) => {
      const payload =
        await c.req.json<Parameters<typeof handleCompletionPayload>[1]>()
      const { response } = await executeWithModelTargetFailover({
        requestedModel: payload.model,
        targets: ["codex/gpt-5.4", "backup/m-msg"],
        tracker: msgTracker,
        execute: (targetModel) =>
          handleCompletionPayload(
            c,
            { ...structuredClone(payload), model: targetModel },
            { hasFallbackTargets: true, skipModelMapping: true },
          ),
      })
      return response
    })

    const msgFallbackRes = await msgApp.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "smart-codex-msg",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    })
    expect(msgFallbackRes.status).toBe(200)
    expect(msgFallbackRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
    expect(msgFallbackRes.headers.get(UPSTREAM_MODEL_HEADER)).toBe("m-msg")
    expect(await msgFallbackRes.text()).toContain(
      "from backup after rate_limits",
    )
    expect(
      msgTracker.getCooldownRemainingMs(
        "route:smart-codex-msg",
        "codex/gpt-5.4",
      ),
    ).toBe(40_000)

    // 4. Multi-target Codex WS /v1/messages succeeds cleanly when codex.rate_limits precedes response.created
    MockWebSocket.instances = []
    MockWebSocket.responseErrorForAccounts.clear()
    MockWebSocket.responseFrames = [
      JSON.stringify(rateLimitsFrame),
      JSON.stringify({
        type: "response.created",
        sequence_number: 0,
        response: {
          ...createResponsesResult("gpt-5.4", "resp-codex-msg-ok"),
          status: "in_progress",
        },
      }),
      JSON.stringify({
        type: "response.completed",
        sequence_number: 1,
        response: createResponsesResult("gpt-5.4", "resp-codex-msg-ok"),
      }),
    ]
    const msgOkTracker = new UpstreamCooldownTracker({ now: () => 7_200_000 })
    const msgOkApp = new Hono()
    msgOkApp.use(traceIdMiddleware)
    msgOkApp.post("/v1/messages", async (c) => {
      const payload =
        await c.req.json<Parameters<typeof handleCompletionPayload>[1]>()
      const { response } = await executeWithModelTargetFailover({
        requestedModel: payload.model,
        targets: ["codex/gpt-5.4", "backup/m-msg"],
        tracker: msgOkTracker,
        execute: (targetModel) =>
          handleCompletionPayload(
            c,
            { ...structuredClone(payload), model: targetModel },
            { hasFallbackTargets: true, skipModelMapping: true },
          ),
      })
      return response
    })

    const msgOkRes = await msgOkApp.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "smart-codex-msg-ok",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    })
    expect(msgOkRes.status).toBe(200)
    expect(msgOkRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("codex")
    expect(msgOkRes.headers.get(UPSTREAM_MODEL_HEADER)).toBe("gpt-5.4")
    const msgOkBody = await msgOkRes.text()
    expect(msgOkBody).toContain("message_start")
    expect(msgOkBody).toContain("message_stop")

    // 5. Multi-target Copilot WS /v1/responses replays ping and pre-response events when response.created succeeds
    const originalCreateCopilotResponses =
      responsesHandlerDependencies.createResponses
    const originalFindEndpointModel =
      responsesHandlerDependencies.findEndpointModel
    try {
      responsesHandlerDependencies.findEndpointModel = () => ({
        capabilities: {
          family: "gpt",
          limits: {},
          object: "model_capabilities",
          supports: {},
          tokenizer: "o200k_base",
          type: "chat",
        },
        id: "gpt-5.4",
        model_picker_enabled: true,
        name: "GPT-5.4",
        object: "model",
        preview: false,
        supported_endpoints: ["/responses", "ws:/responses"],
        vendor: "openai",
        version: "1",
      })
      responsesHandlerDependencies.createResponses = () =>
        Promise.resolve(
          (async function* () {
            await Promise.resolve()
            yield { event: "ping", data: "" }
            yield {
              event: "codex.rate_limits",
              data: JSON.stringify(rateLimitsFrame),
            }
            yield {
              event: "response.created",
              data: JSON.stringify({
                type: "response.created",
                response: {
                  id: "resp-copilot-ws-ok",
                  object: "response",
                  model: "gpt-5.4",
                  output: [],
                  status: "in_progress",
                },
              }),
            }
            yield {
              event: "response.completed",
              data: JSON.stringify({
                type: "response.completed",
                response: {
                  id: "resp-copilot-ws-ok",
                  object: "response",
                  model: "gpt-5.4",
                  output: [],
                  status: "completed",
                },
              }),
            }
          })(),
        )
      responsesHandlerDependencies.resolveMappedModelTargets = () => [
        "gpt-5.4",
        "backup/m-resp",
      ]

      const copilotOkRes = await respApp.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "smart-copilot-ws-ok",
          input: "hello",
          stream: true,
        }),
      })
      expect(copilotOkRes.status).toBe(200)
      expect(copilotOkRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe(
        "github-copilot",
      )
      const copilotOkBody = await copilotOkRes.text()
      expect(copilotOkBody).toContain("event: ping")
      expect(copilotOkBody).toContain("resp-copilot-ws-ok")
    } finally {
      responsesHandlerDependencies.createResponses =
        originalCreateCopilotResponses
      responsesHandlerDependencies.findEndpointModel = originalFindEndpointModel
    }
    globalTracker.clear()
  } finally {
    MockWebSocket.responseFrames = null
    providerMessagesHandlerDependencies.resolveProviderConfig =
      originalMessagesResolver
    providerResponsesHandlerDependencies.resolveProviderConfig =
      originalResponsesResolver
    responsesHandlerDependencies.resolveMappedModelTargets =
      originalResolveTargets
  }
})

test("plain HTTP streams and single-target streams flush HTTP 200 headers and ping heartbeats immediately without waiting for content events", async () => {
  const { handleCompletionPayload } = await import("~/routes/messages/handler")
  const { handleResponses } = await import("~/routes/responses/handler")
  const { executeWithModelTargetFailover } = await import(
    "~/services/upstream-failover"
  )

  const originalMessagesResolver =
    providerMessagesHandlerDependencies.resolveProviderConfig
  const originalCreateCopilotResponses =
    responsesHandlerDependencies.createResponses
  const originalFindEndpointModel =
    responsesHandlerDependencies.findEndpointModel
  const originalResolveTargets =
    responsesHandlerDependencies.resolveMappedModelTargets

  const readUntilContains = async (
    reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
    needle: string,
  ): Promise<string> => {
    const decoder = new TextDecoder()
    let text = ""
    while (!text.includes(needle)) {
      const next = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          originalSetTimeout(() => {
            reject(
              new Error(`Timed out waiting for "${needle}" (got: ${text})`),
            )
          }, 500)
        }),
      ])
      if (next.done) {
        break
      }
      text += decoder.decode(next.value, { stream: true })
    }
    return text
  }

  try {
    // 1. Plain HTTP /v1/responses (even with fallback targets) responds immediately and forwards ping before content
    let releaseCopilotContent: (() => void) | undefined
    const copilotContentGate = new Promise<void>((resolve) => {
      releaseCopilotContent = resolve
    })
    responsesHandlerDependencies.findEndpointModel = () => ({
      capabilities: {
        family: "gpt",
        limits: {},
        object: "model_capabilities",
        supports: {},
        tokenizer: "o200k_base",
        type: "chat",
      },
      id: "gpt-5.4",
      model_picker_enabled: true,
      name: "GPT-5.4",
      object: "model",
      preview: false,
      supported_endpoints: ["/responses"],
      vendor: "openai",
      version: "1",
    })
    responsesHandlerDependencies.createResponses = () =>
      Promise.resolve(
        (async function* () {
          yield { event: "ping", data: "" }
          await copilotContentGate
          yield {
            event: "response.created",
            data: JSON.stringify({
              type: "response.created",
              response: {
                id: "resp-http-immediate",
                object: "response",
                model: "gpt-5.4",
                output: [],
                status: "in_progress",
              },
            }),
          }
          yield {
            event: "response.completed",
            data: JSON.stringify({
              type: "response.completed",
              response: {
                id: "resp-http-immediate",
                object: "response",
                model: "gpt-5.4",
                output: [],
                status: "completed",
              },
            }),
          }
        })(),
      )
    responsesHandlerDependencies.resolveMappedModelTargets = () => [
      "gpt-5.4",
      "backup/m-resp",
    ]

    const respApp = new Hono()
    respApp.use(traceIdMiddleware)
    respApp.post("/v1/responses", (c) => handleResponses(c))

    const httpResp = await Promise.race([
      respApp.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "smart-http-resp",
          input: "hello",
          stream: true,
        }),
      }),
      new Promise<never>((_, reject) => {
        originalSetTimeout(() => {
          reject(
            new Error("HTTP /v1/responses headers blocked waiting for content"),
          )
        }, 500)
      }),
    ])
    expect(httpResp.status).toBe(200)
    expect(httpResp.headers.get("content-type")).toContain("text/event-stream")
    const httpRespReader = httpResp.body!.getReader()
    const pingBeforeContent = await readUntilContains(
      httpRespReader,
      "event: ping",
    )
    expect(pingBeforeContent).toContain("event: ping")
    expect(pingBeforeContent).not.toContain("response.created")
    releaseCopilotContent?.()
    const restCopilot = await readUntilContains(
      httpRespReader,
      "response.completed",
    )
    expect(restCopilot).toContain("resp-http-immediate")
    httpRespReader.releaseLock()

    // 2. Single-target Copilot WebSocket /v1/responses (no fallback targets) responds immediately before content
    let releaseSingleWsContent: (() => void) | undefined
    const singleWsContentGate = new Promise<void>((resolve) => {
      releaseSingleWsContent = resolve
    })
    responsesHandlerDependencies.findEndpointModel = () => ({
      capabilities: {
        family: "gpt",
        limits: {},
        object: "model_capabilities",
        supports: {},
        tokenizer: "o200k_base",
        type: "chat",
      },
      id: "gpt-5.4",
      model_picker_enabled: true,
      name: "GPT-5.4",
      object: "model",
      preview: false,
      supported_endpoints: ["/responses", "ws:/responses"],
      vendor: "openai",
      version: "1",
    })
    responsesHandlerDependencies.resolveMappedModelTargets = () => ["gpt-5.4"]
    responsesHandlerDependencies.createResponses = () =>
      Promise.resolve(
        (async function* () {
          yield { event: "ping", data: "" }
          await singleWsContentGate
          yield {
            event: "response.created",
            data: JSON.stringify({
              type: "response.created",
              response: {
                id: "resp-single-ws-immediate",
                object: "response",
                model: "gpt-5.4",
                output: [],
                status: "in_progress",
              },
            }),
          }
          yield {
            event: "response.completed",
            data: JSON.stringify({
              type: "response.completed",
              response: {
                id: "resp-single-ws-immediate",
                object: "response",
                model: "gpt-5.4",
                output: [],
                status: "completed",
              },
            }),
          }
        })(),
      )

    const singleWsResp = await Promise.race([
      respApp.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.4",
          input: "hello",
          stream: true,
        }),
      }),
      new Promise<never>((_, reject) => {
        originalSetTimeout(() => {
          reject(
            new Error(
              "Single-target WS /v1/responses headers blocked waiting for content",
            ),
          )
        }, 500)
      }),
    ])
    expect(singleWsResp.status).toBe(200)
    const singleWsRespReader = singleWsResp.body!.getReader()
    const singleWsPing = await readUntilContains(
      singleWsRespReader,
      "event: ping",
    )
    expect(singleWsPing).toContain("event: ping")
    expect(singleWsPing).not.toContain("response.created")
    releaseSingleWsContent?.()
    const restSingleWs = await readUntilContains(
      singleWsRespReader,
      "response.completed",
    )
    expect(restSingleWs).toContain("resp-single-ws-immediate")
    singleWsRespReader.releaseLock()

    // 3. Plain HTTP openai-responses provider on /v1/messages (even with fallback targets) responds immediately and forwards ping before content
    const encoder = new TextEncoder()
    let providerController: ReadableStreamDefaultController<Uint8Array> | null =
      null
    const providerSseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        providerController = controller
        controller.enqueue(
          encoder.encode('event: ping\ndata: {"type":"ping"}\n\n'),
        )
      },
    })
    providerMessagesHandlerDependencies.resolveProviderConfig = (
      providerName: string,
    ) => {
      if (providerName === "custom-resp") {
        return Promise.resolve({
          apiKey: "sk-custom",
          authType: "x-api-key" as const,
          baseUrl: "https://custom-resp.example/v1",
          models: { "gpt-5.4": {} },
          name: "custom-resp",
          type: "openai-responses" as const,
        })
      }
      return Promise.resolve(null)
    }
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(providerSseStream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    )

    const msgApp = new Hono()
    msgApp.use(traceIdMiddleware)
    msgApp.post("/v1/messages", async (c) => {
      const payload =
        await c.req.json<Parameters<typeof handleCompletionPayload>[1]>()
      const { response } = await executeWithModelTargetFailover({
        requestedModel: payload.model,
        targets: ["custom-resp/gpt-5.4", "backup/m-msg"],
        execute: (targetModel) =>
          handleCompletionPayload(
            c,
            { ...structuredClone(payload), model: targetModel },
            { hasFallbackTargets: true, skipModelMapping: true },
          ),
      })
      return response
    })

    const httpMsgRes = await Promise.race([
      msgApp.request("/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "smart-http-msg",
          max_tokens: 16,
          stream: true,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      new Promise<never>((_, reject) => {
        originalSetTimeout(() => {
          reject(
            new Error("HTTP /v1/messages headers blocked waiting for content"),
          )
        }, 500)
      }),
    ])
    expect(httpMsgRes.status).toBe(200)
    expect(httpMsgRes.headers.get("content-type")).toContain(
      "text/event-stream",
    )
    const httpMsgReader = httpMsgRes.body!.getReader()
    const msgPingBeforeContent = await readUntilContains(
      httpMsgReader,
      "event: ping",
    )
    expect(msgPingBeforeContent).toContain("event: ping")
    expect(msgPingBeforeContent).not.toContain("message_start")
    providerController!.enqueue(
      encoder.encode(
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp-custom-http","object":"response","model":"gpt-5.4","output":[],"status":"in_progress"}}\n\n'
          + 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-custom-http","object":"response","model":"gpt-5.4","output":[],"status":"completed"}}\n\n',
      ),
    )
    providerController!.close()
    const restMsg = await readUntilContains(httpMsgReader, "message_stop")
    expect(restMsg).toContain("message_stop")
    httpMsgReader.releaseLock()

    // 4. Single-target Codex WebSocket /v1/messages (no fallback targets) responds with HTTP 200 headers immediately before WS emits content
    MockWebSocket.autoComplete = false
    MockWebSocket.instances = []
    codexResponsesDependencies.listCodexFailoverAccountIds = () =>
      Promise.resolve(["codex-account"])
    providerMessagesHandlerDependencies.resolveProviderConfig = (
      providerName: string,
    ) => {
      if (providerName === "codex") {
        return Promise.resolve({
          apiKey: "codex-token",
          authType: "oauth2" as const,
          baseUrl: "https://chatgpt.example/backend-api",
          models: { "gpt-5.4": {} },
          name: "codex",
          type: "openai-responses" as const,
        })
      }
      return Promise.resolve(null)
    }

    const singleMsgApp = new Hono()
    singleMsgApp.use(traceIdMiddleware)
    singleMsgApp.post("/v1/messages", async (c) => {
      const payload =
        await c.req.json<Parameters<typeof handleCompletionPayload>[1]>()
      return await handleCompletionPayload(c, payload, {
        skipModelMapping: true,
      })
    })

    const singleWsMsgRes = await Promise.race([
      singleMsgApp.request("/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "codex/gpt-5.4",
          max_tokens: 16,
          stream: true,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      new Promise<never>((_, reject) => {
        originalSetTimeout(() => {
          reject(
            new Error(
              "Single-target Codex WS /v1/messages headers blocked waiting for content",
            ),
          )
        }, 500)
      }),
    ])
    expect(singleWsMsgRes.status).toBe(200)
    expect(singleWsMsgRes.headers.get("content-type")).toContain(
      "text/event-stream",
    )
    // Wait until WS sends the request frame, then emit response events.
    const singleReader = singleWsMsgRes.body!.getReader()
    const waitForWsSent = async () => {
      for (let i = 0; i < 50; i++) {
        if ((MockWebSocket.instances[0]?.sent.length ?? 0) > 0) {
          return
        }
        await new Promise((resolve) => originalSetTimeout(resolve, 10))
      }
      throw new Error("Timed out waiting for Codex WebSocket send")
    }
    await waitForWsSent()
    MockWebSocket.instances[0].emitMessage({
      type: "response.created",
      sequence_number: 0,
      response: {
        ...createResponsesResult("gpt-5.4", "resp-single-ws-msg"),
        status: "in_progress",
      },
    })
    MockWebSocket.instances[0].emitMessage({
      type: "response.completed",
      sequence_number: 1,
      response: createResponsesResult("gpt-5.4", "resp-single-ws-msg"),
    })
    const singleBody = await readUntilContains(singleReader, "message_stop")
    expect(singleBody).toContain("message_stop")
    singleReader.releaseLock()
  } finally {
    MockWebSocket.autoComplete = true
    providerMessagesHandlerDependencies.resolveProviderConfig =
      originalMessagesResolver
    responsesHandlerDependencies.createResponses =
      originalCreateCopilotResponses
    responsesHandlerDependencies.findEndpointModel = originalFindEndpointModel
    responsesHandlerDependencies.resolveMappedModelTargets =
      originalResolveTargets
  }
})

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
