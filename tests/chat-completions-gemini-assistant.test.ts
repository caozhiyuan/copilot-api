import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { Hono } from "hono"

import { traceIdMiddleware } from "~/lib/http/trace"
import { state } from "~/lib/state"
import { closeUsageStore } from "~/lib/token-usage"
import type { ChatCompletionsPayload } from "~/lib/types/chat-completions"
import type { Model } from "~/lib/types/models"
import type { ResponsesPayload } from "~/lib/types/responses"
import {
  messagesApiFlowDependencies,
  prepareCopilotChatCompletionsPayload,
} from "~/routes/messages/api-flows"
import { responsesHandlerDependencies } from "~/routes/responses/handler"
import { responsesRoutes } from "~/routes/responses/route"
import {
  isCopilotGeminiModel,
  normalizeCopilotGeminiAssistantMessages,
} from "~/services/copilot/chat-completions-gemini"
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
const defaultMessagesApiFlowDependencies = { ...messagesApiFlowDependencies }

const geminiModel = {
  capabilities: {
    family: "gemini-4-neon",
    limits: {
      max_context_window_tokens: 1_048_576,
      max_output_tokens: 65_536,
      max_prompt_tokens: 983_040,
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
  app.use("*", traceIdMiddleware)
  app.route("/v1/responses", responsesRoutes)
  return app
}

beforeEach(async () => {
  process.env[DB_PATH_ENV] = ":memory:"
  await closeUsageStore()
  state.accountType = "individual"
  state.copilotToken = "test-token"
  state.vsCodeVersion = "1.100.0"
  state.models = { data: [geminiModel], object: "list" }
  Object.assign(
    responsesHandlerDependencies,
    defaultResponsesHandlerDependencies,
  )
  Object.assign(messagesApiFlowDependencies, defaultMessagesApiFlowDependencies)
})

afterEach(async () => {
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  Object.assign(
    responsesHandlerDependencies,
    defaultResponsesHandlerDependencies,
  )
  Object.assign(messagesApiFlowDependencies, defaultMessagesApiFlowDependencies)
  state.accountType = originalState.accountType
  state.copilotToken = originalState.copilotToken
  state.models = originalState.models
  state.vsCodeVersion = originalState.vsCodeVersion
  await closeUsageStore()
  delete process.env[DB_PATH_ENV]
})

describe("isCopilotGeminiModel", () => {
  test("matches Gemini model IDs case-insensitively and ignores other vendors", () => {
    expect(isCopilotGeminiModel("gemini-4-neon")).toBe(true)
    expect(isCopilotGeminiModel("gemini-4-carbon")).toBe(true)
    expect(isCopilotGeminiModel("gemini-3.8-flash")).toBe(true)
    expect(isCopilotGeminiModel(" Gemini-4-Argon ")).toBe(true)
    expect(isCopilotGeminiModel("gemini")).toBe(true)
    expect(isCopilotGeminiModel("gpt-5.4")).toBe(false)
    expect(isCopilotGeminiModel("claude-sonnet-4.5")).toBe(false)
    expect(isCopilotGeminiModel("grok-code-fast-1")).toBe(false)
    expect(isCopilotGeminiModel("my-gemini-3")).toBe(false)
  })
})

describe("normalizeCopilotGeminiAssistantMessages", () => {
  test("splits assistant commentary text and tool_calls while keeping reasoning fields on the tool_calls message", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        { role: "user", content: "Check the logs." },
        {
          role: "assistant",
          name: "codex",
          content: "Inspecting local logs now.",
          reasoning_text: "I should read the log file first.",
          reasoning_opaque: "opaque-thought-sig-1",
          copilot_cache_control: { type: "ephemeral" },
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "exec", arguments: '{"input":"ls"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "ok" },
      ],
    }

    expect(normalizeCopilotGeminiAssistantMessages(payload)).toBe(true)
    expect(payload.messages).toEqual([
      { role: "user", content: "Check the logs." },
      {
        role: "assistant",
        name: "codex",
        content: "Inspecting local logs now.",
        copilot_cache_control: { type: "ephemeral" },
      },
      {
        role: "assistant",
        name: "codex",
        content: "",
        reasoning_text: "I should read the log file first.",
        reasoning_opaque: "opaque-thought-sig-1",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "exec", arguments: '{"input":"ls"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
    ])

    // Running again is a no-op.
    expect(normalizeCopilotGeminiAssistantMessages(payload)).toBe(false)
  })

  test("collapses text-only array assistant content both with and without tool_calls", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-carbon",
      messages: [
        { role: "user", content: "Hi" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Part one. " },
            { type: "text", text: "Part two." },
          ],
          reasoning_opaque: "sig-final",
        },
        { role: "user", content: "Run tool" },
        {
          role: "assistant",
          content: [{ type: "text", text: "Calling tool." }],
          reasoning_opaque: "sig-tool",
          tool_calls: [
            {
              id: "call_2",
              type: "function",
              function: { name: "ping", arguments: "{}" },
            },
          ],
        },
      ],
    }

    expect(normalizeCopilotGeminiAssistantMessages(payload)).toBe(true)
    expect(payload.messages).toEqual([
      { role: "user", content: "Hi" },
      {
        role: "assistant",
        content: "Part one. Part two.",
        reasoning_opaque: "sig-final",
      },
      { role: "user", content: "Run tool" },
      {
        role: "assistant",
        content: "Calling tool.",
      },
      {
        role: "assistant",
        content: "",
        reasoning_opaque: "sig-tool",
        tool_calls: [
          {
            id: "call_2",
            type: "function",
            function: { name: "ping", arguments: "{}" },
          },
        ],
      },
    ])
  })

  test("does not split tool_calls when assistant content is empty, null, whitespace-only, or contains non-text parts", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_empty",
              type: "function",
              function: { name: "ping", arguments: "{}" },
            },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_null",
              type: "function",
              function: { name: "ping", arguments: "{}" },
            },
          ],
        },
        {
          role: "assistant",
          content: "   \n  ",
          tool_calls: [
            {
              id: "call_ws",
              type: "function",
              function: { name: "ping", arguments: "{}" },
            },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "with image" },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,AA==" },
            },
          ],
          tool_calls: [
            {
              id: "call_img",
              type: "function",
              function: { name: "ping", arguments: "{}" },
            },
          ],
        },
      ],
    }

    const snapshot = structuredClone(payload.messages)
    expect(normalizeCopilotGeminiAssistantMessages(payload)).toBe(false)
    expect(payload.messages).toEqual(snapshot)
  })

  test("leaves non-Gemini models unchanged", () => {
    const payload: ChatCompletionsPayload = {
      model: "gpt-5.4",
      messages: [
        { role: "user", content: "Run tool" },
        {
          role: "assistant",
          content: "Calling tool now.",
          tool_calls: [
            {
              id: "call_gpt",
              type: "function",
              function: { name: "ping", arguments: "{}" },
            },
          ],
        },
      ],
    }

    const snapshot = structuredClone(payload.messages)
    expect(normalizeCopilotGeminiAssistantMessages(payload)).toBe(false)
    expect(payload.messages).toEqual(snapshot)
  })
})

describe("Copilot Chat Completions & Responses integration", () => {
  test("prepareCopilotChatCompletionsPayload splits Gemini commentary+tool_calls before context cache marking", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-neon",
      messages: [
        { role: "system", content: "You are a helpful agent." },
        { role: "user", content: "Inspect logs." },
        {
          role: "assistant",
          content: "Checking logs now.",
          reasoning_opaque: "sig-1",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "exec", arguments: '{"input":"ls"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "done" },
      ],
    }

    prepareCopilotChatCompletionsPayload(payload)

    expect(payload.messages).toEqual([
      {
        role: "system",
        content: "You are a helpful agent.",
        copilot_cache_control: { type: "ephemeral" },
      },
      { role: "user", content: "Inspect logs." },
      { role: "assistant", content: "Checking logs now." },
      {
        role: "assistant",
        content: "",
        reasoning_opaque: "sig-1",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "exec", arguments: '{"input":"ls"}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: "done",
        copilot_cache_control: { type: "ephemeral" },
      },
    ])
  })

  test("createChatCompletions normalizes direct Gemini /chat/completions payloads before sending", async () => {
    let sentBody: ChatCompletionsPayload | undefined
    const fetchMock = mock((_url: string, init?: RequestInit) => {
      const rawBody = typeof init?.body === "string" ? init.body : ""
      sentBody = JSON.parse(rawBody) as ChatCompletionsPayload
      return Promise.resolve(
        Response.json({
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
      )
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    await createChatCompletions(
      {
        model: "gemini-4-neon",
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: [{ type: "text", text: "COMMENTARY-DIRECT-1" }],
            reasoning_opaque: "sig-direct",
            tool_calls: [
              {
                id: "call_direct",
                type: "function",
                function: { name: "ping", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_direct", content: "pong" },
        ],
      },
      { requestId: "req-direct" },
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sentBody?.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "COMMENTARY-DIRECT-1" },
      {
        role: "assistant",
        content: "",
        reasoning_opaque: "sig-direct",
        tool_calls: [
          {
            id: "call_direct",
            type: "function",
            function: { name: "ping", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_direct", content: "pong" },
    ])
  })

  test("Codex /v1/responses fallback for gemini-4-neon preserves commentary before custom_tool_call", async () => {
    let forwarded: ChatCompletionsPayload | undefined
    messagesApiFlowDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) => {
        forwarded = structuredClone(payload)
        return Promise.resolve({
          id: "chatcmpl-codex",
          object: "chat.completion" as const,
          created: 0,
          model: payload.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant" as const,
                content: "I saw COMMENTARY-ALPHA-731.",
              },
              logprobs: null,
              finish_reason: "stop" as const,
            },
          ],
        })
      },
    )

    const payload = {
      model: "gemini-4-neon",
      stream: false,
      tools: [{ type: "custom", name: "exec", description: "Run JS" }],
      input: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "Run exec and comment first." },
          ],
        },
        {
          type: "reasoning",
          id: "rs_step1_0__a1",
          summary: [{ type: "summary_text", text: "Thinking about step 1." }],
          encrypted_content: "",
        },
        {
          type: "message",
          id: "msg_step1_1",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: "COMMENTARY-ALPHA-731: Calling exec now.",
            },
          ],
        },
        {
          type: "reasoning",
          id: "rs_step1_2__a1",
          summary: [],
          encrypted_content: "opaque-sig-step1",
        },
        {
          type: "custom_tool_call",
          id: "ctc_step1_3",
          call_id: "call_exec_1",
          name: "exec",
          input: "return 1",
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_exec_1",
          output: [{ type: "input_text", text: "1" }],
        },
      ],
    } as unknown as ResponsesPayload

    const response = await createApp().request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Codex Desktop/0.154.0 (Ubuntu 24.4.0; x86_64)",
      },
      body: JSON.stringify(payload),
    })

    expect(response.status).toBe(200)
    expect(forwarded).toBeDefined()
    const assistantMessages =
      forwarded?.messages.filter((m) => m.role === "assistant") ?? []
    expect(assistantMessages).toEqual([
      {
        role: "assistant",
        content: "COMMENTARY-ALPHA-731: Calling exec now.",
      },
      {
        role: "assistant",
        content: "",
        reasoning_text: "Thinking about step 1.",
        reasoning_opaque: "opaque-sig-step1",
        tool_calls: [
          {
            id: "call_exec_1",
            type: "function",
            function: {
              name: "exec",
              arguments: '{"input":"return 1"}',
            },
          },
        ],
      },
    ])
  })
})
