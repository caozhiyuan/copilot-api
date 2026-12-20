import { expect, mock, test } from "bun:test"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import {
  executeMessagesTarget,
  executeMessagesTargetWithSearch,
  type MessagesExecution,
} from "~/services/execution/messages"

function unexpected(): never {
  throw new Error("Unexpected Copilot or search flow")
}

function createExecution(): MessagesExecution {
  return {
    clientSignal: new AbortController().signal,
    resetSafeguards: () => {},
    selectCopilot: unexpected,
    isWebSocketEnabled: unexpected,
    resolveProviderConfig: (name) =>
      Promise.resolve({
        name,
        type: "anthropic",
        authType: "x-api-key",
        apiKey: "",
        baseUrl: "https://example.invalid",
      }),
    search: unexpected,
    provider: unexpected,
    messages: unexpected,
    responses: unexpected,
    chat: unexpected,
  }
}

function payload(): AnthropicMessagesPayload {
  return {
    model: "custom/org/model",
    messages: [{ role: "user", content: "hello" }],
    max_tokens: 128,
  }
}

test("a selected Responses target skips search and keeps provider metadata without HTTP context", async () => {
  const execution = createExecution()
  execution.provider = (options) => {
    expect(options.provider).toBe("custom")
    expect(options.payload.model).toBe("org/model")
    expect(options.usageEndpoint).toBe("responses")
    return Promise.resolve(new Response("ok", { status: 201 }))
  }
  const result = await executeMessagesTarget(execution, payload(), {
    usageEndpoint: "responses",
  })
  expect(result.status).toBe(201)
  expect(result.headers.get("X-Upstream-Provider")).toBe("custom")
  expect(result.headers.get("X-Upstream-Model")).toBe("org/model")
  expect(await result.text()).toBe("ok")
})

test.each([true, false])(
  "a selected Gemini target runs search once and only forwards unhandled requests (handled=%s)",
  async (handled) => {
    const execution = createExecution()
    const search = mock<MessagesExecution["search"]>(
      (body, _logger, endpoint) => {
        expect(body.model).toBe("custom/org/model")
        expect(endpoint).toBe("generate_content")
        return Promise.resolve(handled ? new Response("search") : null)
      },
    )
    execution.search = search
    execution.provider = (options) => {
      expect(options.hasFallbackTargets).toBe(true)
      expect(options.forwardStructuredOutput).toBe(true)
      expect(options.usageEndpoint).toBe("generate_content")
      return Promise.resolve(new Response("provider"))
    }
    const result = await executeMessagesTargetWithSearch(execution, payload(), {
      usageEndpoint: "generate_content",
      hasFallbackTargets: true,
      forwardStructuredOutput: true,
    })
    expect(search).toHaveBeenCalledTimes(1)
    expect(await result.text()).toBe(handled ? "search" : "provider")
  },
)
