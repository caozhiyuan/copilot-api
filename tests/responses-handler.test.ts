import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import { Hono, type Context } from "hono"

import * as config from "@copilot-api/runtime/config"
import { createAuthMiddleware } from "~/lib/auth/request-auth"
import type {
  AnthropicMessagesPayload,
  AnthropicResponse,
} from "~/lib/types/anthropic"
import type {
  ChatCompletionChunk,
  ChatCompletionsPayload,
  Choice,
} from "~/lib/types/chat-completions"
import type {
  ResponsesPayload,
  ResponsesResult,
  ResponseStreamEvent,
} from "~/lib/types/responses"
import type { CompletionPayloadOptions } from "~/services/execution/messages"
import {
  encodeMessagesCompaction,
  MESSAGES_TOOL_CALL_TIPS,
} from "~/protocols/messages-responses/messages-adapter"
import { COMPACTION_REPLAY_PROMPT } from "~/protocols/messages-responses/messages-adapter/constants"
import {
  createResponsesWebSocketStreamChunk,
  type createResponses as createCopilotResponses,
} from "~/services/copilot/create-responses"

import { createResponsesResult } from "./fixtures/responses"

let responsesApiWebSocketEnabled = true

const createResponses = mock((() =>
  Promise.resolve(streamChunks([]))) as typeof createCopilotResponses)

const createReasoningResult = (
  model: string,
  id: string,
  encryptedContent: string,
): ResponsesResult => ({
  ...createResponsesResult(model),
  output: [
    {
      id,
      type: "reasoning",
      status: "completed",
      summary: [],
      encrypted_content: encryptedContent,
    },
    {
      id: `msg-${id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: `Answer from ${model}`, annotations: [] },
      ],
    },
  ],
})

const getMessageBlocks = (
  payload: AnthropicMessagesPayload | undefined,
): Array<Record<string, unknown>> =>
  payload?.messages.flatMap((message): Array<Record<string, unknown>> =>
    Array.isArray(message.content) ?
      (message.content as unknown as Array<Record<string, unknown>>)
    : [],
  ) ?? []

const getThinkingSignatures = (
  payload: AnthropicMessagesPayload | undefined,
): Array<unknown> =>
  getMessageBlocks(payload)
    .filter((block) => block.type === "thinking")
    .map((block) => block.signature)

const createMessagesResponse = (
  content: AnthropicResponse["content"],
): Response =>
  Response.json({
    content,
    id: "msg-switch",
    model: "claude-test",
    role: "assistant",
    stop_reason: "end_turn",
    stop_sequence: null,
    type: "message",
    usage: { input_tokens: 8, output_tokens: 2 },
  })

const { state } = await import("@copilot-api/runtime/state")
const { closeUsageStore, getTokenUsageEventsPage } =
  await import("~/lib/token-usage")
const { traceIdMiddleware } = await import("~/lib/http/trace")
const { tokenUsageRoute } = await import("~/routes/token-usage/route")
const { responsesHandlerDependencies } =
  await import("~/routes/responses/handler")
const { responsesMessagesDependencies } =
  await import("~/routes/responses/messages-handler")
const { responsesRoutes } = await import("~/routes/responses/route")
const { taskTitleDependencies } =
  await import("~/services/execution/responses/task-title")
const { normalizeResponsesReasoningContext, responsesUtilsDependencies } =
  await import("~/services/execution/responses/utils")
const { generateRequestIdFromPayload, getUUID } = await import("~/lib/utils")

const defaultResponsesHandlerDependencies = {
  ...responsesHandlerDependencies,
}
const defaultResponsesMessagesDependencies = {
  ...responsesMessagesDependencies,
}
const defaultResponsesUtilsDependencies = { ...responsesUtilsDependencies }
const defaultTaskTitleDependencies = { ...taskTitleDependencies }

const DB_PATH_ENV = "COPILOT_API_SQLITE_DB_PATH"

const originalState = {
  accountType: state.accountType,
  copilotToken: state.copilotToken,
  macMachineId: state.macMachineId,
  models: state.models,
  verbose: state.verbose,
  vsCodeDeviceId: state.vsCodeDeviceId,
  vsCodeSessionId: state.vsCodeSessionId,
  vsCodeVersion: state.vsCodeVersion,
}

function createApp(): Hono {
  const app = new Hono()
  app.use(traceIdMiddleware)
  app.route("/v1/responses", responsesRoutes)
  app.route("/token-usage", tokenUsageRoute)
  return app
}

async function* streamChunks(items: Array<Record<string, unknown>>) {
  await Promise.resolve()
  for (const item of items) {
    yield item
  }
}

beforeEach(async () => {
  process.env[DB_PATH_ENV] = ":memory:"
  await closeUsageStore()

  state.copilotToken = "test-token"
  state.accountType = "individual"
  state.macMachineId = "machine-1"
  state.verbose = false
  state.vsCodeDeviceId = "device-1"
  state.vsCodeSessionId = "session-1"
  state.vsCodeVersion = "1.120.0"
  state.models = {
    object: "list",
    data: [
      {
        capabilities: {
          limits: {
            max_prompt_tokens: 128000,
          },
          supports: {},
        },
        id: "gpt-test",
        supported_endpoints: ["/responses"],
      },
    ],
  } as typeof state.models

  responsesApiWebSocketEnabled = true
  responsesHandlerDependencies.createResponses = createResponses
  responsesHandlerDependencies.findEndpointModel = (model) =>
    state.models?.data.find((candidate) => candidate.id === model)
  responsesHandlerDependencies.getResponsesImageSoftLimit = () => 45
  responsesHandlerDependencies.isResponsesApiWebSearchEnabled = () => true
  responsesHandlerDependencies.resolveMappedModelTargets = (model) => [model]
  responsesUtilsDependencies.getModelResponsesApiCompactThreshold = () =>
    undefined
  responsesUtilsDependencies.isContextManagementEnabledForMessages = () => true
  responsesUtilsDependencies.isContextManagementEnabledForResponses = () =>
    false
  responsesUtilsDependencies.isResponsesApiWebSocketEnabled = () =>
    responsesApiWebSocketEnabled
  createResponses.mockReset()
})

afterEach(async () => {
  await closeUsageStore()
  Reflect.deleteProperty(process.env, DB_PATH_ENV)

  state.copilotToken = originalState.copilotToken
  state.accountType = originalState.accountType
  state.macMachineId = originalState.macMachineId
  state.verbose = originalState.verbose
  state.vsCodeDeviceId = originalState.vsCodeDeviceId
  state.vsCodeSessionId = originalState.vsCodeSessionId
  state.vsCodeVersion = originalState.vsCodeVersion
  state.models = originalState.models
  Object.assign(
    responsesHandlerDependencies,
    defaultResponsesHandlerDependencies,
  )
  Object.assign(
    responsesMessagesDependencies,
    defaultResponsesMessagesDependencies,
  )
  Object.assign(responsesUtilsDependencies, defaultResponsesUtilsDependencies)
  Object.assign(taskTitleDependencies, defaultTaskTitleDependencies)
})

test.each([
  { model: "gpt-test", status: 200 },
  { model: "gpt-missing", status: 400 },
])(
  "preserves middleware headers on Responses JSON $status",
  async ({ model, status }) => {
    const setting = spyOn(config, "getConfig").mockReturnValue({
      auth: {
        apiKeyConfigs: [{ id: "client", key: "regular-key" }],
        isolateApiKeyUsage: true,
      },
    })
    try {
      createResponses.mockResolvedValue(createResponsesResult(model))
      const app = new Hono()
      app.use(traceIdMiddleware)
      app.use(createAuthMiddleware())
      app.route("/v1/responses", responsesRoutes)
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": "regular-key",
          "x-trace-id": "responses-trace",
        },
        body: JSON.stringify({ input: "hello", model, stream: false }),
      })
      expect(response.status).toBe(status)
      expect(response.headers.get("x-trace-id")).toBe("responses-trace")
      expect(response.headers.get("X-API-Key-Usage-Isolated")).toBe("true")
    } finally {
      setting.mockRestore()
    }
  },
)

describe("Responses over Copilot Chat Completions", () => {
  const model = "gpt-test"
  const chatChunk = (
    delta: Choice["delta"],
    finishReason: Choice["finish_reason"] = null,
  ): ChatCompletionChunk => ({
    id: "chatcmpl-adapter",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  })
  const sse = (chunk: ChatCompletionChunk | "[DONE]") =>
    `data: ${chunk === "[DONE]" ? chunk : JSON.stringify(chunk)}\n\n`
  const requestStream = () => {
    state.models!.data[0].supported_endpoints = ["/chat/completions"]
    return createApp().request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-trace-id": "chat-adapter-test",
      },
      body: JSON.stringify({
        input: "hello",
        model,
        stream: true,
        tools: ["read", "write"].map((name) => ({
          type: "function",
          name,
          parameters: { type: "object" },
        })),
      }),
    })
  }

  test.each(["tools", "interrupted", "empty"] as const)(
    "matches the SSE adapter for a %s stream",
    async (scenario) => {
      const content =
        scenario === "tools" ?
          [
            chatChunk({
              tool_calls: [
                { index: 0, id: "call_a", function: { name: "read" } },
                { index: 1, id: "call_b", function: { name: "write" } },
              ],
            }),
            chatChunk({
              tool_calls: [
                { index: 0, function: { arguments: '{"path":' } },
                { index: 1, function: { arguments: '{"text":' } },
              ],
            }),
            chatChunk(
              {
                tool_calls: [
                  { index: 1, function: { arguments: '"b"}' } },
                  { index: 0, function: { arguments: '"a"}' } },
                ],
              },
              "tool_calls",
            ),
          ]
        : scenario === "interrupted" ? [chatChunk({ content: "partial" })]
        : []
      const upstreamResponse = () =>
        new Response(content.map(sse).join("") + sse("[DONE]"), {
          headers: { "content-type": "text/event-stream" },
        })
      const fetchMock = spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(upstreamResponse())
        .mockResolvedValueOnce(upstreamResponse())
      const { executeMessagesTarget } = responsesMessagesDependencies
      let rendered = 0
      responsesMessagesDependencies.executeMessagesTarget = (
        c,
        payload,
        options,
      ) => {
        const render = options?.renderChatMessagesStream
        return executeMessagesTarget(c, payload, {
          ...options,
          renderChatMessagesStream:
            render
            && ((produce) => {
              rendered++
              return render(produce)
            }),
        })
      }
      const readEvents = (text: string) =>
        text
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)
          .map((event) =>
            "response" in event ?
              {
                ...event,
                response: {
                  ...event.response,
                  created_at: 0,
                  id: scenario === "empty" ? "resp_empty" : event.response.id,
                },
              }
            : event,
          )

      try {
        const direct = await requestStream()
        const directEvents = readEvents(await direct.text())
        responsesMessagesDependencies.executeMessagesTarget = (
          c,
          payload,
          options,
        ) =>
          executeMessagesTarget(c, payload, {
            ...options,
            renderChatMessagesStream: undefined,
          })
        const throughSse = await requestStream()
        expect(rendered).toBe(1)
        expect(direct.status).toBe(throughSse.status)
        expect(direct.headers).toEqual(throughSse.headers)
        expect(directEvents).toEqual(readEvents(await throughSse.text()))
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(directEvents.at(-1)?.type).toBe(
          scenario === "tools" ? "response.completed" : "response.failed",
        )
        if (scenario === "tools") {
          const tools = directEvents.flatMap((event) =>
            event.type === "response.output_item.done" ? [event.item] : [],
          )
          expect(tools).toMatchObject([
            {
              type: "function_call",
              call_id: "call_a",
              arguments: '{"path":"a"}',
            },
            {
              type: "function_call",
              call_id: "call_b",
              arguments: '{"text":"b"}',
            },
          ])
        }
      } finally {
        fetchMock.mockRestore()
      }
    },
  )

  test.each([{ cancelled: false }, { cancelled: true }])(
    "streams promptly and records late usage once with client cancellation=$cancelled",
    async ({ cancelled }) => {
      const { readable, writable } = new TransformStream<Uint8Array>()
      const producer = writable.getWriter()
      const encoder = new TextEncoder()
      const send = (chunk: ChatCompletionChunk | "[DONE]") =>
        producer.write(encoder.encode(sse(chunk)))
      const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(readable, {
          headers: { "content-type": "text/event-stream" },
        }),
      )
      try {
        const response = await requestStream()
        expect(response.status).toBe(200)
        const reader = (response.body as ReadableStream<Uint8Array>).getReader()
        const first = reader.read()
        await send(chatChunk({ content: "hello" }))
        const decoder = new TextDecoder()
        expect(decoder.decode((await first).value)).toContain(
          "response.created",
        )
        // Release downstream backpressure before sending the final Chat chunk.
        const drainClient = async () => {
          let body = ""
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) return body
            body += decoder.decode(chunk.value, { stream: true })
          }
        }
        const tail = cancelled ? undefined : drainClient()
        if (cancelled) await reader.cancel()
        await send({
          ...chatChunk({}, "stop"),
          usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
        })
        if (tail) {
          const body = await tail
          expect(body).toContain('"delta":"hello"')
          expect(body.match(/event: response\.completed/g)).toHaveLength(1)
          expect(body).not.toContain("response.failed")
        }
        await send({
          ...chatChunk({}),
          choices: [],
          usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
          copilot_usage: { total_nano_aiu: 4321 },
        })
        await send("[DONE]")
        await producer.close()
        const readUsage = () =>
          getTokenUsageEventsPage({
            page: 1,
            pageSize: 10,
            period: "today",
          })
        // The upstream drain can complete after the client has finished reading.
        let page = await readUsage()
        for (let i = 0; page.items.length === 0 && i < 20; i++) {
          await Bun.sleep(5)
          page = await readUsage()
        }
        expect(page.items).toHaveLength(1)
        expect(page.items[0]).toMatchObject({
          endpoint: "responses",
          model,
          input_tokens: 9,
          output_tokens: 3,
          total_nano_aiu: 4321,
        })
      } finally {
        void producer.abort().catch(() => undefined)
        fetchMock.mockRestore()
      }
    },
  )
})

describe("Responses reasoning summary defaults", () => {
  for (const [transport, supportedEndpoints] of [
    ["http", ["/responses"]],
    ["websocket", ["/responses", "ws:/responses"]],
  ] as const) {
    for (const [scenario, reasoning, expectedReasoning] of [
      [
        "effort is set",
        { effort: "high", context: "current_turn" },
        { effort: "high", context: "current_turn", summary: "auto" },
      ],
      [
        "effort is none",
        { effort: "none" },
        { effort: "none", summary: "auto" },
      ],
      [
        "summary is auto",
        { effort: "high", summary: "auto" },
        { effort: "high", summary: "auto" },
      ],
      [
        "summary is concise",
        { effort: "high", summary: "concise" },
        { effort: "high", summary: "concise" },
      ],
      [
        "summary is detailed",
        { effort: "high", summary: "detailed" },
        { effort: "high", summary: "detailed" },
      ],
      [
        "summary is null",
        { effort: "high", summary: null },
        { effort: "high", summary: null },
      ],
      ["effort is empty", { effort: "" }, { effort: "" }],
      ["effort is null", { effort: null }, { effort: null }],
      ["effort is omitted", {}, {}],
      ["reasoning is null", null, null],
      ["reasoning is omitted", undefined, undefined],
    ] as const) {
      test(`forwards reasoning when ${scenario} over ${transport}`, async () => {
        state.models!.data[0].supported_endpoints = [...supportedEndpoints]
        createResponses.mockImplementation((payload) =>
          Promise.resolve(
            payload.stream ?
              streamChunks([])
            : createResponsesResult(payload.model),
          ),
        )

        const response = await createApp().request("/v1/responses", {
          body: JSON.stringify({
            input: "hello",
            model: "gpt-test",
            reasoning,
            stream: transport === "websocket",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
        await response.text()

        expect(response.status).toBe(200)
        expect(createResponses).toHaveBeenCalledTimes(1)
        expect<unknown>(createResponses.mock.calls[0][0].reasoning).toEqual(
          expectedReasoning,
        )
        expect(createResponses.mock.calls[0][1].transport).toBe(transport)
      })
    }
  }
})

describe("Responses reasoning context normalization", () => {
  test.each([
    "gpt-5.3-codex",
    "gpt-5.2-codex",
    "gpt-5-mini",
    "gpt-5.4-nano",
    "mai-code-2",
    "grok-code-fast-1",
  ])("downgrades all_turns to auto for unsupported model %s", (model) => {
    const payload: ResponsesPayload = {
      input: "hello",
      model,
      reasoning: {
        context: "all_turns",
        effort: "high",
      },
    }

    expect(normalizeResponsesReasoningContext(payload)).toEqual({
      from: "all_turns",
      to: "auto",
    })
    expect(payload.reasoning).toEqual({
      context: "auto",
      effort: "high",
    })
  })

  test.each([
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.5",
    "gpt-5.6",
    "gpt-5.6-codex",
    "gpt-5.6-sol",
    "gpt-5.7",
    "gpt-6",
    "gpt-6-luna",
    "codex-auto-review",
    "gpt-reserve",
  ])("preserves all_turns for supported model %s", (model) => {
    const payload: ResponsesPayload = {
      input: "hello",
      model,
      reasoning: {
        context: "all_turns",
        effort: "high",
      },
    }

    expect(normalizeResponsesReasoningContext(payload)).toBeUndefined()
    expect(payload.reasoning).toEqual({
      context: "all_turns",
      effort: "high",
    })
  })

  test.each<{
    label: string
    reasoning: ResponsesPayload["reasoning"]
  }>([
    {
      label: "current_turn",
      reasoning: { effort: "high", context: "current_turn" },
    },
    { label: "auto", reasoning: { effort: "high", context: "auto" } },
    { label: "null context", reasoning: { effort: "high", context: null } },
    { label: "omitted context", reasoning: { effort: "high" } },
    { label: "null reasoning", reasoning: null },
    { label: "omitted reasoning", reasoning: undefined },
  ])("leaves $label unchanged on unsupported models", ({ reasoning }) => {
    const payload: ResponsesPayload = {
      input: "hello",
      model: "gpt-5.3-codex",
      reasoning:
        reasoning && typeof reasoning === "object" ?
          { ...reasoning }
        : reasoning,
    }

    expect(normalizeResponsesReasoningContext(payload)).toBeUndefined()
    expect(payload.reasoning).toEqual(reasoning)
  })

  for (const [transport, supportedEndpoints] of [
    ["http", ["/responses"]],
    ["websocket", ["/responses", "ws:/responses"]],
  ] as const) {
    test.each([
      {
        label: "gpt-5.3-codex downgrades all_turns to auto",
        requestedModel: "gpt-5.3-codex",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: { effort: "high", context: "auto", summary: "auto" },
      },
      {
        label:
          "mapped mai-code-2 -> gpt-5.3-codex downgrades all_turns to auto",
        requestedModel: "mai-code-2",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: { effort: "high", context: "auto", summary: "auto" },
      },
      {
        label:
          "endpoint alias mai-code-2 -> gpt-5.3-codex downgrades all_turns to auto",
        requestedModel: "mai-code-2",
        mappedModel: "mai-code-2",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: { effort: "high", context: "auto", summary: "auto" },
      },
      {
        label:
          "mapped gpt-5.4 -> gpt-5.3-codex uses final mapped model and downgrades",
        requestedModel: "gpt-5.4",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: { effort: "high", context: "auto", summary: "auto" },
      },
      {
        label: "gpt-5.4 preserves all_turns",
        requestedModel: "gpt-5.4",
        mappedModel: "gpt-5.4",
        endpointModelId: "gpt-5.4",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "gpt-5.4-mini preserves all_turns",
        requestedModel: "gpt-5.4-mini",
        mappedModel: "gpt-5.4-mini",
        endpointModelId: "gpt-5.4-mini",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "gpt-5.5 preserves all_turns",
        requestedModel: "gpt-5.5",
        mappedModel: "gpt-5.5",
        endpointModelId: "gpt-5.5",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "gpt-5.6 preserves all_turns",
        requestedModel: "gpt-5.6",
        mappedModel: "gpt-5.6",
        endpointModelId: "gpt-5.6",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "mapped alias -> gpt-5.6-codex preserves all_turns",
        requestedModel: "custom-codex",
        mappedModel: "gpt-5.6-codex",
        endpointModelId: "gpt-5.6-codex",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "gpt-6 preserves all_turns",
        requestedModel: "gpt-6",
        mappedModel: "gpt-6",
        endpointModelId: "gpt-6",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "gpt-5.3-codex preserves current_turn",
        requestedModel: "gpt-5.3-codex",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "current_turn" },
        expectedReasoning: {
          effort: "high",
          context: "current_turn",
          summary: "auto",
        },
      },
      {
        label: "gpt-5.3-codex preserves auto",
        requestedModel: "gpt-5.3-codex",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "auto" },
        expectedReasoning: { effort: "high", context: "auto", summary: "auto" },
      },
      {
        label: "gpt-5.3-codex preserves omitted context",
        requestedModel: "gpt-5.3-codex",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high" },
        expectedReasoning: { effort: "high", summary: "auto" },
      },
    ])(`$label over ${transport}`, async (scenario) => {
      const endpointModel = {
        capabilities: { limits: { max_prompt_tokens: 128000 } },
        id: scenario.endpointModelId,
        supported_endpoints: [...supportedEndpoints],
      }
      state.models = {
        object: "list",
        data: [endpointModel],
      } as typeof state.models
      responsesHandlerDependencies.resolveMappedModelTargets = (model) => [
        model === scenario.requestedModel ? scenario.mappedModel : model,
      ]
      responsesHandlerDependencies.findEndpointModel = (model) =>
        model === scenario.mappedModel ?
          (endpointModel as NonNullable<typeof state.models>["data"][number])
        : undefined
      createResponses.mockImplementation((payload) =>
        Promise.resolve(
          payload.stream ?
            streamChunks([])
          : createResponsesResult(payload.model),
        ),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: scenario.requestedModel,
          reasoning: scenario.reasoning,
          stream: transport === "websocket",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      await response.text()

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(createResponses.mock.calls[0][0].model).toBe(
        scenario.endpointModelId,
      )
      expect<unknown>(createResponses.mock.calls[0][0].reasoning).toEqual(
        scenario.expectedReasoning,
      )
      expect(createResponses.mock.calls[0][1].transport).toBe(transport)
    })
  }
})

describe("Codex task title model routing on Responses", () => {
  const taskTitlePrompt =
    "Generate a concise, single-line task title of at most 36 characters and under five words where possible."
  const titleInput = [
    { role: "user", content: [{ type: "input_text", text: taskTitlePrompt }] },
  ]

  beforeEach(() => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "gpt-test",
          supported_endpoints: ["/responses"],
        },
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "gpt-small",
          supported_endpoints: ["/responses"],
        },
      ],
    } as typeof state.models
    taskTitleDependencies.getSmallModelForProvider = (provider) =>
      provider === "copilot" ? "gpt-small" : undefined
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )
  })

  for (const [name, input, userAgent, expectedModel, marker] of [
    ["the final input item matches", titleInput, "codex/1.0", "gpt-small"],
    [
      "the penultimate input item matches",
      [
        ...titleInput,
        { role: "user", content: [{ type: "input_text", text: "Continue" }] },
      ],
      "codex/1.0",
      "gpt-small",
    ],
    [
      "only an earlier input item matches",
      [
        ...titleInput,
        { role: "user", content: [{ type: "input_text", text: "Continue" }] },
        { role: "user", content: [{ type: "input_text", text: "Again" }] },
      ],
      "codex/1.0",
      "gpt-test",
    ],
    [
      "the client explicitly identifies as Codex",
      titleInput,
      "other-client/1.0",
      "gpt-small",
      "codex",
    ],
    [
      "the marker is unknown",
      titleInput,
      "other-client/1.0",
      "gpt-test",
      "other",
    ],
    ["the client is not Codex", titleInput, "other-client/1.0", "gpt-test"],
  ] as const) {
    test(`selects ${expectedModel} when ${name}`, async () => {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({ model: "gpt-test", input }),
        headers: {
          "content-type": "application/json",
          "user-agent": userAgent,
          ...(marker ? { "x-codex-client": marker } : {}),
        },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(createResponses.mock.calls[0]?.[0].model).toBe(expectedModel)
    })
  }

  test("keeps the requested model when the Copilot small model is disabled", async () => {
    taskTitleDependencies.getSmallModelForProvider = () => undefined

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({ model: "gpt-test", input: titleInput }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex/1.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses.mock.calls[0]?.[0].model).toBe("gpt-test")
  })

  test("keeps request tools without remapping the configured small model", async () => {
    taskTitleDependencies.getSmallModelForProvider = () => "gpt-small"
    responsesHandlerDependencies.resolveMappedModelTargets = (model) => [
      model === "gpt-small" ? "gpt-test" : model,
    ]
    const tools = [
      {
        type: "function",
        name: "list_files",
        parameters: { type: "object" },
        strict: false,
      },
    ]

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "gpt-test",
        input: [
          { role: "developer", type: "additional_tools", tools },
          ...titleInput,
        ],
        tools,
        tool_choice: "required",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex/1.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const forwarded = createResponses.mock.calls[0]?.[0]
    expect(forwarded.model).toBe("gpt-small")
    expect(forwarded.tools).toEqual(tools)
    expect(forwarded.tool_choice).toBe("required")
    expect(forwarded.input).toEqual([
      { role: "developer", type: "additional_tools", tools },
      ...titleInput,
    ])
  })
})

describe("Codex Responses via Copilot Chat Completions request size", () => {
  test.each([
    {
      imageMiB: 3,
      stream: false,
      compaction: false,
      forwarded: true,
      nonCodex: false,
    },
    {
      imageMiB: 4,
      stream: false,
      compaction: false,
      forwarded: false,
      nonCodex: false,
    },
    {
      imageMiB: 4,
      stream: true,
      compaction: false,
      forwarded: false,
      nonCodex: false,
    },
    {
      imageMiB: 4,
      stream: false,
      compaction: true,
      forwarded: true,
      nonCodex: false,
    },
    {
      imageMiB: 5,
      stream: false,
      compaction: true,
      forwarded: false,
      nonCodex: false,
    },
    {
      imageMiB: 4,
      stream: false,
      compaction: false,
      forwarded: true,
      nonCodex: true,
    },
  ])(
    "handles $imageMiB MiB image (stream: $stream, compact: $compaction, non-Codex: $nonCodex)",
    async ({ imageMiB, stream, compaction, forwarded, nonCodex }) => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: {}, supports: {} },
            id: "gemini-test",
            supported_endpoints: ["/chat/completions"],
          },
        ],
      } as typeof state.models
      const upstream = spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({
          id: "chatcmpl-test",
          model: "gemini-test",
          choices: [
            {
              message: { content: "Summary", role: "assistant" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 1 },
        }),
      )
      try {
        const imageUrl = `data:image/png;base64,${"A".repeat(imageMiB * 1024 * 1024)}`
        const response = await createApp().request("/v1/responses", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": nonCodex ? "test-client" : "Codex/0.173.0",
          },
          body: JSON.stringify({
            model: "gemini-test",
            stream,
            input: [
              {
                role: "user",
                content: [{ type: "input_image", image_url: imageUrl }],
              },
              ...(compaction ? [{ type: "compaction_trigger" }] : []),
            ],
          }),
        })
        if (forwarded) {
          expect(response.status).toBe(200)
          expect(upstream).toHaveBeenCalledTimes(1)
          const [url, init] = upstream.mock.calls[0]
          expect(
            typeof url === "string" && url.endsWith("/chat/completions"),
          ).toBe(true)
          expect(typeof init?.body).toBe("string")
          const forwardedPayload = JSON.parse(
            init?.body as string,
          ) as ChatCompletionsPayload
          const imageUrls = forwardedPayload.messages.flatMap((message) =>
            Array.isArray(message.content) ?
              message.content.flatMap((part) =>
                part.type === "image_url" ? [part.image_url.url] : [],
              )
            : [],
          )
          expect(imageUrls).toEqual([imageUrl])
        } else if (stream) {
          expect(response.status).toBe(200)
          const events = (await response.text())
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)
          expect(events.map((event) => event.type)).toEqual([
            "error",
            "response.failed",
          ])
          expect(events[1]).toMatchObject({
            response: { error: { code: "context_length_exceeded" } },
          })
          expect(upstream).not.toHaveBeenCalled()
        } else {
          expect(response.status).toBe(400)
          const body = (await response.json()) as {
            error: { message: string }
          }
          expect(body).toMatchObject({
            error: { code: "context_length_exceeded", param: "input" },
          })
          expect(body.error.message).toContain(compaction ? "5 MiB" : "4 MiB")
          expect(upstream).not.toHaveBeenCalled()
        }
      } finally {
        upstream.mockRestore()
      }
    },
  )
})

describe("responses injected page context", () => {
  test.each([false, true])(
    "accepts page context with stream=%s",
    async (stream) => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: { max_prompt_tokens: 128000 } },
            id: "gemini-test",
            supported_endpoints: ["/v1/messages"],
          },
        ],
      } as typeof state.models
      const handleMessages = mock(
        (_context: Context, _payload: AnthropicMessagesPayload) =>
          Promise.resolve(
            createMessagesResponse([{ type: "text", text: "Hi!" }]),
          ),
      )
      responsesMessagesDependencies.executeMessagesTarget = handleMessages

      const response = await createApp().request("/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Codex/0.167.0",
        },
        body: JSON.stringify({
          model: "gemini-test",
          stream,
          input: [
            {
              type: "function_call_output",
              namespace: "agent",
              name: "codex_apps_open_page",
              output: '{"page_id":null}',
            },
            {
              type: "function_call_output",
              namespace: "agent",
              name: "codex_apps_selected_page_part_1_of_1",
              output:
                'Companion Page snapshot part 1 of 1:\n{"page_id":null,"document_view":null}',
            },
            {
              type: "function_call_output",
              namespace: "codex_app",
              name: "send_message_to_thread",
              output:
                "<codex_delegation>\n  <source_thread_id>t-1</source_thread_id>\n  <input>hi</input>\n</codex_delegation>",
            },
            { type: "message", role: "user", content: "hi" },
          ],
        }),
      })

      expect(response.status).toBe(200)
      expect(handleMessages).toHaveBeenCalledTimes(1)
      const forwarded = handleMessages.mock.calls[0]?.[1]
      expect(forwarded?.stream).toBe(stream)
      const blocks = getMessageBlocks(forwarded)
      expect(blocks).toContainEqual({ type: "text", text: '{"page_id":null}' })
      expect(blocks).toContainEqual({
        type: "text",
        text: "codex_app.send_message_to_thread:",
      })
      expect(blocks.some((block) => block.type === "tool_result")).toBe(false)
      if (stream) {
        const body = await response.text()
        expect(body).toContain("event: response.completed")
        expect(body).toContain("Hi!")
      } else {
        expect(await response.json()).toMatchObject({
          status: "completed",
          output_text: "Hi!",
        })
      }
    },
  )
})

describe("Responses Messages compaction replay", () => {
  test.each([false, true])(
    "restores handoff text for Copilot with stream=%s",
    async (stream) => {
      const summary =
        "DeepSeek prepared the change; preserve this context for review."
      const action = { role: "user", content: "Review the next command" }
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          model: "gpt-test",
          stream,
          input: [
            {
              type: "compaction",
              id: "cmp-deepseek",
              encrypted_content: encodeMessagesCompaction(summary),
            },
            action,
          ],
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses.mock.calls[0][0].input).toEqual([
        {
          type: "message",
          role: "user",
          content: `${COMPACTION_REPLAY_PROMPT}${summary}`,
        },
        action,
      ])
    },
  )
})

describe("responses reasoning transport isolation", () => {
  test("keeps only Messages reasoning when switching to a Messages model", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "claude-test",
          supported_endpoints: ["/v1/messages"],
        },
      ],
    } as typeof state.models
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          createMessagesResponse([{ type: "text", text: "done" }]),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-test",
        input: [
          {
            id: "rs_native",
            type: "reasoning",
            summary: [],
            encrypted_content: "native-reasoning",
          },
          {
            role: "assistant",
            type: "message",
            content: "Visible answer",
          },
          {
            id: "rs_messages__a1",
            type: "reasoning",
            summary: [],
            encrypted_content: "messages-reasoning",
          },
          {
            type: "function_call",
            call_id: "call-1",
            name: "read_file",
            arguments: '{"path":"README.md"}',
          },
          {
            type: "function_call_output",
            call_id: "call-1",
            output: "file contents",
          },
          { role: "user", type: "message", content: "Continue" },
        ],
        tools: [
          {
            type: "function",
            name: "read_file",
            description: "Read a file",
            parameters: { type: "object" },
            strict: false,
          },
        ],
      }),
      headers: {
        "content-type": "application/json",
        "session-id": "switch-session",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const forwarded = handleMessages.mock.calls[0]?.[1]
    const blocks = getMessageBlocks(forwarded)
    expect(getThinkingSignatures(forwarded)).toEqual(["messages-reasoning"])
    expect(blocks).toContainEqual({ type: "text", text: "Visible answer" })
    expect(
      blocks.some(
        (block) => block.type === "tool_use" && block.id === "call-1",
      ),
    ).toBe(true)
    expect(
      blocks.some(
        (block) =>
          block.type === "tool_result" && block.content === "file contents",
      ),
    ).toBe(true)
  })

  for (const [name, models] of [
    [
      "Responses to Messages to Responses",
      ["gpt-test", "claude-test", "gpt-test"],
    ],
    [
      "Messages to Responses to Messages",
      ["claude-test", "gpt-test", "claude-test"],
    ],
  ] as const) {
    test(`round-trips retained client history from ${name}`, async () => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: { max_prompt_tokens: 128000 } },
            id: "gpt-test",
            supported_endpoints: ["/responses"],
          },
          {
            capabilities: { limits: { max_prompt_tokens: 128000 } },
            id: "claude-test",
            supported_endpoints: ["/v1/messages"],
          },
        ],
      } as typeof state.models
      createResponses.mockImplementation((payload) =>
        Promise.resolve(
          createReasoningResult(payload.model, "rs_native", "native-reasoning"),
        ),
      )
      const handleMessages = mock(
        (_context: Context, _payload: AnthropicMessagesPayload) =>
          Promise.resolve(
            createMessagesResponse([
              {
                type: "thinking",
                thinking: "Messages reasoning",
                signature: "messages-reasoning",
              },
              { type: "text", text: "Answer from claude-test" },
            ]),
          ),
      )
      responsesMessagesDependencies.executeMessagesTarget = handleMessages

      const history: Array<unknown> = []
      for (const [index, model] of models.entries()) {
        history.push({
          role: "user",
          type: "message",
          content: `Turn ${index + 1}`,
        })
        const response = await createApp().request("/v1/responses", {
          body: JSON.stringify({ model, input: history }),
          headers: {
            "content-type": "application/json",
            "session-id": "round-trip-session",
          },
          method: "POST",
        })

        expect(response.status).toBe(200)
        const result = (await response.json()) as ResponsesResult
        history.push(...result.output)
      }

      if (models[0] === "gpt-test") {
        const replayedInput = createResponses.mock.calls[1]?.[0].input
        expect(
          Array.isArray(replayedInput) ?
            replayedInput
              .filter((item) => item.type === "reasoning")
              .map((item) =>
                "encrypted_content" in item ?
                  item.encrypted_content
                : undefined,
              )
          : [],
        ).toEqual(["native-reasoning"])
        expect(
          getThinkingSignatures(handleMessages.mock.calls[0]?.[1]),
        ).toEqual([])
      } else {
        const switchedInput = createResponses.mock.calls[0]?.[0].input
        expect(
          Array.isArray(switchedInput)
            && switchedInput.some((item) => item.type === "reasoning"),
        ).toBe(false)
        expect(
          getThinkingSignatures(handleMessages.mock.calls[1]?.[1]),
        ).toEqual(["messages-reasoning"])
      }
    })
  }
})

describe("responses handler token usage", () => {
  test("routes a Messages-only Copilot model through the Responses Lite adapter", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-test",
          model_picker_enabled: true,
          name: "Claude Test",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages"],
          vendor: "anthropic",
          version: "test",
        },
        {
          capabilities: {
            family: "deepseek",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "deepseek-v4.1-flash",
          model_picker_enabled: true,
          name: "DeepSeek V4.1 Flash",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages"],
          vendor: "deepseek",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [
              {
                type: "tool_use",
                id: "call-patch",
                name: "apply_patch",
                input: { input: "*** Begin Patch" },
              },
            ],
            id: "msg-lite",
            model: "claude-test",
            role: "assistant",
            stop_reason: "tool_use",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 8, output_tokens: 4 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-test",
        input: [
          {
            role: "developer",
            type: "additional_tools",
            tools: [{ type: "custom", name: "apply_patch" }],
          },
          { role: "user", type: "message", content: "Patch it" },
        ],
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).toHaveBeenCalledTimes(1)
    expect(handleMessages.mock.calls[0]?.[1].tools?.[0]?.name).toBe(
      "apply_patch",
    )
    const body = (await response.json()) as { output: Array<unknown> }
    expect(body.output[0]).toEqual(
      expect.objectContaining({
        type: "custom_tool_call",
        call_id: "call-patch",
        name: "apply_patch",
        input: "*** Begin Patch",
      }),
    )
  })

  test("forwards session, request, and subagent context to the Messages adapter", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-test",
          model_picker_enabled: true,
          name: "Claude Test",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages"],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (
        _context: Context,
        _payload: AnthropicMessagesPayload,
        _options?: CompletionPayloadOptions,
      ) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-context",
            model: "claude-test",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const payload = {
      input: [{ content: "Patch it", role: "user", type: "message" }],
      model: "claude-test",
    }

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify(payload),
      headers: {
        "content-type": "application/json",
        "session-id": "root-session",
        "thread-id": "child-thread",
        "x-openai-subagent": "collab_spawn",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(handleMessages).toHaveBeenCalledTimes(1)

    const dispatchOptions = handleMessages.mock.calls[0]?.[2]
    const expectedSessionId = getUUID("root-session")
    expect(dispatchOptions?.sessionId).toBe(expectedSessionId)
    expect(dispatchOptions?.requestId).toBe(getUUID("child-thread_"))
    expect(dispatchOptions?.subagentMarker).toEqual({
      agent_id: "child-thread",
      agent_type: "subagent",
      session_id: "root-session",
    })
  })

  test("rejects gpt-prefixed models without Responses endpoint support for Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "gpt",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "gpt-messages-only",
          model_picker_enabled: true,
          name: "GPT Messages Only",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages", "/chat/completions"],
          vendor: "openai",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(Response.json({})),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "gpt-messages-only",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(400)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).not.toHaveBeenCalled()
    const body = (await response.json()) as {
      error: { message: string; type: string }
    }
    expect(body.error.type).toBe("invalid_request_error")
    expect(body.error.message).toContain(
      "This model does not support the responses endpoint",
    )
  })

  test("routes codex-prefixed models through the native Responses API for Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "codex",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "codex-mini-latest",
          model_picker_enabled: true,
          name: "Codex Mini Latest",
          object: "model",
          preview: false,
          supported_endpoints: ["/responses"],
          vendor: "openai",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(Response.json({})),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "codex-mini-latest",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(handleMessages).not.toHaveBeenCalled()
  })

  test("routes non-gpt models without fallback endpoints through the Messages adapter for Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-no-endpoints",
          model_picker_enabled: true,
          name: "Claude No Endpoints",
          object: "model",
          preview: false,
          supported_endpoints: [],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-codex",
            model: "claude-no-endpoints",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-no-endpoints",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).toHaveBeenCalledTimes(1)
  })

  test("routes non-gpt models with native Responses support through the Messages adapter for Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-responses",
          model_picker_enabled: true,
          name: "Claude Responses",
          object: "model",
          preview: false,
          supported_endpoints: ["/responses"],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-codex-native",
            model: "claude-responses",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-responses",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).toHaveBeenCalledTimes(1)
  })

  test("routes non-gpt models with native Responses support through the Messages adapter for OpenCode clients without Codex tool tips", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "grok",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "grok-code-fast-1",
          model_picker_enabled: true,
          name: "Grok Code Fast 1",
          object: "model",
          preview: false,
          supported_endpoints: ["/responses"],
          vendor: "xai",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-opencode-native",
            model: "grok-code-fast-1",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "grok-code-fast-1",
        instructions: "Base instructions",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "opencode/2.0.24",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).toHaveBeenCalledTimes(1)
    expect(handleMessages.mock.calls[0]?.[1].system).toEqual([
      {
        type: "text",
        text: "Base instructions",
        cache_control: { type: "ephemeral" },
      },
    ])
  })

  test("keeps gpt-prefixed chat fallback working for OpenCode clients when Responses endpoint is unavailable", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "gpt",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "gpt-4.1",
          model_picker_enabled: true,
          name: "GPT 4.1",
          object: "model",
          preview: false,
          supported_endpoints: ["/chat/completions"],
          vendor: "openai",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-opencode-gpt41",
            model: "gpt-4.1",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "gpt-4.1",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "opencode/2.0.24",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).toHaveBeenCalledTimes(1)
  })

  test("injects tool call tips into the Messages adapter only for Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-tips",
          model_picker_enabled: true,
          name: "Claude Tips",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages"],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-tips",
            model: "claude-tips",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const app = createApp()
    const codexResponse = await app.request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-tips",
        instructions: "Base instructions",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })
    const codexDeepSeekResponse = await app.request("/v1/responses", {
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        instructions: "Base instructions",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })
    const otherResponse = await app.request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-tips",
        instructions: "Base instructions",
        input: "hello",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(codexResponse.status).toBe(200)
    expect(codexDeepSeekResponse.status).toBe(200)
    expect(otherResponse.status).toBe(200)
    expect(handleMessages).toHaveBeenCalledTimes(3)
    expect(MESSAGES_TOOL_CALL_TIPS).toContain(
      "Do not call `notify()` in `functions.exec` scripts.",
    )
    expect(handleMessages.mock.calls[0]?.[1].system).toEqual([
      {
        type: "text",
        text: `Base instructions\n\n${MESSAGES_TOOL_CALL_TIPS}`,
        cache_control: { type: "ephemeral" },
      },
    ])
    expect(handleMessages.mock.calls[1]?.[1].system).toEqual([
      {
        type: "text",
        text: `Base instructions\n\n${MESSAGES_TOOL_CALL_TIPS}`,
        cache_control: { type: "ephemeral" },
      },
    ])
    expect(handleMessages.mock.calls[2]?.[1].system).toEqual([
      {
        type: "text",
        text: "Base instructions",
        cache_control: { type: "ephemeral" },
      },
    ])
  })

  test("rejects models without fallback endpoints for non-Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-no-endpoints",
          model_picker_enabled: true,
          name: "Claude No Endpoints",
          object: "model",
          preview: false,
          supported_endpoints: [],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(Response.json({})),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-no-endpoints",
        input: "hello",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(400)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).not.toHaveBeenCalled()
    const body = (await response.json()) as {
      error: { message: string; type: string }
    }
    expect(body.error.type).toBe("invalid_request_error")
    expect(body.error.message).toContain(
      "This model does not support the responses endpoint",
    )
  })

  test("uses websocket transport by default for dual-endpoint models", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "gpt-test",
          supported_endpoints: ["/responses", "ws:/responses"],
        },
      ],
    } as typeof state.models
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][1]?.transport).toBe("websocket")
    expect(createResponses.mock.calls[0][1]?.initiator).toBe("user")
    expect(createResponses.mock.calls[0][1]?.subagentMarker).toBeNull()
  })

  test("keeps HTTP transport for dual-endpoint models when websocket is disabled", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "gpt-test",
          supported_endpoints: ["/responses", "ws:/responses"],
        },
      ],
    } as typeof state.models
    responsesApiWebSocketEnabled = false
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][1]?.transport).toBe("http")
  })

  test.each([
    [true, true, true],
    [false, true, false],
    [true, false, false],
  ])(
    "enables compaction HTTP fallback with HTTP support %s and final trigger %s",
    async (supportsHttp, triggerLast, expected) => {
      const model = state.models?.data[0]
      if (!model) throw new Error("Missing test model")
      model.supported_endpoints =
        supportsHttp ? ["/responses", "ws:/responses"] : ["ws:/responses"]
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )
      const trigger = { type: "compaction_trigger" }
      const message = { role: "user", content: "hello" }
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: triggerLast ? [message, trigger] : [trigger, message],
          model: "gpt-test",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses.mock.calls[0][1]).toMatchObject({
        allowCompactionHttpFallback: expected,
        transport: "websocket",
      })
    },
  )

  test("keeps HTTP transport when the selected model only supports /responses", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][1]?.transport).toBe("http")
  })

  const reasoningEffortCases: Array<
    [string, string, Array<string> | undefined, string]
  > = [
    ["unsupported max", "max", ["low", "medium", "high", "xhigh"], "xhigh"],
    [
      "supported ultra alias",
      "ultra",
      ["none", "low", "medium", "high", "xhigh", "max"],
      "max",
    ],
    ["max without capabilities", "max", undefined, "max"],
    ["ultra without capabilities", "ultra", undefined, "max"],
    ["unknown effort", "turbo", undefined, "turbo"],
    [
      "supported max",
      "max",
      ["none", "low", "medium", "high", "xhigh", "max"],
      "max",
    ],
  ]
  test.each(reasoningEffortCases)(
    "forwards %s reasoning effort to native Responses",
    async (_scenario, effort, supportedEfforts, expectedEffort) => {
      if (supportedEfforts) {
        state.models!.data[0].capabilities.supports = {
          reasoning_effort: supportedEfforts,
        }
      }
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: "gpt-test",
          reasoning: { effort },
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(
        createResponses.mock.calls[0][0].reasoning as
          { effort?: string; summary?: string | null } | null | undefined,
      ).toEqual({
        effort: expectedEffort,
        summary: "auto",
      })
    },
  )

  for (const [transport, supportedEndpoints] of [
    ["http", ["/responses"]],
    ["websocket", ["/responses", "ws:/responses"]],
  ] as const) {
    test(`translates Guardian agent messages before the ${transport} transport`, async () => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: { max_prompt_tokens: 128000 } },
            id: "gpt-test",
            supported_endpoints: [...supportedEndpoints],
          },
        ],
      } as typeof state.models
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          model: "gpt-test",
          prompt_cache_key: "guardian:01a12870-03e0-7331-8eec-2b0677454fba",
          text: {
            format: {
              type: "json_schema",
              name: "guardian_decision",
              schema: { type: "object" },
            },
          },
          input: [
            { type: "message", role: "developer", content: "Review action" },
            {
              id: "amsg-1",
              type: "agent_message",
              author: "agent-a",
              recipient: "agent-b",
              content: [
                { type: "input_text", text: "Planned action" },
                {
                  type: "encrypted_content",
                  encrypted_content: "encrypted-handoff",
                },
              ],
            },
          ],
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      const [payload, options] = createResponses.mock.calls[0]
      expect(options.transport).toBe(transport)
      expect(options.initiator).toBe("user")
      expect(payload.input).toEqual([
        { type: "message", role: "developer", content: "Review action" },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Planned action" }],
        },
      ])
      expect(payload.prompt_cache_key).toBe(
        "guardian:01a12870-03e0-7331-8eec-2b0677454fba",
      )
      expect(payload.text?.format?.type).toBe("json_schema")
    })

    test(`sanitizes unsupported Copilot input fields before the ${transport} transport`, async () => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: { max_prompt_tokens: 128000 } },
            id: "gpt-test",
            supported_endpoints: [...supportedEndpoints],
          },
        ],
      } as typeof state.models
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: [
            {
              content: "hello",
              internal_chat_message_metadata_passthrough: {
                private: "must-not-be-forwarded",
              },
              role: "user",
            },
          ],
          model: "gpt-test",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(createResponses.mock.calls[0][1]?.transport).toBe(transport)
      expect(createResponses.mock.calls[0][1]?.clientSignal).toBeInstanceOf(
        AbortSignal,
      )
      expect(createResponses.mock.calls[0][0].input).toEqual([
        { content: "hello", role: "user" },
      ])
    })
  }

  test("does not add context management to native Responses API by default", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][0].context_management).toBeUndefined()
  })

  test("uses model Responses API compact threshold before max token fallback", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "gpt-threshold-test",
          supported_endpoints: ["/responses"],
        },
      ],
    } as typeof state.models
    responsesUtilsDependencies.getModelResponsesApiCompactThreshold = (
      model,
    ) => (model === "gpt-threshold-test" ? 272_000 * 0.8 : undefined)
    responsesUtilsDependencies.isContextManagementEnabledForResponses = () =>
      true
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-threshold-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][0].context_management).toEqual([
      {
        type: "compaction",
        compact_threshold: 217600,
      },
    ])
  })

  test("does not add context management when input ends with compaction trigger", async () => {
    responsesUtilsDependencies.isContextManagementEnabledForResponses = () =>
      true
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const latestInput = {
      content: "Continue after the latest compaction.",
      role: "user",
    }
    const compactionTrigger = {
      type: "compaction_trigger",
    }
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            content: "old content before compaction",
            role: "user",
          },
          {
            encrypted_content: "cipher",
            id: "compaction-1",
            type: "compaction",
          },
          {
            content: [
              {
                text: "Completed the review for the latest two commits.",
                type: "output_text",
              },
            ],
            phase: "final_answer",
            role: "assistant",
            type: "message",
          },
          latestInput,
          compactionTrigger,
        ],
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][0].context_management).toBeUndefined()
    expect(createResponses.mock.calls[0][0].input).toEqual([
      {
        encrypted_content: "cipher",
        id: "compaction-1",
        type: "compaction",
      },
      {
        content: [
          {
            text: "Completed the review for the latest two commits.",
            type: "output_text",
          },
        ],
        phase: "final_answer",
        role: "assistant",
        type: "message",
      },
      latestInput,
      compactionTrigger,
    ])
  })

  test.each(["other-client/1.0", "opencode/2.0.24"])(
    "preserves compaction trigger input with context management disabled for %s",
    async (userAgent) => {
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const input = [
        {
          content: "old content before compaction",
          role: "user",
        },
        {
          encrypted_content: "cipher",
          id: "compaction-1",
          type: "compaction",
        },
        {
          content: "Continue after the latest compaction.",
          role: "user",
        },
        {
          type: "compaction_trigger",
        },
      ]

      const app = createApp()
      const response = await app.request("/v1/responses", {
        body: JSON.stringify({
          input,
          model: "gpt-test",
        }),
        headers: {
          "content-type": "application/json",
          "user-agent": userAgent,
        },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(
        createResponses.mock.calls[0][0].context_management,
      ).toBeUndefined()
      expect(createResponses.mock.calls[0][0].input).toEqual(input)
    },
  )

  test("preserves custom apply_patch tools for Copilot Responses", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )
    const applyPatchTool = {
      type: "custom",
      name: "apply_patch",
      description: "Edit files with a patch",
      format: {
        type: "grammar",
        syntax: "lark",
        definition: "start: /.+/",
      },
    }

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-test",
        tools: [applyPatchTool],
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][0].tools?.[0]).toEqual(applyPatchTool)
  })

  test("fills empty namespace descriptions before forwarding to Copilot Responses", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            call_id: "call-search",
            type: "tool_search_output",
            tools: [
              {
                description: "",
                name: "workspace",
                tools: [],
                type: "namespace",
              },
            ],
          },
        ],
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(
      (
        createResponses.mock.calls[0][0].input?.[0] as {
          tools: Array<{ description: string }>
        }
      ).tools[0].description,
    ).toBe("workspace")
  })

  test.each(["gpt-5.6-sol", "gpt-6"])(
    "disables context management for %s even when enabled",
    async (model) => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: { max_prompt_tokens: 272000 } },
            id: model,
            supported_endpoints: ["/responses"],
          },
        ],
      } as typeof state.models
      responsesUtilsDependencies.isContextManagementEnabledForResponses = () =>
        true
      responsesUtilsDependencies.getModelResponsesApiCompactThreshold = () =>
        231200
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({ input: "hello", model }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(
        createResponses.mock.calls[0][0].context_management,
      ).toBeUndefined()
    },
  )

  test("uses root and current sessions for Responses request attribution", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const payload = {
      input: [
        {
          content: [{ text: "SUBAGENT_PROBE", type: "input_text" }],
          role: "user",
        },
      ],
      model: "gpt-test",
    }

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify(payload),
      headers: {
        "content-type": "application/json",
        "session-id": "root-session",
        "thread-id": "child-thread",
        "x-codex-parent-thread-id": "parent-thread",
        "x-openai-subagent": "collab_spawn",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)

    const options = createResponses.mock.calls[0][1]
    const expectedSessionId = getUUID("root-session")
    expect(options?.initiator).toBe("agent")
    expect(options?.sessionId).toBe(expectedSessionId)
    expect(options?.requestId).toBe(getUUID("child-thread_"))
    expect(options?.subagentMarker).toEqual({
      agent_id: "child-thread",
      agent_type: "subagent",
      session_id: "root-session",
    })
  })

  test("does not use Codex parent thread header as Responses session", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const payload = {
      input: [
        {
          content: [{ text: "SUBAGENT_PROBE", type: "input_text" }],
          role: "user",
        },
      ],
      model: "gpt-test",
    }

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify(payload),
      headers: {
        "content-type": "application/json",
        "session-id": "root-session",
        "x-codex-parent-thread-id": "parent-thread",
        "x-openai-subagent": "collab_spawn",
        "x-session-id": "alternate-session",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)

    const options = createResponses.mock.calls[0][1]
    const expectedSessionId = getUUID("root-session")
    expect(options?.initiator).toBe("user")
    expect(options?.sessionId).toBe(expectedSessionId)
    expect(options?.requestId).toBe(
      generateRequestIdFromPayload(
        { messages: payload.input },
        expectedSessionId,
      ),
    )
    expect(options?.subagentMarker).toBeNull()
  })

  test("uses session affinity for the Responses request id before the codex thread", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            content: [{ text: "hello", type: "input_text" }],
            role: "user",
          },
        ],
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
        "session-id": "root-session",
        "x-opencode-session-id": " affinity-1 ",
        "thread-id": "child-thread",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)

    const options = createResponses.mock.calls[0][1]
    expect(options?.sessionId).toBe(getUUID("root-session"))
    expect(options?.requestId).toBe(getUUID("affinity-1_"))
  })

  test.each([
    new Headers({
      "session-id": "root-session",
      "x-root-session-id": "plugin-root",
      "x-session-id": "child-session",
    }),
    new Headers({
      "x-root-session-id": "root-session",
      "x-session-id": "child-session",
    }),
    new Headers({ "x-session-id": "root-session" }),
    new Headers({
      "session-id": " ",
      "x-root-session-id": " root-session ",
      "x-session-id": "child-session",
    }),
    new Headers({
      "x-root-session-id": " ",
      "x-session-id": "root-session",
    }),
  ])(
    "attributes differing sessions without a Codex subagent header (%#)",
    async (headers) => {
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const payload = {
        input: [
          {
            content: [{ text: "hello", type: "input_text" }],
            role: "user",
          },
        ],
        model: "gpt-test",
      }

      headers.set("content-type", "application/json")
      headers.set("thread-id", "child-thread")
      headers.set("x-codex-parent-thread-id", "parent-thread")
      const app = createApp()
      const response = await app.request("/v1/responses", {
        body: JSON.stringify(payload),
        headers,
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)

      const options = createResponses.mock.calls[0][1]
      const expectedSessionId = getUUID("root-session")
      expect(options?.initiator).toBe("agent")
      expect(options?.requestId).toBe(getUUID("child-thread_"))
      expect(options?.sessionId).toBe(expectedSessionId)
      expect(options?.subagentMarker).toEqual({
        session_id: "root-session",
        agent_id: "child-thread",
        agent_type: "subagent",
      })
    },
  )

  test("attributes differing sessions independently of x-openai-subagent values", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const payload = {
      input: [
        {
          content: [{ text: "hello", type: "input_text" }],
          role: "user",
        },
      ],
      model: "gpt-test",
    }

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify(payload),
      headers: {
        "content-type": "application/json",
        "session-id": "root-session",
        "thread-id": "child-thread",
        "x-openai-subagent": "unexpected",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][1]?.initiator).toBe("agent")
    expect(createResponses.mock.calls[0][1]?.subagentMarker).toEqual({
      session_id: "root-session",
      agent_id: "child-thread",
      agent_type: "subagent",
    })
  })

  test.each(
    ["collab_spawn", "compact", "memory_consolidation", "review"].flatMap(
      (agentType) =>
        [false, true].map((withParent) => ({ agentType, withParent })),
    ),
  )(
    "attributes differing sessions regardless of hint $agentType or parent=$withParent",
    async ({ agentType, withParent }) => {
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const app = createApp()
      const response = await app.request("/v1/responses", {
        body: JSON.stringify({
          input: [
            {
              content: [{ text: "hello", type: "input_text" }],
              role: "user",
            },
          ],
          model: "gpt-test",
        }),
        headers: {
          "content-type": "application/json",
          "session-id": "root-session",
          "thread-id": "child-thread",
          ...(withParent ?
            { "x-codex-parent-thread-id": "parent-thread" }
          : {}),
          "x-openai-subagent": agentType,
        },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(createResponses.mock.calls[0][1]?.initiator).toBe("agent")
      expect(createResponses.mock.calls[0][1]?.subagentMarker).toEqual({
        agent_id: "child-thread",
        agent_type: "subagent",
        session_id: "root-session",
      })
    },
  )

  test("omits oversized input images before forwarding to Copilot Responses", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
              vision: {
                max_prompt_image_size: 8,
              },
            },
          },
          id: "gpt-test",
          supported_endpoints: ["/responses"],
        },
      ],
    } as typeof state.models
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            content: [
              { text: "look", type: "input_text" },
              {
                image_url: `data:image/png;base64,${"A".repeat(16)}`,
                type: "input_image",
              },
            ],
            role: "user",
          },
        ],
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    const image = (
      createResponses.mock.calls[0][0].input as Array<{
        content: Array<{
          detail?: string
          image_url?: string
          text?: string
          type: string
        }>
      }>
    )[0].content[1]
    expect(image.type).toBe("input_image")
    expect(image.detail).toBe("low")
    expect(image.image_url?.startsWith("data:image/png;base64,")).toBe(true)
    expect(image.text).toBeUndefined()
  })

  test("preserves multiple input images before forwarding to Copilot Responses", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
              vision: {
                max_prompt_image_size: 1024,
                max_prompt_images: 1,
              },
            },
          },
          id: "gpt-test",
          supported_endpoints: ["/responses"],
        },
      ],
    } as typeof state.models
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const firstImageUrl = `data:image/png;base64,${"A".repeat(8)}`
    const secondImageUrl = `data:image/png;base64,${"B".repeat(8)}`

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            content: [
              { text: "look", type: "input_text" },
              {
                detail: "low",
                image_url: firstImageUrl,
                type: "input_image",
              },
              {
                detail: "low",
                image_url: secondImageUrl,
                type: "input_image",
              },
            ],
            role: "user",
          },
        ],
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][0].input).toEqual([
      {
        content: [
          { text: "look", type: "input_text" },
          { detail: "low", image_url: firstImageUrl, type: "input_image" },
          { detail: "low", image_url: secondImageUrl, type: "input_image" },
        ],
        role: "user",
      },
    ])
  })

  const imageInput = (count: number, compaction = false) => {
    const image = {
      image_url: `data:image/png;base64,${"A".repeat(8)}`,
      type: "input_image",
    }
    return [
      { content: [image, image], role: "user" },
      {
        call_id: "call_1",
        output: Array.from({ length: count - 2 }, () => image),
        type: "custom_tool_call_output",
      },
      ...(compaction ? [{ type: "compaction_trigger" }] : []),
    ]
  }

  test("fails a streamed request with 45 input images as context_length_exceeded", async () => {
    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        input: imageInput(45),
        model: "gpt-test",
        stream: true,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const events = (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)
    expect(events.map((event) => event.type)).toEqual([
      "error",
      "response.failed",
    ])
    const failed = events[1]
    expect(failed.type === "response.failed" && failed.response.error).toEqual({
      code: "context_length_exceeded",
      message: expect.stringContaining("has 45 images") as unknown as string,
    })
    expect(createResponses).not.toHaveBeenCalled()
  })

  test("rejects a non-streaming request with 45 input images with HTTP 400", async () => {
    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({ input: imageInput(45), model: "gpt-test" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: { code: "context_length_exceeded", type: "invalid_request_error" },
    })
    expect(createResponses).not.toHaveBeenCalled()
  })

  test("applies the configured image threshold inclusively and exempts compaction", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )
    const app = createApp()
    const send = (images: number, compact = false) =>
      app.request("/v1/responses", {
        body: JSON.stringify({
          input: imageInput(images, compact),
          model: "gpt-test",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

    responsesHandlerDependencies.getResponsesImageSoftLimit = () => 52
    expect((await send(51)).status).toBe(200)
    responsesHandlerDependencies.getResponsesImageSoftLimit = () => 3
    const blocked = await send(3)
    expect(blocked.status).toBe(400)
    expect(blocked.headers.has("x-trace-id")).toBe(true)
    expect(await blocked.text()).toContain("responsesImageSoftLimit: 3")
    expect((await send(4)).status).toBe(400)
    expect((await send(4, true)).status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(2)
  })

  test.each([
    { compaction: false, images: 44 },
    { compaction: true, images: 49 },
  ])(
    "forwards $images input images (compaction trigger: $compaction)",
    async ({ compaction, images }) => {
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: imageInput(images, compaction),
          model: "gpt-test",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
    },
  )

  test("enables vision header option when input images appear only in tool call outputs", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            content: [{ text: "take a screenshot", type: "input_text" }],
            role: "user",
          },
          {
            call_id: "call_vision_1",
            output: [
              {
                detail: "low",
                image_url: `data:image/png;base64,${"A".repeat(8)}`,
                type: "input_image",
              },
            ],
            status: "completed",
            type: "function_call_output",
          },
        ],
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][1]).toMatchObject({
      initiator: "agent",
      vision: true,
    })
  })

  test("records usage from failed streaming responses and falls back to interaction id", async () => {
    createResponses.mockImplementation(() =>
      Promise.resolve(
        streamChunks([
          {
            data: JSON.stringify({
              copilot_usage: {
                total_nano_aiu: 1234,
              },
              response: {
                created_at: 0,
                error: {
                  message: "request failed",
                },
                id: "resp_123",
                incomplete_details: null,
                instructions: null,
                metadata: null,
                model: "gpt-test",
                object: "response",
                output: [],
                output_text: "",
                parallel_tool_calls: false,
                status: "failed",
                temperature: null,
                tool_choice: "auto",
                tools: [],
                top_p: null,
                usage: {
                  input_tokens: 5,
                  input_tokens_details: {
                    cached_tokens: 1,
                  },
                  output_tokens: 2,
                  total_tokens: 7,
                },
              },
              sequence_number: 1,
              type: "response.failed",
            }),
            event: "response.failed",
            id: "event_1",
          },
        ]),
      ),
    )

    const app = createApp()
    const payload = {
      input: "hello",
      model: "gpt-test",
      stream: true,
    }

    const response = await app.request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    })

    expect(response.status).toBe(200)
    await response.text()

    const eventsResponse = await app.request(
      "/token-usage/events?period=day&page=1&page_size=10",
    )
    expect(eventsResponse.status).toBe(200)

    const page = (await eventsResponse.json()) as {
      items: Array<{
        cache_read_input_tokens: number
        input_tokens: number
        output_tokens: number
        session_id: string
        total_nano_aiu: number | null
        total_tokens: number
      }>
    }
    expect(page.items).toHaveLength(1)

    const expectedRequestId = generateRequestIdFromPayload({
      messages: payload.input,
    })
    const expectedInteractionId = getUUID(expectedRequestId)

    expect(page.items[0]?.session_id).toBe(expectedInteractionId)
    expect(page.items[0]?.cache_read_input_tokens).toBe(1)
    expect(page.items[0]?.input_tokens).toBe(4)
    expect(page.items[0]?.output_tokens).toBe(2)
    expect(page.items[0]?.total_nano_aiu).toBe(1234)
    expect(page.items[0]?.total_tokens).toBe(7)
  })
})

describe("Responses compaction stream IDs", () => {
  for (const [transport, supportedEndpoints] of [
    ["http", ["/responses"]],
    ["websocket", ["/responses", "ws:/responses"]],
  ] as const) {
    test.each([true, false])(
      `keeps one response and checkpoint over ${transport} with SSE event names=%s`,
      async (includeEventName) => {
        state.models!.data[0].supported_endpoints = [...supportedEndpoints]
        const checkpoint = {
          id: "checkpoint-added",
          type: "compaction",
          encrypted_content: "final-checkpoint",
        } as const
        const events: Array<ResponseStreamEvent> = [
          {
            type: "response.created",
            sequence_number: 0,
            response: {
              ...createResponsesResult("gpt-test"),
              id: "response-created",
              status: "in_progress",
            },
          },
          {
            type: "response.in_progress",
            sequence_number: 1,
            response: {
              ...createResponsesResult("gpt-test"),
              id: "response-in-progress",
              status: "in_progress",
            },
          },
          {
            type: "response.output_item.added",
            sequence_number: 2,
            output_index: 0,
            item: { ...checkpoint, encrypted_content: "initial-checkpoint" },
          },
          {
            type: "response.output_item.done",
            sequence_number: 3,
            output_index: 0,
            item: { ...checkpoint, id: "checkpoint-done" },
          },
          {
            type: "response.completed",
            sequence_number: 4,
            response: {
              ...createResponsesResult("gpt-test"),
              id: "response-completed",
              output: [
                {
                  ...checkpoint,
                  id: "checkpoint-completed",
                  encrypted_content: "rewrapped-checkpoint",
                },
              ],
            },
          },
        ]
        const instructions = "x".repeat(256 * 1024)
        const rawFrames = events.map((event) => {
          const frame =
            "response" in event ?
              { ...event, response: { ...event.response, instructions } }
            : event
          return ` ${JSON.stringify(frame)} `
        })
        createResponses.mockImplementation(() =>
          Promise.resolve(
            streamChunks(
              rawFrames.map((data, index) => {
                const chunk =
                  transport === "websocket" ?
                    createResponsesWebSocketStreamChunk(data)
                  : { data, event: events[index].type }
                return {
                  ...chunk,
                  event: includeEventName ? chunk.event : undefined,
                }
              }),
            ),
          ),
        )

        const parseSpy = spyOn(JSON, "parse")
        let body: string
        try {
          const response = await createApp().request("/v1/responses", {
            body: JSON.stringify({
              input: [
                { role: "user", content: "Compact this conversation." },
                { type: "compaction_trigger" },
              ],
              model: "gpt-test",
              stream: true,
            }),
            headers: { "content-type": "application/json" },
            method: "POST",
          })
          expect(response.status).toBe(200)
          body = await response.text()
          for (const data of rawFrames) {
            expect(
              parseSpy.mock.calls.filter(([input]) => input === data),
            ).toHaveLength(1)
          }
        } finally {
          parseSpy.mockRestore()
        }
        expect(body).toContain(`data: ${rawFrames[0]}\n`)
        const forwarded = body
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)

        expect(createResponses.mock.calls[0][1].transport).toBe(transport)
        expect(forwarded.map((event) => event.type)).toEqual(
          events.map((event) => event.type),
        )
        const checkpointIds = new Set<string | undefined>()
        for (const event of forwarded) {
          if ("response" in event) {
            expect(event.response.id).toBe("response-created")
          }
          if (event.type === "response.output_item.done") {
            expect(event.item).toEqual(checkpoint)
            checkpointIds.add(event.item.id)
          }
          if (event.type === "response.completed") {
            expect(event.response.output).toEqual([checkpoint])
            for (const item of event.response.output) checkpointIds.add(item.id)
          }
        }
        expect([...checkpointIds]).toEqual([checkpoint.id])
      },
    )
  }
})

describe("responses handler interrupted streams", () => {
  test("delivers failure events when the Messages stream ends before initialization", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-test",
          model_picker_enabled: true,
          name: "Claude Test",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages"],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close()
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-test",
        input: [{ role: "user", type: "message", content: "hi" }],
        stream: true,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type") ?? "").toContain(
      "text/event-stream",
    )

    const body = await response.text()
    const events = body
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as { type: string })

    expect(events.map((event) => event.type)).toEqual([
      "response.created",
      "response.in_progress",
      "error",
      "response.failed",
    ])
  })
})

describe("responses handler native stream termination", () => {
  const createdChunk = (model: string) => ({
    data: JSON.stringify({
      response: { ...createResponsesResult(model), status: "in_progress" },
      sequence_number: 0,
      type: "response.created",
    }),
    event: "response.created",
  })

  const completedChunk = (model: string) => ({
    data: JSON.stringify({
      response: createResponsesResult(model),
      sequence_number: 1,
      type: "response.completed",
    }),
    event: "response.completed",
  })

  const streamRequest = async (
    chunks: () => AsyncGenerator<Record<string, unknown>>,
  ) => {
    createResponses.mockImplementation(() => Promise.resolve(chunks()))
    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({ input: "hello", model: "gpt-test", stream: true }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    expect(response.status).toBe(200)
    return (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)
  }

  test("closes a stream that ended without a terminal event with response.failed", async () => {
    const events = await streamRequest(async function* () {
      await Promise.resolve()
      yield createdChunk("gpt-test")
    })

    expect(events.map((event) => event.type)).toEqual([
      "response.created",
      "response.failed",
    ])
    const failed = events.at(-1)
    expect(failed?.type === "response.failed" && failed.response).toMatchObject(
      {
        error: { code: "server_error" },
        id: "resp-test",
        model: "gpt-test",
        status: "failed",
      },
    )
  })

  test("follows a bare upstream error event with a classified response.failed", async () => {
    const events = await streamRequest(async function* () {
      await Promise.resolve()
      yield {
        data: JSON.stringify({
          code: null,
          message: "Upstream connection lost",
          param: null,
          sequence_number: 0,
          type: "error",
        }),
        event: "error",
      }
    })

    expect(events.map((event) => event.type)).toEqual([
      "error",
      "response.failed",
    ])
    const failed = events[1]
    expect(failed.type === "response.failed" && failed.response.error).toEqual({
      code: "server_error",
      message: "Upstream connection lost",
    })
  })

  test("still sends response.failed when an undecodable event aborts the loop", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {})
    try {
      const events = await streamRequest(async function* () {
        await Promise.resolve()
        yield createdChunk("gpt-test")
        yield { data: "{not json", event: "response.output_text.delta" }
      })

      expect(events.map((event) => event.type)).toEqual([
        "response.created",
        "response.failed",
      ])
    } finally {
      errorSpy.mockRestore()
    }
  })

  test("does not add events when the upstream sent its own terminal event", async () => {
    const events = await streamRequest(async function* () {
      await Promise.resolve()
      yield createdChunk("gpt-test")
      yield completedChunk("gpt-test")
    })

    expect(events.map((event) => event.type)).toEqual([
      "response.created",
      "response.completed",
    ])
  })
})
