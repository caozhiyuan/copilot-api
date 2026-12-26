import { afterEach, beforeEach, expect, test } from "bun:test"

import type { State } from "@copilot-api/runtime/state"

import {
  copilotBaseUrl,
  copilotHeaders,
  copilotModelsHeaders,
  copilotWebSocketHeaders,
  formatOpencodeUserAgent,
  getOauthAppConfig,
  getOpencodeVersion,
  githubCopilotChatAttachmentHeaders,
  githubHeaders,
  githubUserHeaders,
  prepareForCompact,
  prepareInteractionHeaders,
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

test("WebSocket headers read the input once and keep the first case-insensitive match", () => {
  let scans = 0
  const input = new Proxy(
    {
      "X-Request-ID": "first",
      "x-request-id": "second",
      "VSCODE-MachineID": "machine",
      "Editor-Version": "",
      "editor-version": "ignored",
    },
    {
      ownKeys(target) {
        scans++
        return Reflect.ownKeys(target)
      },
    },
  )
  const headers = copilotWebSocketHeaders(input)
  expect(scans).toBe(1)
  expect(headers).toMatchObject({
    "X-Request-Id": "first",
    "X-Interaction-Id": "first",
    "VScode-MachineId": "machine",
    "Editor-Version": "",
  })
  expect(headers["Copilot-Vision-Request"]).toBeUndefined()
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
  [undefined, "opencode/latest/2.5.1/cli"],
  ["", "opencode/latest/2.5.1/cli"],
  ["   ", "opencode/latest/2.5.1/cli"],
  ["2.5.1", "opencode/latest/2.5.1/cli"],
  [" 2.6.0 ", "opencode/latest/2.6.0/cli"],
  ["1.19.5", "opencode/latest/2.5.1/cli"],
  ["invalid", "opencode/latest/2.5.1/cli"],
])("formatOpencodeUserAgent formats %j as %s", (version, expected) => {
  expect(formatOpencodeUserAgent(version)).toBe(expected)
})

test("getOpencodeVersion formats the built-in OpenCode v2 User-Agent", () => {
  expect(getOpencodeVersion()).toBe("opencode/latest/2.5.1/cli")
})

test("opencode OAuth and GitHub API headers align with OpenCode v2", () => {
  process.env.COPILOT_API_OAUTH_APP = "opencode"

  const oauthConfig = getOauthAppConfig()
  expect(oauthConfig).toEqual({
    clientId: "Ov23li8tweQw6odWQebz",
    scope: "read:user",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "opencode/latest/2.5.1/cli",
    },
  })

  const ghHeaders = githubHeaders(proxyState)
  expect(ghHeaders).toEqual({
    Accept: "application/json",
    Authorization: "Bearer test-github-token",
    "User-Agent": "opencode/latest/2.5.1/cli",
    "X-GitHub-Api-Version": "2025-04-01",
  })
  expect(ghHeaders["Content-Type"]).toBeUndefined()
  expect("content-type" in ghHeaders).toBe(false)

  expect(githubUserHeaders(proxyState)).toEqual({
    Accept: "application/json",
    Authorization: "Bearer test-github-token",
    "User-Agent": "opencode/latest/2.5.1/cli",
  })

  expect(copilotModelsHeaders(proxyState)).toEqual({
    Authorization: "Bearer test-copilot-token",
    "User-Agent": "opencode/latest/2.5.1/cli",
    "X-GitHub-Api-Version": "2026-08-01",
  })

  expect(githubCopilotChatAttachmentHeaders("test-github-token")).toEqual({
    Authorization: "Bearer test-github-token",
    "Content-Type": "application/octet-stream",
    Accept: "application/json",
    "User-Agent": "opencode/latest/2.5.1/cli",
  })
})

test("copilotHeaders aligns OpenCode v2 request headers and vision flag", () => {
  process.env.COPILOT_API_OAUTH_APP = "opencode"

  const headers = copilotHeaders(proxyState)
  expect(headers).toEqual({
    Authorization: "Bearer test-copilot-token",
    "Content-Type": "application/json",
    "User-Agent": "opencode/latest/2.5.1/cli",
    "Openai-Intent": "conversation-edits",
    "X-GitHub-Api-Version": "2026-08-01",
    "X-Interaction-Type": "conversation-agent",
    "x-opencode-project": "global",
    "x-opencode-client": "cli",
  })
  expect(headers.Accept).toBeUndefined()

  const visionHeaders = copilotHeaders(proxyState, undefined, true)
  expect(visionHeaders["Copilot-Vision-Request"]).toBe("true")
})

test.each([
  ["opencode/latest/2.0.18/cli", "opencode/latest/2.0.18/cli", "cli"],
  ["  opencode/latest/2.0.18/cli  ", "opencode/latest/2.0.18/cli", "cli"],
  [
    "opencode/latest/2.0.18/desktop",
    "opencode/latest/2.0.18/desktop",
    "desktop",
  ],
  ["opencode/beta/2.5.1/cli", "opencode/beta/2.5.1/cli", "cli"],
  ["opencode/local/local/cli", "opencode/local/local/cli", "cli"],
  ["opencode/latest", "opencode/latest", "cli"],
  ["opencode/1.18.32", "opencode/1.18.32, opencode/1.18.32", "cli"],
  [
    "opencode/1.18.32, opencode/1.18.32",
    "opencode/1.18.32, opencode/1.18.32",
    "cli",
  ],
])("copilotHeaders normalizes UA %s to %s", (userAgent, expected, client) => {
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
  expect(headers["x-opencode-session-id"]).toBe("child-session")
  expect(headers["x-opencode-parent-session-id"]).toBe("parent-session")
  expect(headers["x-session-affinity"]).toBe("parent-session")
  expect(headers["X-Session-Id"]).toBe("parent-session")
  expect(headers["x-opencode-session"]).toBe("parent-session")
  expect(headers["x-parent-session-id"]).toBe("parent-session")
  expect(headers["x-opencode-project"]).toBe("global")
  expect(headers["x-opencode-client"]).toBe(client)
})

test("copilotHeaders keeps current session in x-opencode-session-id and root session in affinity headers", () => {
  process.env.COPILOT_API_OAUTH_APP = "opencode"

  const v2ChildHeaders = requestContext.run(
    {
      traceId: "test-trace",
      startTime: Date.now(),
      userAgent: "opencode/latest/2.5.1/desktop",
      rootSessionId: "root-session",
      sessionAffinity: "leaf-session",
      parentSessionId: "parent-session",
    },
    () => copilotHeaders(proxyState),
  )

  expect(v2ChildHeaders["x-opencode-session-id"]).toBe("leaf-session")
  expect(v2ChildHeaders["x-session-affinity"]).toBe("root-session")
  expect(v2ChildHeaders["X-Session-Id"]).toBe("root-session")
  expect(v2ChildHeaders["x-opencode-session"]).toBe("root-session")
  expect(v2ChildHeaders["x-parent-session-id"]).toBe("parent-session")
  expect(v2ChildHeaders["x-opencode-parent-session-id"]).toBe("parent-session")
  expect(v2ChildHeaders["x-opencode-project"]).toBe("global")
  expect(v2ChildHeaders["x-opencode-client"]).toBe("desktop")

  const inferredParentHeaders = requestContext.run(
    {
      traceId: "test-trace",
      startTime: Date.now(),
      userAgent: "Claude Code/2.1",
      rootSessionId: "root-session",
      sessionAffinity: "root-session:child",
      parentSessionId: undefined,
    },
    () => copilotHeaders(proxyState),
  )

  expect(inferredParentHeaders["x-opencode-session-id"]).toBe(
    "root-session:child",
  )
  expect(inferredParentHeaders["x-session-affinity"]).toBe("root-session")
  expect(inferredParentHeaders["X-Session-Id"]).toBe("root-session")
  expect(inferredParentHeaders["x-opencode-session"]).toBe("root-session")
  expect(inferredParentHeaders["x-parent-session-id"]).toBe("root-session")
  expect(inferredParentHeaders["x-opencode-parent-session-id"]).toBe(
    "root-session",
  )
  expect(inferredParentHeaders["x-opencode-project"]).toBe("global")
  expect(inferredParentHeaders["x-opencode-client"]).toBe("cli")

  const rootOnlyHeaders = requestContext.run(
    {
      traceId: "test-trace",
      startTime: Date.now(),
      userAgent: "Claude Code/2.1",
      rootSessionId: "root-only",
      sessionAffinity: undefined,
      parentSessionId: undefined,
    },
    () => copilotHeaders(proxyState),
  )

  expect(rootOnlyHeaders["x-opencode-session-id"]).toBe("root-only")
  expect(rootOnlyHeaders["x-session-affinity"]).toBe("root-only")
  expect(rootOnlyHeaders["X-Session-Id"]).toBe("root-only")
  expect(rootOnlyHeaders["x-opencode-session"]).toBe("root-only")
  expect(rootOnlyHeaders["X-Interaction-Id"]).toBe("root-only")
  expect(rootOnlyHeaders["x-parent-session-id"]).toBeUndefined()
  expect(rootOnlyHeaders["x-opencode-parent-session-id"]).toBeUndefined()
})

test("prepareInteractionHeaders and prepareForCompact align OpenCode v2 headers without mixed-case duplicates", () => {
  process.env.COPILOT_API_OAUTH_APP = "opencode"

  const mainHeaders = copilotHeaders(proxyState)
  prepareInteractionHeaders("session-1", false, mainHeaders)
  expect(mainHeaders["X-Interaction-Id"]).toBe("session-1")
  expect(mainHeaders["X-Interaction-Type"]).toBe("conversation-agent")
  expect(mainHeaders["x-opencode-session-id"]).toBe("session-1")
  expect(mainHeaders["x-session-affinity"]).toBe("session-1")
  expect(mainHeaders["X-Session-Id"]).toBe("session-1")
  expect(mainHeaders["x-opencode-session"]).toBe("session-1")
  expect(mainHeaders["x-parent-session-id"]).toBeUndefined()
  expect(mainHeaders["x-opencode-parent-session-id"]).toBeUndefined()
  expect(mainHeaders["x-initiator"]).toBeUndefined()
  expect("x-interaction-id" in mainHeaders).toBe(false)
  expect("x-interaction-type" in mainHeaders).toBe(false)

  const childWithContextHeaders = requestContext.run(
    {
      traceId: "test-trace",
      startTime: Date.now(),
      userAgent: "opencode/latest/2.5.1/cli",
      rootSessionId: "root-1",
      sessionAffinity: "child-1",
      parentSessionId: "root-1",
    },
    () => copilotHeaders(proxyState),
  )
  prepareInteractionHeaders("hashed-uuid", true, childWithContextHeaders)
  expect(childWithContextHeaders["X-Interaction-Id"]).toBe("root-1")
  expect(childWithContextHeaders["X-Interaction-Type"]).toBe(
    "conversation-subagent",
  )
  expect(childWithContextHeaders["x-opencode-session-id"]).toBe("child-1")
  expect(childWithContextHeaders["x-session-affinity"]).toBe("root-1")
  expect(childWithContextHeaders["X-Session-Id"]).toBe("root-1")
  expect(childWithContextHeaders["x-opencode-session"]).toBe("root-1")
  expect(childWithContextHeaders["x-parent-session-id"]).toBe("root-1")
  expect(childWithContextHeaders["x-opencode-parent-session-id"]).toBe("root-1")

  const subagentHeaders = copilotHeaders(proxyState)
  prepareInteractionHeaders("parent-1", true, subagentHeaders)
  expect(subagentHeaders["x-initiator"]).toBe("agent")
  expect(subagentHeaders["X-Interaction-Type"]).toBe("conversation-subagent")
  expect(subagentHeaders["X-Interaction-Id"]).toBe("parent-1")
  expect(subagentHeaders["x-opencode-session-id"]).toBe("parent-1")
  expect(subagentHeaders["x-parent-session-id"]).toBeUndefined()
  expect(subagentHeaders["x-opencode-parent-session-id"]).toBeUndefined()
  expect("x-interaction-id" in subagentHeaders).toBe(false)
  expect("x-interaction-type" in subagentHeaders).toBe(false)

  const compactHeaders = copilotHeaders(proxyState)
  prepareInteractionHeaders("session-1", false, compactHeaders)
  prepareForCompact(compactHeaders, COMPACT_REQUEST)
  expect(compactHeaders["x-initiator"]).toBe("agent")
  expect(compactHeaders["X-Interaction-Type"]).toBe("conversation-compaction")
  expect(compactHeaders["X-Interaction-Id"]).toBe("session-1")
  expect(compactHeaders["Openai-Intent"]).toBe("conversation-edits")
  expect("x-interaction-type" in compactHeaders).toBe(false)
  expect("x-interaction-id" in compactHeaders).toBe(false)
  expect("openai-intent" in compactHeaders).toBe(false)

  const autoContinueHeaders = copilotHeaders(proxyState)
  prepareForCompact(autoContinueHeaders, COMPACT_AUTO_CONTINUE)
  expect(autoContinueHeaders["x-initiator"]).toBe("agent")
  expect(autoContinueHeaders["X-Interaction-Type"]).toBe("conversation-agent")
  expect(autoContinueHeaders["Openai-Intent"]).toBe("conversation-edits")

  const wsHeaders = copilotWebSocketHeaders(compactHeaders)
  expect(wsHeaders["x-initiator"]).toBeUndefined()
  expect(wsHeaders["Content-Type"]).toBeUndefined()
  expect(wsHeaders["X-Interaction-Type"]).toBe("conversation-compaction")
  expect(wsHeaders["X-Interaction-Id"]).toBe("session-1")
})

test("prepareForCompact marks compact traffic as agent initiated", () => {
  const compactHeaders: Record<string, string> = { "x-initiator": "user" }
  const autoContinueHeaders: Record<string, string> = { "x-initiator": "user" }
  const normalHeaders: Record<string, string> = { "x-initiator": "user" }

  prepareForCompact(compactHeaders, COMPACT_REQUEST)
  prepareForCompact(autoContinueHeaders, COMPACT_AUTO_CONTINUE)
  prepareForCompact(normalHeaders, 0)

  expect(compactHeaders["x-initiator"]).toBe("agent")
  expect(compactHeaders["x-interaction-type"]).toBe("conversation-compaction")
  expect(compactHeaders["openai-intent"]).toBe("conversation-agent")
  expect(autoContinueHeaders["x-initiator"]).toBe("agent")
  expect(normalHeaders["x-initiator"]).toBe("user")
})
