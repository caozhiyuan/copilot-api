import { afterEach, describe, expect, spyOn, test } from "bun:test"

import * as config from "@copilot-api/runtime/config"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import {
  getCredentialSlotId,
  UpstreamCooldownTracker,
} from "@copilot-api/runtime/providers/upstream-cooldown"
import { clearGatewayLogs, getGatewayLogs } from "~/lib/logs/server-log-buffer"
import {
  closeUsageStore,
  getUsageStoreHealthStatus,
  getUsageWorker,
} from "~/lib/token-usage/runtime"
import {
  createAdminDiagnosticsRoutes,
  createHealthRoute,
} from "~/routes/admin/diagnostics/route"
import { createServer } from "~/server"
import {
  closeAllPooledWebSockets,
  DEFAULT_MAX_POOLED_IDLE_WEBSOCKETS,
  getResponsesWebSocketPoolDiagnostics,
} from "~/services/responses-websocket"

afterEach(async () => {
  clearGatewayLogs()
  closeAllPooledWebSockets()
  await closeUsageStore()
})

describe("UpstreamCooldownTracker diagnostics", () => {
  test("snapshots active cooldowns sorted by shortest remaining time and prunes expired state", () => {
    let nowMs = 1_000_000
    const tracker = new UpstreamCooldownTracker({ now: () => nowMs })

    tracker.recordFailure("provider:dashscope", "key:aaaa1111bbbb", {
      kind: "rate_limit",
      status: 429,
      retryAfterMs: 45_000,
    })
    tracker.recordFailure("provider:dashscope", "key:aaaa1111bbbb", {
      kind: "rate_limit",
      status: 429,
      retryAfterMs: 45_000,
    })
    tracker.recordFailure("provider:openai", "key:cccc2222dddd", {
      kind: "transient",
      status: 503,
    })
    tracker.recordFailure("provider:anthropic", "key:eeee3333ffff", {
      kind: "auth",
      status: 401,
    })
    tracker.recordSuccess("provider:openai", "key:healthy", "session-1")

    expect(tracker.getActiveSessionPinCount()).toBe(1)
    const active = tracker.getActiveCooldowns()
    expect(active).toHaveLength(3)
    expect(active[0]).toMatchObject({
      scope: "provider:openai",
      candidateId: "key:cccc2222dddd",
      reason: "transient",
      status: 503,
      strikes: 1,
      remainingMs: 30_000,
    })
    expect(active[1]).toMatchObject({
      scope: "provider:dashscope",
      candidateId: "key:aaaa1111bbbb",
      reason: "rate_limit",
      status: 429,
      strikes: 2,
      remainingMs: 45_000,
    })
    expect(active[2]).toMatchObject({
      scope: "provider:anthropic",
      candidateId: "key:eeee3333ffff",
      reason: "auth",
      status: 401,
      strikes: 1,
      remainingMs: 600_000,
    })

    // Advance past transient & rate_limit cooldowns and session pin TTL (5m).
    nowMs += 310_000
    expect(tracker.getActiveSessionPinCount()).toBe(0)
    expect(tracker.getActiveCooldowns()).toHaveLength(1)
    expect(tracker.getActiveCooldowns()[0]?.scope).toBe("provider:anthropic")

    // Advance past retention window so expired entries are lazily pruned.
    nowMs += 40 * 60_000
    expect(tracker.getActiveCooldowns()).toEqual([])
  })
})

describe("health and admin diagnostics routes", () => {
  test("createHealthRoute returns 200 when healthy or disabled and 503 when degraded or closing", async () => {
    let nowMs = Date.parse("2026-12-07T10:05:00.000Z")
    const startedAtMs = Date.parse("2026-12-07T10:00:00.000Z")
    let usageStore: {
      enabled: boolean
      status: "ok" | "degraded" | "disabled" | "closing"
    } = { enabled: true, status: "ok" }

    const app = createHealthRoute({
      startedAtMs,
      now: () => nowMs,
      getUsageStoreHealth: () => usageStore,
    })

    const okRes = await app.request("/")
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("cache-control")).toBe("no-store")
    expect(await okRes.json()).toEqual({
      status: "ok",
      uptimeSeconds: 300,
      startedAt: "2026-12-07T10:00:00.000Z",
      usageStore: { enabled: true, status: "ok" },
    })

    const headRes = await app.request("/", { method: "HEAD" })
    expect(headRes.status).toBe(200)

    usageStore = { enabled: false, status: "disabled" }
    const disabledRes = await app.request("/")
    expect(disabledRes.status).toBe(200)
    expect(await disabledRes.json()).toMatchObject({
      status: "ok",
      usageStore: { enabled: false, status: "disabled" },
    })

    usageStore = { enabled: true, status: "degraded" }
    nowMs += 15_000
    const degradedRes = await app.request("/")
    expect(degradedRes.status).toBe(503)
    expect(await degradedRes.json()).toMatchObject({
      status: "degraded",
      uptimeSeconds: 315,
      usageStore: { enabled: true, status: "degraded" },
    })

    usageStore = { enabled: true, status: "closing" }
    const closingRes = await app.request("/")
    expect(closingRes.status).toBe(503)
    expect(await closingRes.json()).toMatchObject({
      status: "degraded",
      usageStore: { enabled: true, status: "closing" },
    })
  })

  test("createAdminDiagnosticsRoutes summarizes provider health, sanitizes route scopes, and never leaks secrets", async () => {
    const rawSecretA = "sk-super-secret-alpha-123456"
    const rawSecretB = "sk-super-secret-beta-654321"
    const rawSecretC = "sk-single-cooling-key-999999"
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z")
    const startedAtMs = nowMs - 125_000
    const tracker = new UpstreamCooldownTracker({ now: () => nowMs })

    // 1 of 2 keys cooling on dashscope -> degraded
    tracker.recordFailure(
      "provider:dashscope",
      getCredentialSlotId(rawSecretA),
      {
        kind: "rate_limit",
        status: 429,
        retryAfterMs: 42_000,
      },
    )
    // 1 of 1 key cooling on deepseek -> cooling
    tracker.recordFailure(
      "provider:deepseek",
      getCredentialSlotId(rawSecretC),
      {
        kind: "auth",
        status: 401,
      },
    )
    // Route cooldown containing internal account metadata suffix -> stripped cleanly
    tracker.recordFailure(
      'route:gpt-5\0key:secret-slot\0["acc-internal-id"]',
      "codex/gpt-5",
      {
        kind: "transient",
        status: 503,
      },
    )
    tracker.recordSuccess(
      "provider:dashscope",
      getCredentialSlotId(rawSecretB),
      "sess-1",
    )

    const app = createAdminDiagnosticsRoutes({
      startedAtMs,
      now: () => nowMs,
      getUsageStoreHealth: () => ({ enabled: true, status: "ok" }),
      getWebSocketPoolDiagnostics: () => ({
        idleConnections: 3,
        activeRequests: 1,
        maxIdleConnections: DEFAULT_MAX_POOLED_IDLE_WEBSOCKETS,
        totalPooledRequests: 14,
      }),
      getActiveCooldowns: () => tracker.getActiveCooldowns(),
      getActiveSessionPinCount: () => tracker.getActiveSessionPinCount(),
      getConfig: () => ({
        providers: {
          dashscope: {
            type: "openai-compatible",
            apiKeys: [rawSecretA, rawSecretB],
          },
          deepseek: {
            type: "anthropic",
            apiKey: rawSecretC,
          },
          disabledProv: {
            type: "openai-compatible",
            enabled: false,
            apiKey: "sk-disabled-secret",
          },
        },
      }),
      getProviderManagementConfig: () => ({
        configPath: "/tmp/config.json",
        providers: [
          {
            name: GITHUB_COPILOT_PROVIDER,
            type: "github-copilot",
            enabled: true,
          },
          { name: "codex", type: "openai-responses", enabled: true },
          { name: "xai", type: "openai-responses", enabled: true },
          { name: "dashscope", type: "openai-compatible", enabled: true },
          { name: "deepseek", type: "anthropic", enabled: true },
          { name: "disabledProv", type: "openai-compatible", enabled: false },
        ],
      }),
      getCopilotAccounts: () => Promise.reject(new Error("store unreadable")),
      getCodexAccounts: () =>
        Promise.resolve([
          { accountId: "codex-1", alias: "Work", active: true },
          { accountId: "codex-2", alias: "Personal", active: false },
        ]),
      getXaiAccounts: () =>
        Promise.resolve([{ accountId: "xai-1", alias: "Main", active: true }]),
      readGitHubTokenFromEnv: () => "gho_env_token_secret",
    })

    const res = await app.request("/")
    expect(res.status).toBe(200)
    const rawBody = await res.text()
    expect(rawBody).not.toContain(rawSecretA)
    expect(rawBody).not.toContain(rawSecretB)
    expect(rawBody).not.toContain(rawSecretC)
    expect(rawBody).not.toContain("gho_env_token_secret")
    expect(rawBody).not.toContain("acc-internal-id")
    expect(rawBody).not.toContain("secret-slot")

    const body = JSON.parse(rawBody) as {
      status: string
      uptimeSeconds: number
      websocketPool: {
        idleConnections: number
        activeRequests: number
        totalPooledRequests: number
      }
      cooldowns: {
        activeCount: number
        sessionPinCount: number
        entries: Array<{
          scope: string
          provider?: string
          candidateId: string
        }>
      }
      providers: Array<{
        name: string
        status: string
        credentialCount: number
        coolingCredentials: number
        nextRecoveryMs: number | null
      }>
    }

    expect(body.status).toBe("ok")
    expect(body.uptimeSeconds).toBe(125)
    expect(body.websocketPool).toMatchObject({
      idleConnections: 3,
      activeRequests: 1,
      totalPooledRequests: 14,
    })
    expect(body.cooldowns.activeCount).toBe(3)
    expect(body.cooldowns.sessionPinCount).toBe(1)
    expect(
      body.cooldowns.entries.find((e) => e.candidateId === "codex/gpt-5"),
    ).toMatchObject({
      scope: "route:gpt-5",
      provider: "codex",
    })

    const byName = new Map(body.providers.map((p) => [p.name, p]))
    expect(byName.get(GITHUB_COPILOT_PROVIDER)).toMatchObject({
      status: "healthy",
      credentialCount: 1,
      coolingCredentials: 0,
      nextRecoveryMs: null,
    })
    expect(byName.get("codex")).toMatchObject({
      status: "degraded",
      credentialCount: 2,
      coolingCredentials: 0,
      nextRecoveryMs: 30_000,
    })
    expect(byName.get("xai")).toMatchObject({
      status: "healthy",
      credentialCount: 1,
    })
    expect(byName.get("dashscope")).toMatchObject({
      status: "degraded",
      credentialCount: 2,
      coolingCredentials: 1,
      nextRecoveryMs: 42_000,
    })
    expect(byName.get("deepseek")).toMatchObject({
      status: "cooling",
      credentialCount: 1,
      coolingCredentials: 1,
      nextRecoveryMs: 600_000,
    })
    expect(byName.get("disabledProv")).toMatchObject({
      status: "disabled",
      credentialCount: 1,
      coolingCredentials: 0,
    })
  })

  test("server exposes /health without auth, suppresses health log noise, and guards /admin/diagnostics with admin key", async () => {
    const configSpy = spyOn(config, "getConfig").mockReturnValue({
      auth: {
        adminApiKey: "admin-diag-secret",
        apiKeys: ["client-key"],
      },
    })

    try {
      const server = createServer({
        networkExposed: true,
        getApiKeys: () => ["client-key"],
        port: 4141,
      })

      clearGatewayLogs()
      const healthRes = await server.request("/health")
      expect(healthRes.status).toBe(200)
      expect(await healthRes.json()).toMatchObject({ status: "ok" })
      expect(
        getGatewayLogs().some((entry) => entry.text.includes("/health")),
      ).toBe(false)

      const unauthDiag = await server.request("/admin/diagnostics")
      expect(unauthDiag.status).toBe(401)

      const clientKeyDiag = await server.request("/admin/diagnostics", {
        headers: { "x-api-key": "client-key" },
      })
      expect(clientKeyDiag.status).toBe(401)

      const adminDiag = await server.request("/admin/diagnostics", {
        headers: { "x-api-key": "admin-diag-secret" },
      })
      expect(adminDiag.status).toBe(200)
      expect(adminDiag.headers.get("cache-control")).toBe("no-store")
      expect(await adminDiag.json()).toMatchObject({
        status: "ok",
        websocketPool: {
          idleConnections: 0,
          activeRequests: 0,
          maxIdleConnections: DEFAULT_MAX_POOLED_IDLE_WEBSOCKETS,
        },
      })
    } finally {
      configSpy.mockRestore()
    }
  })

  test("getUsageStoreHealthStatus reflects healthy and failed inline worker states", async () => {
    const previousInline = process.env.COPILOT_API_SQLITE_INLINE
    const previousDbPath = process.env.COPILOT_API_SQLITE_DB_PATH
    try {
      process.env.COPILOT_API_SQLITE_INLINE = "1"
      process.env.COPILOT_API_SQLITE_DB_PATH = ":memory:"
      await closeUsageStore()

      const worker = getUsageWorker()
      expect(getUsageStoreHealthStatus()).toEqual({
        enabled: true,
        status: "ok",
      })

      await worker.terminate()
      expect(getUsageStoreHealthStatus()).toEqual({
        enabled: true,
        status: "degraded",
      })
    } finally {
      await closeUsageStore()
      if (previousInline === undefined)
        Reflect.deleteProperty(process.env, "COPILOT_API_SQLITE_INLINE")
      else process.env.COPILOT_API_SQLITE_INLINE = previousInline
      if (previousDbPath === undefined)
        Reflect.deleteProperty(process.env, "COPILOT_API_SQLITE_DB_PATH")
      else process.env.COPILOT_API_SQLITE_DB_PATH = previousDbPath
    }
  })

  test("getResponsesWebSocketPoolDiagnostics returns zeroed metrics when pool is empty", () => {
    expect(getResponsesWebSocketPoolDiagnostics()).toEqual({
      idleConnections: 0,
      activeRequests: 0,
      maxIdleConnections: DEFAULT_MAX_POOLED_IDLE_WEBSOCKETS,
      totalPooledRequests: 0,
    })
  })
})
