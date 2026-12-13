import { afterEach, beforeEach, expect, test } from "bun:test"

import type { State } from "@copilot-api/runtime/state"

import {
  copilotBaseUrl,
  copilotHeaders,
  copilotModelsHeaders,
  githubHeaders,
  githubUserHeaders,
  prepareForCompact,
  prepareMessageProxyHeaders,
} from "@copilot-api/runtime/providers/api-config"
import {
  COMPACT_AUTO_CONTINUE,
  COMPACT_REQUEST,
} from "@copilot-api/runtime/http/compact"
import { isAlphaSearchCodexPriorityEnabled } from "@copilot-api/runtime/config"
import { requestContext } from "~/lib/http/request-context"
import { state } from "@copilot-api/runtime/state"
import { getVSCodeVersion } from "~/services/get-vscode-version"
import {
  cacheVsCodeSessionId,
  stopVsCodeSessionRefreshLoop,
} from "~/services/vscode-env"

const originalOauthApp = process.env.COPILOT_API_OAUTH_APP
const originalEnterpriseUrl = process.env.COPILOT_API_ENTERPRISE_URL
const originalUpstreamBaseUrl = process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
const originalVsCodeSessionId = state.vsCodeSessionId
const originalAgentHostSessionId = state.agentHostSessionId
const proxyState = {
  accountType: "individual",
  copilotApiUrl: "https://api.individual.githubcopilot.com",
  githubToken: "test-github-token",
  copilotToken: "test-copilot-token",
  vsCodeVersion: "1.150.0",
  vsCodeDeviceId: "device-1",
  vsCodeSessionId: "7337445d-876e-4f80-9ca6-3bc3e130f7451797120280165",
  agentHostSessionId: "b1785e78-bdf5-48bc-99c9-e775aa63386a",
  macMachineId: "machine-1",
  showToken: false,
  verbose: false,
} satisfies State

beforeEach(() => {
  delete process.env.COPILOT_API_OAUTH_APP
  delete process.env.COPILOT_API_ENTERPRISE_URL
  delete process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
})

afterEach(() => {
  stopVsCodeSessionRefreshLoop()
  state.vsCodeSessionId = originalVsCodeSessionId
  state.agentHostSessionId = originalAgentHostSessionId
  if (originalUpstreamBaseUrl === undefined) {
    delete process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
  } else {
    process.env.GITHUB_COPILOT_PROVIDER_BASE_URL = originalUpstreamBaseUrl
  }
  if (originalEnterpriseUrl === undefined) {
    delete process.env.COPILOT_API_ENTERPRISE_URL
  } else {
    process.env.COPILOT_API_ENTERPRISE_URL = originalEnterpriseUrl
  }
  if (originalOauthApp === undefined) {
    delete process.env.COPILOT_API_OAUTH_APP
    return
  }

  process.env.COPILOT_API_OAUTH_APP = originalOauthApp
})

test("prefers the upstream override over discovered and configured Copilot URLs", () => {
  const baseUrl = "https://copilot.example.test/mirror"
  process.env.GITHUB_COPILOT_PROVIDER_BASE_URL = `  ${baseUrl}///  `
  expect(copilotBaseUrl(proxyState)).toBe(baseUrl)

  process.env.COPILOT_API_OAUTH_APP = "opencode"
  expect(copilotBaseUrl(proxyState)).toBe(baseUrl)

  process.env.COPILOT_API_ENTERPRISE_URL = "company.ghe.com"
  expect(copilotBaseUrl(proxyState)).toBe(baseUrl)
})

test("uses the discovered Copilot API URL when the upstream override is blank", () => {
  process.env.GITHUB_COPILOT_PROVIDER_BASE_URL = "   "
  expect(copilotBaseUrl(proxyState)).toBe(proxyState.copilotApiUrl)
})

test("prepareMessageProxyHeaders uses the captured casing and GitHub credentials", () => {
  const headers: Record<string, string> = {
    ...copilotHeaders(proxyState, "original-request-id", true),
    "anthropic-version": "client-version",
    "anthropic-beta": "context-management-2025-06-27",
    "x-initiator": "user",
    "x-interaction-id": "interaction-1",
  }

  prepareMessageProxyHeaders(headers, proxyState)

  const requestId = headers["X-Request-Id"]
  expect(requestId).toMatch(
    /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u,
  )
  expect(headers).toEqual({
    "anthropic-version": "client-version",
    "anthropic-beta": "context-management-2025-06-27",
    "User-Agent":
      "vscode_claude_code/2.1.304 (external, sdk-ts, agent-sdk/0.3.304)",
    "Content-Type": "application/json",
    Authorization: "Bearer test-github-token",
    "X-Request-Id": requestId,
    "X-GitHub-Api-Version": "2026-08-01",
    "OpenAI-Intent": "messages-proxy",
    "X-Interaction-Type": "messages-proxy",
    "VScode-SessionId": "b1785e78-bdf5-48bc-99c9-e775aa63386a",
    "VScode-MachineId": "machine-1",
    "Editor-Device-Id": "device-1",
    "Editor-Plugin-Version": "copilot-chat/1.150.0",
    "Editor-Version": "vscode/1.150.0",
  })
  expect(Object.keys(headers)).toEqual([
    "anthropic-version",
    "anthropic-beta",
    "User-Agent",
    "Content-Type",
    "Authorization",
    "X-Request-Id",
    "X-GitHub-Api-Version",
    "OpenAI-Intent",
    "X-Interaction-Type",
    "VScode-SessionId",
    "VScode-MachineId",
    "Editor-Device-Id",
    "Editor-Plugin-Version",
    "Editor-Version",
  ])
  expect(headers["X-Request-Id"]).not.toBe("original-request-id")
})

test("prepareMessageProxyHeaders strips trailing timestamp when agentHostSessionId is unset", () => {
  const headers: Record<string, string> = {
    ...copilotHeaders({ ...proxyState, agentHostSessionId: undefined }),
  }

  prepareMessageProxyHeaders(headers, {
    ...proxyState,
    agentHostSessionId: undefined,
  })

  expect(headers["VScode-SessionId"]).toBe(
    "7337445d-876e-4f80-9ca6-3bc3e130f745",
  )
})

test("cacheVsCodeSessionId generates an independent pure UUID for agentHostSessionId", () => {
  cacheVsCodeSessionId()
  try {
    expect(state.agentHostSessionId).toMatch(
      /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u,
    )
    expect(state.vsCodeSessionId).toMatch(
      /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}\d+$/u,
    )
    expect(
      state.vsCodeSessionId?.startsWith(state.agentHostSessionId ?? ""),
    ).toBe(false)
  } finally {
    stopVsCodeSessionRefreshLoop()
  }
})

test("Copilot requests use the upgraded VS Code and Copilot Chat versions", async () => {
  const vsCodeVersion = await getVSCodeVersion()
  const nextState = { ...proxyState, vsCodeVersion }
  const headers = copilotHeaders(nextState)

  expect(headers["editor-version"]).toBe("vscode/1.150.0")
  expect(headers["editor-plugin-version"]).toBe("copilot-chat/0.78.0")
  expect(headers["user-agent"]).toBe("GitHubCopilotChat/0.78.0")
  expect(githubHeaders(proxyState)).toMatchObject({
    "user-agent": "GitHubCopilotChat/0.78.0",
    "x-github-api-version": "2025-04-01",
    "x-vscode-user-agent-library-version": "electron-fetch",
  })
  expect(githubUserHeaders(proxyState)["user-agent"]).toBe(
    "GitHubCopilotChat/0.78.0",
  )
  expect(copilotModelsHeaders(nextState)).toMatchObject({
    "editor-version": "vscode/1.150.0",
    "editor-plugin-version": "copilot-chat/0.78.0",
    "user-agent": "GitHubCopilotChat/0.78.0",
    "x-github-api-version": "2026-08-01",
    "openai-intent": "model-access",
    "x-interaction-type": "model-access",
  })
})

test("reads the alpha search Codex priority setting", () => {
  expect(typeof isAlphaSearchCodexPriorityEnabled()).toBe("boolean")
})

test("prepareMessageProxyHeaders leaves opencode headers untouched", () => {
  process.env.COPILOT_API_OAUTH_APP = "opencode"

  const headers: Record<string, string> = {
    "Openai-Intent": "conversation-edits",
    "User-Agent": "opencode/1.0.0",
  }

  prepareMessageProxyHeaders(headers, proxyState)

  expect(headers).toEqual({
    "Openai-Intent": "conversation-edits",
    "User-Agent": "opencode/1.0.0",
  })
})

test.each([
  ["opencode/latest/2.0.18/cli", "opencode/latest/2.0.18/cli"],
  ["  opencode/latest/2.0.18/cli  ", "opencode/latest/2.0.18/cli"],
  ["opencode/latest/2.0.18/desktop", "opencode/latest/2.0.18/desktop"],
  ["opencode/latest", "opencode/latest"],
  ["opencode/1.18.32", "opencode/1.18.32, opencode/1.18.32"],
  ["opencode/1.18.32, opencode/1.18.32", "opencode/1.18.32, opencode/1.18.32"],
])("copilotHeaders normalizes UA %s to %s", (userAgent, expected) => {
  process.env.COPILOT_API_OAUTH_APP = "opencode"

  const headers = requestContext.run(
    {
      traceId: "test-trace",
      startTime: Date.now(),
      userAgent,
      sessionAffinity: "child-session",
      parentSessionId: "parent-session",
    },
    () => copilotHeaders(state),
  )

  expect(headers["User-Agent"]).toBe(expected)
  expect(headers["x-session-affinity"]).toBe("child-session")
  expect(headers["x-parent-session-id"]).toBe("parent-session")
})

test("prepareForCompact marks compact traffic as agent initiated", () => {
  const compactHeaders: Record<string, string> = { "x-initiator": "user" }
  const autoContinueHeaders: Record<string, string> = { "x-initiator": "user" }
  const normalHeaders: Record<string, string> = { "x-initiator": "user" }

  prepareForCompact(compactHeaders, COMPACT_REQUEST)
  prepareForCompact(autoContinueHeaders, COMPACT_AUTO_CONTINUE)
  prepareForCompact(normalHeaders, 0)

  expect(compactHeaders["x-initiator"]).toBe("agent")
  expect(autoContinueHeaders["x-initiator"]).toBe("agent")
  expect(normalHeaders["x-initiator"]).toBe("user")
})
