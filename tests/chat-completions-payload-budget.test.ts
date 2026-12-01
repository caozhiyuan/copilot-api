import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { Hono } from "hono"

import { COMPACT_REQUEST } from "~/lib/http/compact"
import { forwardError, HTTPError } from "~/lib/http/error"
import { traceIdMiddleware } from "~/lib/http/trace"
import { state } from "~/lib/state"
import { closeUsageStore } from "~/lib/token-usage"
import type { ChatCompletionsPayload } from "~/lib/types/chat-completions"
import type { Model } from "~/lib/types/models"
import type { ResponsesPayload } from "~/lib/types/responses"
import {
  handleWithChatCompletions,
  messagesApiFlowDependencies,
} from "~/routes/messages/api-flows"
import { responsesHandlerDependencies } from "~/routes/responses/handler"
import { responsesMessagesDependencies } from "~/routes/responses/messages-handler"
import { responsesRoutes } from "~/routes/responses/route"
import {
  ChatCompletionsPayloadTooLargeError,
  COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
  fitCopilotChatCompletionsPayload,
  OVERSIZED_CHAT_IMAGE_TEXT,
  TRIMMED_CHAT_IMAGE_TEXT,
} from "~/services/copilot/chat-completions-budget"
import { createChatCompletions } from "~/services/copilot/create-chat-completions"

const DB_PATH_ENV = "COPILOT_API_SQLITE_DB_PATH"
const originalFetch = globalThis.fetch
const originalState = {
  accountType: state.accountType,
  copilotToken: state.copilotToken,
  models: state.models,
  vsCodeVersion: state.vsCodeVersion,
}
const defaultResponsesHandlerDependencies = { ...responsesHandlerDependencies }
const defaultResponsesMessagesDependencies = {
  ...responsesMessagesDependencies,
}
const defaultMessagesApiFlowDependencies = { ...messagesApiFlowDependencies }

const makeImageUrl = (b64Chars: number, marker = "A"): string =>
  `data:image/png;base64,${marker.repeat(b64Chars)}`

const geminiModel = {
  capabilities: {
    family: "gemini-4-neon",
    limits: {
      max_context_window_tokens: 1_048_576,
      max_output_tokens: 65_536,
      max_prompt_tokens: 983_040,
      vision: {
        max_prompt_image_size: 3 * 1024 * 1024,
        max_prompt_images: 10,
        supported_media_types: ["image/png", "image/jpeg"],
      },
    },
    object: "model_capabilities",
    supports: {
      parallel_tool_calls: true,
      reasoning_effort: ["low", "medium", "high", "xhigh"],
      streaming: true,
      tool_calls: true,
      vision: true,
    },
    tokenizer: "o200k_base",
    type: "chat",
  },
  id: "gemini-4-neon",
  model_picker_enabled: true,
  name: "Gemini 4 Neon",
  object: "model",
  preview: false,
  supported_endpoints: ["/chat/completions"],
  vendor: "Google",
  version: "gemini-4-neon",
} as unknown as Model

const createApp = (): Hono => {
  const app = new Hono()
  app.use(traceIdMiddleware)
  app.route("/v1/responses", responsesRoutes)
  return app
}

const parseSseEvents = (
  body: string,
): Array<{ data: Record<string, unknown>; event: string }> =>
  body
    .trim()
    .split(/\r?\n\r?\n/u)
    .filter(Boolean)
    .map((block) => {
      let event = ""
      let data = ""
      for (const line of block.split(/\r?\n/u)) {
        if (line.startsWith("event:")) event = line.slice(6).trim()
        if (line.startsWith("data:")) data += line.slice(5).trim()
      }
      return {
        data: JSON.parse(data) as Record<string, unknown>,
        event,
      }
    })

beforeEach(async () => {
  process.env[DB_PATH_ENV] = ":memory:"
  await closeUsageStore()
  state.copilotToken = "test-token"
  state.vsCodeVersion = "1.120.0"
  state.accountType = "individual"
  state.models = { object: "list", data: [geminiModel] }
  Object.assign(
    responsesHandlerDependencies,
    defaultResponsesHandlerDependencies,
  )
  Object.assign(
    responsesMessagesDependencies,
    defaultResponsesMessagesDependencies,
  )
  Object.assign(messagesApiFlowDependencies, defaultMessagesApiFlowDependencies)
})

afterEach(async () => {
  Object.assign(
    responsesHandlerDependencies,
    defaultResponsesHandlerDependencies,
  )
  Object.assign(
    responsesMessagesDependencies,
    defaultResponsesMessagesDependencies,
  )
  Object.assign(messagesApiFlowDependencies, defaultMessagesApiFlowDependencies)
  state.copilotToken = originalState.copilotToken
  state.vsCodeVersion = originalState.vsCodeVersion
  state.accountType = originalState.accountType
  state.models = originalState.models
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  await closeUsageStore()
  Reflect.deleteProperty(process.env, DB_PATH_ENV)
})

describe("fitCopilotChatCompletionsPayload", () => {
  test("leaves payloads under the budget untouched", () => {
    const img = makeImageUrl(200)
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: img } }],
        },
      ],
    }

    const result = fitCopilotChatCompletionsPayload(payload, { maxBytes: 4096 })

    expect(result.exceededLimit).toBe(false)
    expect(result.trimmedImages).toBe(0)
    expect(result.sanitizedOversizedImages).toBe(0)
    expect(result.strippedReasoningFields).toBe(0)
    expect(result.serializedBody).toContain(img)
  })

  test("trims oldest tool-result images before direct user images and preserves cache_control", () => {
    const userImg = makeImageUrl(600, "U")
    const toolImg1 = makeImageUrl(600, "1")
    const toolImg2 = makeImageUrl(600, "2")
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "User screenshot" },
            { type: "image_url", image_url: { url: userImg } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Tool result for call_1:" },
            {
              type: "image_url",
              image_url: { url: toolImg1 },
              cache_control: { type: "ephemeral" },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Tool result for call_2:" },
            { type: "image_url", image_url: { url: toolImg2 } },
          ],
        },
      ],
    }

    const result = fitCopilotChatCompletionsPayload(payload, {
      maxBytes: 1950,
      hysteresisBytes: 0,
    })

    expect(result.exceededLimit).toBe(false)
    expect(result.trimmedImages).toBe(1)
    expect(result.finalBytes).toBeLessThanOrEqual(1950)
    expect(result.serializedBody).not.toContain(toolImg1)
    expect(result.serializedBody).toContain(TRIMMED_CHAT_IMAGE_TEXT)
    expect(result.serializedBody).toContain(userImg)
    expect(result.serializedBody).toContain(toolImg2)
    expect(payload.messages[1].content).toEqual([
      { type: "text", text: "Tool result for call_1:" },
      {
        type: "text",
        text: TRIMMED_CHAT_IMAGE_TEXT,
        cache_control: { type: "ephemeral" },
      },
    ])
  })

  test("leaves non-data remote image URLs untouched and sanitizes single images above maxPromptImageSize", () => {
    const bigImg = makeImageUrl(1000, "B")
    const remoteUrl = "https://uploads.github.com/copilot/chat/attachments/abc"
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: bigImg } },
            { type: "image_url", image_url: { url: remoteUrl } },
          ],
        },
      ],
    }

    const result = fitCopilotChatCompletionsPayload(payload, {
      maxBytes: 4096,
      maxPromptImageSize: 500,
    })

    expect(result.sanitizedOversizedImages).toBe(1)
    expect(result.trimmedImages).toBe(0)
    expect(result.serializedBody).toContain(OVERSIZED_CHAT_IMAGE_TEXT)
    expect(result.serializedBody).toContain(remoteUrl)
  })

  test("strips images and reasoning fields during compaction so oversized sessions can compact", () => {
    const toolImg = makeImageUrl(800, "I")
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        {
          role: "assistant",
          content: "Checked step 1",
          reasoning_opaque: "S".repeat(900),
          reasoning_text: "T".repeat(700),
        },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: [{ type: "image_url", image_url: { url: toolImg } }],
        },
        { role: "user", content: "Summarize progress" },
      ],
    }

    const result = fitCopilotChatCompletionsPayload(payload, {
      compactType: COMPACT_REQUEST,
      maxBytes: 900,
    })

    expect(result.exceededLimit).toBe(false)
    expect(result.trimmedImages).toBe(1)
    expect(result.strippedReasoningFields).toBe(2)
    expect(result.finalBytes).toBeLessThanOrEqual(900)
    expect(payload.messages[0].reasoning_opaque).toBeUndefined()
    expect(payload.messages[0].reasoning_text).toBeUndefined()
  })

  test("reports exceededLimit when pure text exceeds the hard limit", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [{ role: "user", content: "X".repeat(3000) }],
    }

    const result = fitCopilotChatCompletionsPayload(payload, { maxBytes: 1000 })

    expect(result.exceededLimit).toBe(true)
    expect(result.trimmedImages).toBe(0)
    expect(result.finalBytes).toBeGreaterThan(1000)
  })
})

describe("createChatCompletions and handleWithChatCompletions 5 MiB enforcement", () => {
  test("trims oldest images over 5 MiB before sending and clears vision header if none remain", async () => {
    const fetchMock = mock(
      (
        _url: string,
        _init: { body: string; headers: Record<string, string> },
      ) =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion",
              created: 0,
              model: "gemini-4-neon",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "ok" },
                  logprobs: null,
                  finish_reason: "stop",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        { role: "user", content: "T".repeat(4_800_000) },
        {
          role: "user",
          content: [
            { type: "text", text: "Tool result for call_old:" },
            {
              type: "image_url",
              image_url: { url: makeImageUrl(700_000, "O") },
            },
          ],
        },
      ],
    }

    await createChatCompletions(payload, { requestId: "req-trim" })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const callInit = fetchMock.mock.calls[0][1]
    expect(Buffer.byteLength(callInit.body)).toBeLessThan(
      COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    )
    expect(callInit.body).toContain(TRIMMED_CHAT_IMAGE_TEXT)
    expect(callInit.headers["copilot-vision-request"]).toBeUndefined()
  })

  test("throws ChatCompletionsPayloadTooLargeError before fetch when >5 MiB text cannot be trimmed", async () => {
    const fetchMock = mock(() => Promise.resolve(new Response("ok")))
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [{ role: "user", content: "X".repeat(5_400_000) }],
    }

    let caught: unknown
    try {
      await createChatCompletions(payload, { requestId: "req-too-big" })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ChatCompletionsPayloadTooLargeError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("reuses preparedBody directly when the caller already fitted the payload", async () => {
    const fetchMock = mock(
      (
        _url: string,
        _init: { body: string; headers: Record<string, string> },
      ) =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: "chatcmpl-prepared",
              object: "chat.completion",
              created: 0,
              model: "gemini-4-neon",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "ok" },
                  logprobs: null,
                  finish_reason: "stop",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [{ role: "user", content: "hi" }],
    }
    const preparedBody = JSON.stringify(payload)

    await createChatCompletions(payload, {
      requestId: "req-prepared",
      preparedBody,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1].body).toBe(preparedBody)
  })

  test("handleWithChatCompletions trims multi-image payload under 5 MiB before invoking createChatCompletions", async () => {
    let forwarded: ChatCompletionsPayload | undefined
    messagesApiFlowDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) => {
        forwarded = payload
        return Promise.resolve({
          id: "chatcmpl-ok",
          object: "chat.completion" as const,
          created: 0,
          model: payload.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant" as const, content: "done" },
              logprobs: null,
              finish_reason: "stop" as const,
            },
          ],
        })
      },
    )

    const app = new Hono()
    app.post("/", (c) =>
      handleWithChatCompletions(
        c,
        {
          model: "gemini-4-neon",
          max_tokens: 1024,
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "call_1",
                  content: [
                    {
                      type: "image",
                      source: {
                        type: "base64",
                        media_type: "image/png",
                        data: "1".repeat(2_000_000),
                      },
                    },
                  ],
                },
                {
                  type: "tool_result",
                  tool_use_id: "call_2",
                  content: [
                    {
                      type: "image",
                      source: {
                        type: "base64",
                        media_type: "image/png",
                        data: "2".repeat(2_000_000),
                      },
                    },
                  ],
                },
                {
                  type: "tool_result",
                  tool_use_id: "call_3",
                  content: [
                    {
                      type: "image",
                      source: {
                        type: "base64",
                        media_type: "image/png",
                        data: "3".repeat(2_000_000),
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          logger: {
            debug: () => {},
            warn: () => {},
            error: () => {},
          } as unknown as Parameters<
            typeof handleWithChatCompletions
          >[2]["logger"],
          requestId: "req-flow",
          selectedModel: geminiModel,
        },
      ),
    )

    const response = await app.request("/", { method: "POST" })
    expect(response.status).toBe(200)
    expect(forwarded).toBeDefined()
    const serialized = JSON.stringify(forwarded)
    expect(Buffer.byteLength(serialized)).toBeLessThan(
      COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    )
    expect(serialized).toContain(TRIMMED_CHAT_IMAGE_TEXT)
    expect(serialized).toContain("3".repeat(1000))
  })
})

describe("Codex /v1/responses fallback for gemini-4-neon", () => {
  test("sanitizes single images exceeding max_prompt_image_size before messages fallback", async () => {
    let forwardedBody = ""
    messagesApiFlowDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) => {
        forwardedBody = JSON.stringify(payload)
        return Promise.resolve({
          id: "chatcmpl-sanitized",
          object: "chat.completion" as const,
          created: 0,
          model: payload.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant" as const, content: "saw redacted" },
              logprobs: null,
              finish_reason: "stop" as const,
            },
          ],
        })
      },
    )

    const oversizedImg = makeImageUrl(4_300_000, "Z")
    const payload = {
      model: "gemini-4-neon",
      stream: false,
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "check this image" },
            { type: "input_image", image_url: oversizedImg, detail: "high" },
          ],
        },
      ],
    } as unknown as ResponsesPayload

    const response = await createApp().request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.1.0",
      },
      body: JSON.stringify(payload),
    })

    expect(response.status).toBe(200)
    expect(forwardedBody).not.toContain("Z".repeat(100))
    expect(Buffer.byteLength(forwardedBody)).toBeLessThan(100_000)
  })

  test("maps upstream HTTP 413 on streaming /v1/responses to SSE error + response.failed with context_length_exceeded", async () => {
    messagesApiFlowDependencies.createChatCompletions = mock(() =>
      Promise.reject(
        new HTTPError(
          "Failed to create chat completions",
          new Response("Request Entity Too Large", {
            status: 413,
            headers: { "x-request-id": "9c0ce969-e75b-4482-88d8-9a6da36dde16" },
          }),
        ),
      ),
    )

    const response = await createApp().request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.1.0",
      },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        input: "hello",
      }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("x-request-id")).toBe(
      "9c0ce969-e75b-4482-88d8-9a6da36dde16",
    )
    const events = parseSseEvents(await response.text())
    expect(events.map((item) => item.event)).toEqual([
      "error",
      "response.failed",
    ])
    expect(events[0].data).toMatchObject({
      type: "error",
      code: "context_length_exceeded",
      message: "Request Entity Too Large",
    })
    expect(events[1].data).toMatchObject({
      type: "response.failed",
      response: {
        status: "failed",
        model: "gemini-4-neon",
        error: {
          code: "context_length_exceeded",
          message: "Request Entity Too Large",
        },
      },
    })
  })

  test("maps unrecoverable >5 MiB non-streaming /v1/responses to HTTP 400 context_length_exceeded", async () => {
    const createChatMock = mock(() => Promise.resolve({} as never))
    messagesApiFlowDependencies.createChatCompletions =
      createChatMock as typeof messagesApiFlowDependencies.createChatCompletions

    const response = await createApp().request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.1.0",
      },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        input: "X".repeat(5_400_000),
      }),
    })

    expect(createChatMock).not.toHaveBeenCalled()
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: {
        code: "context_length_exceeded",
        param: "input",
        type: "invalid_request_error",
      },
    })
  })

  test("maps 413 Response returned from handleCompletionPayload to context_length_exceeded", async () => {
    responsesMessagesDependencies.handleCompletionPayload = mock(() =>
      Promise.resolve(
        Response.json(
          { error: { message: "failed to parse request", code: "" } },
          { status: 413 },
        ),
      ),
    )

    const response = await createApp().request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.1.0",
      },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        input: "hello",
      }),
    })

    expect(response.status).toBe(200)
    const events = parseSseEvents(await response.text())
    expect(events[1].data).toMatchObject({
      type: "response.failed",
      response: {
        error: {
          code: "context_length_exceeded",
          message: "failed to parse request",
        },
      },
    })
  })
})

describe("forwardError HTTP 413 normalization", () => {
  const forward = (error: unknown) => {
    const app = new Hono()
    app.get("/", (c) => forwardError(c, error))
    return app.request("/")
  }

  test("normalizes ChatCompletionsPayloadTooLargeError to 413 context_length_exceeded", async () => {
    const response = await forward(
      new ChatCompletionsPayloadTooLargeError(6_000_000, 5_242_880),
    )

    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({
      error: {
        code: "context_length_exceeded",
        type: "invalid_request_error",
      },
    })
  })

  test("normalizes plain-text and codeless JSON upstream 413 errors to context_length_exceeded", async () => {
    const plain = await forward(
      new HTTPError(
        "Failed",
        new Response("Request Entity Too Large", { status: 413 }),
      ),
    )
    expect(plain.status).toBe(413)
    expect(await plain.json()).toEqual({
      error: {
        code: "context_length_exceeded",
        message: "Request Entity Too Large",
        type: "invalid_request_error",
      },
    })

    const codelessJson = await forward(
      new HTTPError(
        "Failed",
        Response.json(
          { error: { message: "failed to parse request", code: "" } },
          { status: 413 },
        ),
      ),
    )
    expect(codelessJson.status).toBe(413)
    expect(await codelessJson.json()).toEqual({
      error: {
        code: "context_length_exceeded",
        message: "failed to parse request",
      },
    })
  })
})
