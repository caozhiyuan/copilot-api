import { expect, mock, test } from "bun:test"
import {
  getCopilotEndpoints,
  providerEndpoints,
} from "~/lib/catalog/model-capabilities"
import { resolveModelPdfSupport } from "~/lib/catalog/model-pdf-support"
import {
  prepareUpstreamAttempt,
  requestContext,
} from "~/lib/http/request-context"
import {
  planCopilotMessages,
  planCopilotResponses,
  planProviderAttempt,
  selectResponsesTransport,
} from "~/services/routing/plan"

const endpoints = (...paths: Array<string>) =>
  getCopilotEndpoints({ supported_endpoints: paths })

test("Responses requires an advertised transport and honors client fallback rules", () => {
  const chat = endpoints("/chat/completions")
  expect(planCopilotResponses(chat, "gpt-x", "codex_cli_rs", true).kind).toBe(
    "unsupported",
  )
  expect(planCopilotResponses(chat, "gpt-x", "openCode", true).kind).toBe(
    "via-messages",
  )
  expect(planCopilotResponses(chat, "gpt-x", undefined, true).kind).toBe(
    "via-messages",
  )
  const ws = endpoints("ws:/responses", "/unknown")
  expect(selectResponsesTransport(ws, false)).toBeNull()
  expect(planCopilotResponses(ws, "gpt-x", undefined, false).kind).toBe(
    "unsupported",
  )
  expect(planCopilotResponses(ws, "codex-x", "Codex", true)).toEqual({
    kind: "native",
    endpoint: { protocol: "responses", transport: "websocket" },
  })
  expect(planCopilotResponses(ws, "other", "Codex", true).kind).toBe(
    "via-messages",
  )
  expect(
    planCopilotResponses(getCopilotEndpoints(), "gpt-x", undefined, true).kind,
  ).toBe("unsupported")
})

test("Messages prefers native, then an eligible Responses transport, then Chat", () => {
  const all = endpoints("/responses", "ws:/responses", "/v1/messages")
  expect(
    planCopilotMessages(all, { allowMessages: true, allowWebSocket: true }),
  ).toEqual({ protocol: "messages", transport: "http" })
  expect(
    planCopilotMessages(all, { allowMessages: false, allowWebSocket: true }),
  ).toEqual({ protocol: "responses", transport: "websocket" })
  expect(
    planCopilotMessages(all, { allowMessages: false, allowWebSocket: false }),
  ).toEqual({ protocol: "responses", transport: "http" })
  expect(
    planCopilotMessages(endpoints("ws:/responses"), {
      allowMessages: false,
      allowWebSocket: false,
    }),
  ).toEqual({ protocol: "chat", transport: "http" })
})

test.each([
  ["anthropic", "unsupported", "via-messages", "via-messages"],
  ["google", "unsupported", "native", "via-messages"],
  ["openai-compatible", "native", "via-messages", "via-messages"],
  ["openai-responses", "unsupported", "via-messages", "native"],
] as const)(
  "plans each client for the effective %s model type",
  (type, chat, gemini, responses) => {
    expect(planProviderAttempt("chat", type, "model").kind).toBe(chat)
    expect(planProviderAttempt("gemini", type, "model").kind).toBe(gemini)
    expect(planProviderAttempt("responses", type, "model").kind).toBe(responses)
  },
)

test("a Codex transport choice never changes another provider's default", () => {
  expect(
    planProviderAttempt(
      "responses",
      "openai-responses",
      "gpt-x",
      "Codex",
      "websocket",
    ),
  ).toEqual({
    kind: "native",
    endpoint: { protocol: "responses", transport: "websocket" },
  })
  expect(
    planProviderAttempt("responses", "openai-responses", "other", "OpenCode")
      .kind,
  ).toBe("via-messages")
  expect(providerEndpoints["openai-responses"].transport).toBe("http")
})

test("an explicit PDF setting takes precedence over metadata and built-in defaults", () => {
  const options = {
    supportedMediaTypes: ["application/pdf"],
    catalogInputModalities: ["pdf"],
    builtinSupportPdf: true,
  }
  expect(
    resolveModelPdfSupport("github-copilot", { ...options, supportPdf: false }),
  ).toBe(false)
  expect(
    resolveModelPdfSupport("github-copilot", {
      supportedMediaTypes: ["application/pdf"],
    }),
  ).toBe(true)
  expect(
    resolveModelPdfSupport("custom", {
      supportedMediaTypes: ["application/pdf"],
    }),
  ).toBe(false)
  expect(
    resolveModelPdfSupport("custom", { catalogInputModalities: ["pdf"] }),
  ).toBe(true)
})

test.each([false, true])(
  "access checks precede the optional plugin observer (enabled=%s)",
  (enabled) => {
    const setActualModel = mock((_model: string) => undefined)
    const observer = {
      id: "observer",
      setActualModel,
      setModel: mock(),
      setSessionId: mock(),
      recordFirstToken: mock(),
      recordUsage: mock(),
    }
    requestContext.run(
      {
        traceId: "test",
        startTime: Date.now(),
        userAgent: "test",
        parentSessionId: undefined,
        sessionAffinity: undefined,
        apiKey: { id: "test", key: "test", allowedModels: ["custom/allowed"] },
        pluginRequest: enabled ? observer : undefined,
      },
      () => {
        expect(() => prepareUpstreamAttempt("denied", "custom")).toThrow(
          "Model is not allowed",
        )
        expect(setActualModel).not.toHaveBeenCalled()
        prepareUpstreamAttempt("allowed", "custom")
        expect(setActualModel.mock.calls).toEqual(
          enabled ? [["custom/allowed"]] : [],
        )
      },
    )
  },
)
