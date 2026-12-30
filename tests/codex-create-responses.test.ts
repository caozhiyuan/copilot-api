import { afterEach, describe, expect, test } from "bun:test"

import { requestContext } from "~/lib/http/request-context"
import { state } from "@copilot-api/runtime/state"
import { getCodexMaxPromptTokens, getModels } from "~/services/codex/get-models"
import {
  buildCodexResponsesWebSocketPayload,
  buildCodexResponsesWebSocketUrl,
  buildCodexResponsesHeaders,
  prepareCodexResponsesWebSocketRequest,
  resolveCodexResponsesUrl,
} from "~/services/codex/create-responses"

const originalCodexAccessToken = state.codexAccessToken
const originalCodexAccountId = state.codexAccountId

afterEach(() => {
  state.codexAccessToken = originalCodexAccessToken
  state.codexAccountId = originalCodexAccountId
})

describe("codex api helpers", () => {
  test("resolves the ChatGPT Codex responses path", () => {
    expect(resolveCodexResponsesUrl()).toBe(
      "https://chatgpt.com/backend-api/codex/responses",
    )
    expect(resolveCodexResponsesUrl("https://chatgpt.com/backend-api/")).toBe(
      "https://chatgpt.com/backend-api/codex/responses",
    )
    expect(
      resolveCodexResponsesUrl("https://chatgpt.com/backend-api/codex"),
    ).toBe("https://chatgpt.com/backend-api/codex/responses")
    expect(
      resolveCodexResponsesUrl(
        "https://chatgpt.com/backend-api/codex/responses",
      ),
    ).toBe("https://chatgpt.com/backend-api/codex/responses")
  })

  test("builds the ChatGPT Codex websocket responses path", () => {
    expect(buildCodexResponsesWebSocketUrl()).toBe(
      "wss://chatgpt.com/backend-api/codex/responses",
    )
    expect(
      buildCodexResponsesWebSocketUrl("https://chatgpt.com/backend-api/"),
    ).toBe("wss://chatgpt.com/backend-api/codex/responses")
  })

  test("builds the Codex websocket response.create payload", () => {
    const payload = buildCodexResponsesWebSocketPayload({
      input: "hello",
      model: "gpt-5.4",
      store: false,
      stream: true,
    })

    expect(payload).toEqual({
      input: "hello",
      model: "gpt-5.4",
      store: false,
      type: "response.create",
    })
    expect("stream" in payload).toBe(false)
  })

  test("moves system input messages into instructions when they are empty", () => {
    const payload = buildCodexResponsesWebSocketPayload({
      input: [
        { role: "system", content: "follow the repo style" },
        { role: "user", content: "hello" },
      ],
      instructions: "",
      model: "gpt-5.4",
      stream: true,
    })

    expect(payload).toEqual({
      input: [{ role: "user", content: "hello" }],
      instructions: "follow the repo style",
      model: "gpt-5.4",
      store: false,
      type: "response.create",
    })
  })

  test("keeps system messages after the first three messages in input", () => {
    const payload = buildCodexResponsesWebSocketPayload({
      input: [
        { role: "user", content: "first" },
        { role: "assistant", content: "second" },
        { role: "user", content: "third" },
        { role: "system", content: "late system prompt" },
      ],
      instructions: null,
      model: "gpt-5.4",
      stream: true,
    })

    expect(payload.instructions).toBeNull()
    expect(payload.input).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "second" },
      { role: "user", content: "third" },
      { role: "system", content: "late system prompt" },
    ])
  })

  test("overrides request account headers with loaded codex auth context", () => {
    state.codexAccessToken = "codex-token"
    state.codexAccountId = "codex-account"

    const headers = buildCodexResponsesHeaders(
      new Headers({
        accept: "text/plain",
        authorization: "Bearer request-token",
        "chatgpt-account-id": "request-account",
        connection: "keep-alive",
        "content-type": "application/cloudevents+json",
        "openai-beta": "responses=stable",
        originator: "test-client",
        "user-agent": "test-agent",
        "x-api-key": "gateway-api-key",
        "x-goog-api-key": "gateway-goog-api-key",
        "x-codex-client": "codex",
        "x-trace-id": "trace-123",
      }),
    )

    expect(headers.get("authorization")).toBe("Bearer codex-token")
    expect(headers.get("chatgpt-account-id")).toBe("codex-account")
    expect(headers.get("connection")).toBeNull()
    expect(headers.get("content-type")).toBe("application/cloudevents+json")
    expect(headers.get("openai-beta")).toBe("responses=stable")
    expect(headers.get("originator")).toBe("test-client")
    expect(headers.get("user-agent")).toBe("test-agent")
    expect(headers.get("x-api-key")).toBeNull()
    expect(headers.get("x-goog-api-key")).toBeNull()
    expect(headers.get("x-codex-client")).toBeNull()
  })

  test("strips x-goog-api-key from codex websocket headers as well", () => {
    state.codexAccessToken = "codex-token"
    state.codexAccountId = "codex-account"

    const request = prepareCodexResponsesWebSocketRequest(
      {
        input: "hello",
        model: "gpt-5.4",
        stream: true,
      },
      new Headers({
        "x-api-key": "gateway-api-key",
        "x-goog-api-key": "gateway-goog-api-key",
      }),
    )

    expect(request.headers.authorization).toBe("Bearer codex-token")
    expect(request.headers["x-api-key"]).toBeUndefined()
    expect(request.headers["x-goog-api-key"]).toBeUndefined()
  })

  test("fills missing codex headers when the request omits them", () => {
    state.codexAccessToken = "codex-token"
    state.codexAccountId = "codex-account"

    const headers = buildCodexResponsesHeaders(new Headers())

    expect(headers.get("authorization")).toBe("Bearer codex-token")
    expect(headers.get("chatgpt-account-id")).toBe("codex-account")
    expect(headers.get("accept")).toBe("application/json")
    expect(headers.get("content-type")).toBe("application/json")
    expect(headers.get("originator")).toBe("copilot-api")
    expect(headers.get("user-agent")).toBe("copilot-api")
  })

  test("sets streaming and opencode-specific codex headers", () => {
    state.codexAccessToken = "codex-token"
    state.codexAccountId = "codex-account"

    const headers = requestContext.run(
      {
        parentSessionId: undefined,
        sessionAffinity: "opencode-session",
        startTime: Date.now(),
        traceId: "trace-123",
        userAgent: "opencode",
      },
      () =>
        buildCodexResponsesHeaders(
          new Headers({
            "cf-ray": "cloudflare-ray",
            "user-agent": "opencode/1.0",
          }),
          { stream: true },
        ),
    )

    expect(headers.get("accept")).toBe("text/event-stream")
    expect(headers.get("cf-ray")).toBeNull()
    expect(headers.get("openai-beta")).toBeNull()
    expect(headers.get("originator")).toBe("opencode")
    expect(headers.get("session-id")).toBe("opencode-session")
  })

  test.each([
    { "user-agent": "T3Code/0.180.0", "x-codex-client": "codex" },
    { "user-agent": "copilot-remote/0.180.0" },
    { "user-agent": "opencode/1.0", "x-codex-client": "codex" },
  ] as Array<Record<string, string>>)(
    "keeps marker-free upstream headers and thread affinity for %j",
    (clientHeaders) => {
      const prepare = (
        thread: string,
        session: string,
        accountId = "account-a",
      ) =>
        prepareCodexResponsesWebSocketRequest(
          { input: "hello", model: "gpt-5.4", stream: true },
          new Headers({
            ...clientHeaders,
            "thread-id": thread,
            "session-id": session,
            originator: "custom-origin",
            version: "0.180.0",
          }),
          undefined,
          { accessToken: "mock-token", accountId },
        )
      const request = prepare("thread-a", "session-a")
      expect(request.headers["x-codex-client"]).toBeUndefined()
      expect(request.headers["user-agent"]).toBe(clientHeaders["user-agent"])
      expect(request.headers.originator).toBe("custom-origin")
      expect(request.headers.version).toBe("0.180.0")
      expect(prepare("thread-a", "session-b").poolKey).toBe(request.poolKey)
      expect(prepare("thread-b", "session-a").poolKey).not.toBe(request.poolKey)
      expect(prepare("thread-a", "session-a", "account-b").poolKey).not.toBe(
        request.poolKey,
      )
    },
  )

  test("prepares websocket requests without HTTP-only headers", () => {
    state.codexAccessToken = "codex-token"
    state.codexAccountId = "codex-account"

    const request = prepareCodexResponsesWebSocketRequest(
      {
        input: "hello",
        model: "gpt-5.4",
        stream: true,
      },
      new Headers({
        accept: "text/plain",
        "content-type": "application/json",
        "x-trace-id": "trace-123",
      }),
    )

    expect(request.url).toBe("wss://chatgpt.com/backend-api/codex/responses")
    expect(request.payload).toMatchObject({
      input: "hello",
      model: "gpt-5.4",
      type: "response.create",
    })
    expect(request.headers.accept).toBeUndefined()
    expect(request.headers["content-type"]).toBeUndefined()
    expect(request.headers.authorization).toBe("Bearer codex-token")
    expect(request.headers["openai-beta"]).toBe(
      "responses_websockets=2026-02-06",
    )
  })

  test("excludes tracing headers from websocket pool keys", () => {
    state.codexAccessToken = "codex-token"
    state.codexAccountId = "codex-account"

    const prepare = (headers: Record<string, string> = {}) =>
      prepareCodexResponsesWebSocketRequest(
        { input: "hello", model: "gpt-5.4", stream: true },
        new Headers({
          "user-agent": "test-agent",
          "session-id": "session-1",
          ...headers,
        }),
      )
    const baseline = prepare()
    const traceId = "52a64ee0f3631c9e1292db876e42bde0"

    for (const spanId of ["c029695a2b515d4c", "55a7923ad197a664"]) {
      const sampled = spanId === "c029695a2b515d4c" ? "1" : "0"
      const tracingHeaders = {
        b3: `${traceId}-${spanId}-${sampled}`,
        traceparent: `00-${traceId}-${spanId}-0${sampled}`,
        tracestate: `vendor=${spanId}`,
        baggage: `request=${spanId}`,
        "x-b3-traceid": traceId,
        "x-b3-spanid": spanId,
        "x-b3-parentspanid": spanId,
        "x-b3-sampled": sampled,
        "x-b3-flags": sampled,
        "x-b3-custom": spanId,
      }
      for (const [name, value] of Object.entries(tracingHeaders)) {
        expect(prepare({ [name]: value }).poolKey).toBe(baseline.poolKey)
        expect(prepare({ [name.toUpperCase()]: value }).poolKey).toBe(
          baseline.poolKey,
        )
      }

      const request = prepare(tracingHeaders)
      expect(request.poolKey).toBe(baseline.poolKey)
      for (const name of [
        "b3",
        "baggage",
        "x-b3-spanid",
        "x-b3-parentspanid",
        "x-b3-sampled",
        "x-b3-flags",
        "x-b3-custom",
      ] as const) {
        expect(request.headers[name]).toBe(tracingHeaders[name])
      }
    }

    expect(prepare({ "session-id": "session-2" }).poolKey).not.toBe(
      baseline.poolKey,
    )
  })

  test("looks up prompt limits for known Codex models only", () => {
    for (const model of getModels().data) {
      expect(getCodexMaxPromptTokens(model.id)).toBe(
        model.capabilities.limits.max_prompt_tokens,
      )
    }
    expect(getCodexMaxPromptTokens("unknown")).toBeUndefined()
  })

  test("returns the static codex model catalog", () => {
    const models = getModels()

    expect(models.object).toBe("list")
    expect(models.data.map((model) => model.id)).toEqual([
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-6-astra",
      "gpt-6-luna",
      "gpt-6-sol",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.3-astra",
      "codex-auto-review",
      "gpt-reserve",
    ])
    expect(
      models.data.every(
        (model) => !model.supported_endpoints?.includes("/v1/embeddings"),
      ),
    ).toBe(true)

    const gpt56Models = models.data.filter((model) =>
      model.id.startsWith("gpt-5.6-"),
    )
    expect(gpt56Models).toHaveLength(3)
    for (const model of gpt56Models) {
      expect(model.capabilities.supports.reasoning_effort).toEqual([
        "none",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ])
      expect(model.capabilities.supports.reasoning_effort).not.toContain(
        "ultra",
      )
      expect(model.capabilities.limits.max_output_tokens).toBe(128_000)
    }

    const gpt61Sol = models.data.find((model) => model.id === "gpt-6.1-sol")
    expect(gpt61Sol).toMatchObject({
      capabilities: {
        limits: {
          max_context_window_tokens: 872_000,
          max_output_tokens: 128_000,
          max_prompt_tokens: 872_000,
        },
        supports: {
          reasoning_effort: ["low", "medium", "high", "xhigh", "max"],
          vision: true,
        },
      },
      id: "gpt-6.1-sol",
      name: "GPT-6.1 Sol",
    })
    expect(gpt61Sol?.capabilities.supports.reasoning_effort).not.toContain(
      "none",
    )
    expect(gpt61Sol?.capabilities.supports.reasoning_effort).not.toContain(
      "minimal",
    )
    expect(gpt61Sol?.capabilities.supports.reasoning_effort).not.toContain(
      "ultra",
    )

    expect(
      models.data.find((model) => model.id === "gpt-6.1-terra"),
    ).toMatchObject({
      capabilities: {
        limits: {
          max_context_window_tokens: 872_000,
          max_output_tokens: 128_000,
          max_prompt_tokens: 872_000,
        },
        supports: {
          reasoning_effort: ["none", "low", "medium", "high", "xhigh", "max"],
          vision: true,
        },
      },
      id: "gpt-6.1-terra",
      name: "GPT-6.1 Terra",
    })
  })
})
