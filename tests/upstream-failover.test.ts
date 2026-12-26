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

import { invalidateCodexRuntime } from "@copilot-api/runtime/auth/token"
import { currentAttempt } from "~/lib/http/attempt"
import * as gatewayLogger from "~/lib/logger"
import { requestContext, type RequestContext } from "~/lib/http/request-context"
import { createFallbackModel } from "~/lib/catalog/provider-model"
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
} from "@copilot-api/runtime/config"
import { validateConfigContent } from "@copilot-api/core/config-editor"
import {
  HTTPError,
  UpstreamHeadersTimeoutError,
} from "@copilot-api/runtime/http/http-error"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import {
  getCredentialSlotId,
  upstreamCooldownTracker,
  UpstreamCooldownTracker,
} from "@copilot-api/runtime/providers/upstream-cooldown"
import { state } from "@copilot-api/runtime/state"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { closeUsageStore, getTokenUsageEventsPage } from "~/lib/token-usage"
import type { ResponseStreamEvent } from "~/lib/types/responses"
import { googleHandlerDependencies } from "~/routes/google/handler"
import { messagesApiFlowDependencies } from "~/routes/messages/api-flows"
import { createServer } from "~/server"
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
  withUpstreamResponseHeaders,
} from "~/services/upstream-failover"

import { createResponsesResult } from "./fixtures/responses"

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

describe("upstream response headers", () => {
  test("percent-encodes non-ASCII provider and model IDs", () => {
    const provider = "服务商"
    const model = "namespace/模型"
    const response = withUpstreamResponseHeaders(
      new Response(),
      provider,
      model,
    )

    expect(response.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe(
      encodeURIComponent(provider),
    )
    expect(response.headers.get(UPSTREAM_MODEL_HEADER)).toBe(
      "namespace%2F%E6%A8%A1%E5%9E%8B",
    )
  })

  test("preserves ASCII IDs and already encoded values", () => {
    const response = withUpstreamResponseHeaders(
      new Response(),
      "openrouter",
      "namespace/model",
    )
    expect(response.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("openrouter")
    expect(response.headers.get(UPSTREAM_MODEL_HEADER)).toBe("namespace/model")

    const encodedModel = "namespace%2F%E6%A8%A1%E5%9E%8B"
    const forwarded = withUpstreamResponseHeaders(
      new Response(),
      "openrouter",
      encodedModel,
    )
    expect(forwarded.headers.get(UPSTREAM_MODEL_HEADER)).toBe(encodedModel)
  })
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

  test("validates API key pools, routing strategies, and model mappings", () => {
    const valid = validateConfigContent(
      JSON.stringify({
        providers: {
          deepseek: {
            type: "anthropic",
            baseUrl: "https://api.deepseek.com/anthropic",
            apiKeys: ["sk-1", "env:DEEPSEEK_BACKUP"],
            apiKeyStrategy: "session-balanced",
          },
        },
        modelMappings: {
          "claude-sonnet": [
            "copilot/claude-sonnet",
            "deepseek/deepseek-reasoner",
          ],
          single: "deepseek/deepseek-chat",
        },
        modelMappingStrategies: {
          "claude-sonnet": "session-balanced",
          single: "failover",
        },
      }),
    )
    expect(valid.modelMappings).toEqual({
      "claude-sonnet": ["copilot/claude-sonnet", "deepseek/deepseek-reasoner"],
      single: "deepseek/deepseek-chat",
    })
    expect(valid.providers).toMatchObject({
      deepseek: { apiKeyStrategy: "session-balanced" },
    })
    expect(valid.modelMappingStrategies).toEqual({
      "claude-sonnet": "session-balanced",
      single: "failover",
    })

    expect(() =>
      validateConfigContent(
        JSON.stringify({
          modelMappings: { broken: [] },
        }),
      ),
    ).toThrow()

    expect(() =>
      validateConfigContent(
        JSON.stringify({
          providers: { deepseek: { apiKeyStrategy: "unknown" } },
        }),
      ),
    ).toThrow()

    expect(() =>
      validateConfigContent(
        JSON.stringify({
          modelMappingStrategies: { "claude-sonnet": "unknown" },
        }),
      ),
    ).toThrow()
  })
})

describe("modelMappings fallback target helpers", () => {
  test("only resolves own mappings and preserves ordered, trimmed fallbacks", () => {
    writeTempConfig({
      modelMappings: {
        primary: [" first ", "", "first", " second "],
        "gpt-reserve": " ",
      },
    })

    expect(resolveMappedModelTargets("primary")).toEqual(["first", "second"])
    expect(resolveMappedModel("gpt-reserve")).toBe("gpt-reserve")
    expect(resolveMappedModel("codex-auto-review")).toBe(
      "codex/codex-auto-review",
    )
    expect(resolveMappedModel("toString")).toBe("toString")
    expect(resolveMappedModel("constructor")).toBe("constructor")
  })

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

  test("setModelMappings clears cooldowns and session pins only for changed mappings", () => {
    setModelMappings({
      reordered: ["providerA/m1", "providerB/m2"],
      unchanged: ["providerC/m3", "providerD/m4"],
    })

    upstreamCooldownTracker.clear()
    upstreamCooldownTracker.recordFailure("route:reordered", "providerA/m1", {
      kind: "rate_limit",
    })
    upstreamCooldownTracker.recordSuccess(
      "route:reordered",
      "providerB/m2",
      "sess-sticky",
    )
    upstreamCooldownTracker.recordFailure("route:unchanged", "providerC/m3", {
      kind: "rate_limit",
    })
    upstreamCooldownTracker.recordSuccess(
      "route:unchanged",
      "providerD/m4",
      "sess-sticky",
    )
    upstreamCooldownTracker.recordFailure("provider:providerA", "key:abc", {
      kind: "rate_limit",
    })

    // Reorder `reordered` while keeping `unchanged` identical
    setModelMappings({
      reordered: ["providerB/m2", "providerA/m1"],
      unchanged: ["providerC/m3", "providerD/m4"],
    })

    expect(
      upstreamCooldownTracker.getCooldownRemainingMs(
        "route:reordered",
        "providerA/m1",
      ),
    ).toBe(0)
    expect(
      upstreamCooldownTracker
        .orderCandidates(
          "route:reordered",
          [
            { id: "providerA/m1", value: "providerA/m1" },
            { id: "providerB/m2", value: "providerB/m2" },
          ],
          "sess-sticky",
        )
        .map((candidate) => candidate.id),
    ).toEqual(["providerA/m1", "providerB/m2"])

    // Unchanged mapping and provider key cooldown remain intact
    expect(
      upstreamCooldownTracker.getCooldownRemainingMs(
        "route:unchanged",
        "providerC/m3",
      ),
    ).toBeGreaterThan(0)
    expect(
      upstreamCooldownTracker
        .orderCandidates(
          "route:unchanged",
          [
            { id: "providerC/m3", value: "providerC/m3" },
            { id: "providerD/m4", value: "providerD/m4" },
          ],
          "sess-sticky",
        )
        .map((candidate) => candidate.id),
    ).toEqual(["providerD/m4", "providerC/m3"])
    expect(
      upstreamCooldownTracker.getCooldownRemainingMs(
        "provider:providerA",
        "key:abc",
      ),
    ).toBeGreaterThan(0)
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

  test.each([
    { limit: 1, expected: ["primary"] },
    { limit: 2, expected: ["primary", "backup"] },
    { limit: 3, expected: ["primary", "primary", "backup"] },
  ])(
    "shares $limit attempts across models and keys without leaking state",
    async ({ limit, expected }) => {
      writeTempConfig({})
      const parent: RequestContext = {
        traceId: "budget-test",
        startTime: Date.now(),
        userAgent: "test",
        sessionAffinity: undefined,
        parentSessionId: undefined,
        upstreamQuotaTarget: { model: "parent" },
      }
      const calls: string[] = []
      const debug = spyOn(gatewayLogger, "debugExecution")
      try {
        const result = await requestContext.run(parent, () =>
          executeWithModelTargetFailover({
            requestedModel: "alias",
            targets: ["primary", "backup", "last"],
            maxAttempts: limit,
            execute: async (model) => {
              const attempt = requestContext.getStore()!
              expect(attempt.upstreamQuotaTarget?.model).toBe(model)
              expect(attempt.copilotRuntime).toBeUndefined()
              expect(attempt.upstreamCredentials).toBeUndefined()
              expect(attempt.apiKeyUsageIds).toBe(parent.apiKeyUsageIds)
              attempt.copilotRuntime = state
              const response = await executeWithProviderKeyFailover(
                { ...multiKeyProvider, name: model },
                () => {
                  const key = requestContext.getStore()!
                  expect(key.upstreamCredentials?.has(model)).toBe(false)
                  key.upstreamCredentials?.set(model, "masked")
                  calls.push(model)
                  expect(currentAttempt.getStore()?.number).toBe(calls.length)
                  return Promise.resolve(new Response(model, { status: 503 }))
                },
              )
              expect(attempt.upstreamCredentials).toBeUndefined()
              return response
            },
          }),
        )
        expect(calls).toEqual([...expected])
        expect(result.response.status).toBe(503)
        expect(await result.response.text()).toBe(expected.at(-1)!)
        expect(parent.upstreamQuotaTarget?.model).toBe("parent")
        expect(parent.copilotRuntime).toBeUndefined()
        expect(currentAttempt.getStore()).toBeUndefined()
        const traced = debug.mock.calls.filter(
          ([event]) => event === "execution.attempt",
        )
        expect(traced.length).toBeGreaterThanOrEqual(limit)
        expect(JSON.stringify(traced)).not.toContain("sk-")
      } finally {
        debug.mockRestore()
      }
    },
  )

  test("keeps the shared budget above the default credential limit", async () => {
    const apiKeys = [
      "sk-budget-1",
      "sk-budget-2",
      "sk-budget-3",
      "sk-budget-4",
      "sk-budget-5",
    ]
    const attemptedKeys: Array<string | undefined> = []
    const tracker = new UpstreamCooldownTracker()
    const result = await executeWithModelTargetFailover({
      requestedModel: "primary",
      targets: ["primary"],
      maxAttempts: 5,
      tracker,
      execute: (model) =>
        executeWithProviderKeyFailover(
          {
            ...multiKeyProvider,
            name: model,
            apiKey: apiKeys[0],
            apiKeys,
          },
          (config) => {
            attemptedKeys.push(config.apiKey)
            return Promise.resolve(new Response(null, { status: 503 }))
          },
          { tracker },
        ),
    })

    expect(attemptedKeys).toEqual(apiKeys)
    expect(result.response.status).toBe(503)
  })

  test("only the successful key and its attempt number reach model settlement", async () => {
    writeTempConfig({})
    const request = {
      traceId: "trace",
      startTime: 0,
      userAgent: "",
      sessionAffinity: undefined,
      parentSessionId: undefined,
    }
    await requestContext.run(request, () =>
      executeWithModelTargetFailover({
        requestedModel: "primary",
        targets: ["primary"],
        execute: async () => {
          const response = await executeWithProviderKeyFailover(
            multiKeyProvider,
            () => {
              const id = currentAttempt.getStore()!.number
              requestContext
                .getStore()!
                .upstreamCredentials!.set("deepseek", "masked-" + id)
              if (id === 1) throw new TypeError("fetch failed")
              return Promise.resolve(new Response("ok"))
            },
          )
          expect(currentAttempt.getStore()?.number).toBe(2)
          expect(
            requestContext.getStore()?.upstreamCredentials?.get("deepseek"),
          ).toBe("masked-2")
          return response
        },
      }),
    )
  })

  test("keeps a balanced session pinned to the key that succeeded after a 429", async () => {
    const provider: ResolvedProviderConfig = {
      ...multiKeyProvider,
      apiKeyStrategy: "session-balanced",
    }
    let now = 0
    const tracker = new UpstreamCooldownTracker({ now: () => now })
    const options = { sessionId: "retrying-session", tracker }
    const firstKey = selectPreferredProviderConfig(provider, options).apiKey
    const tried: Array<string> = []
    const result = await executeWithProviderKeyFailover(
      provider,
      (selected) => {
        tried.push(selected.apiKey)
        return Promise.resolve(
          selected.apiKey === firstKey ?
            new Response(null, {
              status: 429,
              headers: { "Retry-After": "5" },
            })
          : new Response(null, { status: 200 }),
        )
      },
      options,
    )

    expect(result.status).toBe(200)
    expect(tried).toHaveLength(2)
    expect(tried[0]).toBe(firstKey)
    const backupKey = tried[1]
    expect(backupKey).not.toBe(firstKey)
    expect(selectPreferredProviderConfig(provider, options).apiKey).toBe(
      backupKey,
    )

    now = 6_000
    expect(selectPreferredProviderConfig(provider, options).apiKey).toBe(
      backupKey,
    )
    now = 301_000
    expect(selectPreferredProviderConfig(provider, options).apiKey).toBe(
      firstKey,
    )
  })

  test.each(["failover", "session-balanced"] as const)(
    "uses the resolved OAuth token with the %s API key strategy",
    async (apiKeyStrategy) => {
      const provider: ResolvedProviderConfig = {
        ...multiKeyProvider,
        name: "xai",
        apiKey: "oauth-token",
        authType: "oauth2",
        apiKeyStrategy,
      }
      const options = { sessionId: "oauth-session" }
      const execute = mock((_provider: ResolvedProviderConfig) =>
        Promise.resolve(new Response(null, { status: 401 })),
      )

      expect(selectPreferredProviderConfig(provider, options)).toBe(provider)
      const response = await executeWithProviderKeyFailover(
        provider,
        execute,
        options,
      )

      expect(response.status).toBe(401)
      expect(execute.mock.calls).toEqual([[provider]])
    },
  )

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
  test("stores the masked successful API key after a retry", async () => {
    writeTempConfig({
      providers: {
        metered: {
          type: "openai-responses",
          baseUrl: "https://metered.example/v1",
          apiKeys: ["rate-limited-fixture-key", "successful-fixture-key"],
        },
      },
    })
    const seen: Array<string | null> = []
    globalThis.fetch = Object.assign(
      (_url: unknown, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization")
        seen.push(auth)
        return Promise.resolve(
          auth === "Bearer rate-limited-fixture-key" ?
            new Response(null, { status: 429 })
          : Response.json({
              ...createResponsesResult("gpt-test"),
              usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
            }),
        )
      },
      { preconnect: () => {} },
    )
    try {
      const response = await createServer().request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "metered/gpt-test", input: "hello" }),
      })
      expect(response.status).toBe(200)
      expect(seen).toEqual([
        "Bearer rate-limited-fixture-key",
        "Bearer successful-fixture-key",
      ])
      const events = await getTokenUsageEventsPage({
        page: 1,
        pageSize: 10,
        period: "today",
      })
      expect(
        events.items.filter((event) => event.provider_name === "metered"),
      ).toMatchObject([
        {
          upstream_credential: `****-key (${getCredentialSlotId("successful-fixture-key")})`,
          api_key_id: null,
        },
      ])
    } finally {
      await closeUsageStore()
    }
  })

  test("balances Responses requests by root session across healthy keys", async () => {
    const apiKeys = ["sk-first", "sk-second", "sk-third"]
    writeTempConfig({
      providers: {
        balanced: {
          type: "openai-responses",
          baseUrl: "https://balanced.example/v1",
          apiKeys,
          apiKeyStrategy: "session-balanced",
        },
      },
    })
    const provider = getProviderConfig("balanced")
    if (!provider) throw new Error("Expected test provider to resolve")
    const fetchMock = mock((_url: unknown, init?: RequestInit) =>
      Promise.resolve(
        Response.json({
          ...createResponsesResult("gpt-test"),
          auth: new Headers(init?.headers).get("authorization"),
        }),
      ),
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const app = createServer()
    const sendRequest = (sessionId: string, childId: string) =>
      app.request("/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "session-id": sessionId,
          "user-agent": "codex-cli/0.174.0",
          "x-session-affinity": childId,
        },
        body: JSON.stringify({
          model: "balanced/gpt-test",
          input: "hello",
          prompt_cache_key: "shared-cache-key",
        }),
      })

    const selectedKeys = new Set<string>()
    for (let index = 0; index < 24; index++) {
      const sessionId = `session-${index}`
      const responses = await Promise.all([
        sendRequest(sessionId, "main"),
        sendRequest(sessionId, "subagent"),
      ])
      // A fresh tracker and reordered configuration should pick the same key.
      const selected = selectPreferredProviderConfig(
        { ...provider, apiKeys: [...apiKeys].reverse() },
        { sessionId, tracker: new UpstreamCooldownTracker() },
      )
      for (const response of responses) {
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
          auth: `Bearer ${selected.apiKey}`,
        })
      }
      selectedKeys.add(selected.apiKey)
    }

    expect(selectedKeys).toEqual(new Set(apiKeys))
    expect(selectPreferredProviderConfig(provider).apiKey).toBe("sk-first")
  })

  test("uses only the Entra token when static keys remain configured", async () => {
    writeTempConfig({
      providers: {
        foundry: {
          type: "openai-compatible",
          authType: "azure-entra",
          baseUrl: "https://example.openai.azure.com/openai",
          apiKey: "stale-primary",
          apiKeys: ["stale-backup"],
        },
      },
    })
    const provider = await resolveProviderConfig("foundry", () =>
      Promise.resolve("entra-access-token"),
    )
    if (!provider) throw new Error("Expected Entra provider to resolve")

    const seenAuthHeaders: Array<string | null> = []
    const fetchMock = mock((_input: unknown, init?: RequestInit) => {
      seenAuthHeaders.push(new Headers(init?.headers).get("authorization"))
      return Promise.resolve(new Response(null, { status: 401 }))
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const response = await forwardProviderModels(provider, new Headers())

    expect(response.status).toBe(401)
    expect(seenAuthHeaders).toEqual(["Bearer entra-access-token"])
    expect(selectPreferredProviderConfig(provider)).toBe(provider)
  })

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
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      "https://api.example.com/v1/messages",
    )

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
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      "https://api.openai.example/v1/chat/completions",
    )

    upstreamCooldownTracker.clear()
    seenAuthHeaders.length = 0

    const respRes = await forwardProviderResponses(
      { ...openaiProvider, type: "openai-responses" },
      { model: "gpt-test", input: "hi", service_tier: "priority" },
      new Headers(),
    )
    expect(respRes.status).toBe(200)
    expect(seenAuthHeaders).toEqual(["Bearer sk-1", "Bearer sk-2"])
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      "https://api.openai.example/v1/responses",
    )
    expect(fetchMock.mock.calls.at(-1)?.[1]?.body).toContain(
      '"service_tier":"priority"',
    )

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

describe("modelMappings cross-provider failover across HTTP routes", () => {
  test.each([
    { type: "anthropic", target: "backup/no-pdf", endpoint: "messages" },
    {
      type: "openai-responses",
      target: ["primary/pdf", "backup/no-pdf"],
      endpoint: "responses",
    },
  ])(
    "checks PDF support for an undiscovered $endpoint target of a Gemini alias",
    async ({ type, target, endpoint }) => {
      writeTempConfig({
        providers: {
          primary: {
            type: "anthropic",
            baseUrl: "https://primary.example/v1",
            apiKey: "primary",
            models: { pdf: { supportPdf: true } },
          },
          backup: {
            type,
            baseUrl: "https://backup.example/v1",
            apiKey: "backup",
            models: { "no-pdf": { supportPdf: false } },
          },
        },
        modelMappings: { "primary/vision": target },
      })
      spyOn(googleHandlerDependencies, "getAggregatedModels").mockResolvedValue(
        [
          {
            id: "primary/vision",
            object: "model",
            input_modalities: ["text", "image"],
          },
        ],
      )
      const attempts: Array<{ url: string; body: string }> = []
      spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const req =
              input instanceof Request ?
                new Request(input, init)
              : new Request(String(input), init)
            attempts.push({ url: req.url, body: await req.text() })
            if (req.url.includes("primary.example"))
              return new Response(null, { status: 503 })
            return Response.json(
              endpoint === "responses" ?
                createResponsesResult("no-pdf")
              : {
                  id: "msg_backup",
                  type: "message",
                  role: "assistant",
                  model: "no-pdf",
                  content: [{ type: "text", text: "ok" }],
                  stop_reason: "end_turn",
                  usage: { input_tokens: 1, output_tokens: 1 },
                },
            )
          },
          { preconnect: fetch.preconnect },
        ),
      )
      try {
        const response = await createServer().request(
          "/v1beta/models/primary/my-gemini-vision:generateContent",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  role: "user",
                  parts: [
                    {
                      inlineData: { mimeType: "application/pdf", data: "cGRm" },
                    },
                  ],
                },
              ],
            }),
          },
        )
        expect(response.status).toBe(200)
        expect(attempts).toHaveLength(Array.isArray(target) ? 2 : 1)
        if (Array.isArray(target)) expect(attempts[0].body).toContain("cGRm")
        const backup = attempts.at(-1)
        expect(backup?.url).toBe(`https://backup.example/v1/${endpoint}`)
        expect(backup?.body).not.toContain("cGRm")
        expect(backup?.body).toContain("PDF/document content is not supported")
      } finally {
        mock.restore()
      }
    },
  )

  test("replans a Responses request for a Messages backup without remapping the selected model", async () => {
    writeTempConfig({
      providers: {
        primary: {
          type: "openai-responses",
          baseUrl: "https://primary.example/v1",
          apiKey: "primary",
        },
        backup: {
          type: "openai-compatible",
          baseUrl: "https://backup.example/v1",
          apiKey: "backup",
          models: { second: { type: "anthropic", maxOutputTokens: 1234 } },
        },
      },
      modelMappings: {
        smart: ["primary/first", "backup/second"],
        "backup/second": "primary/never",
      },
    })
    const attempts: Array<{ url: string; body: unknown }> = []
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const request =
            input instanceof Request ?
              new Request(input, init)
            : new Request(input.toString(), init)
          attempts.push({
            url: request.url,
            body: await request.json(),
          })
          if (attempts.length === 1) return new Response(null, { status: 503 })
          return Response.json({
            id: "msg_backup",
            type: "message",
            role: "assistant",
            model: "second",
            content: [{ type: "text", text: "backup answer" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 4, output_tokens: 2 },
          })
        },
        { preconnect: fetch.preconnect },
      ),
    )
    try {
      const response = await createServer().request("/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "session-id": "cross-protocol",
        },
        body: JSON.stringify({ model: "smart", input: "hello" }),
      })
      expect(response.status).toBe(200)
      expect(response.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
      expect(response.headers.get(UPSTREAM_MODEL_HEADER)).toBe("second")
      expect(await response.json()).toMatchObject({
        object: "response",
        status: "completed",
      })
      expect(attempts).toHaveLength(2)
      expect(attempts[0]).toMatchObject({
        url: "https://primary.example/v1/responses",
        body: { model: "first", input: "hello" },
      })
      expect(attempts[1]).toMatchObject({
        url: "https://backup.example/v1/messages",
        body: { model: "second", max_tokens: 1234 },
      })
      expect(attempts[1].body).not.toHaveProperty("input")
      const page = await getTokenUsageEventsPage({
        period: "today",
        page: 1,
        pageSize: 100,
      })
      expect(
        page.items.filter((item) => item.session_id === "cross-protocol"),
      ).toMatchObject([
        {
          endpoint: "responses",
          provider_name: "backup",
          model: "second",
          total_tokens: 6,
        },
      ])
    } finally {
      mock.restore()
      await closeUsageStore()
    }
  })

  test("balances model targets by root session only for configured aliases", async () => {
    const targets = ["primary/gpt-test", "backup/gpt-test"]
    writeTempConfig({
      providers: {
        primary: {
          type: "openai-responses",
          baseUrl: "https://primary.example/v1",
          apiKey: "sk-primary",
        },
        backup: {
          type: "openai-responses",
          baseUrl: "https://backup.example/v1",
          apiKey: "sk-backup",
        },
      },
      modelMappings: { smart: targets, ordered: targets },
      modelMappingStrategies: { smart: "session-balanced" },
    })
    globalThis.fetch = mock(() =>
      Promise.resolve(Response.json(createResponsesResult("gpt-test"))),
    ) as unknown as typeof fetch

    const app = createServer()
    const selectProvider = async (
      model: string,
      sessionId?: string,
      childId?: string,
    ) => {
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(sessionId ? { "session-id": sessionId } : {}),
          ...(childId ? { "x-session-affinity": childId } : {}),
        },
        body: JSON.stringify({ model, input: "hello" }),
      })
      expect(response.status).toBe(200)
      await response.json()
      return response.headers.get(UPSTREAM_PROVIDER_HEADER)
    }

    const selected = new Set<string | null>()
    for (let index = 0; index < 12; index++) {
      const sessionId = `session-${index}`
      const [main, child] = await Promise.all([
        selectProvider("smart", sessionId, "main"),
        selectProvider("smart", sessionId, "subagent"),
      ])
      expect(child).toBe(main)
      selected.add(main)
      expect(await selectProvider("ordered", sessionId)).toBe("primary")
    }
    expect(selected).toEqual(new Set(["primary", "backup"]))
    expect(await selectProvider("smart")).toBe("primary")
  })

  test.each([
    {
      name: "Messages SSE with backup",
      isMessages: true,
      backupEnabled: true,
    },
    {
      name: "Messages SSE with one target",
      isMessages: true,
      backupEnabled: false,
    },
    {
      name: "Gemini SSE with backup",
      isMessages: false,
      backupEnabled: true,
    },
    {
      name: "Gemini SSE with one target",
      isMessages: false,
      backupEnabled: false,
    },
  ])(
    "$name handles an early Copilot WebSocket error",
    async ({ isMessages, backupEnabled }) => {
      const alias = "copilot-ws-alias"
      const primary = "gpt-primary"
      const backup = "gpt-backup"
      const targets = backupEnabled ? [primary, backup] : [primary]
      writeTempConfig({
        useResponsesApiWebSocket: true,
        modelMappings: { [alias]: backupEnabled ? targets : primary },
      })

      const originalModels = state.models
      state.models = {
        object: "list",
        data: targets.map((model) => ({
          ...createFallbackModel(model),
          supported_endpoints: ["ws:/responses"],
        })),
      }
      const createResponses = spyOn(
        messagesApiFlowDependencies,
        "createResponses",
      ).mockImplementation((payload) =>
        Promise.resolve(
          (async function* () {
            const result = createResponsesResult(payload.model)
            const events: Array<ResponseStreamEvent> =
              payload.model === primary ?
                [
                  {
                    type: "error",
                    code: "rate_limit_exceeded",
                    message: "Primary model rate limited",
                    param: null,
                    sequence_number: 0,
                    status_code: 429,
                    headers: { "retry-after": "120" },
                  },
                ]
              : [
                  {
                    type: "response.created",
                    sequence_number: 0,
                    response: { ...result, status: "in_progress" },
                  },
                  {
                    type: "response.output_text.delta",
                    sequence_number: 1,
                    content_index: 0,
                    output_index: 0,
                    item_id: "msg-backup",
                    delta: "answer from backup",
                  },
                  {
                    type: "response.completed",
                    sequence_number: 2,
                    response: result,
                  },
                ]
            for (const event of events) {
              await Promise.resolve()
              yield { event: event.type, data: JSON.stringify(event) }
            }
          })(),
        ),
      )

      try {
        const url =
          isMessages ? "/v1/messages" : (
            `/v1beta/models/${alias}:streamGenerateContent?alt=sse`
          )
        const response = await createServer().request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            isMessages ?
              {
                model: alias,
                max_tokens: 16,
                stream: true,
                messages: [{ role: "user", content: "hello" }],
              }
            : { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
          ),
        })
        const body = await response.text()

        expect(
          createResponses.mock.calls.map(([payload, options]) => [
            payload.model,
            options.transport,
          ]),
        ).toEqual(targets.map((model) => [model, "websocket"]))
        if (!backupEnabled) {
          expect(response.status).toBe(429)
          expect(response.headers.get("retry-after")).toBe("120")
          expect(JSON.parse(body)).toMatchObject({
            type: "error",
            error: { message: "Primary model rate limited" },
          })
          return
        }

        expect(response.status).toBe(200)
        expect(response.headers.get(UPSTREAM_MODEL_HEADER)).toBe(backup)
        expect(body).toContain("answer from backup")
        if (isMessages) {
          expect(body).toContain("event: message_start")
        }
        expect(
          upstreamCooldownTracker.getCooldownRemainingMs(
            `route:${alias}`,
            primary,
          ),
        ).toBeGreaterThan(60_000)
      } finally {
        createResponses.mockRestore()
        state.models = originalModels
      }
    },
  )

  test("fails over to the next model when the selected Codex account cannot refresh", async () => {
    writeTempConfig({
      providers: {
        codex: {
          accountId: "acc-selected",
          authType: "oauth2",
          baseUrl: "https://chatgpt.example/backend-api",
          type: "openai-responses",
        },
        backup: {
          apiKey: "backup-key",
          baseUrl: "https://backup.example/v1",
          type: "openai-responses",
        },
      },
      modelMappings: {
        "codex-alias": ["codex/gpt-5.4", "backup/backup-model"],
      },
    })
    const now = Date.now()
    writeTempCodexAccounts([
      {
        accountId: "acc-selected",
        accessToken: "expired-selected",
        refreshToken: "selected-refresh",
        expiresAt: now - 60_000,
      },
      {
        accountId: "acc-unused",
        accessToken: "valid-unused",
        refreshToken: "unused-refresh",
        expiresAt: now + 3_600_000,
      },
    ])

    const fetchMock = mock((input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/oauth/token")) {
        const body = init?.body
        expect(body).toBeInstanceOf(URLSearchParams)
        expect((body as URLSearchParams).get("refresh_token")).toBe(
          "selected-refresh",
        )
        return Promise.resolve(
          Response.json({ error: "invalid_grant" }, { status: 400 }),
        )
      }
      expect(url).toBe("https://backup.example/v1/responses")
      return Promise.resolve(
        Response.json({
          id: "resp-backup",
          object: "response",
          model: "backup-model",
          output: [],
          status: "completed",
        }),
      )
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const response = await createServer().request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "codex-alias", input: "hello" }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
    expect(await response.json()).toMatchObject({ id: "resp-backup" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  test.each(["failover", "session-balanced"] as const)(
    "model target %s cools down failing targets and promotes the session winner",
    async (strategy) => {
      writeTempConfig({ modelMappingStrategies: { "smart-model": strategy } })
      let now = 1_000_000
      const tracker = new UpstreamCooldownTracker({ now: () => now })
      const tried: Array<string> = []

      const first = await executeWithModelTargetFailover({
        requestedModel: "smart-model",
        targets: ["p1/m1", "p2/m2"],
        sessionId: "sess-route",
        tracker,
        execute: (target) => {
          tried.push(target)
          if (target === "p1/m1") {
            return Promise.resolve(
              new Response("upstream down", { status: 503 }),
            )
          }
          return Promise.resolve(Response.json({ target }))
        },
      })

      expect(first.targetModel).toBe("p2/m2")
      expect(first.response.status).toBe(200)
      expect(tried).toEqual(["p1/m1", "p2/m2"])

      now += 31_000
      expect(tracker.getCooldownRemainingMs("route:smart-model", "p1/m1")).toBe(
        0,
      )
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
    },
  )

  test("isolates Copilot cooldowns and fallback session pins between accounts", async () => {
    writeTempConfig({
      providers: {
        backup: {
          type: "openai-compatible",
          baseUrl: "https://backup.example/v1",
          apiKey: "backup-key",
        },
      },
    })
    const originalGitHubToken = state.githubToken
    const copilotTarget = "gpt-copilot"
    const backupTarget = "backup/model"
    const routeOptions = {
      requestedModel: "mixed-model",
      targets: [copilotTarget, backupTarget],
      sessionId: "shared-session",
      tracker: new UpstreamCooldownTracker(),
    }
    const succeed = (target: string) =>
      Promise.resolve(Response.json({ target }))
    const pendingOldResponse = Promise.withResolvers<Response>()
    try {
      state.githubToken = "old-account-token"
      const pending = executeWithModelTargetFailover({
        ...routeOptions,
        execute: (target) =>
          target === copilotTarget ?
            pendingOldResponse.promise
          : succeed(target),
      })
      const limited = await executeWithModelTargetFailover({
        ...routeOptions,
        execute: (target) =>
          target === copilotTarget ?
            Promise.resolve(new Response(null, { status: 429 }))
          : succeed(target),
      })

      state.githubToken = "new-account-token"
      const switched = await executeWithModelTargetFailover({
        ...routeOptions,
        execute: succeed,
      })
      pendingOldResponse.resolve(new Response(null, { status: 429 }))
      await pending
      const afterLateFailure = await executeWithModelTargetFailover({
        ...routeOptions,
        execute: succeed,
      })

      expect(limited.targetModel).toBe(backupTarget)
      expect(switched.targetModel).toBe(copilotTarget)
      expect(afterLateFailure.targetModel).toBe(copilotTarget)
    } finally {
      state.githubToken = originalGitHubToken
    }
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
            id: "denied",
            key: "denied-key",
            name: "denied",
            allowedModels: ["other/m-chat"],
          },
          {
            id: "backup-only",
            key: "backup-only-key",
            name: "backup-only",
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

    const deniedRes = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer denied-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "shared-alias",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(deniedRes.status).toBe(403)
    expect(calledUrls).toHaveLength(0)
    expect(
      upstreamCooldownTracker.getCooldownRemainingMs(
        "route:shared-alias",
        "primary/m-chat",
      ),
    ).toBe(0)
    expect(
      upstreamCooldownTracker.getCooldownRemainingMs(
        "route:shared-alias",
        "backup/m-chat",
      ),
    ).toBe(0)

    const backupOnlyRes = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer backup-only-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "shared-alias",
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(backupOnlyRes.status).toBe(200)
    expect(backupOnlyRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("backup")
    expect(calledUrls).toEqual(["https://backup.example/v1/chat/completions"])
    expect(
      upstreamCooldownTracker.getCooldownRemainingMs(
        "route:shared-alias",
        "primary/m-chat",
      ),
    ).toBe(0)

    calledUrls.length = 0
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

  test("filters modelMappings candidates by API key allowedModels and quota before cooldown ordering", async () => {
    const { state } = await import("@copilot-api/runtime/state")
    const originalModels = state.models
    writeTempConfig({
      auth: {
        apiKeyConfigs: [
          {
            id: "primary-only",
            key: "primary-only-key",
            name: "primary-only",
            allowedModels: ["primary/m-chat"],
          },
          {
            id: "quota-capped",
            key: "quota-capped-key",
            name: "quota-capped",
            quota: { period: "day", amount: 10 },
          },
          {
            id: "copilot-only",
            key: "copilot-only-key",
            name: "copilot-only",
            allowedModels: ["github-copilot/claude-sonnet-4.6"],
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
          pricingCurrency: "USD",
          models: {
            "m-chat": {
              type: "openai-compatible",
              pricing: { input: 1, output: 2 },
            },
          },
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
        "unpriced-alias": ["backup/m-chat", "backup/m-chat-2"],
        "copilot-alias": ["claude-sonnet-4-6", "backup/m-chat"],
      },
    })

    let primaryStatus = 503
    const calledUrls: Array<string> = []
    const fetchMock = mock((input: unknown) => {
      const url = typeof input === "string" ? input : String(input)
      calledUrls.push(url)
      if (url.startsWith("https://primary.example") && primaryStatus !== 200) {
        return Promise.resolve(
          new Response("primary unavailable", { status: primaryStatus }),
        )
      }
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

    try {
      const app = createServer()

      // Full-access key puts primary/m-chat into global cooldown via 503 -> falls over to backup.
      const fullFailoverRes = await app.request("/v1/chat/completions", {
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
      expect(fullFailoverRes.status).toBe(200)
      expect(fullFailoverRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe(
        "backup",
      )
      expect(
        upstreamCooldownTracker.getCooldownRemainingMs(
          "route:shared-alias",
          "primary/m-chat",
        ),
      ).toBeGreaterThan(0)

      // While primary is still cooling and returning 429, primary-only key gets real 429 (not 403 from backup).
      primaryStatus = 429
      calledUrls.length = 0
      const primaryStillLimitedRes = await app.request("/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer primary-only-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "shared-alias",
          messages: [{ role: "user", content: "hi" }],
        }),
      })
      expect(primaryStillLimitedRes.status).toBe(429)
      expect(calledUrls).toEqual([
        "https://primary.example/v1/chat/completions",
      ])

      // Once primary recovers while still in global cooldown, primary-only key succeeds on primary instead of hitting 403 on backup.
      primaryStatus = 200
      calledUrls.length = 0
      const primaryRecoveredRes = await app.request("/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer primary-only-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "shared-alias",
          messages: [{ role: "user", content: "hi" }],
        }),
      })
      expect(primaryRecoveredRes.status).toBe(200)
      expect(primaryRecoveredRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe(
        "primary",
      )
      expect(calledUrls).toEqual([
        "https://primary.example/v1/chat/completions",
      ])

      // Re-cool primary/m-chat; quota-capped key skips unpriced backup/m-chat and succeeds on priced primary/m-chat.
      upstreamCooldownTracker.recordFailure(
        "route:shared-alias",
        "primary/m-chat",
        { kind: "transient", status: 503 },
      )
      calledUrls.length = 0
      const quotaRes = await app.request("/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer quota-capped-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "shared-alias",
          messages: [{ role: "user", content: "hi" }],
        }),
      })
      expect(quotaRes.status).toBe(200)
      expect(quotaRes.headers.get(UPSTREAM_PROVIDER_HEADER)).toBe("primary")
      expect(calledUrls).toEqual([
        "https://primary.example/v1/chat/completions",
      ])

      // Quota-capped key with no priced candidates gets 403 model_pricing_unavailable without upstream calls.
      calledUrls.length = 0
      const unpricedRes = await app.request("/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer quota-capped-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "unpriced-alias",
          messages: [{ role: "user", content: "hi" }],
        }),
      })
      expect(unpricedRes.status).toBe(403)
      expect(await unpricedRes.json()).toMatchObject({
        error: { code: "model_pricing_unavailable" },
      })
      expect(calledUrls).toHaveLength(0)

      // Copilot target without provider prefix is normalized via findEndpointModel before permission filtering.
      state.models = {
        object: "list",
        data: [
          {
            id: "claude-sonnet-4.6",
            name: "Claude Sonnet 4.6",
            object: "model",
            vendor: "anthropic",
            version: "test",
            preview: false,
            model_picker_enabled: true,
            capabilities: {
              family: "claude",
              limits: {},
              object: "model_capabilities",
              supports: {},
              tokenizer: "o200k_base",
              type: "chat",
            },
          },
        ],
      }
      const { requestContext } = await import("~/lib/http/request-context")
      const copilotTried: Array<string> = []
      const copilotTracker = new UpstreamCooldownTracker()
      copilotTracker.recordFailure("route:copilot-alias", "claude-sonnet-4-6", {
        kind: "rate_limit",
        status: 429,
      })
      const copilotRes = await requestContext.run(
        {
          traceId: "copilot-filter-test",
          startTime: Date.now(),
          userAgent: "test",
          sessionAffinity: undefined,
          parentSessionId: undefined,
          apiKey: {
            id: "copilot-only",
            key: "copilot-only-key",
            allowedModels: ["github-copilot/claude-sonnet-4.6"],
          },
        },
        () =>
          executeWithModelTargetFailover({
            requestedModel: "copilot-alias",
            targets: ["claude-sonnet-4-6", "backup/m-chat"],
            tracker: copilotTracker,
            execute: (target) => {
              copilotTried.push(target)
              return Promise.resolve(Response.json({ target }))
            },
          }),
      )
      expect(copilotRes.targetModel).toBe("claude-sonnet-4-6")
      expect(copilotTried).toEqual(["claude-sonnet-4-6"])
    } finally {
      state.models = originalModels
    }
  })

  test("/v1/messages preserves claudeAutoModel mapping even when requested model uses array modelMappings", async () => {
    const { claudeAutoModelStopSequence, claudeAutoModelSystemPromptStart } =
      await import("~/services/execution/messages-preprocess")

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
