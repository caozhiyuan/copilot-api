import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { Hono } from "hono"
import { createFallbackModel } from "~/lib/catalog/provider-model"
import { HTTPError } from "~/lib/http/error"
import { requestContext } from "~/lib/http/request-context"

import type {
  AnthropicMessagesPayload,
  AnthropicResponse,
} from "~/lib/types/anthropic"
import type { Model } from "@copilot-api/core/types/models"
import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/lib/types/chat-completions"
import type {
  createMessages as createCopilotMessages,
  CreateMessagesReturn,
} from "~/services/copilot/create-messages"
import type {
  CreateResponsesReturn,
  ResponsesPayload,
  ResponsesTransport,
} from "~/lib/types/responses"

import { COMPACT_REQUEST } from "@copilot-api/runtime/http/compact"
import { state } from "@copilot-api/runtime/state"
import { installModelsDevCatalog } from "@copilot-api/runtime/catalog/models-dev-cache"
import { closeUsageStore, getTokenUsageEventsPage } from "~/lib/token-usage"

import { modelsDevCatalogFixture } from "@copilot-api/runtime/testing/models-dev-catalog"

import { createResponsesResult } from "./fixtures/responses"
import { createResponsesWebSocketStreamChunk } from "~/services/copilot/create-responses"

const DB_PATH_ENV = "COPILOT_API_SQLITE_DB_PATH"

let capturedPayload: ChatCompletionsPayload | null = null
let capturedMessagesPayload: AnthropicMessagesPayload | null = null
let capturedResponsesPayload: ResponsesPayload | null = null
let capturedResponsesOptions: {
  transport?: ResponsesTransport
} | null = null
let responsesApiWebSocketEnabled = true

const createChatCompletions = mock(
  (payload: ChatCompletionsPayload): Promise<ChatCompletionResponse> => {
    capturedPayload = payload
    return Promise.resolve({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 0,
      model: payload.model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "ok",
          },
          logprobs: null,
          finish_reason: "stop",
        },
      ],
    })
  },
)
const createMessages = mock(
  (
    payload: AnthropicMessagesPayload,
    _anthropicBetaHeader: Parameters<typeof createCopilotMessages>[1],
    _options: Parameters<typeof createCopilotMessages>[2],
  ): Promise<CreateMessagesReturn> => {
    capturedMessagesPayload = payload
    return Promise.resolve(createMessagesResult(payload.model))
  },
)
const createResponses = mock(
  (
    payload: ResponsesPayload,
    options: {
      transport?: ResponsesTransport
    },
  ): Promise<CreateResponsesReturn> => {
    capturedResponsesPayload = payload
    capturedResponsesOptions = options
    return Promise.resolve(createResponsesResult(payload.model))
  },
)

const {
  handleWithChatCompletions,
  handleWithMessagesApi,
  handleWithResponsesApi,
  messagesApiFlowDependencies,
  prepareCopilotChatCompletionsPayload,
} = await import("~/routes/messages/api-flows")
const { responsesUtilsDependencies } =
  await import("~/services/execution/responses/utils")

const defaultMessagesApiFlowDependencies = { ...messagesApiFlowDependencies }
const defaultResponsesUtilsDependencies = { ...responsesUtilsDependencies }

const logger = {
  debug: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Parameters<typeof handleWithChatCompletions>[2]["logger"]

const createContext = () =>
  ({
    json: (body: unknown) => Response.json(body),
  }) as Parameters<typeof handleWithChatCompletions>[0]

beforeEach(async () => {
  process.env[DB_PATH_ENV] = ":memory:"
  await closeUsageStore()
  capturedPayload = null
  capturedMessagesPayload = null
  capturedResponsesPayload = null
  capturedResponsesOptions = null
  responsesApiWebSocketEnabled = true
  messagesApiFlowDependencies.createChatCompletions = createChatCompletions
  messagesApiFlowDependencies.createMessages = createMessages
  messagesApiFlowDependencies.createResponses = createResponses
  messagesApiFlowDependencies.getRawProviderConfig = () => null
  responsesUtilsDependencies.getModelResponsesApiCompactThreshold = () =>
    undefined
  responsesUtilsDependencies.isContextManagementEnabledForMessages = () => true
  responsesUtilsDependencies.isContextManagementEnabledForResponses = () =>
    false
  responsesUtilsDependencies.isResponsesApiWebSocketEnabled = () =>
    responsesApiWebSocketEnabled
  createChatCompletions.mockClear()
  createMessages.mockClear()
  createResponses.mockClear()
})

afterEach(async () => {
  Object.assign(messagesApiFlowDependencies, defaultMessagesApiFlowDependencies)
  Object.assign(responsesUtilsDependencies, defaultResponsesUtilsDependencies)
  await closeUsageStore()
  Reflect.deleteProperty(process.env, DB_PATH_ENV)
})

const updatesBeta = "thinking-display-updates-2026-08-18"

test.each([
  {
    beta: `unknown, ${updatesBeta} ,other`,
    display: "updates",
    expected: "updates",
  },
  { beta: undefined, display: "updates", expected: "summarized" },
  { beta: `${updatesBeta}-other`, display: "updates", expected: "summarized" },
  { beta: updatesBeta, display: "omitted", expected: "summarized" },
  { beta: updatesBeta, display: undefined, expected: "summarized" },
])(
  "gates adaptive thinking updates on an explicit display and beta %j",
  async ({ beta, display, expected }) => {
    const selectedModel = createFallbackModel("claude-opus-4.8")
    selectedModel.capabilities.supports.adaptive_thinking = true
    await handleWithMessagesApi(
      createContext(),
      {
        model: selectedModel.id,
        max_tokens: 128,
        messages: [{ role: "user", content: "hello" }],
        thinking: display ? { type: "adaptive", display } : undefined,
      },
      {
        logger,
        selectedModel,
        requestId: "thinking-updates",
        anthropicBetaHeader: beta,
      },
    )
    expect(createMessages.mock.calls[0][0].thinking).toEqual({
      type: "adaptive",
      display: expected,
    })
  },
)

test("Messages flow passes the inbound anthropic-version to the Copilot request", async () => {
  const app = new Hono()
  app.post("/", (c) =>
    handleWithMessagesApi(
      c,
      {
        model: "claude-sonnet-5",
        max_tokens: 16,
        messages: [{ role: "user", content: "hello" }],
      },
      {
        logger,
        requestId: "request-version-test",
        anthropicBetaHeader: "context-management-2025-06-27",
      },
    ),
  )

  const response = await app.request("/", {
    method: "POST",
    headers: { "Anthropic-Version": "client-selected-version" },
  })

  expect(response.status).toBe(200)
  expect(createMessages.mock.calls[0][1]).toBe("context-management-2025-06-27")
  expect(createMessages.mock.calls[0][2].anthropicVersionHeader).toBe(
    "client-selected-version",
  )
})

test("messages Chat Completions flow shares the trace root cache key with dispatched subagents", async () => {
  const response = await requestContext.run(
    {
      traceId: "test-cache",
      startTime: Date.now(),
      userAgent: "test",
      rootSessionId: "root",
      sessionAffinity: "child",
      parentSessionId: undefined,
    },
    () =>
      handleWithChatCompletions(
        createContext(),
        {
          model: "gpt-test",
          max_tokens: 128,
          metadata: { user_id: JSON.stringify({ session_id: "root" }) },
          messages: [{ role: "user", content: "hello" }],
        },
        {
          logger,
          requestId: "request-subagent",
          subagentMarker: {
            session_id: "child",
            agent_id: "agent-a",
            agent_type: "subagent",
          },
        },
      ),
  )

  expect(response.status).toBe(200)
  expect(capturedPayload?.prompt_cache_key).toBe("root")
})

const UNSUPPORTED_PDF_NOTICE =
  "PDF/document content is not supported by this Chat Completions upstream. Use the available text extracted from the document."

test.each(["catalog", "live"])(
  "messages Chat Completions flow falls back to text notice for PDFs even when %s metadata advertises PDF",
  async (source) => {
    const selectedModel = createModel([])
    if (source === "live") {
      selectedModel.capabilities.limits.vision = {
        supported_media_types: ["application/pdf"],
      }
    }
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      "github-copilot": {
        models: {
          "gpt-test": {
            id: "gpt-test",
            modalities: {
              input: source === "catalog" ? ["text", "pdf"] : ["text"],
            },
          },
        },
      },
    })

    try {
      const response = await handleWithChatCompletions(
        createContext(),
        {
          model: "gpt-test",
          max_tokens: 128,
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "document",
                  source: {
                    type: "base64",
                    media_type: "application/pdf",
                    data: "pdf-data",
                  },
                  title: "report.pdf",
                },
              ],
            },
          ],
        },
        { logger, requestId: "request-pdf", selectedModel },
      )

      expect(response.status).toBe(200)
      expect(capturedPayload?.messages[0]).toMatchObject({
        role: "user",
        content: [{ type: "text", text: UNSUPPORTED_PDF_NOTICE }],
      })
    } finally {
      installModelsDevCatalog(modelsDevCatalogFixture)
    }
  },
)

test("messages Chat Completions flow downgrades PDFs inside tool_result by default", async () => {
  const selectedModel = createModel([])
  selectedModel.capabilities.limits.vision = {
    supported_media_types: ["application/pdf"],
  }

  const response = await handleWithChatCompletions(
    createContext(),
    {
      model: "gpt-test",
      max_tokens: 128,
      messages: [
        { role: "user", content: "Read report.pdf" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_1",
              name: "read_file",
              input: { path: "report.pdf" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_1",
              content: [
                {
                  type: "document",
                  source: {
                    type: "base64",
                    media_type: "application/pdf",
                    data: "pdf-data",
                  },
                  title: "report.pdf",
                },
              ],
            },
          ],
        },
      ],
    },
    { logger, requestId: "request-tool-pdf", selectedModel },
  )

  expect(response.status).toBe(200)
  expect(capturedPayload?.messages).toHaveLength(3)
  expect(capturedPayload?.messages[2]).toMatchObject({
    role: "tool",
    tool_call_id: "call_1",
    content: UNSUPPORTED_PDF_NOTICE,
  })
})

test.each([
  {
    name: "explicit true on selected raw model ID",
    model: "client-alias",
    withSelectedModel: true,
    configKey: "gpt-test",
    supportPdf: true,
    expectedFile: true,
  },
  {
    name: "explicit true on requested model ID fallback",
    model: "client-alias",
    withSelectedModel: true,
    configKey: "client-alias",
    supportPdf: true,
    expectedFile: true,
  },
  {
    name: "explicit true without selectedModel",
    model: "gpt-test",
    withSelectedModel: false,
    configKey: "gpt-test",
    supportPdf: true,
    expectedFile: true,
  },
  {
    name: "explicit false on selected raw model ID",
    model: "gpt-test",
    withSelectedModel: true,
    configKey: "gpt-test",
    supportPdf: false,
    expectedFile: false,
  },
])(
  "messages Chat Completions flow respects per-model supportPdf config ($name)",
  async ({ model, withSelectedModel, configKey, supportPdf, expectedFile }) => {
    messagesApiFlowDependencies.getRawProviderConfig = () => ({
      models: { [configKey]: { supportPdf } },
    })
    const selectedModel = withSelectedModel ? createModel([]) : undefined

    const response = await handleWithChatCompletions(
      createContext(),
      {
        model,
        max_tokens: 128,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "document",
                source: {
                  type: "base64",
                  media_type: "application/pdf",
                  data: "pdf-data",
                },
                title: "report.pdf",
              },
            ],
          },
        ],
      },
      { logger, requestId: "request-pdf-config", selectedModel },
    )

    expect(response.status).toBe(200)
    expect(capturedPayload?.messages[0]).toMatchObject({
      role: "user",
      content:
        expectedFile ?
          [
            {
              type: "file",
              file: {
                file_data: "data:application/pdf;base64,pdf-data",
                filename: "report.pdf",
              },
            },
          ]
        : [{ type: "text", text: UNSUPPORTED_PDF_NOTICE }],
    })
  },
)

test("messages Chat Completions flow adds Copilot cache control to system and latest non-system message", async () => {
  const payload: AnthropicMessagesPayload = {
    model: "gpt-test",
    max_tokens: 128,
    system: [
      {
        type: "text",
        text: "system prompt",
      },
    ],
    messages: [
      { role: "user", content: "first user" },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "second user",
          },
        ],
      },
      { role: "assistant", content: "older answer" },
      { role: "user", content: "latest user" },
      { role: "assistant", content: "latest answer" },
    ],
  }

  const response = await handleWithChatCompletions(createContext(), payload, {
    logger,
    requestId: "request-1",
  })

  expect(response.status).toBe(200)
  expect(createChatCompletions).toHaveBeenCalledTimes(1)
  expect(capturedPayload?.messages).toEqual([
    {
      role: "system",
      content: "system prompt",
      copilot_cache_control: {
        type: "ephemeral",
      },
    },
    {
      role: "user",
      content: "first user",
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "second user",
        },
      ],
    },
    {
      role: "assistant",
      content: "older answer",
    },
    {
      role: "user",
      content: "latest user",
    },
    {
      role: "assistant",
      content: "latest answer",
      copilot_cache_control: {
        type: "ephemeral",
      },
    },
  ])
})

test("messages Chat Completions flow preserves supported reasoning effort", async () => {
  const payload: AnthropicMessagesPayload = {
    model: "gpt-test",
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    output_config: {
      effort: "medium",
    },
  }

  const response = await handleWithChatCompletions(createContext(), payload, {
    logger,
    requestId: "request-1",
    selectedModel: createModel([], {
      reasoningEffort: ["low", "medium", "high"],
    }),
  })

  expect(response.status).toBe(200)
  expect(capturedPayload?.reasoning_effort).toBe("medium")
})

test("messages Chat Completions flow downgrades unsupported reasoning effort", async () => {
  const payload: AnthropicMessagesPayload = {
    model: "gpt-test",
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    output_config: {
      effort: "xhigh",
    },
  }

  const response = await handleWithChatCompletions(createContext(), payload, {
    logger,
    requestId: "request-1",
    selectedModel: createModel([], {
      reasoningEffort: ["low", "medium", "high"],
    }),
  })

  expect(response.status).toBe(200)
  expect(capturedPayload?.reasoning_effort).toBe("high")
})

test("messages Chat Completions flow omits reasoning effort without model support", async () => {
  const createPayload = (): AnthropicMessagesPayload => ({
    model: "gpt-test",
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    output_config: {
      effort: "high",
    },
  })

  let response = await handleWithChatCompletions(
    createContext(),
    createPayload(),
    {
      logger,
      requestId: "request-1",
      selectedModel: createModel([]),
    },
  )

  expect(response.status).toBe(200)
  expect(capturedPayload).not.toHaveProperty("reasoning_effort")

  capturedPayload = null
  createChatCompletions.mockClear()

  response = await handleWithChatCompletions(createContext(), createPayload(), {
    logger,
    requestId: "request-2",
    selectedModel: createModel([], {
      reasoningEffort: [],
    }),
  })

  expect(response.status).toBe(200)
  expect(capturedPayload).not.toHaveProperty("reasoning_effort")
})

test("messages Chat Completions flow emits an error event when the stream breaks during thinking output", async () => {
  createChatCompletions.mockImplementationOnce(
    (payload: ChatCompletionsPayload) => {
      capturedPayload = payload
      const stream = createChatCompletionsStream([
        {
          id: "chatcmpl-thinking-cut",
          object: "chat.completion.chunk",
          created: 0,
          model: payload.model,
          choices: [
            {
              index: 0,
              delta: { reasoning_text: "partial thought" },
              finish_reason: null,
              logprobs: null,
            },
          ],
        },
        // The stream ends here: no [DONE], no finish_reason, no usage.
      ])
      return Promise.resolve(
        stream,
      ) as unknown as Promise<ChatCompletionResponse>
    },
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "gpt-test",
    stream: true,
  }
  const app = new Hono()
  app.post("/", (c) =>
    handleWithChatCompletions(c, payload, {
      logger,
      requestId: "request-1",
    }),
  )

  const response = await app.request("/", { method: "POST" })
  expect(response.status).toBe(200)
  const events = parseSseEvents(await response.text())
  const eventTypes = events.map((event) => event.event)

  expect(eventTypes).toContain("message_start")
  expect(eventTypes).toContain("content_block_delta")
  expect(eventTypes).not.toContain("message_stop")
  expect(events.at(-1)?.event).toBe("error")
  expect(JSON.parse(events.at(-1)?.data ?? "{}")).toEqual({
    type: "error",
    error: {
      message:
        "An unexpected error occurred during streaming, retry your request.",
      type: "api_error",
    },
  })
})

test("messages Chat Completions flow emits an error event when the upstream stream throws", async () => {
  createChatCompletions.mockImplementationOnce(
    (payload: ChatCompletionsPayload) => {
      capturedPayload = payload
      const stream = (async function* (): AsyncGenerator<{ data: string }> {
        await Promise.resolve()
        yield {
          data: JSON.stringify({
            id: "chatcmpl-throw",
            object: "chat.completion.chunk",
            created: 0,
            model: payload.model,
            choices: [
              {
                index: 0,
                delta: { content: "partial" },
                finish_reason: null,
                logprobs: null,
              },
            ],
          }),
        }
        throw new Error("upstream connection reset")
      })()
      return Promise.resolve(
        stream,
      ) as unknown as Promise<ChatCompletionResponse>
    },
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "gpt-test",
    stream: true,
  }
  const app = new Hono()
  app.post("/", (c) =>
    handleWithChatCompletions(c, payload, {
      logger,
      requestId: "request-1",
    }),
  )

  const response = await app.request("/", { method: "POST" })
  expect(response.status).toBe(200)
  const events = parseSseEvents(await response.text())
  const eventTypes = events.map((event) => event.event)

  expect(eventTypes).toContain("message_start")
  expect(eventTypes).not.toContain("message_stop")
  expect(events.at(-1)?.event).toBe("error")
})

test("messages Chat Completions flow ends without an error event on normal completion", async () => {
  createChatCompletions.mockImplementationOnce(
    (payload: ChatCompletionsPayload) => {
      capturedPayload = payload
      const stream = createChatCompletionsStream([
        {
          id: "chatcmpl-ok",
          object: "chat.completion.chunk",
          created: 0,
          model: payload.model,
          choices: [
            {
              index: 0,
              delta: { content: "hello" },
              finish_reason: null,
              logprobs: null,
            },
          ],
        },
        {
          id: "chatcmpl-ok",
          object: "chat.completion.chunk",
          created: 0,
          model: payload.model,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: "stop",
              logprobs: null,
            },
          ],
          usage: {
            prompt_tokens: 3,
            completion_tokens: 1,
            total_tokens: 4,
          },
        },
        "[DONE]",
      ])
      return Promise.resolve(
        stream,
      ) as unknown as Promise<ChatCompletionResponse>
    },
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "gpt-test",
    stream: true,
  }
  const app = new Hono()
  app.post("/", (c) =>
    handleWithChatCompletions(c, payload, {
      logger,
      requestId: "request-1",
    }),
  )

  const response = await app.request("/", { method: "POST" })
  expect(response.status).toBe(200)
  const events = parseSseEvents(await response.text())
  const eventTypes = events.map((event) => event.event)

  expect(eventTypes).toContain("message_delta")
  expect(eventTypes).toContain("message_stop")
  expect(eventTypes).not.toContain("error")
})

test("Copilot Chat Completions payload preparation marks two system and latest non-system message", () => {
  const payload: ChatCompletionsPayload = {
    model: "gpt-test",
    messages: [
      { role: "system", content: "system one" },
      { role: "system", content: "system two" },
      { role: "system", content: "system three" },
      { role: "user", content: "older user" },
      { role: "assistant", content: "older assistant" },
      { role: "user", content: "latest user" },
      { role: "assistant", content: "latest assistant" },
    ],
  }

  prepareCopilotChatCompletionsPayload(payload)

  expect(payload.messages).toEqual([
    {
      role: "system",
      content: "system one",
      copilot_cache_control: {
        type: "ephemeral",
      },
    },
    {
      role: "system",
      content: "system two",
      copilot_cache_control: {
        type: "ephemeral",
      },
    },
    {
      role: "system",
      content: "system three",
    },
    {
      role: "user",
      content: "older user",
    },
    {
      role: "assistant",
      content: "older assistant",
    },
    {
      role: "user",
      content: "latest user",
    },
    {
      role: "assistant",
      content: "latest assistant",
      copilot_cache_control: {
        type: "ephemeral",
      },
    },
  ])
})

test("messages Messages flow records Copilot AIU from streaming message delta", async () => {
  createMessages.mockImplementationOnce(
    (payload: AnthropicMessagesPayload): Promise<CreateMessagesReturn> => {
      capturedMessagesPayload = payload
      return Promise.resolve(
        createMessagesStream([
          {
            event: "message_start",
            data: JSON.stringify({
              message: {
                content: [],
                id: "msg-test",
                model: payload.model,
                role: "assistant",
                stop_reason: null,
                stop_sequence: null,
                type: "message",
                usage: {
                  input_tokens: 3,
                  output_tokens: 0,
                },
              },
              type: "message_start",
            }),
          },
          {
            event: "message_delta",
            data: JSON.stringify({
              copilot_usage: {
                total_nano_aiu: 4_119_900_000,
              },
              delta: {
                stop_reason: "end_turn",
                stop_sequence: null,
              },
              type: "message_delta",
              usage: {
                cache_creation_input_tokens: 10_612,
                cache_read_input_tokens: 0,
                input_tokens: 3,
                output_tokens: 93,
              },
            }),
          },
          {
            event: "message_stop",
            data: JSON.stringify({ type: "message_stop" }),
          },
        ]) as unknown as CreateMessagesReturn,
      )
    },
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "claude-sonnet-4.6",
    stream: true,
  }
  const app = new Hono()
  app.post("/", (c) =>
    handleWithMessagesApi(c, payload, {
      logger,
      requestId: "request-1",
    }),
  )

  const response = await app.request("/", { method: "POST" })
  expect(response.status).toBe(200)
  await response.text()

  const usageEvents = await getTokenUsageEventsPage({
    page: 1,
    pageSize: 10,
    period: "today",
  })

  expect(capturedMessagesPayload?.model).toBe("claude-sonnet-4.6")
  expect(usageEvents.items).toHaveLength(1)
  expect(usageEvents.items[0]).toMatchObject({
    cache_creation_input_tokens: 10_612,
    cache_read_input_tokens: 0,
    cost: {
      amount: 0.041199,
      currency: "USD",
      source: "copilot_aiu",
      total_cost_nanos: 41_199_000,
    },
    input_tokens: 3,
    model: "claude-sonnet-4.6",
    output_tokens: 93,
    total_nano_aiu: 4_119_900_000,
  })
})

test("messages Messages flow emits an error event when the stream ends without message_stop", async () => {
  createMessages.mockImplementationOnce(
    (payload: AnthropicMessagesPayload): Promise<CreateMessagesReturn> => {
      capturedMessagesPayload = payload
      return Promise.resolve(
        createMessagesStream([
          {
            event: "message_start",
            data: JSON.stringify({
              message: {
                content: [],
                id: "msg-cut",
                model: payload.model,
                role: "assistant",
                stop_reason: null,
                stop_sequence: null,
                type: "message",
                usage: {
                  input_tokens: 3,
                  output_tokens: 0,
                },
              },
              type: "message_start",
            }),
          },
          {
            event: "content_block_delta",
            data: JSON.stringify({
              delta: { text: "partial", type: "text_delta" },
              index: 0,
              type: "content_block_delta",
            }),
          },
          // The stream ends here: no message_stop and no [DONE].
        ]) as unknown as CreateMessagesReturn,
      )
    },
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "claude-sonnet-4.6",
    stream: true,
  }
  const app = new Hono()
  app.post("/", (c) =>
    handleWithMessagesApi(c, payload, {
      logger,
      requestId: "request-1",
    }),
  )

  const response = await app.request("/", { method: "POST" })
  expect(response.status).toBe(200)
  const events = parseSseEvents(await response.text())
  const eventTypes = events.map((event) => event.event)

  expect(eventTypes).toContain("message_start")
  expect(eventTypes).not.toContain("message_stop")
  expect(events.at(-1)?.event).toBe("error")
  expect(JSON.parse(events.at(-1)?.data ?? "{}")).toEqual({
    type: "error",
    error: {
      message:
        "An unexpected error occurred during streaming, retry your request.",
      type: "api_error",
    },
  })
})

test("messages Messages flow emits an error event when the upstream stream throws", async () => {
  createMessages.mockImplementationOnce(
    (payload: AnthropicMessagesPayload): Promise<CreateMessagesReturn> => {
      capturedMessagesPayload = payload
      const stream = (async function* (): AsyncGenerator<{
        data: string
        event: string
      }> {
        await Promise.resolve()
        yield {
          event: "message_start",
          data: JSON.stringify({
            message: {
              content: [],
              id: "msg-throw",
              model: payload.model,
              role: "assistant",
              stop_reason: null,
              stop_sequence: null,
              type: "message",
              usage: {
                input_tokens: 3,
                output_tokens: 0,
              },
            },
            type: "message_start",
          }),
        }
        throw new Error("upstream connection reset")
      })()
      return Promise.resolve(stream)
    },
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "claude-sonnet-4.6",
    stream: true,
  }
  const app = new Hono()
  app.post("/", (c) =>
    handleWithMessagesApi(c, payload, {
      logger,
      requestId: "request-1",
    }),
  )

  const response = await app.request("/", { method: "POST" })
  expect(response.status).toBe(200)
  const events = parseSseEvents(await response.text())
  const eventTypes = events.map((event) => event.event)

  expect(eventTypes).toContain("message_start")
  expect(eventTypes).not.toContain("message_stop")
  expect(events.at(-1)?.event).toBe("error")
})

test("messages Messages flow forwards an upstream error event without appending another", async () => {
  const upstreamError = JSON.stringify({
    error: { message: "overloaded", type: "overloaded_error" },
    type: "error",
  })
  createMessages.mockImplementationOnce((): Promise<CreateMessagesReturn> =>
    Promise.resolve(
      createMessagesStream([
        {
          event: "error",
          data: upstreamError,
        },
        // The stream ends here without message_stop.
      ]) as unknown as CreateMessagesReturn,
    ),
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "claude-sonnet-4.6",
    stream: true,
  }
  const app = new Hono()
  app.post("/", (c) =>
    handleWithMessagesApi(c, payload, {
      logger,
      requestId: "request-1",
    }),
  )

  const response = await app.request("/", { method: "POST" })
  expect(response.status).toBe(200)
  const events = parseSseEvents(await response.text())

  expect(events).toEqual([{ data: upstreamError, event: "error" }])
})

test("messages Messages flow ends without an error event on normal completion", async () => {
  createMessages.mockImplementationOnce(
    (payload: AnthropicMessagesPayload): Promise<CreateMessagesReturn> => {
      capturedMessagesPayload = payload
      return Promise.resolve(
        createMessagesStream([
          {
            event: "message_start",
            data: JSON.stringify({
              message: {
                content: [],
                id: "msg-ok",
                model: payload.model,
                role: "assistant",
                stop_reason: null,
                stop_sequence: null,
                type: "message",
                usage: {
                  input_tokens: 3,
                  output_tokens: 0,
                },
              },
              type: "message_start",
            }),
          },
          {
            event: "message_stop",
            data: JSON.stringify({ type: "message_stop" }),
          },
          {
            event: "message_stop",
            data: "[DONE]",
          },
        ]) as unknown as CreateMessagesReturn,
      )
    },
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "claude-sonnet-4.6",
    stream: true,
  }
  const app = new Hono()
  app.post("/", (c) =>
    handleWithMessagesApi(c, payload, {
      logger,
      requestId: "request-1",
    }),
  )

  const response = await app.request("/", { method: "POST" })
  expect(response.status).toBe(200)
  const eventTypes = parseSseEvents(await response.text()).map(
    (event) => event.event,
  )

  expect(eventTypes).toContain("message_stop")
  expect(eventTypes).not.toContain("error")
})

test("logs the full non-streaming Messages result in verbose mode", async () => {
  const result = createMessagesResult("claude-haiku-5.5")
  result.content = [{ type: "text", text: "x".repeat(500) }]
  createMessages.mockResolvedValueOnce(result)
  const debug = spyOn(logger, "debug")
  const verbose = state.verbose
  try {
    state.verbose = true
    await handleWithMessagesApi(
      createContext(),
      {
        model: result.model,
        max_tokens: 128,
        messages: [{ role: "user", content: "hello" }],
      },
      { logger, requestId: "log-result" },
    )
    expect(debug).toHaveBeenCalledWith(
      "Non-streaming Messages result:",
      JSON.stringify(result),
    )
  } finally {
    state.verbose = verbose
    debug.mockRestore()
  }
})

test("messages Messages flow records Copilot AIU from non-streaming response", async () => {
  createMessages.mockImplementationOnce(
    (payload: AnthropicMessagesPayload): Promise<CreateMessagesReturn> => {
      capturedMessagesPayload = payload
      return Promise.resolve({
        ...createMessagesResult(payload.model),
        copilot_usage: {
          total_nano_aiu: 1_000_000_000,
        },
        usage: {
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 30,
          input_tokens: 12,
          output_tokens: 8,
        },
      })
    },
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "claude-sonnet-4.6",
  }

  const response = await handleWithMessagesApi(createContext(), payload, {
    logger,
    requestId: "request-1",
  })
  expect(response.status).toBe(200)
  await response.json()

  const usageEvents = await getTokenUsageEventsPage({
    page: 1,
    pageSize: 10,
    period: "today",
  })

  expect(capturedMessagesPayload?.model).toBe("claude-sonnet-4.6")
  expect(usageEvents.items).toHaveLength(1)
  expect(usageEvents.items[0]).toMatchObject({
    cache_creation_input_tokens: 200,
    cache_read_input_tokens: 30,
    cost: {
      amount: 0.01,
      currency: "USD",
      source: "copilot_aiu",
      total_cost_nanos: 10_000_000,
    },
    input_tokens: 12,
    model: "claude-sonnet-4.6",
    output_tokens: 8,
    total_nano_aiu: 1_000_000_000,
  })
})

test("messages Responses flow uses websocket transport by default for dual-endpoint models", async () => {
  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "gpt-test",
  }

  const response = await handleWithResponsesApi(createContext(), payload, {
    logger,
    requestId: "request-1",
    selectedModel: createModel(["/responses", "ws:/responses"]),
  })

  expect(response.status).toBe(200)
  expect(createResponses).toHaveBeenCalledTimes(1)
  expect(capturedResponsesOptions?.transport).toBe("websocket")
})

test.each([false, true])(
  "messages Responses context management with safeguards review %s",
  async (safeguardsReview) => {
    const payload: AnthropicMessagesPayload = {
      max_tokens: 128,
      messages: [{ role: "user", content: "hello" }],
      model: "gpt-test",
    }

    const response = await requestContext.run(
      {
        traceId: "review-context",
        startTime: Date.now(),
        userAgent: "test",
        sessionAffinity: undefined,
        parentSessionId: undefined,
        safeguardsReview,
      },
      () =>
        handleWithResponsesApi(createContext(), payload, {
          logger,
          requestId: "request-1",
          selectedModel: createModel(["/responses"]),
        }),
    )

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(capturedResponsesPayload?.context_management).toEqual(
      safeguardsReview ? undefined : (
        [
          {
            type: "compaction",
            compact_threshold: 108800,
          },
        ]
      ),
    )
  },
)

test("messages Responses flow disables context management for gpt-5.6 models", async () => {
  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "gpt-5.6-sol",
  }

  const response = await handleWithResponsesApi(createContext(), payload, {
    logger,
    requestId: "request-1",
    selectedModel: createModel(["/responses"]),
  })

  expect(response.status).toBe(200)
  expect(createResponses).toHaveBeenCalledTimes(1)
  expect(capturedResponsesPayload?.context_management).toBeUndefined()
})

test("messages Responses flow keeps HTTP transport for dual-endpoint models when websocket is disabled", async () => {
  responsesApiWebSocketEnabled = false
  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "gpt-test",
  }

  const response = await handleWithResponsesApi(createContext(), payload, {
    logger,
    requestId: "request-1",
    selectedModel: createModel(["/responses", "ws:/responses"]),
  })

  expect(response.status).toBe(200)
  expect(createResponses).toHaveBeenCalledTimes(1)
  expect(capturedResponsesOptions?.transport).toBe("http")
})

test("messages Responses flow keeps HTTP transport for compact requests", async () => {
  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "compact" }],
    model: "gpt-test",
  }

  const response = await handleWithResponsesApi(createContext(), payload, {
    compactType: COMPACT_REQUEST,
    logger,
    requestId: "request-1",
    selectedModel: createModel(["/responses", "ws:/responses"]),
  })

  expect(response.status).toBe(200)
  expect(createResponses).toHaveBeenCalledTimes(1)
  expect(capturedResponsesOptions?.transport).toBe("http")
})

test("messages Responses flow keeps HTTP transport for /responses-only models", async () => {
  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "gpt-test",
  }

  const response = await handleWithResponsesApi(createContext(), payload, {
    logger,
    requestId: "request-1",
    selectedModel: createModel(["/responses"]),
  })

  expect(response.status).toBe(200)
  expect(createResponses).toHaveBeenCalledTimes(1)
  expect(capturedResponsesOptions?.transport).toBe("http")
})

test("messages Responses flow keeps streaming transport for deferred tool search", async () => {
  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    stream: true,
    messages: [{ role: "user", content: "fetch a page" }],
    model: "gpt-5.4",
    tools: [
      {
        name: "mcp__tool_search__search",
        input_schema: { type: "object" },
      },
      {
        name: "mcp__fetch__fetch",
        description: "Fetch a URL",
        input_schema: { type: "object" },
      },
    ],
  }

  const response = await handleWithResponsesApi(createContext(), payload, {
    logger,
    requestId: "request-1",
    selectedModel: createModel(["/responses", "ws:/responses"]),
  })

  expect(response.status).toBe(200)
  expect(createResponses).toHaveBeenCalledTimes(1)
  expect(capturedResponsesPayload?.stream).toBe(true)
  expect(capturedResponsesOptions?.transport).toBe("websocket")
})

test("messages Responses flow preserves the configured tool_search alias in non-streaming responses", async () => {
  createResponses.mockImplementationOnce(
    (
      payload: ResponsesPayload,
      options: { transport?: ResponsesTransport },
    ) => {
      capturedResponsesPayload = payload
      capturedResponsesOptions = options
      return Promise.resolve({
        ...createResponsesResult(payload.model),
        output: [
          {
            id: "search-1",
            type: "tool_search_call",
            call_id: "call_search",
            arguments: { names: ["mcp__fetch__fetch"] },
            status: "completed",
          },
        ],
      })
    },
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "fetch a page" }],
    model: "gpt-5.4",
    tools: [
      {
        name: "tool_search_search",
        input_schema: { type: "object" },
      },
      {
        name: "mcp__fetch__fetch",
        description: "Fetch a URL",
        input_schema: { type: "object" },
      },
    ],
  }

  const response = await handleWithResponsesApi(createContext(), payload, {
    logger,
    requestId: "request-1",
    selectedModel: createModel(["/responses"]),
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    id: "resp-test",
    type: "message",
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "call_search",
        name: "tool_search_search",
        input: {
          names: "mcp__fetch__fetch",
        },
      },
    ],
    model: "gpt-5.4",
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
    },
  })
})

test.each([false, true])(
  "messages Responses flow returns native ToolSearch with stream=%s",
  async (stream) => {
    const argumentsValue = {
      query: "select:mcp__probe__get_issue",
      max_results: 5,
    }
    const call = {
      type: "tool_search_call" as const,
      call_id: "call-native-search",
      arguments: argumentsValue,
      status: "completed" as const,
    }
    createResponses.mockImplementationOnce((payload, options) => {
      capturedResponsesPayload = payload
      capturedResponsesOptions = options
      const result = { ...createResponsesResult(payload.model), output: [call] }
      if (!stream) return Promise.resolve(result)

      return Promise.resolve(
        createResponsesStream([
          {
            data: JSON.stringify({
              type: "response.created",
              response: { ...result, status: "in_progress" },
            }),
          },
          {
            data: JSON.stringify({
              type: "response.output_item.added",
              output_index: 0,
              item: { ...call, arguments: {} },
            }),
          },
          {
            data: JSON.stringify({
              type: "response.output_item.done",
              output_index: 0,
              item: call,
            }),
          },
          {
            data: JSON.stringify({
              type: "response.completed",
              response: result,
            }),
          },
        ]) as unknown as CreateResponsesReturn,
      )
    })

    const payload: AnthropicMessagesPayload = {
      model: "gpt-6.1-sol",
      max_tokens: 128,
      stream,
      messages: [{ role: "user", content: "find an issue" }],
      tools: [
        { name: "Read", input_schema: { type: "object" } },
        {
          name: "ToolSearch",
          input_schema: {
            type: "object",
            properties: {
              query: { type: "string" },
              max_results: { type: "number" },
            },
            required: ["query", "max_results"],
          },
        },
        {
          name: "DeferredToolPlaceholder",
          input_schema: { type: "object" },
          defer_loading: true,
        },
      ],
    }
    const app = new Hono()
    app.post("/", (c) =>
      handleWithResponsesApi(c, payload, {
        logger,
        requestId: "request-native-search",
        selectedModel: createModel(["/responses"]),
      }),
    )

    const response = await app.request("/", { method: "POST" })
    expect(response.status).toBe(200)
    expect(capturedResponsesPayload?.tools).toHaveLength(2)
    expect(
      capturedResponsesPayload?.tools?.find(
        (tool) => tool.type === "tool_search",
      ),
    ).toMatchObject({ type: "tool_search", execution: "client" })
    if (!stream) {
      const body = (await response.json()) as AnthropicResponse
      expect(body.content).toEqual([
        {
          type: "tool_use",
          id: call.call_id,
          name: "ToolSearch",
          input: argumentsValue,
        },
      ])
    } else {
      const events = parseSseEvents(await response.text())
      const start = events.find(
        (event) => event.event === "content_block_start",
      )
      const delta = events.find(
        (event) => event.event === "content_block_delta",
      )
      expect(JSON.parse(start?.data ?? "{}") as unknown).toMatchObject({
        type: "content_block_start",
        content_block: {
          type: "tool_use",
          id: call.call_id,
          name: "ToolSearch",
          input: {},
        },
      })
      expect(JSON.parse(delta?.data ?? "{}") as unknown).toMatchObject({
        type: "content_block_delta",
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify(argumentsValue),
        },
      })
      expect(events.at(-1)?.event).toBe("message_stop")
    }
  },
)

test("messages translates each WebSocket frame with a single JSON parse", async () => {
  const response = createResponsesResult("gpt-test")
  const frames = [
    { type: "response.created", response, sequence_number: 1 },
    {
      type: "response.output_text.delta",
      delta: "cached text",
      content_index: 0,
      output_index: 0,
      item_id: "item-1",
      sequence_number: 2,
    },
    { type: "response.completed", response, sequence_number: 3 },
  ].map((event) => JSON.stringify(event))
  createResponses.mockImplementationOnce(() =>
    Promise.resolve(
      createResponsesStream(frames.map(createResponsesWebSocketStreamChunk)),
    ),
  )
  const app = new Hono()
  app.post("/", (c) =>
    handleWithResponsesApi(
      c,
      {
        model: "gpt-test",
        max_tokens: 128,
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      },
      { logger, requestId: "request-cached", transport: "websocket" },
    ),
  )

  const parse = spyOn(JSON, "parse")
  try {
    const body = await (await app.request("/", { method: "POST" })).text()
    expect(body).toContain("cached text")
    expect(body).toContain("event: message_stop")
    for (const frame of frames) {
      expect(parse.mock.calls.filter(([data]) => data === frame)).toHaveLength(
        1,
      )
    }
  } finally {
    parse.mockRestore()
  }
})

test("messages Responses flow stops on invalid JSON, emits an error, and records usage", async () => {
  const warnings: Array<Array<unknown>> = []
  createResponses.mockImplementationOnce(() =>
    Promise.resolve(
      createResponsesStream([
        {
          event: "response.created",
          data: JSON.stringify({
            response: {
              ...createResponsesResult("gpt-test"),
              status: "in_progress",
              usage: {
                input_tokens: 11,
                output_tokens: 4,
                total_tokens: 15,
              },
            },
            sequence_number: 1,
            type: "response.created",
          }),
        },
        { data: "not-json", event: "response.output_text.delta" },
        {
          data: JSON.stringify({
            response: {
              ...createResponsesResult("gpt-test"),
              output_text: "should-not-appear",
              usage: {
                input_tokens: 99,
                output_tokens: 99,
                total_tokens: 198,
              },
            },
            sequence_number: 3,
            type: "response.completed",
          }),
          event: "response.completed",
        },
      ]) as unknown as CreateResponsesReturn,
    ),
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "gpt-test",
    stream: true,
  }
  const app = new Hono()
  app.post("/", (c) =>
    handleWithResponsesApi(c, payload, {
      logger: {
        ...logger,
        warn: (...args: Array<unknown>) => {
          warnings.push(args)
        },
      } as unknown as typeof logger,
      requestId: "request-invalid-json",
    }),
  )

  const response = await app.request("/", { method: "POST" })
  expect(response.status).toBe(200)
  const events = parseSseEvents(await response.text())

  expect(events.some((event) => event.event === "message_start")).toBe(true)
  expect(events.some((event) => event.data.includes("should-not-appear"))).toBe(
    false,
  )
  expect(events.at(-1)?.event).toBe("error")
  expect(JSON.parse(events.at(-1)?.data ?? "{}")).toEqual({
    error: {
      message: "Responses stream ended without completion, retry your request.",
      type: "api_error",
    },
    type: "error",
  })
  expect(
    warnings.some((warning) => String(warning[0]).includes("not valid JSON")),
  ).toBe(true)

  const usageEvents = await getTokenUsageEventsPage({
    page: 1,
    pageSize: 10,
    period: "today",
  })
  expect(usageEvents.items).toHaveLength(1)
  expect(usageEvents.items[0]).toMatchObject({
    endpoint: "responses",
    input_tokens: 11,
    model: "gpt-test",
    output_tokens: 4,
    total_tokens: 15,
  })
})

test("messages Responses flow skips a [DONE] sentinel and keeps translating", async () => {
  createResponses.mockImplementationOnce(() =>
    Promise.resolve(
      createResponsesStream([
        {
          data: JSON.stringify({
            response: createResponsesResult("gpt-test"),
            sequence_number: 1,
            type: "response.created",
          }),
          event: "response.created",
        },
        { data: "[DONE]" },
        {
          data: JSON.stringify({
            content_index: 0,
            delta: "kept",
            item_id: "item-1",
            output_index: 0,
            sequence_number: 2,
            type: "response.output_text.delta",
          }),
          event: "response.output_text.delta",
        },
      ]) as unknown as CreateResponsesReturn,
    ),
  )

  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [{ role: "user", content: "hello" }],
    model: "gpt-test",
    stream: true,
  }
  const app = new Hono()
  app.post("/", (c) =>
    handleWithResponsesApi(c, payload, {
      logger,
      requestId: "request-done",
    }),
  )

  const response = await app.request("/", { method: "POST" })
  expect(response.status).toBe(200)
  const events = parseSseEvents(await response.text())
  const text = events
    .filter((event) => event.event === "content_block_delta")
    .map((event) => event.data)
    .join("\n")

  expect(text).toContain("kept")
  expect(events.at(-1)?.event).toBe("error")
  expect(events.some((event) => event.data.includes("not valid JSON"))).toBe(
    false,
  )
})

test("messages Responses flow enables vision option for tool_result images", async () => {
  const payload: AnthropicMessagesPayload = {
    max_tokens: 128,
    messages: [
      { role: "user", content: "capture screenshot" },
      {
        role: "assistant",
        content: [
          {
            id: "toolu_shot_1",
            input: {},
            name: "take_screenshot",
            type: "tool_use",
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            content: [
              {
                source: {
                  data: "AAAA",
                  media_type: "image/png",
                  type: "base64",
                },
                type: "image",
              },
            ],
            tool_use_id: "toolu_shot_1",
            type: "tool_result",
          },
        ],
      },
    ],
    model: "gpt-test",
    stream: false,
  }

  const response = await handleWithResponsesApi(createContext(), payload, {
    logger,
    requestId: "request-tool-result-image",
  })

  expect(response.status).toBe(200)
  expect(createResponses).toHaveBeenCalledTimes(1)
  expect(createResponses.mock.calls[0][1]).toMatchObject({
    vision: true,
  })
})

test("messages API flows only apply schema conversion and capability checks when enabled", async () => {
  const schemaPayload: AnthropicMessagesPayload = {
    model: "gpt-test",
    max_tokens: 128,
    messages: [{ role: "user", content: "return json" }],
    output_config: {
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
        },
      },
    },
  }

  const chatRes = await handleWithChatCompletions(
    createContext(),
    schemaPayload,
    {
      logger,
      requestId: "req-so-chat",
      selectedModel: createModel([], { structuredOutputs: true }),
      forwardStructuredOutput: true,
    },
  )
  expect(chatRes.status).toBe(200)
  expect(capturedPayload?.response_format).toEqual({
    type: "json_schema",
    json_schema: {
      name: "response",
      schema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
      },
    },
  })

  const legacyOptions = {
    logger,
    requestId: "req-so-messages",
    selectedModel: createModel([], { structuredOutputs: false }),
  }
  const legacyChat = await handleWithChatCompletions(
    createContext(),
    schemaPayload,
    legacyOptions,
  )
  expect(legacyChat.status).toBe(200)
  expect(capturedPayload?.response_format).toBeUndefined()

  const legacyResponses = await handleWithResponsesApi(
    createContext(),
    schemaPayload,
    legacyOptions,
  )
  expect(legacyResponses.status).toBe(200)
  expect(capturedResponsesPayload?.text).toBeUndefined()

  const legacyMessages = await handleWithMessagesApi(
    createContext(),
    schemaPayload,
    legacyOptions,
  )
  expect(legacyMessages.status).toBe(200)
  expect(capturedMessagesPayload?.output_config?.format).toEqual(
    schemaPayload.output_config?.format,
  )

  const expectBadRequest = async (run: () => Promise<Response>) => {
    let caught: unknown
    try {
      await run()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HTTPError)
    expect((caught as HTTPError).response.status).toBe(400)
  }

  await expectBadRequest(() =>
    handleWithChatCompletions(createContext(), schemaPayload, {
      logger,
      requestId: "req-so-chat-unsupported",
      selectedModel: createModel([], { structuredOutputs: false }),
      forwardStructuredOutput: true,
    }),
  )

  await expectBadRequest(() =>
    handleWithResponsesApi(createContext(), schemaPayload, {
      logger,
      requestId: "req-so-resp-unsupported",
      selectedModel: createModel(["/responses"], { structuredOutputs: false }),
      forwardStructuredOutput: true,
    }),
  )

  await expectBadRequest(() =>
    handleWithMessagesApi(createContext(), schemaPayload, {
      logger,
      requestId: "req-so-msg-unsupported",
      selectedModel: createModel(["/v1/messages"], {
        structuredOutputs: false,
      }),
      forwardStructuredOutput: true,
    }),
  )
})

test.each([false, true])(
  "messages Chat Completions stream handles trailing finish-chunk signature with omitTrailingThinkingSignature=%s",
  async (omitTrailingThinkingSignature) => {
    createChatCompletions.mockImplementationOnce(
      () =>
        Promise.resolve(
          createChatCompletionsStream([
            {
              id: "cmpl-gemini-flow",
              object: "chat.completion.chunk",
              created: 0,
              model: "gemini-4-argon",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "Pong!" },
                  finish_reason: null,
                  logprobs: null,
                },
              ],
            },
            {
              id: "cmpl-gemini-flow",
              object: "chat.completion.chunk",
              created: 0,
              model: "gemini-4-argon",
              choices: [
                {
                  index: 0,
                  delta: {
                    content: null,
                    reasoning_opaque: "gemini-signature",
                  },
                  finish_reason: "stop",
                  logprobs: null,
                },
              ],
            },
            "[DONE]",
          ]),
        ) as unknown as Promise<ChatCompletionResponse>,
    )

    const app = new Hono()
    app.post("/", (c) =>
      handleWithChatCompletions(
        c,
        {
          model: "gemini-4-argon",
          max_tokens: 128,
          stream: true,
          messages: [{ role: "user", content: "Say pong" }],
        },
        {
          logger,
          requestId: `req-gemini-sig-${String(omitTrailingThinkingSignature)}`,
          omitTrailingThinkingSignature,
        },
      ),
    )

    const response = await app.request("/", { method: "POST" })
    expect(response.status).toBe(200)
    const events = parseSseEvents(await response.text()).map(
      (event) =>
        JSON.parse(event.data) as {
          type: string
          content_block?: { type: string }
        },
    )
    const blockTypes = events
      .filter((event) => event.type === "content_block_start")
      .map((event) => event.content_block?.type)

    expect(blockTypes).toEqual(
      omitTrailingThinkingSignature ? ["text"] : ["text", "thinking"],
    )
    expect(events.at(-1)).toEqual({ type: "message_stop" })
  },
)

const createModel = (
  supportedEndpoints: Array<string>,
  options: {
    reasoningEffort?: Array<string>
    structuredOutputs?: boolean
  } = {},
): Model => ({
  capabilities: {
    family: "gpt",
    limits: {
      max_prompt_tokens: 128000,
    },
    object: "model_capabilities",
    supports: {
      ...(options.reasoningEffort === undefined ?
        {}
      : { reasoning_effort: options.reasoningEffort }),
      ...(options.structuredOutputs === undefined ?
        {}
      : { structured_outputs: options.structuredOutputs }),
    },
    tokenizer: "o200k_base",
    type: "chat",
  },
  id: "gpt-test",
  model_picker_enabled: true,
  name: "gpt-test",
  object: "model",
  preview: false,
  supported_endpoints: supportedEndpoints,
  vendor: "openai",
  version: "1",
})

const createMessagesResult = (model: string): AnthropicResponse => ({
  content: [],
  id: "msg-test",
  model,
  role: "assistant",
  stop_reason: "end_turn",
  stop_sequence: null,
  type: "message",
  usage: {
    input_tokens: 0,
    output_tokens: 0,
  },
})

async function* createMessagesStream(
  events: Array<{ data: string; event: string }>,
): AsyncGenerator<{ data: string; event: string }> {
  for (const event of events) {
    await Promise.resolve()
    yield event
  }
}

async function* createResponsesStream(
  chunks: Array<{ data?: string; event?: string }>,
): AsyncGenerator<{ data?: string; event?: string }> {
  for (const chunk of chunks) {
    await Promise.resolve()
    yield chunk
  }
}

async function* createChatCompletionsStream(
  chunks: Array<ChatCompletionChunk | string>,
): AsyncGenerator<{ data: string }> {
  for (const chunk of chunks) {
    await Promise.resolve()
    yield { data: typeof chunk === "string" ? chunk : JSON.stringify(chunk) }
  }
}

const parseSseEvents = (
  text: string,
): Array<{ data: string; event: string }> => {
  const events: Array<{ data: string; event: string }> = []
  let eventName = ""
  for (const line of text.split("\n")) {
    if (line.startsWith("event: ")) {
      eventName = line.slice("event: ".length).trim()
    } else if (line.startsWith("data: ")) {
      events.push({ data: line.slice("data: ".length), event: eventName })
    }
  }
  return events
}
