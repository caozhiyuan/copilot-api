import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import consola from "consola"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  invalidateCodexRuntime,
  listCodexFailoverAccountIds,
  refreshCodexCredentialsOnce,
  resolveCodexAuthForAccount,
} from "~/lib/auth/token"
import {
  getModelMappings,
  getProviderConfig,
  invalidateConfigCache,
  resolveMappedModel,
  resolveMappedModelTargets,
  resolveProviderApiKeys,
  resolveSecretValue,
  setModelMappings,
  type ResolvedProviderConfig,
} from "~/lib/config"
import { validateConfigContent } from "~/lib/config/config-editor"
import { HTTPError, UpstreamHeadersTimeoutError } from "~/lib/http/http-error"
import { requestContext } from "~/lib/http/request-context-store"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import {
  getCredentialSlotId,
  upstreamCooldownTracker,
  UpstreamCooldownTracker,
} from "~/lib/providers/upstream-cooldown"
import { state } from "~/lib/state"
import { PATHS } from "~/lib/storage/paths"
import { createServer } from "~/server"
import {
  codexResponsesDependencies,
  forwardCodexResponses,
} from "~/services/codex/create-responses"
import { forwardGoogleGenerateContent } from "~/services/providers/google"
import {
  forwardProviderChatCompletions,
  forwardProviderMessages,
  forwardProviderModels,
  forwardProviderResponses,
} from "~/services/providers/provider-proxy"
import {
  executeWithModelTargetFailover,
  executeWithProviderKeyFailover,
  selectPreferredProviderConfig,
  UPSTREAM_MODEL_HEADER,
  UPSTREAM_PROVIDER_HEADER,
} from "~/services/upstream-failover"

const originalConfigPath = PATHS.CONFIG_PATH
const originalCodexCredentialPath = PATHS.CODEX_CREDENTIAL_PATH
const originalFetch = globalThis.fetch
let tempDir: string | undefined

function ensureTempDir(): string {
  if (!tempDir) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-failover-"))
  }
  return tempDir
}

function writeTempConfig(config: Record<string, unknown>): void {
  PATHS.CONFIG_PATH = path.join(ensureTempDir(), "config.json")
  fs.writeFileSync(PATHS.CONFIG_PATH, JSON.stringify(config, null, 2))
  invalidateConfigCache()
}

function writeTempCodexAccounts(
  accounts: Array<{
    accountId: string
    accessToken: string
    refreshToken: string
    expiresAt: number
  }>,
): void {
  PATHS.CODEX_CREDENTIAL_PATH = path.join(
    ensureTempDir(),
    "codex_credentials.json",
  )
  fs.writeFileSync(
    PATHS.CODEX_CREDENTIAL_PATH,
    JSON.stringify({ version: 1, accounts }, null, 2),
  )
}

beforeEach(() => {
  upstreamCooldownTracker.clear()
})

afterEach(() => {
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  upstreamCooldownTracker.clear()
  PATHS.CONFIG_PATH = originalConfigPath
  PATHS.CODEX_CREDENTIAL_PATH = originalCodexCredentialPath
  invalidateCodexRuntime()
  invalidateConfigCache()
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true })
    tempDir = undefined
  }
})

describe("provider apiKeys and env: secret resolution", () => {
  test("resolves literal values and env: references safely", () => {
    const env: NodeJS.ProcessEnv = {
      TEST_API_KEY: "  sk-from-env  ",
      EMPTY_KEY: "   ",
    }

    expect(resolveSecretValue(" sk-literal ", env)).toBe("sk-literal")
    expect(resolveSecretValue("env:TEST_API_KEY", env)).toBe("sk-from-env")
    expect(resolveSecretValue("env:EMPTY_KEY", env)).toBe("")
    expect(resolveSecretValue("env:MISSING_KEY", env)).toBe("")
    expect(resolveSecretValue("env:bad-name!", env)).toBe("")
    expect(resolveSecretValue("   ", env)).toBe("")
  })

  test("merges apiKey and apiKeys with deduplication and loads provider via apiKeys only", () => {
    const env: NodeJS.ProcessEnv = { BACKUP_KEY: "sk-backup" }
    expect(
      resolveProviderApiKeys(
        {
          apiKey: "sk-primary",
          apiKeys: ["sk-primary", "env:BACKUP_KEY", "sk-third", "env:UNSET"],
        },
        env,
      ),
    ).toEqual(["sk-primary", "sk-backup", "sk-third"])

    process.env.TEST_PROVIDER_POOL_KEY = "sk-env-pool"
    try {
      writeTempConfig({
        providers: {
          deepseek: {
            type: "anthropic",
            baseUrl: "https://api.deepseek.com/anthropic",
            apiKeys: ["sk-first", "env:TEST_PROVIDER_POOL_KEY"],
          },
        },
      })

      const resolved = getProviderConfig("deepseek")
      expect(resolved?.apiKey).toBe("sk-first")
      expect(resolved?.apiKeys).toEqual(["sk-first", "sk-env-pool"])
    } finally {
      delete process.env.TEST_PROVIDER_POOL_KEY
    }
  })

  test("validates apiKeys and array modelMappings in config-editor schema", () => {
    const valid = validateConfigContent(
      JSON.stringify({
        providers: {
          deepseek: {
            type: "anthropic",
            baseUrl: "https://api.deepseek.com/anthropic",
            apiKeys: ["sk-1", "env:DEEPSEEK_BACKUP"],
          },
        },
        modelMappings: {
          "claude-sonnet": [
            "copilot/claude-sonnet",
            "deepseek/deepseek-reasoner",
          ],
          single: "deepseek/deepseek-chat",
        },
      }),
    )
    expect(valid.modelMappings).toEqual({
      "claude-sonnet": ["copilot/claude-sonnet", "deepseek/deepseek-reasoner"],
      single: "deepseek/deepseek-chat",
    })

    expect(() =>
      validateConfigContent(
        JSON.stringify({
          modelMappings: { broken: [] },
        }),
      ),
    ).toThrow()
  })
})

describe("modelMappings fallback target helpers", () => {
  test("reads, validates, collapses single targets, and persists array fallback targets", () => {
    writeTempConfig({
      modelMappings: {
        "claude-main": [
          "copilot/claude-4",
          "openrouter/claude-4",
          "copilot/claude-4",
        ],
        "single-array": ["deepseek/deepseek-chat"],
        "plain-string": "deepseek/deepseek-reasoner",
      },
    })

    expect(resolveMappedModelTargets("claude-main")).toEqual([
      "copilot/claude-4",
      "openrouter/claude-4",
    ])
    expect(resolveMappedModel("claude-main")).toBe("copilot/claude-4")
    expect(resolveMappedModelTargets("single-array")).toEqual([
      "deepseek/deepseek-chat",
    ])
    expect(getModelMappings()["single-array"]).toBe("deepseek/deepseek-chat")
    expect(resolveMappedModelTargets("unmapped")).toEqual(["unmapped"])

    const saved = setModelMappings({
      primary: ["providerA/m1", "providerB/m2"],
      collapsed: ["only-one"],
    })
    expect(saved.primary).toEqual(["providerA/m1", "providerB/m2"])
    expect(saved.collapsed).toBe("only-one")

    expect(() => setModelMappings({ bad: [] })).toThrow()
    expect(() => setModelMappings({ bad: ["valid", "  "] })).toThrow()
  })
})

describe("executeWithProviderKeyFailover and selectPreferredProviderConfig", () => {
  const multiKeyProvider: ResolvedProviderConfig = {
    name: "deepseek",
    type: "anthropic",
    baseUrl: "https://api.deepseek.com/anthropic",
    apiKey: "sk-1",
    apiKeys: ["sk-1", "sk-2", "sk-3"],
    authType: "x-api-key",
  }

  test("fails over on 429, cools down failed key, and sticks session to succeeding key", async () => {
    const tracker = new UpstreamCooldownTracker()
    const seenKeys: Array<string> = []

    const first = await executeWithProviderKeyFailover(
      multiKeyProvider,
      (cfg) => {
        seenKeys.push(cfg.apiKey)
        if (cfg.apiKey === "sk-1") {
          return Promise.resolve(
            new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "60" },
            }),
          )
        }
        return Promise.resolve(Response.json({ ok: true, used: cfg.apiKey }))
      },
      { sessionId: "session-a", tracker },
    )

    expect(first.status).toBe(200)
    expect(seenKeys).toEqual(["sk-1", "sk-2"])
    expect(
      tracker.getCooldownRemainingMs(
        "provider:deepseek",
        getCredentialSlotId("sk-1"),
      ),
    ).toBeGreaterThan(0)

    // Next call starts directly on healthy sk-2 (session-pinned + sk-1 cooling)
    const second = await executeWithProviderKeyFailover(
      multiKeyProvider,
      (cfg) => {
        seenKeys.push(cfg.apiKey)
        return Promise.resolve(Response.json({ ok: true, used: cfg.apiKey }))
      },
      { sessionId: "session-a", tracker },
    )
    expect(second.status).toBe(200)
    expect(seenKeys).toEqual(["sk-1", "sk-2", "sk-2"])

    const preferred = selectPreferredProviderConfig(multiKeyProvider, {
      sessionId: "session-a",
      tracker,
    })
    expect(preferred.apiKey).toBe("sk-2")
  })

  test("does not retry non-retryable 400 errors and returns last failure intact when exhausted", async () => {
    const tracker = new UpstreamCooldownTracker()
    const seenKeys: Array<string> = []

    const badReq = await executeWithProviderKeyFailover(
      multiKeyProvider,
      (cfg) => {
        seenKeys.push(cfg.apiKey)
        return Promise.resolve(new Response("invalid request", { status: 400 }))
      },
      { tracker },
    )
    expect(badReq.status).toBe(400)
    expect(await badReq.text()).toBe("invalid request")
    expect(seenKeys).toEqual(["sk-1"])

    seenKeys.length = 0
    const allRateLimited = await executeWithProviderKeyFailover(
      multiKeyProvider,
      (cfg) => {
        seenKeys.push(cfg.apiKey)
        return Promise.resolve(
          new Response(`still limited on ${cfg.apiKey}`, { status: 429 }),
        )
      },
      { tracker, maxAttempts: 2 },
    )
    expect(allRateLimited.status).toBe(429)
    expect(await allRateLimited.text()).toBe("still limited on sk-2")
    expect(seenKeys).toEqual(["sk-1", "sk-2"])
  })

  test("fails over on thrown transient errors and respects client abort", async () => {
    const tracker = new UpstreamCooldownTracker()
    const seenKeys: Array<string> = []

    const res = await executeWithProviderKeyFailover(
      multiKeyProvider,
      (cfg) => {
        seenKeys.push(cfg.apiKey)
        if (cfg.apiKey === "sk-1") {
          return Promise.reject(new UpstreamHeadersTimeoutError(10_000))
        }
        return Promise.resolve(Response.json({ ok: true }))
      },
      { tracker },
    )
    expect(res.status).toBe(200)
    expect(seenKeys).toEqual(["sk-1", "sk-2"])

    const abortController = new AbortController()
    abortController.abort()
    seenKeys.length = 0
    await Promise.resolve(
      expect(
        executeWithProviderKeyFailover(
          multiKeyProvider,
          (cfg) => {
            seenKeys.push(cfg.apiKey)
            return Promise.reject(new UpstreamHeadersTimeoutError(10_000))
          },
          { tracker, clientSignal: abortController.signal },
        ),
      ).rejects.toBeInstanceOf(UpstreamHeadersTimeoutError),
    )
    expect(seenKeys).toHaveLength(1)
  })
})

describe("provider forwarding multi-key failover integration", () => {
  test("provider-proxy and google services fail over across multiple API keys", async () => {
    const seenAuthHeaders: Array<string> = []
    const fetchMock = mock((_input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const auth =
        headers.get("x-api-key")
        ?? headers.get("x-goog-api-key")
        ?? headers.get("authorization")
        ?? ""
      seenAuthHeaders.push(auth)
      if (auth.includes("sk-1")) {
        return Promise.resolve(new Response("rate limited", { status: 429 }))
      }
      return Promise.resolve(Response.json({ ok: true }))
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const anthropicProvider: ResolvedProviderConfig = {
      name: "anthro-pool",
      type: "anthropic",
      baseUrl: "https://api.example.com",
      apiKey: "sk-1",
      apiKeys: ["sk-1", "sk-2"],
      authType: "x-api-key",
    }

    const msgRes = await forwardProviderMessages(
      anthropicProvider,
      {
        model: "claude-test",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      },
      new Headers(),
    )
    expect(msgRes.status).toBe(200)
    expect(seenAuthHeaders).toEqual(["sk-1", "sk-2"])

    upstreamCooldownTracker.clear()
    seenAuthHeaders.length = 0

    const openaiProvider: ResolvedProviderConfig = {
      name: "openai-pool",
      type: "openai-compatible",
      baseUrl: "https://api.openai.example/v1",
      apiKey: "sk-1",
      apiKeys: ["sk-1", "sk-2"],
      authType: "authorization",
    }
    const chatRes = await forwardProviderChatCompletions(
      openaiProvider,
      { model: "gpt-test", messages: [{ role: "user", content: "hi" }] },
      new Headers(),
    )
    expect(chatRes.status).toBe(200)
    expect(seenAuthHeaders).toEqual(["Bearer sk-1", "Bearer sk-2"])

    upstreamCooldownTracker.clear()
    seenAuthHeaders.length = 0

    const respRes = await forwardProviderResponses(
      { ...openaiProvider, type: "openai-responses" },
      { model: "gpt-test", input: "hi" },
      new Headers(),
    )
    expect(respRes.status).toBe(200)
    expect(seenAuthHeaders).toEqual(["Bearer sk-1", "Bearer sk-2"])

    upstreamCooldownTracker.clear()
    seenAuthHeaders.length = 0

    const modelsRes = await forwardProviderModels(openaiProvider, new Headers())
    expect(modelsRes.status).toBe(200)
    expect(seenAuthHeaders).toEqual(["Bearer sk-1", "Bearer sk-2"])

    upstreamCooldownTracker.clear()
    seenAuthHeaders.length = 0

    const googleProvider: ResolvedProviderConfig = {
      name: "google-pool",
      type: "google",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "sk-1",
      apiKeys: ["sk-1", "sk-2"],
      authType: "x-goog-api-key",
    }
    const googleRes = await forwardGoogleGenerateContent(
      googleProvider,
      "gemini-test",
      { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      new Headers(),
      { stream: false, clientSignal: new AbortController().signal },
    )
    expect(googleRes.status).toBe(200)
    expect(seenAuthHeaders).toEqual(["sk-1", "sk-2"])
  })
})

describe("Codex multi-account failover", () => {
  const originalListAccounts =
    codexResponsesDependencies.listCodexFailoverAccountIds
  const originalResolveAuth =
    codexResponsesDependencies.resolveCodexAuthForAccount
  const originalTracker = codexResponsesDependencies.cooldownTracker
  const originalAccessToken = state.codexAccessToken
  const originalAccountId = state.codexAccountId

  afterEach(() => {
    codexResponsesDependencies.listCodexFailoverAccountIds =
      originalListAccounts
    codexResponsesDependencies.resolveCodexAuthForAccount = originalResolveAuth
    codexResponsesDependencies.cooldownTracker = originalTracker
    state.codexAccessToken = originalAccessToken
    state.codexAccountId = originalAccountId
  })

  test("fails over from rate-limited Codex account to backup account over HTTP", async () => {
    const tracker = new UpstreamCooldownTracker({ now: () => 1_000_000 })
    const seenAccounts: Array<string> = []
    state.codexAccessToken = "token-1"
    state.codexAccountId = "acc-1"

    codexResponsesDependencies.cooldownTracker = tracker
    codexResponsesDependencies.listCodexFailoverAccountIds = () =>
      Promise.resolve(["acc-1", "acc-2"])
    codexResponsesDependencies.resolveCodexAuthForAccount = (accountId) =>
      Promise.resolve({
        accountId,
        accessToken: accountId === "acc-1" ? "token-1" : "token-2",
      })

    const fetchMock = mock((_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const accountId = headers.get("chatgpt-account-id") ?? ""
      seenAccounts.push(accountId)
      if (accountId === "acc-1") {
        return Promise.resolve(
          new Response("usage limit", {
            status: 429,
            headers: { "retry-after": "120" },
          }),
        )
      }
      return Promise.resolve(
        Response.json({
          id: "resp_ok",
          object: "response",
          model: "gpt-5.4",
          output: [],
          status: "completed",
        }),
      )
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const result = await requestContext.run(
      {
        traceId: "codex-failover",
        startTime: Date.now(),
        userAgent: "codex/1.0.0",
        sessionAffinity: "codex-session-1",
        rootSessionId: "codex-session-1",
        parentSessionId: undefined,
      },
      () =>
        forwardCodexResponses(
          { model: "gpt-5.4", input: "hello", stream: false },
          new Headers(),
          undefined,
          { transport: "http" },
        ),
    )

    expect((result as { id: string }).id).toBe("resp_ok")
    expect(seenAccounts).toEqual(["acc-1", "acc-2"])
    expect(tracker.getCooldownRemainingMs("codex:accounts", "acc-1")).toBe(
      120_000,
    )
  })

  test("fails over to backup Codex account over HTTP when primary account auth fails", async () => {
    const tracker = new UpstreamCooldownTracker({ now: () => 2_000_000 })
    state.codexAccessToken = "token-1"
    state.codexAccountId = "acc-broken"
    codexResponsesDependencies.cooldownTracker = tracker
    codexResponsesDependencies.listCodexFailoverAccountIds = () =>
      Promise.resolve(["acc-broken", "acc-healthy"])
    codexResponsesDependencies.resolveCodexAuthForAccount = (accountId) => {
      if (accountId === "acc-broken") {
        return Promise.reject(
          new Error("Codex token refresh failed (401): invalid_grant"),
        )
      }
      return Promise.resolve({ accountId, accessToken: "token-healthy" })
    }

    const fetchMock = mock((_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      expect(headers.get("chatgpt-account-id")).toBe("acc-healthy")
      return Promise.resolve(
        Response.json({
          id: "resp_after_auth_failover",
          object: "response",
          model: "gpt-5.4",
          output: [],
          status: "completed",
        }),
      )
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const result = await forwardCodexResponses(
      { model: "gpt-5.4", input: "hello", stream: false },
      new Headers(),
      undefined,
      { transport: "http" },
    )
    expect((result as { id: string }).id).toBe("resp_after_auth_failover")
    expect(
      tracker.getCooldownRemainingMs("codex:accounts", "acc-broken"),
    ).toBeGreaterThan(0)
  })

  test("defaults Codex failover to the selected account and requires explicit accountIds opt-in", async () => {
    const now = Date.now()
    writeTempConfig({
      providers: {
        codex: {
          accountId: "acc-work",
          authType: "oauth2",
          baseUrl: "https://chatgpt.example/backend-api",
          enabled: true,
          type: "openai-responses",
        },
      },
    })
    writeTempCodexAccounts([
      {
        accountId: "acc-work",
        accessToken: "work-token",
        refreshToken: "work-refresh",
        expiresAt: now + 3_600_000,
      },
      {
        accountId: "acc-personal",
        accessToken: "personal-token",
        refreshToken: "personal-refresh",
        expiresAt: now + 3_600_000,
      },
    ])
    state.codexAccountId = "acc-work"
    state.codexAccessToken = "work-token"
    state.codexRefreshToken = "work-refresh"
    state.codexExpiresAt = now + 3_600_000

    // Without explicit accountIds, personal account is NEVER included in failover
    expect(await listCodexFailoverAccountIds()).toEqual(["acc-work"])

    const seenAccounts: Array<string> = []
    const fetchMock = mock((_url: unknown, init?: RequestInit) => {
      const accountId = new Headers(init?.headers).get("chatgpt-account-id")
      seenAccounts.push(accountId ?? "")
      return Promise.resolve(new Response("rate limited", { status: 429 }))
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    await Promise.resolve(
      expect(
        forwardCodexResponses(
          { model: "gpt-5.4", input: "work prompt", stream: false },
          new Headers(),
          undefined,
          { transport: "http" },
        ),
      ).rejects.toBeInstanceOf(HTTPError),
    )
    expect(seenAccounts).toEqual(["acc-work"])

    // With explicit accountIds, only opted-in backups are included
    writeTempConfig({
      providers: {
        codex: {
          accountId: "acc-work",
          accountIds: ["acc-secondary"],
          authType: "oauth2",
          baseUrl: "https://chatgpt.example/backend-api",
          enabled: true,
          type: "openai-responses",
        },
      },
    })
    writeTempCodexAccounts([
      {
        accountId: "acc-work",
        accessToken: "work-token",
        refreshToken: "work-refresh",
        expiresAt: now + 3_600_000,
      },
      {
        accountId: "acc-secondary",
        accessToken: "secondary-token",
        refreshToken: "secondary-refresh",
        expiresAt: now + 3_600_000,
      },
      {
        accountId: "acc-personal",
        accessToken: "personal-token",
        refreshToken: "personal-refresh",
        expiresAt: now + 3_600_000,
      },
    ])
    expect(await listCodexFailoverAccountIds()).toEqual([
      "acc-work",
      "acc-secondary",
    ])
  })

  test("lists and resolves opted-in Codex failover accounts including refreshing expired backups without clobbering active state", async () => {
    const now = Date.now()
    writeTempConfig({
      providers: {
        codex: {
          accountId: "acc-primary",
          accountIds: ["acc-secondary"],
          authType: "oauth2",
          baseUrl: "https://chatgpt.example/backend-api",
          enabled: true,
          type: "openai-responses",
        },
      },
    })
    writeTempCodexAccounts([
      {
        accountId: "acc-secondary",
        accessToken: "stale-secondary",
        refreshToken: "refresh-secondary",
        expiresAt: now - 60_000,
      },
      {
        accountId: "acc-primary",
        accessToken: "live-primary",
        refreshToken: "refresh-primary",
        expiresAt: now + 3_600_000,
      },
    ])
    state.codexAccountId = "acc-primary"
    state.codexAccessToken = "live-primary"
    state.codexRefreshToken = "refresh-primary"
    state.codexExpiresAt = now + 3_600_000

    const ids = await listCodexFailoverAccountIds()
    expect(ids).toEqual(["acc-primary", "acc-secondary"])

    const primaryAuth = await resolveCodexAuthForAccount("acc-primary")
    expect(primaryAuth).toEqual({
      accountId: "acc-primary",
      accessToken: "live-primary",
    })

    const jwtPayload = Buffer.from(
      JSON.stringify({
        "https://api.openai.com/auth": { chatgpt_account_id: "acc-secondary" },
      }),
    ).toString("base64url")
    const refreshedAccessToken = `hdr.${jwtPayload}.sig`

    const fetchMock = mock(() =>
      Promise.resolve(
        Response.json({
          access_token: refreshedAccessToken,
          refresh_token: "refresh-secondary-new",
          expires_in: 3600,
        }),
      ),
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const [secondaryAuthA, secondaryAuthB] = await Promise.all([
      resolveCodexAuthForAccount("acc-secondary"),
      resolveCodexAuthForAccount("acc-secondary"),
    ])
    expect(secondaryAuthA).toEqual({
      accountId: "acc-secondary",
      accessToken: refreshedAccessToken,
    })
    expect(secondaryAuthB).toEqual(secondaryAuthA)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Even a late caller holding the stale pre-rotation snapshot reuses the cached rotated credentials
    const reused = await refreshCodexCredentialsOnce({
      accountId: "acc-secondary",
      accessToken: "stale-secondary",
      refreshToken: "refresh-secondary",
      expiresAt: now - 60_000,
    })
    expect(reused.accessToken).toBe(refreshedAccessToken)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    expect(state.codexAccountId).toBe("acc-primary")
    expect(state.codexAccessToken).toBe("live-primary")

    await Promise.resolve(
      expect(resolveCodexAuthForAccount("acc-missing")).rejects.toThrow(
        "was not found",
      ),
    )
  })

  test("does not cache rotated backup credentials before disk persistence succeeds and retries pending write on next attempt", async () => {
    const credentialStore = await import("~/lib/auth/credential-store")
    const now = Date.now()
    writeTempCodexAccounts([
      {
        accountId: "acc-backup-write",
        accessToken: "stale-access",
        refreshToken: "refresh-old",
        expiresAt: now - 60_000,
      },
    ])

    const jwtPayload = Buffer.from(
      JSON.stringify({
        "https://api.openai.com/auth": {
          chatgpt_account_id: "acc-backup-write",
        },
      }),
    ).toString("base64url")
    const rotatedAccess = `hdr.${jwtPayload}.rotated`

    const fetchMock = mock(() =>
      Promise.resolve(
        Response.json({
          access_token: rotatedAccess,
          refresh_token: "refresh-new",
          expires_in: 3600,
        }),
      ),
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const writeSpy = spyOn(
      credentialStore,
      "writeCodexCredentials",
    ).mockRejectedValueOnce(new Error("simulated disk write failure"))

    try {
      // First attempt refreshes upstream, fails to write to disk, and must NOT publish to memory cache
      await Promise.resolve(
        expect(resolveCodexAuthForAccount("acc-backup-write")).rejects.toThrow(
          "simulated disk write failure",
        ),
      )
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // Disk still holds the old refresh token
      const beforeRetry =
        await credentialStore.readCodexCredentials("acc-backup-write")
      expect(beforeRetry?.refreshToken).toBe("refresh-old")

      // Next attempt reuses pendingPersistence (no second OAuth call) and persists the rotated token to disk
      const recovered = await resolveCodexAuthForAccount("acc-backup-write")
      expect(recovered).toEqual({
        accountId: "acc-backup-write",
        accessToken: rotatedAccess,
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)

      const afterRetry =
        await credentialStore.readCodexCredentials("acc-backup-write")
      expect(afterRetry?.refreshToken).toBe("refresh-new")
      expect(afterRetry?.accessToken).toBe(rotatedAccess)
    } finally {
      writeSpy.mockRestore()
    }
  })

  test("wraps exhausted multi-account Codex HTTP OAuth refresh errors in HTTPError so outer modelMappings failover triggers", async () => {
    const tracker = new UpstreamCooldownTracker({ now: () => 2_500_000 })
    codexResponsesDependencies.cooldownTracker = tracker
    codexResponsesDependencies.listCodexFailoverAccountIds = () =>
      Promise.resolve(["acc-a", "acc-b"])
    codexResponsesDependencies.resolveCodexAuthForAccount = () =>
      Promise.reject(
        new Error("Codex token refresh failed (401): invalid_grant"),
      )

    let caught: unknown
    try {
      await forwardCodexResponses(
        { model: "gpt-5.4", input: "hello", stream: false },
        new Headers(),
        undefined,
        { transport: "http" },
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HTTPError)
    expect((caught as HTTPError).response.status).toBe(401)
  })

  test("resolveProviderConfig cools down broken primary Codex account when backups are explicitly configured and wraps single-account refresh failures in HTTPError", async () => {
    const now = Date.now()
    writeTempConfig({
      providers: {
        codex: {
          accountId: "acc-broken",
          accountIds: ["acc-backup"],
          authType: "oauth2",
          baseUrl: "https://chatgpt.example/backend-api",
          enabled: true,
          type: "openai-responses",
        },
      },
    })
    writeTempCodexAccounts([
      {
        accountId: "acc-broken",
        accessToken: "expired-broken",
        refreshToken: "revoked-refresh",
        expiresAt: now - 60_000,
      },
      {
        accountId: "acc-backup",
        accessToken: "valid-backup",
        refreshToken: "backup-refresh",
        expiresAt: now + 3_600_000,
      },
    ])

    let refreshAttempts = 0
    const fetchMock = mock(() => {
      refreshAttempts += 1
      return Promise.resolve(
        Response.json({ error: "invalid_grant" }, { status: 401 }),
      )
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const resolvedMulti = await resolveProviderConfig("codex")
    expect(resolvedMulti?.name).toBe("codex")
    expect(refreshAttempts).toBe(1)
    expect(
      upstreamCooldownTracker.getCooldownRemainingMs(
        "codex:accounts",
        "acc-broken",
      ),
    ).toBeGreaterThan(0)

    // Second resolve while primary is cooling skips redundant refresh attempts
    const resolvedCached = await resolveProviderConfig("codex")
    expect(resolvedCached?.name).toBe("codex")
    expect(refreshAttempts).toBe(1)

    // Without explicit accountIds (even with another saved account), refresh failure throws HTTPError(401)
    upstreamCooldownTracker.clear()
    invalidateCodexRuntime()
    writeTempConfig({
      providers: {
        codex: {
          accountId: "acc-broken",
          authType: "oauth2",
          baseUrl: "https://chatgpt.example/backend-api",
          enabled: true,
          type: "openai-responses",
        },
      },
    })
    await Promise.resolve(
      expect(resolveProviderConfig("codex")).rejects.toBeInstanceOf(HTTPError),
    )
  })
})

describe("modelMappings cross-provider failover across HTTP routes", () => {
  test("executeWithModelTargetFailover cools down failing targets and promotes session winner", async () => {
    const tracker = new UpstreamCooldownTracker({ now: () => 1_000_000 })
    const tried: Array<string> = []

    const first = await executeWithModelTargetFailover({
      requestedModel: "smart-model",
      targets: ["p1/m1", "p2/m2"],
      sessionId: "sess-route",
      tracker,
      execute: (target) => {
        tried.push(target)
        if (target === "p1/m1") {
          return Promise.resolve(new Response("upstream down", { status: 503 }))
        }
        return Promise.resolve(Response.json({ target }))
      },
    })

    expect(first.targetModel).toBe("p2/m2")
    expect(first.response.status).toBe(200)
    expect(tried).toEqual(["p1/m1", "p2/m2"])

    const second = await executeWithModelTargetFailover({
      requestedModel: "smart-model",
      targets: ["p1/m1", "p2/m2"],
      sessionId: "sess-route",
      tracker,
      execute: (target) => {
        tried.push(target)
        return Promise.resolve(Response.json({ target }))
      },
    })
    expect(second.targetModel).toBe("p2/m2")
    expect(tried).toEqual(["p1/m1", "p2/m2", "p2/m2"])
  })

  test("falls back across configured providers on /v1/chat/completions, /v1/messages, /v1/responses, and /v1beta/models with upstream headers", async () => {
    writeTempConfig({
      providers: {
        primary: {
          type: "openai-compatible",
          baseUrl: "https://primary.example/v1",
          apiKey: "sk-primary",
          models: {
            "m-chat": { type: "openai-compatible" },
            "m-msg": { type: "anthropic" },
            "m-resp": { type: "openai-responses" },
            "m-google": { type: "google" },
          },
        },
        backup: {
          type: "openai-compatible",
          baseUrl: "https://backup.example/v1",
          apiKey: "sk-backup",
          models: {
            "m-chat": { type: "openai-compatible" },
            "m-msg": { type: "anthropic" },
            "m-resp": { type: "openai-responses" },
            "m-google": { type: "google" },
          },
        },
      },
      modelMappings: {
        "chat-alias": ["primary/m-chat", "backup/m-chat"],
        "msg-alias": ["primary/m-msg", "backup/m-msg"],
        "resp-alias": ["primary/m-resp", "backup/m-resp"],
        "google-alias": ["primary/m-google", "backup/m-google"],
      },
    })

    const calledUrls: Array<string> = []
    const fetchMock = mock((input: unknown) => {
      const url = typeof input === "string" ? input : String(input)
      calledUrls.push(url)
      if (url.startsWith("https://primary.example")) {
        return Promise.resolve(
          new Response("primary overloaded", { status: 503 }),
        )
      }
      if (url.includes(":generateContent")) {
        return Promise.resolve(
          Response.json({
            candidates: [
              {
                content: { role: "model", parts: [{ text: "ok" }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 1,
              candidatesTokenCount: 1,
              totalTokenCount: 2,
            },
          }),
        )
      }
      if (url.includes("/messages")) {
        return Promise.resolve(
          Response.json({
            id: "msg_backup",
            type: "message",
            role: "assistant",
            model: "m-msg",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        )
      }
      if (url.includes("/responses")) {
        return Promise.resolve(
          Response.json({
            id: "resp_backup",
            object: "response",
            model: "m-resp",
            output: [],
            status: "completed",
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          }),
        )
      }
      return Promise.resolve(
        Response.json({
          id: "chatcmpl_backup",
          object: "chat.completion",
          created: 1,
          model: "m-chat",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      )
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const app = createServer()

    const chatRes = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "chat-alias",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(chatRes.status).toBe(200)
    expect(chatRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
    expect(chatRes.headers.get(UPSTREAM_MODEL_HEADER)).toBe("m-chat")

    const msgRes = await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "msg-alias",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(msgRes.status).toBe(200)
    expect(msgRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
    expect(msgRes.headers.get(UPSTREAM_MODEL_HEADER)).toBe("m-msg")

    const respRes = await app.request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "resp-alias",
        input: "hi",
      }),
    })
    expect(respRes.status).toBe(200)
    expect(respRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
    expect(respRes.headers.get(UPSTREAM_MODEL_HEADER)).toBe("m-resp")

    const googleRes = await app.request(
      "/v1beta/models/google-alias:generateContent",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
        }),
      },
    )
    expect(googleRes.status).toBe(200)
    expect(googleRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
    expect(googleRes.headers.get(UPSTREAM_MODEL_HEADER)).toBe("m-google")

    expect(
      calledUrls.some((u) => u.startsWith("https://primary.example")),
    ).toBe(true)
    expect(calledUrls.some((u) => u.startsWith("https://backup.example"))).toBe(
      true,
    )
  })

  test("does not log invalid env: secret values and cancels HTTPError bodies before retrying", async () => {
    const warnSpy = spyOn(consola, "warn").mockImplementation(
      Object.assign(() => {}, { raw: () => {} }),
    )
    try {
      expect(resolveSecretValue("env:super-secret-token-123")).toBe("")
      const logged = warnSpy.mock.calls.map((args) => args.join(" ")).join("\n")
      expect(logged).not.toContain("super-secret-token-123")
    } finally {
      warnSpy.mockRestore()
    }

    let cancelledKeyBody = false
    const keyErrorStream = new ReadableStream({
      cancel() {
        cancelledKeyBody = true
      },
    })
    await executeWithProviderKeyFailover(
      {
        name: "cancel-test",
        type: "openai-compatible",
        baseUrl: "https://example.test/v1",
        apiKey: "sk-1",
        apiKeys: ["sk-1", "sk-2"],
        authType: "x-api-key",
      },
      (cfg) => {
        if (cfg.apiKey === "sk-1") {
          return Promise.reject(
            new HTTPError(
              "rate limited",
              new Response(keyErrorStream, { status: 429 }),
            ),
          )
        }
        return Promise.resolve(Response.json({ ok: true }))
      },
      { tracker: new UpstreamCooldownTracker() },
    )
    expect(cancelledKeyBody).toBe(true)

    let cancelledRouteBody = false
    const routeErrorStream = new ReadableStream({
      cancel() {
        cancelledRouteBody = true
      },
    })
    const routeResult = await executeWithModelTargetFailover({
      requestedModel: "alias",
      targets: ["p1/m1", "p2/m2"],
      tracker: new UpstreamCooldownTracker(),
      execute: (target) => {
        if (target === "p1/m1") {
          return Promise.reject(
            new HTTPError(
              "unavailable",
              new Response(routeErrorStream, { status: 503 }),
            ),
          )
        }
        return Promise.resolve(Response.json({ ok: true }))
      },
    })
    expect(routeResult.targetModel).toBe("p2/m2")
    expect(cancelledRouteBody).toBe(true)
  })

  test("restricted API key 403 policy rejection does not poison global modelMappings cooldown for other API keys", async () => {
    writeTempConfig({
      auth: {
        apiKeyConfigs: [
          {
            id: "restricted",
            key: "restricted-key",
            name: "restricted",
            allowedModels: ["backup/m-chat"],
          },
          {
            id: "full",
            key: "full-key",
            name: "full",
          },
        ],
      },
      providers: {
        primary: {
          type: "openai-compatible",
          baseUrl: "https://primary.example/v1",
          apiKey: "sk-primary",
          models: { "m-chat": { type: "openai-compatible" } },
        },
        backup: {
          type: "openai-compatible",
          baseUrl: "https://backup.example/v1",
          apiKey: "sk-backup",
          models: { "m-chat": { type: "openai-compatible" } },
        },
      },
      modelMappings: {
        "shared-alias": ["primary/m-chat", "backup/m-chat"],
      },
    })

    const calledUrls: Array<string> = []
    const fetchMock = mock((input: unknown) => {
      const url = typeof input === "string" ? input : String(input)
      calledUrls.push(url)
      return Promise.resolve(
        Response.json({
          id: "chatcmpl_ok",
          object: "chat.completion",
          created: 1,
          model: "m-chat",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      )
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const app = createServer()

    const restrictedRes = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer restricted-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "shared-alias",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(restrictedRes.status).toBe(403)
    expect(calledUrls).toHaveLength(0)
    expect(
      upstreamCooldownTracker.getCooldownRemainingMs(
        "route:shared-alias",
        "primary/m-chat",
      ),
    ).toBe(0)

    const fullRes = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer full-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "shared-alias",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(fullRes.status).toBe(200)
    expect(fullRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("primary")
    expect(calledUrls).toEqual(["https://primary.example/v1/chat/completions"])
  })

  test("/v1/messages preserves claudeAutoModel mapping even when requested model uses array modelMappings", async () => {
    const { claudeAutoModelStopSequence, claudeAutoModelSystemPromptStart } =
      await import("~/routes/messages/preprocess")

    writeTempConfig({
      claudeAutoModel: "auto-review-alias",
      providers: {
        primary: {
          type: "anthropic",
          baseUrl: "https://primary.example",
          apiKey: "sk-primary",
          models: { "m-msg": { type: "anthropic" } },
        },
        backup: {
          type: "anthropic",
          baseUrl: "https://backup.example",
          apiKey: "sk-backup",
          models: { "m-msg": { type: "anthropic" } },
        },
        reviewer: {
          type: "anthropic",
          baseUrl: "https://reviewer.example",
          apiKey: "sk-reviewer",
          models: { "auto-model": { type: "anthropic" } },
        },
      },
      modelMappings: {
        "claude-sonnet": ["primary/m-msg", "backup/m-msg"],
        "auto-review-alias": "reviewer/auto-model",
      },
    })

    const calledUrls: Array<string> = []
    const fetchMock = mock((input: unknown) => {
      const url = typeof input === "string" ? input : String(input)
      calledUrls.push(url)
      return Promise.resolve(
        Response.json({
          id: "msg_reviewer",
          type: "message",
          role: "assistant",
          model: "auto-model",
          content: [{ type: "text", text: "safe" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      )
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const app = createServer()
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet",
        max_tokens: 16,
        stop_sequences: [claudeAutoModelStopSequence],
        system: `${claudeAutoModelSystemPromptStart} check`,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("reviewer")
    expect(res.headers.get(UPSTREAM_MODEL_HEADER)).toBe("auto-model")
    expect(calledUrls).toEqual(["https://reviewer.example/v1/messages"])
  })
})
