import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { ResponsesPayload } from "~/lib/types/responses"

import {
  copilotHeaders,
  copilotWebSocketHeaders,
  prepareForCompact,
  prepareInteractionHeaders,
} from "@copilot-api/runtime/providers/api-config"
import {
  COMPACT_AUTO_CONTINUE,
  COMPACT_REQUEST,
} from "@copilot-api/runtime/http/compact"
import { getConfig, invalidateConfigCache } from "@copilot-api/runtime/config"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { state } from "@copilot-api/runtime/state"
import { translateAnthropicMessagesToResponsesPayload } from "~/services/routing/translate-request"
import { HTTPError } from "~/lib/http/error"
import {
  buildResponsesWebSocketPoolKey,
  buildResponsesWebSocketPayload,
  buildResponsesWebSocketUrl,
  createResponses,
  prepareResponsesWebSocketRequest,
} from "~/services/copilot/create-responses"

import {
  createResponsesResult,
  replayedCopilotInput,
  replayedCopilotInputWithoutState,
} from "./fixtures/responses"

const originalFetch = globalThis.fetch
const originalOauthApp = process.env.COPILOT_API_OAUTH_APP
const originalConfigPath = PATHS.CONFIG_PATH
let configDir: string
const originalState = {
  accountType: state.accountType,
  copilotToken: state.copilotToken,
  macMachineId: state.macMachineId,
  vsCodeDeviceId: state.vsCodeDeviceId,
  vsCodeSessionId: state.vsCodeSessionId,
  vsCodeVersion: state.vsCodeVersion,
}

const fetchMock = mock((_url: string | URL | Request, _init?: RequestInit) =>
  Promise.resolve(
    new Response(JSON.stringify(createResponsesResult("gpt-test")), {
      headers: {
        "content-type": "application/json",
      },
      status: 200,
    }),
  ),
)

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-responses-config-"))
  PATHS.CONFIG_PATH = path.join(configDir, "config.json")
  fs.writeFileSync(PATHS.CONFIG_PATH, "{}")
  invalidateConfigCache()
  delete process.env.COPILOT_API_OAUTH_APP
  state.accountType = "individual"
  state.copilotToken = "test-token"
  state.macMachineId = "machine-1"
  state.vsCodeDeviceId = "device-1"
  state.vsCodeSessionId = "session-1"
  state.vsCodeVersion = "1.150.0"

  fetchMock.mockClear()
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
    fetchMock as unknown as typeof fetch
})

afterEach(() => {
  PATHS.CONFIG_PATH = originalConfigPath
  invalidateConfigCache()
  fs.rmSync(configDir, { recursive: true, force: true })
  if (originalOauthApp === undefined) {
    delete process.env.COPILOT_API_OAUTH_APP
  } else {
    process.env.COPILOT_API_OAUTH_APP = originalOauthApp
  }

  state.accountType = originalState.accountType
  state.copilotToken = originalState.copilotToken
  state.macMachineId = originalState.macMachineId
  state.vsCodeDeviceId = originalState.vsCodeDeviceId
  state.vsCodeSessionId = originalState.vsCodeSessionId
  state.vsCodeVersion = originalState.vsCodeVersion
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
})

describe("createResponses", () => {
  test("keeps HTTP responses requests using x-initiator header", async () => {
    const payload: ResponsesPayload = {
      input: "hello",
      model: "gpt-test",
    }

    await createResponses(payload, {
      initiator: "user",
      requestId: "request-1",
      vision: false,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    const requestInit = init as RequestInit & {
      headers: Record<string, string>
    }
    expect(requestInit.headers["x-initiator"]).toBe("user")
    expect(requestInit.headers["X-Request-Id"]).toBeUndefined()

    expect(typeof requestInit.body).toBe("string")
    const body = JSON.parse(requestInit.body as string) as Record<
      string,
      unknown
    >
    expect(body.initiator).toBeUndefined()
    expect(body.type).toBeUndefined()
    expect(body).not.toHaveProperty("max_output_tokens")
  })

  test("raises the one-token Messages model probe to the Copilot minimum", async () => {
    const payload = translateAnthropicMessagesToResponsesPayload({
      model: "gpt-6-astra",
      max_tokens: 1,
      stream: false,
      messages: [{ role: "user", content: "Hi" }],
    })

    await createResponses(payload, {
      initiator: "user",
      requestId: "request-model-probe",
      vision: false,
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(init?.body as string) as ResponsesPayload
    expect(body.max_output_tokens).toBe(16)
    expect(payload.max_output_tokens).toBe(1)
  })

  test.each([
    { maxOutputTokens: 15, expected: 16 },
    { maxOutputTokens: 16, expected: 16 },
    { maxOutputTokens: 64, expected: 64 },
    { maxOutputTokens: null, expected: null },
    { maxOutputTokens: 0, expected: 0 },
    { maxOutputTokens: -1, expected: -1 },
    { maxOutputTokens: 1.5, expected: 1.5 },
  ])(
    "sends the expected Copilot HTTP limit for max_output_tokens %j",
    async ({ maxOutputTokens, expected }) => {
      const payload: ResponsesPayload = {
        input: "hello",
        model: "gpt-test",
        max_output_tokens: maxOutputTokens,
      }

      await createResponses(payload, {
        initiator: "user",
        requestId: "request-output-limit",
        vision: false,
      })

      const [, init] = fetchMock.mock.calls[0]
      const body = JSON.parse(init?.body as string) as ResponsesPayload
      expect(body.max_output_tokens).toBe(expected)
    },
  )

  test.each([
    { models: undefined },
    { models: [] },
    { models: ["gpt-6-astra"] },
    { models: ["gpt-6-luna-preview"] },
  ])(
    "preserves HTTP output token replay include for unlisted models with config %j",
    async ({ models }) => {
      getConfig().noEncryptedOutputModels = models ? [...models] : undefined
      const payload: ResponsesPayload = {
        include: ["reasoning.encrypted_content", "output.encrypted_content"],
        input: "hello",
        model: "gpt-6-luna",
      }

      await createResponses(payload, {
        initiator: "user",
        requestId: "request-1",
        vision: false,
      })

      const [, init] = fetchMock.mock.calls[0]
      const body = JSON.parse(
        (init as RequestInit).body as string,
      ) as ResponsesPayload
      expect(body.include).toEqual([
        "reasoning.encrypted_content",
        "output.encrypted_content",
      ])
      expect(payload.include).toEqual(body.include)
    },
  )

  test("removes output token replay include for configured Copilot HTTP models", async () => {
    getConfig().noEncryptedOutputModels = ["gpt-6-astra"]
    const payload: ResponsesPayload = {
      include: ["reasoning.encrypted_content", "output.encrypted_content"],
      input: "hello",
      model: "gpt-6-astra",
    }

    await createResponses(payload, {
      initiator: "user",
      requestId: "request-1",
      vision: false,
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(
      (init as RequestInit).body as string,
    ) as ResponsesPayload
    expect(body.include).toEqual(["reasoning.encrypted_content"])
    expect(payload.include).toEqual([
      "reasoning.encrypted_content",
      "output.encrypted_content",
    ])
  })

  test("omits include when only unsupported output token replay is requested", async () => {
    getConfig().noEncryptedOutputModels = ["gpt-6-astra"]
    const payload: ResponsesPayload = {
      include: ["output.encrypted_content"],
      input: "hello",
      model: "gpt-6-astra",
    }

    await createResponses(payload, {
      initiator: "user",
      requestId: "request-1",
      vision: false,
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(
      (init as RequestInit).body as string,
    ) as ResponsesPayload
    expect(body).not.toHaveProperty("include")
    expect(payload.include).toEqual(["output.encrypted_content"])
  })

  test("reports HTTP context overflow without retrying or dropping error details", async () => {
    const message = "Your input exceeds the context window of this model."
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json(
          { error: { code: "invalid_request_body", message, param: "input" } },
          { status: 400 },
        ),
      ),
    )
    const error: unknown = await createResponses(
      { input: structuredClone(replayedCopilotInput), model: "gpt-test" },
      {
        compactType: COMPACT_REQUEST,
        initiator: "user",
        requestId: "context-overflow",
        vision: false,
      },
    ).catch((caught: unknown) => caught)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(error).toBeInstanceOf(HTTPError)
    const { response } = error as HTTPError
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: { code: "context_length_exceeded", message, param: "input" },
    })
  })

  test("normalizes streamed HTTP compaction failures and preserves other events", async () => {
    const message = "Your input exceeds the context window of this model."
    const error = { code: "invalid_request_body", message }
    const events = [
      { type: "response.output_text.delta", delta: "invalid_request_body" },
      { type: "response.failed", response: { error } },
    ]
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        new Response(
          events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
        ),
      ),
    )
    const result = await createResponses(
      { input: "hello", model: "gpt-test", stream: true },
      {
        compactType: COMPACT_REQUEST,
        initiator: "user",
        requestId: "streamed-overflow",
        vision: false,
      },
    )
    if (!(Symbol.asyncIterator in result)) throw new Error("Expected stream")
    const chunks: unknown[] = []
    for await (const chunk of result) {
      chunks.push(JSON.parse(chunk.data ?? "") as unknown)
    }
    expect(chunks).toEqual([
      events[0],
      {
        type: "response.failed",
        response: { error: { code: "context_length_exceeded", message } },
      },
    ])
  })

  const rejectedInputItemResponse = (message: string) =>
    new Response(JSON.stringify({ error: { message, code: "" } }), {
      headers: { "content-type": "application/json" },
      status: 400,
    })

  test.each([
    "input item ID does not belong to this connection",
    "input item does not belong to this connection",
  ])(
    "retries explicit HTTP compaction without Copilot input item state after %p",
    async (message) => {
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(rejectedInputItemResponse(message)),
      )
      const trigger = { type: "compaction_trigger" }
      const input = [...replayedCopilotInput, trigger]
      const payload: ResponsesPayload = {
        input: structuredClone(input),
        model: "gpt-test",
      }

      const result = await createResponses(payload, {
        initiator: "user",
        requestId: "request-rejected-items",
        vision: false,
      })

      expect(result).toEqual(createResponsesResult("gpt-test"))
      const bodies = fetchMock.mock.calls.map(
        ([, init]) => JSON.parse(init?.body as string) as ResponsesPayload,
      )
      expect(bodies.map((body) => body.input)).toEqual([
        input,
        [...replayedCopilotInputWithoutState, trigger],
      ])
      expect(payload.input).toEqual(input)
    },
  )

  test.each([
    { compactType: undefined, attempts: 1, hinted: true },
    { compactType: COMPACT_AUTO_CONTINUE, attempts: 1, hinted: true },
    { compactType: COMPACT_REQUEST, attempts: 2, hinted: false },
  ])(
    "retries rejected history only for an explicit compact request %j",
    async ({ compactType, attempts, hinted }) => {
      const message = "input item ID does not belong to this connection"
      for (let i = 0; i < attempts; i++) {
        fetchMock.mockImplementationOnce(() =>
          Promise.resolve(rejectedInputItemResponse(message)),
        )
      }
      const error: unknown = await createResponses(
        {
          input: structuredClone(replayedCopilotInput),
          model: "gpt-test",
          context_management: [{ type: "compaction", compact_threshold: 1000 }],
        },
        {
          compactType,
          initiator: "user",
          requestId: "replayed",
          vision: false,
        },
      ).catch((caught: unknown) => caught)
      expect(fetchMock).toHaveBeenCalledTimes(attempts)
      expect(error).toBeInstanceOf(HTTPError)
      expect(await (error as HTTPError).response.json()).toEqual({
        error: {
          message:
            hinted ?
              `${message}. Copilot no longer accepts earlier items in this conversation, for example after about 30 days or an account switch. Run /compact, then retry.`
            : message,
          code: "",
        },
      })
    },
  )

  test.each([
    {
      input: "hello",
      body: JSON.stringify({
        error: {
          message: "input item ID does not belong to this connection",
          code: "",
        },
      }),
    },
    {
      input: replayedCopilotInput,
      body: JSON.stringify({ error: { message: "Invalid input", code: "" } }),
    },
    { input: replayedCopilotInput, body: "Bad Request" },
  ])(
    "forwards HTTP 400 errors that removing item state cannot fix: %p",
    async ({ input, body }) => {
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(new Response(body, { status: 400 })),
      )

      const error: unknown = await createResponses(
        { input: structuredClone(input), model: "gpt-test" },
        {
          initiator: "user",
          requestId: "request-other-error",
          compactType: COMPACT_REQUEST,
          vision: false,
        },
      ).catch((caught: unknown) => caught)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(error).toBeInstanceOf(HTTPError)
      expect(await (error as HTTPError).response.text()).toBe(body)
    },
  )

  test("sets subagent interaction headers for HTTP responses requests", async () => {
    const payload: ResponsesPayload = {
      input: "hello",
      model: "gpt-test",
    }

    await createResponses(payload, {
      initiator: "agent",
      requestId: "request-1",
      sessionId: "interaction-1",
      subagentMarker: {
        agent_id: "agent-1",
        agent_type: "collab_spawn",
        session_id: "sub-session",
      },
      vision: false,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    const requestInit = init as RequestInit & {
      headers: Record<string, string>
    }
    expect(requestInit.headers["x-initiator"]).toBe("agent")
    expect(requestInit.headers["x-interaction-id"]).toBe("interaction-1")
    expect(requestInit.headers["x-interaction-type"]).toBe(
      "conversation-subagent",
    )
  })

  test("uses HTTP when websocket transport is requested without stream=true", async () => {
    const payload: ResponsesPayload = {
      input: "hello",
      model: "gpt-test",
      stream: false,
    }

    const response = await createResponses(payload, {
      initiator: "user",
      requestId: "request-1",
      transport: "websocket",
      vision: false,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(response).toEqual(createResponsesResult("gpt-test"))
  })

  test("keeps cache-relevant HTTP payloads deterministic", async () => {
    const payload: ResponsesPayload = {
      input: [
        { role: "user", content: "hello" },
        {
          encrypted_content: "encrypted-reasoning",
          id: "reasoning-1",
          summary: [],
          type: "reasoning",
        },
      ],
      instructions: "stable instructions",
      model: "gpt-test",
      prompt_cache_key: "stable-cache-key",
      stream: false,
    }

    await createResponses(structuredClone(payload), {
      initiator: "user",
      requestId: "request-1",
      vision: false,
    })
    await createResponses(structuredClone(payload), {
      initiator: "user",
      requestId: "request-1",
      vision: false,
    })

    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(
      fetchMock.mock.calls[1]?.[1]?.body,
    )
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain(
      '"prompt_cache_key":"stable-cache-key"',
    )
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain(
      '"encrypted_content":"encrypted-reasoning"',
    )
  })

  test("builds the first websocket frame as response.create", () => {
    const payload = {
      background: true,
      input: "hello",
      model: "gpt-test",
      service_tier: "auto",
      stream: true,
    } as ResponsesPayload

    const websocketPayload = buildResponsesWebSocketPayload(payload, "agent")

    expect(websocketPayload).toEqual({
      initiator: "agent",
      input: "hello",
      model: "gpt-test",
      type: "response.create",
    })
    expect("stream" in websocketPayload).toBe(false)
    expect("background" in websocketPayload).toBe(false)
    expect("service_tier" in websocketPayload).toBe(false)
  })

  test("builds websocket URLs from the Copilot base URL", () => {
    expect(buildResponsesWebSocketUrl("https://api.githubcopilot.com")).toBe(
      "wss://api.githubcopilot.com/responses",
    )
    expect(buildResponsesWebSocketUrl("http://localhost:3000/")).toBe(
      "ws://localhost:3000/responses",
    )
  })

  test("builds capture-style websocket headers without x-initiator", () => {
    const preparedHeaders = {
      ...copilotHeaders(state, "request-1", true),
      "x-initiator": "user",
    }
    prepareInteractionHeaders("interaction-1", false, preparedHeaders)

    const headers = copilotWebSocketHeaders(preparedHeaders)

    expect(headers).toMatchObject({
      Authorization: "Bearer test-token",
      "Copilot-Integration-Id": "vscode-chat",
      "Copilot-Vision-Request": "true",
      "Editor-Device-Id": "device-1",
      "Editor-Plugin-Version": "copilot-chat/0.78.0",
      "Editor-Version": "vscode/1.150.0",
      "OpenAI-Intent": "conversation-agent",
      "VScode-SessionId": "session-1",
      "VScode-MachineId": "machine-1",
      "X-Agent-Task-Id": "request-1",
      "X-GitHub-Api-Version": "2026-08-01",
      "X-Interaction-Id": "interaction-1",
      "X-Interaction-Type": "conversation-agent",
      "X-Request-Id": "request-1",
      "user-agent": "node",
    })
    const headerNames = Object.keys(headers)
    const agentTaskIdIndex = headerNames.indexOf("X-Agent-Task-Id")
    expect(
      headerNames.slice(agentTaskIdIndex + 1, agentTaskIdIndex + 3),
    ).toEqual(["VScode-SessionId", "VScode-MachineId"])
    expect(headerNames[headerNames.length - 1]).toBe("user-agent")
    expect(headers.accept).toBeUndefined()
    expect(headers["accept-encoding"]).toBeUndefined()
    expect(headers["accept-language"]).toBeUndefined()
    expect(headers["cache-control"]).toBeUndefined()
    expect(headers.pragma).toBeUndefined()
    expect(headers["sec-fetch-mode"]).toBeUndefined()
    expect(headers["x-initiator"]).toBeUndefined()
    expect(headers["sec-websocket-key"]).toBeUndefined()
  })

  test("websocket request uses prepared compact and interaction headers", () => {
    const preparedHeaders = {
      ...copilotHeaders(state, "request-1", false),
      "x-initiator": "user",
    }
    prepareInteractionHeaders("interaction-1", true, preparedHeaders)
    prepareForCompact(preparedHeaders, COMPACT_REQUEST)

    const request = prepareResponsesWebSocketRequest(
      {
        input: "hello",
        model: "gpt-test",
        stream: true,
      },
      preparedHeaders,
      {
        requestId: "request-1",
        subagentMarker: {
          agent_id: "agent-1",
          agent_type: "Explore",
          session_id: "sub-session",
        },
      },
    )

    expect(request.payload).toMatchObject({
      initiator: "agent",
      input: "hello",
      model: "gpt-test",
      type: "response.create",
    })
    expect(request.headers["OpenAI-Intent"]).toBe("conversation-agent")
    expect(request.headers["X-Interaction-Id"]).toBe("interaction-1")
    expect(request.headers["X-Interaction-Type"]).toBe(
      "conversation-compaction",
    )
    expect(request.headers["x-initiator"]).toBeUndefined()
  })

  test("websocket request keeps opencode headers and moves x-initiator into body", () => {
    process.env.COPILOT_API_OAUTH_APP = "opencode"

    const preparedHeaders = {
      ...copilotHeaders(state, "request-1", false),
      "x-initiator": "user",
    }
    prepareInteractionHeaders("interaction-1", true, preparedHeaders)
    prepareForCompact(preparedHeaders, COMPACT_REQUEST)

    const request = prepareResponsesWebSocketRequest(
      {
        input: "hello",
        model: "gpt-test",
        stream: true,
      },
      preparedHeaders,
      {
        requestId: "request-1",
      },
    )

    expect(request.payload.initiator).toBe("agent")
    expect(request.headers).toEqual({
      Authorization: "Bearer test-token",
      "User-Agent": "opencode/latest/2.5.1/cli",
      "Openai-Intent": "conversation-edits",
      "X-GitHub-Api-Version": "2026-08-01",
      "X-Interaction-Type": "conversation-compaction",
      "X-Interaction-Id": "interaction-1",
      "x-opencode-session-id": "interaction-1",
      "x-session-affinity": "interaction-1",
      "X-Session-Id": "interaction-1",
      "x-opencode-session": "interaction-1",
      "x-opencode-project": "global",
      "x-opencode-client": "cli",
    })
    expect(request.headers["x-initiator"]).toBeUndefined()
    expect(request.headers["Content-Type"]).toBeUndefined()
    expect(request.headers["X-Request-Id"]).toBeUndefined()
    expect(request.headers["x-interaction-id"]).toBeUndefined()
    expect(request.headers["x-parent-session-id"]).toBeUndefined()
    expect(request.headers["x-opencode-parent-session-id"]).toBeUndefined()
  })

  test("websocket pool key separates model request and subagent context", () => {
    const basePayload: ResponsesPayload = {
      input: "hello",
      model: "gpt-test",
    }
    const mainKey = buildResponsesWebSocketPoolKey(basePayload, {
      requestId: "request-1",
    })
    const subagentKey = buildResponsesWebSocketPoolKey(basePayload, {
      requestId: "request-1",
      subagentMarker: {
        agent_id: "agent-1",
        agent_type: "Explore",
        session_id: "sub-session",
      },
    })
    const otherModelKey = buildResponsesWebSocketPoolKey(
      {
        ...basePayload,
        model: "gpt-other",
      },
      {
        requestId: "request-1",
      },
    )

    expect(new Set([mainKey, subagentKey, otherModelKey]).size).toBe(3)
    expect(mainKey).toContain("gpt-test")
    expect(mainKey).toContain("request-1")
  })
})
