import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test"
import { Hono } from "hono"

import { installModelsDevCatalog } from "@copilot-api/runtime/catalog/models-dev-cache"
import { requestContext } from "~/lib/http/request-context"
import { copilotHeaders } from "@copilot-api/runtime/providers/api-config"
import type { ResolvedProviderConfig } from "@copilot-api/core/types/config"
import { state } from "@copilot-api/runtime/state"
import {
  closeUsageStore,
  createCopilotTokenUsageRecorder,
  normalizeOpenAIUsage,
  recordTokenUsageEvent,
  type TokenUsageDailySummary,
  type TokenUsageEventsPage,
  type TokenUsagePeriod,
  type TokenUsageSessionsPage,
  type TokenUsageSummary,
} from "~/lib/token-usage"
import {
  isPeakPricingTime,
  resolveTokenUsageCost,
  type TokenUsageCostInput,
} from "~/lib/token-usage/pricing"
import { traceIdMiddleware } from "~/lib/http/trace"
import { tokenUsageRoute } from "~/routes/token-usage/route"
import { translateToOpenAI } from "~/services/routing/translate-request"
import { buildCodexRequestHeaders } from "~/services/codex/create-responses"
import { buildProviderUpstreamHeaders } from "~/services/providers/provider-proxy"

import {
  modelsDevCatalogFixture,
  modelsDevProviderCatalogFixture,
} from "@copilot-api/runtime/testing/models-dev-catalog"

const DB_PATH_ENV = "COPILOT_API_SQLITE_DB_PATH"

beforeEach(async () => {
  installModelsDevCatalog(modelsDevProviderCatalogFixture)
  process.env[DB_PATH_ENV] = ":memory:"
  state.userName = "copilot-login"
  await closeUsageStore()
})

afterEach(async () => {
  await closeUsageStore()
  setSystemTime()
  state.userName = undefined
  Reflect.deleteProperty(process.env, DB_PATH_ENV)
})

function createTokenUsageApp(): Hono {
  const app = new Hono()
  app.use(traceIdMiddleware)
  app.route("/token-usage", tokenUsageRoute)
  app.route("/admin/token-usage", tokenUsageRoute)
  return app
}

function jwt(claims: unknown): string {
  return `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`
}

async function fetchEventsPage(pageSize = 20): Promise<TokenUsageEventsPage> {
  const response = await createTokenUsageApp().request(
    `/token-usage/events?period=today&page=1&page_size=${pageSize}`,
  )
  expect(response.status).toBe(200)
  return (await response.json()) as TokenUsageEventsPage
}

function localDate(
  year: number,
  month: number,
  day: number,
  hour = 12,
  minute = 0,
): Date {
  return new Date(year, month, day, hour, minute, 0, 0)
}

function localDateLabel(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

// Different UTC times verify cached prices do not use the former peak overrides.
const deepseekPeakTime = new Date("2026-09-14T02:00:00.000Z")
const deepseekOffPeakTime = new Date("2026-09-19T02:00:00.000Z")
const dashscopePeakTime = new Date("2026-09-14T00:30:00.000Z")
const dashscopeOffPeakTime = new Date("2026-09-14T15:00:00.000Z")

function buildPricedUsage(
  model: string,
  providerName: string,
): TokenUsageCostInput {
  return {
    cache_read_input_tokens: 2_000,
    input_tokens: 1_000,
    model,
    output_tokens: 3_000,
    providerName,
    source: "provider",
  }
}

describe("token usage storage", () => {
  test.each(["copilot", "provider"] as const)(
    "keeps sibling usage session ids separate with a shared cache key for %s",
    async (source) => {
      for (const sessionId of ["child-a", "child-b"]) {
        requestContext.run(
          {
            traceId: `trace-${sessionId}`,
            startTime: Date.now(),
            userAgent: "test",
            rootSessionId: "root",
            parentSessionId: "root",
            sessionAffinity: sessionId,
          },
          () => {
            const payload = {
              model: "gpt-test",
              max_tokens: 128,
              messages: [],
              metadata: {
                user_id: JSON.stringify({
                  session_id: `metadata-${sessionId}`,
                }),
              },
            }
            expect(translateToOpenAI(payload).prompt_cache_key).toBe("root")
            recordTokenUsageEvent({
              source,
              endpoint: "messages",
              model: payload.model,
              input_tokens: 10,
              fallbackSessionId: "interaction-session",
              providerName: source === "provider" ? "test-provider" : undefined,
            })
          },
        )
      }

      const page = await fetchEventsPage()
      expect(page.items.map((row) => row.session_id).sort()).toEqual([
        "child-a",
        "child-b",
      ])
    },
  )

  test.each([true, false])(
    "uses the trace root session when affinity is missing (metadata=%s)",
    async (withMetadata) => {
      requestContext.run(
        {
          traceId: "trace-child",
          startTime: Date.now(),
          userAgent: "test",
          rootSessionId: "root",
          parentSessionId: "root",
          sessionAffinity: undefined,
        },
        () => {
          const payload = {
            model: "gpt-test",
            max_tokens: 128,
            messages: [],
            metadata:
              withMetadata ?
                { user_id: JSON.stringify({ session_id: "metadata-child" }) }
              : undefined,
          }
          expect(translateToOpenAI(payload).prompt_cache_key).toBe("root")
          recordTokenUsageEvent({
            source: "copilot",
            endpoint: "messages",
            model: payload.model,
            input_tokens: 10,
            fallbackSessionId: "fallback-child",
          })
        },
      )

      const page = await fetchEventsPage()
      expect(page.items).toHaveLength(1)
      expect(page.items[0]?.session_id).toBe("root")
    },
  )

  test("normalizes OpenAI cache creation usage details", () => {
    expect(
      normalizeOpenAIUsage({
        completion_tokens: 10,
        prompt_tokens: 100,
        prompt_tokens_details: {
          cache_creation_input_tokens: 20,
          cached_tokens: 12,
        },
        total_tokens: 110,
      }),
    ).toEqual({
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 12,
      input_tokens: 68,
      output_tokens: 10,
      total_tokens: 110,
    })
  })

  test("records trace id and prefers x-session-affinity for session id", async () => {
    requestContext.run(
      {
        parentSessionId: undefined,
        sessionAffinity: "opencode-session",
        startTime: Date.now(),
        traceId: "trace-123",
        userAgent: "test",
      },
      () => {
        recordTokenUsageEvent({
          endpoint: "messages",
          input_tokens: 10,
          model: "gpt-test",
          output_tokens: 5,
          sessionId: "claude-session",
          source: "copilot",
        })
      },
    )

    const page = await fetchEventsPage()
    const row = page.items[0]
    expect(row.trace_id).toBe("trace-123")
    expect(row.session_id).toBe("opencode-session")
    expect(row.user_id).toBe("GitHub")
    const admin = await createTokenUsageApp().request(
      "/admin/token-usage/events",
    )
    expect(await admin.json()).toMatchObject({
      items: [{ user_id: "copilot-login" }],
    })
    expect(row.total_tokens).toBe(15)
  })

  test("uses an explicit session id outside a trace session", async () => {
    recordTokenUsageEvent({
      endpoint: "provider_messages",
      input_tokens: 12,
      model: "claude-test",
      output_tokens: 4,
      providerName: "anthropic",
      sessionId: "claude-session",
      source: "provider",
    })

    const page = await fetchEventsPage()
    const row = page.items[0]
    expect(typeof row.trace_id).toBe("string")
    expect(row.trace_id.length).toBeGreaterThan(0)
    expect(row.session_id).toBe("claude-session")
    expect(row.user_id).toBe("anthropic")
    expect(row.total_tokens).toBe(16)
  })

  test("settles each upstream call once when terminal and cleanup paths overlap", async () => {
    const options = { endpoint: "responses", model: "same-model" } as const
    const first = createCopilotTokenUsageRecorder(options)
    first({ input_tokens: 5 })
    first({ input_tokens: 5 })
    createCopilotTokenUsageRecorder(options)({ input_tokens: 7 })
    const page = await fetchEventsPage()
    expect(page.items.map((item) => item.input_tokens).sort()).toEqual([5, 7])
  })

  test("includes the dispatched Copilot account only in admin events", async () => {
    const app = createTokenUsageApp().get("/fixture", (c) => {
      const record = createCopilotTokenUsageRecorder({
        endpoint: "responses",
        model: "gpt-test",
      })
      copilotHeaders(state)
      state.userName = "signed-in-later"
      record({ input_tokens: 1 })
      return c.text("ok")
    })
    await app.request("/fixture")
    const admin = (await (
      await app.request("/admin/token-usage/events")
    ).json()) as TokenUsageEventsPage
    expect(admin.items[0]?.upstream_credential).toBe("github:copilot-login")
    expect((await fetchEventsPage()).items[0]).not.toHaveProperty(
      "upstream_credential",
    )
  })

  test("records and filters Codex account IDs across users", async () => {
    const namespace = "https://api.openai.com/auth"
    const userToken = (userId: string) =>
      jwt({ [namespace]: { chatgpt_user_id: userId } })
    const app = createTokenUsageApp().get("/fixture", (c) => {
      for (const [model, accessToken, accountId] of [
        ["first-user", userToken("one"), "workspace-id"],
        ["second-user", userToken("two"), "workspace-id"],
        ["other-workspace", userToken("one"), "other-workspace-id"],
      ]) {
        buildCodexRequestHeaders(new Headers(), { accessToken, accountId })
        recordTokenUsageEvent({
          endpoint: "responses",
          source: "provider",
          providerName: "codex",
          model,
          input_tokens: 1,
        })
      }
      return c.text("ok")
    })
    await app.request("/fixture")
    const admin = (await (
      await app.request("/admin/token-usage/events")
    ).json()) as TokenUsageEventsPage
    expect(
      Object.fromEntries(
        admin.items.map((item) => [item.model, item.upstream_credential]),
      ),
    ).toEqual({
      "first-user": "workspace-id",
      "second-user": "workspace-id",
      "other-workspace": "other-workspace-id",
    })
    const filter = new URLSearchParams({
      upstream_provider: "codex",
      upstream_credential: "workspace-id",
    })
    const filtered = (await (
      await app.request(`/admin/token-usage/events?${filter.toString()}`)
    ).json()) as TokenUsageEventsPage
    expect(filtered.items.map((item) => item.model).sort()).toEqual([
      "first-user",
      "second-user",
    ])
  })

  test("records an xAI subject and readable Entra IDs with a fallback for opaque tokens", async () => {
    const tenantId = "a4dbcaae-4154-4e44-9329-6226f21bbb10"
    const objectId = "a48226ae-810b-4211-83db-b4b8a25c4e54"
    const azure: ResolvedProviderConfig = {
      name: "foundry",
      type: "openai-responses",
      baseUrl: "https://foundry.example/openai",
      apiKey: "opaque-entra-token",
      authType: "azure-entra",
    }
    const app = createTokenUsageApp().get("/fixture", (c) => {
      const examples: Array<[string, ResolvedProviderConfig]> = [
        [
          "both-claims",
          {
            ...azure,
            apiKey: jwt({ oid: objectId.toUpperCase(), tid: tenantId }),
          },
        ],
        ["object-only", { ...azure, apiKey: jwt({ oid: objectId }) }],
        ["opaque", azure],
        ["invalid-payload", { ...azure, apiKey: "fixture.eA.fixture" }],
        ["wrong-shape", { ...azure, apiKey: jwt([]) }],
        [
          "unexpected-claim",
          { ...azure, apiKey: jwt({ oid: "not-an-object-id" }) },
        ],
        [
          "xai",
          {
            ...azure,
            name: "xai",
            authType: "oauth2",
            oauthAccountId: "xai-subject",
          },
        ],
        ["xai-unknown", { ...azure, name: "xai", authType: "oauth2" }],
        ["key-missing", { ...azure, authType: "authorization", apiKey: "" }],
      ]
      for (const [model, provider] of examples) {
        buildProviderUpstreamHeaders(provider, new Headers())
        recordTokenUsageEvent({
          endpoint: "responses",
          source: "provider",
          providerName: provider.name,
          model,
          input_tokens: 1,
        })
      }
      return c.text("ok")
    })
    await app.request("/fixture")
    const admin = (await (
      await app.request("/admin/token-usage/events")
    ).json()) as TokenUsageEventsPage
    expect(
      Object.fromEntries(
        admin.items.map((item) => [item.model, item.upstream_credential]),
      ),
    ).toEqual({
      "both-claims": `azure-entra:${tenantId}/${objectId}`,
      "object-only": `azure-entra:${objectId}`,
      opaque: "azure-entra",
      "invalid-payload": "azure-entra",
      "wrong-shape": "azure-entra",
      "unexpected-claim": "azure-entra",
      xai: "xai-subject",
      "xai-unknown": null,
      "key-missing": null,
    })
  })

  test("combines the upstream credential, period and client key filters in every admin usage view", async () => {
    const provider = "provider'one"
    const credential = "oauth2:subject'one"
    const record = (
      providerName: string,
      key: string,
      upstreamCredential: string | null,
      input_tokens = 1,
    ) =>
      recordTokenUsageEvent({
        source: "provider",
        endpoint: "responses",
        model: "gpt-test",
        sessionId: `session-${key}`,
        providerName,
        apiKey: { id: key },
        upstreamCredential,
        input_tokens,
      })
    setSystemTime(localDate(2026, 5, 1))
    record(provider, "team", credential)
    setSystemTime(localDate(2026, 5, 12))
    record(provider, "team", credential, 12)
    record(provider, "other-team", credential)
    record("another-provider", "team", credential)
    record(provider, "team", "oauth2:other-subject")
    record(provider, "team", null)
    record(provider, "team", "")
    record(provider, "team", "   ")

    const app = createTokenUsageApp()
    const query = new URLSearchParams({
      period: "last_7_days",
      api_key_id: "team",
      upstream_provider: provider,
      upstream_credential: credential,
    })
    const [summary, daily, events, sessions] = await Promise.all(
      ["", "/daily", "/events", "/sessions"].map(async (route) => {
        const response = await app.request(
          `/admin/token-usage${route}?${query.toString()}`,
        )
        expect(response.status).toBe(200)
        return await response.json()
      }),
    )
    expect(summary).toMatchObject({
      totals: { request_count: 1, input_tokens: 12 },
      upstreamCredentials: [
        { provider: "another-provider", credential },
        { provider, credential: "oauth2:other-subject" },
        { provider, credential },
      ],
    })
    expect(daily).toMatchObject(summary as TokenUsageSummary)
    const dailyUsage = daily as TokenUsageDailySummary
    expect(
      dailyUsage.days.reduce(
        (tokens, day) => tokens + day.totals.input_tokens,
        0,
      ),
    ).toBe(12)
    expect(events).toMatchObject({
      total: 1,
      items: [
        {
          provider_name: provider,
          upstream_credential: credential,
          api_key_id: "team",
        },
      ],
    })
    expect(sessions).toMatchObject({
      total: 1,
      items: [{ session_id: "session-team", input_tokens: 12 }],
    })

    query.set("period", "lifetime")
    const lifetime = await (
      await app.request(`/admin/token-usage?${query.toString()}`)
    ).json()
    expect(lifetime).toMatchObject({
      totals: { request_count: 2, input_tokens: 13 },
    })
    const publicSummary = await (
      await app.request(`/token-usage?${query.toString()}`)
    ).json()
    expect(publicSummary).toMatchObject({ totals: { request_count: 8 } })
    expect(publicSummary).not.toHaveProperty("upstreamCredentials")
    const publicDaily = await (
      await app.request(`/token-usage/daily?${query.toString()}`)
    ).json()
    expect(publicDaily).not.toHaveProperty("upstreamCredentials")
    expect(publicDaily).toMatchObject(publicSummary as TokenUsageSummary)
  })

  test("does not write zero-token usage events", async () => {
    recordTokenUsageEvent({
      endpoint: "chat_completions",
      input_tokens: 0,
      model: "gpt-test",
      output_tokens: 0,
      source: "copilot",
    })

    const response = await createTokenUsageApp().request(
      "/token-usage?period=today",
    )
    expect(response.status).toBe(200)
    const summary = (await response.json()) as TokenUsageSummary
    expect(summary.totals.request_count).toBe(0)
  })

  test("summarizes by model with total token and user fields", async () => {
    recordTokenUsageEvent({
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 2,
      endpoint: "chat_completions",
      input_tokens: 10,
      model: "gpt-a",
      output_tokens: 3,
      source: "copilot",
      total_nano_aiu: 1000,
    })
    recordTokenUsageEvent({
      cache_read_input_tokens: 4,
      endpoint: "responses",
      input_tokens: 20,
      model: "gpt-b",
      output_tokens: 6,
      source: "copilot",
      total_nano_aiu: 2500,
    })

    const response = await createTokenUsageApp().request(
      "/token-usage?period=today",
    )
    expect(response.status).toBe(200)

    const summary = (await response.json()) as TokenUsageSummary
    expect(summary.totals).toEqual({
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 6,
      costs: [
        {
          amount: 0.000000035,
          currency: "USD",
          total_cost_nanos: 35,
        },
      ],
      input_tokens: 30,
      output_tokens: 9,
      request_count: 2,
      total_nano_aiu: 3500,
      total_tokens: 46,
    })
    expect(summary.totals.total_tokens).toBe(46)
    expect(summary.totals.total_nano_aiu).toBe(3500)
    expect(summary.byModel).toHaveLength(2)
    expect(summary.byModel.every((row) => row.total_tokens > 0)).toBe(true)
    expect(summary.byModel.map((row) => row.total_nano_aiu)).toEqual([
      2500, 1000,
    ])
  })

  test("returns paginated usage events with user id", async () => {
    recordTokenUsageEvent({
      endpoint: "chat_completions",
      input_tokens: 10,
      model: "gpt-a",
      output_tokens: 2,
      source: "copilot",
      total_nano_aiu: 1200,
    })
    recordTokenUsageEvent({
      endpoint: "provider_messages",
      input_tokens: 20,
      model: "claude-a",
      output_tokens: 5,
      providerName: "anthropic",
      sessionId: "claude-session",
      source: "provider",
      traceId: "trace-provider",
    })

    const response = await createTokenUsageApp().request(
      "/token-usage/events?period=today&page=1&page_size=1",
    )
    expect(response.status).toBe(200)

    const page = (await response.json()) as TokenUsageEventsPage
    expect(page.total).toBe(2)
    expect(page.page).toBe(1)
    expect(page.page_size).toBe(1)
    expect(page.total_pages).toBe(2)
    expect(page.items).toHaveLength(1)
    expect(page.items[0]?.total_nano_aiu).toBe(null)
    expect(page.items[0]?.user_id).toBe("anthropic")
    expect(page.items[0]?.trace_id).toBe("trace-provider")
    expect(page.items[0]?.session_id).toBe("claude-session")
    expect(page.items[0]?.total_tokens).toBe(25)
  })

  test("calculates built-in Codex GPT-5.6 prices with cached input discount", async () => {
    const expectedCosts = [
      { model: "gpt-5.6-sol", totalCostNanos: 64_800_000 },
      { model: "gpt-5.6-terra", totalCostNanos: 38_400_000 },
      { model: "gpt-5.6-luna", totalCostNanos: 3_840_000 },
    ]

    for (const { model } of expectedCosts) {
      recordTokenUsageEvent({
        cache_read_input_tokens: 2_000,
        endpoint: "responses",
        input_tokens: 1_000,
        model,
        output_tokens: 3_000,
        providerName: "codex",
        source: "provider",
      })
    }

    const page = await fetchEventsPage(10)
    const costsByModel = new Map(
      page.items.map((item) => [item.model, item.cost]),
    )

    for (const { model, totalCostNanos } of expectedCosts) {
      const cost = costsByModel.get(model)
      expect(cost?.currency).toBe("USD")
      expect(cost?.source).toBe("builtin")
      expect(cost?.total_cost_nanos).toBe(totalCostNanos)
    }

    const response = await createTokenUsageApp().request(
      "/token-usage?period=today",
    )
    expect(response.status).toBe(200)
    const summary = (await response.json()) as TokenUsageSummary
    expect(summary.totals.costs).toEqual([
      {
        amount: 0.10704,
        currency: "USD",
        total_cost_nanos: 107_040_000,
      },
    ])
  })

  test("records provider-reported cost before configured pricing", async () => {
    recordTokenUsageEvent({
      cost: 0.0002928408,
      endpoint: "provider_messages",
      input_tokens: 853,
      model: "claude-sonnet-4",
      output_tokens: 284,
      pricing: {
        input: 100,
        output: 100,
      },
      pricingCurrency: "USD",
      providerName: "openrouter",
      source: "provider",
    })

    const page = await fetchEventsPage()
    expect(page.items[0]?.cost).toEqual({
      amount: 0.000292841,
      currency: "USD",
      source: "upstream",
      total_cost_nanos: 292_841,
    })
  })

  test("uses configured pricing for providers outside the reported-cost list", () => {
    expect(
      resolveTokenUsageCost({
        cost: 0.0002928408,
        input_tokens: 10,
        model: "custom-model",
        output_tokens: 5,
        pricing: {
          input: 1,
          output: 2,
        },
        pricingCurrency: "CNY",
        providerName: "anthropic",
        source: "provider",
      }),
    ).toEqual({
      currency: "CNY",
      source: "config",
      total_cost_nanos: 20_000,
    })
  })

  test.each([0, 0.125])(
    "estimates OpenCode Go usage locally when the reported cost is %s",
    async (cost) => {
      installModelsDevCatalog(modelsDevCatalogFixture)
      recordTokenUsageEvent({
        source: "provider",
        providerName: "opencode-go",
        endpoint: "responses",
        model: "deepseek-v4.1-flash",
        ...normalizeOpenAIUsage({
          cost,
          prompt_tokens: 307_189,
          prompt_tokens_details: { cached_tokens: 3_584 },
          completion_tokens: 375,
        }),
      })
      expect((await fetchEventsPage()).items[0]?.cost).toMatchObject({
        currency: "USD",
        source: "builtin",
        total_cost_nanos: 45_776_502,
      })
    },
  )

  test("keeps GPT-5.6 Terra and Luna standard prices above 272K", () => {
    const expectedCosts = [
      { model: "gpt-5.6-terra", totalCostNanos: 582_400_000 },
      { model: "gpt-5.6-luna", totalCostNanos: 58_240_000 },
    ]

    for (const { model, totalCostNanos } of expectedCosts) {
      expect(
        resolveTokenUsageCost({
          cache_read_input_tokens: 2_000,
          input_tokens: 273_000,
          model,
          output_tokens: 3_000,
          providerName: "codex",
          source: "provider",
        }),
      ).toEqual({
        currency: "USD",
        source: "builtin",
        total_cost_nanos: totalCostNanos,
      })
    }
  })

  test("keeps GPT-6.1 Sol prices flat across the 272K boundary", () => {
    for (const { inputTokens, totalCostNanos } of [
      { inputTokens: 269_999, totalCostNanos: 570_198_000 },
      { inputTokens: 270_000, totalCostNanos: 570_200_000 },
      { inputTokens: 270_001, totalCostNanos: 570_202_000 },
      { inputTokens: 400_000, totalCostNanos: 830_200_000 },
    ]) {
      expect(
        resolveTokenUsageCost({
          cache_read_input_tokens: 2_000,
          input_tokens: inputTokens,
          model: "gpt-6.1-sol",
          output_tokens: 3_000,
          providerName: "codex",
          source: "provider",
        }),
      ).toEqual({
        currency: "USD",
        source: "builtin",
        total_cost_nanos: totalCostNanos,
      })
    }
  })

  test("keeps GPT-6.1 Terra prices flat across the 272K boundary", () => {
    for (const { inputTokens, totalCostNanos } of [
      { inputTokens: 269_999, totalCostNanos: 285_099_000 },
      { inputTokens: 270_000, totalCostNanos: 285_100_000 },
      { inputTokens: 270_001, totalCostNanos: 285_101_000 },
      { inputTokens: 400_000, totalCostNanos: 415_100_000 },
    ]) {
      expect(
        resolveTokenUsageCost({
          cache_read_input_tokens: 2_000,
          input_tokens: inputTokens,
          model: "gpt-6.1-terra",
          output_tokens: 3_000,
          providerName: "codex",
          source: "provider",
        }),
      ).toEqual({
        currency: "USD",
        source: "builtin",
        total_cost_nanos: totalCostNanos,
      })
    }
  })

  test("prices DashScope Qwen3.8 Max from the cached USD catalog", () => {
    expect(
      resolveTokenUsageCost({
        cache_creation_input_tokens: 1_000,
        cache_read_input_tokens: 2_000,
        input_tokens: 1_000,
        model: "qwen3.8-max",
        output_tokens: 3_000,
        providerName: "dashscope",
        source: "provider",
      }),
    ).toEqual({
      currency: "USD",
      source: "models.dev",
      total_cost_nanos: 20_500_000,
    })
  })

  test("prices DashScope DeepSeek from the catalog without static peak overrides", () => {
    const usage = buildPricedUsage("deepseek-v4.1-flash", "dashscope")

    expect(resolveTokenUsageCost({ ...usage, at: dashscopePeakTime })).toEqual({
      currency: "USD",
      source: "models.dev",
      total_cost_nanos: 1_956_000,
    })
    expect(
      resolveTokenUsageCost({ ...usage, at: dashscopeOffPeakTime }),
    ).toEqual({
      currency: "USD",
      source: "models.dev",
      total_cost_nanos: 1_956_000,
    })
  })

  test("prices DeepSeek models from models.dev in USD without static peak overrides", () => {
    const expectedCosts = [
      {
        model: "deepseek-flash",
        offPeakCostNanos: 1_956_000,
        peakCostNanos: 1_956_000,
      },
      {
        model: "deepseek-v4-pro",
        offPeakCostNanos: 6_644_000,
        peakCostNanos: 6_644_000,
      },
    ]

    for (const expected of expectedCosts) {
      const usage = buildPricedUsage(expected.model, "deepseek")

      expect(resolveTokenUsageCost({ ...usage, at: deepseekPeakTime })).toEqual(
        {
          currency: "USD",
          source: "models.dev",
          total_cost_nanos: expected.peakCostNanos,
        },
      )
      expect(
        resolveTokenUsageCost({ ...usage, at: deepseekOffPeakTime }),
      ).toEqual({
        currency: "USD",
        source: "models.dev",
        total_cost_nanos: expected.offPeakCostNanos,
      })
    }
  })

  test("prices OpenCode Go models from the models.dev catalog in USD", () => {
    installModelsDevCatalog(modelsDevCatalogFixture)
    const expectedCosts = [
      {
        model: "deepseek-v4.1-flash",
        offPeakCostNanos: 1_956_000,
        peakCostNanos: 1_956_000,
      },
      {
        model: "deepseek-v4-pro",
        offPeakCostNanos: 6_644_000,
        peakCostNanos: 6_644_000,
      },
    ]

    for (const expected of expectedCosts) {
      const usage = buildPricedUsage(expected.model, "opencode-go")

      expect(resolveTokenUsageCost({ ...usage, at: deepseekPeakTime })).toEqual(
        {
          currency: "USD",
          source: "builtin",
          total_cost_nanos: expected.peakCostNanos,
        },
      )
      expect(
        resolveTokenUsageCost({ ...usage, at: deepseekOffPeakTime }),
      ).toEqual({
        currency: "USD",
        source: "builtin",
        total_cost_nanos: expected.offPeakCostNanos,
      })
    }
  })

  test("supports configured weekday and daily peak windows in UTC", () => {
    const weekdayWindows = [
      { startMinuteUtc: 60, endMinuteUtc: 240, weekdays: [1, 2, 3, 4, 5] },
    ]
    const dailyWindows = [{ startMinuteUtc: 0, endMinuteUtc: 840 }]
    expect(
      isPeakPricingTime(weekdayWindows, new Date("2026-09-18T00:59:00Z")),
    ).toBe(false)
    expect(
      isPeakPricingTime(weekdayWindows, new Date("2026-09-18T01:00:00Z")),
    ).toBe(true)
    expect(
      isPeakPricingTime(weekdayWindows, new Date("2026-09-18T03:59:00Z")),
    ).toBe(true)
    expect(
      isPeakPricingTime(weekdayWindows, new Date("2026-09-18T04:00:00Z")),
    ).toBe(false)
    expect(
      isPeakPricingTime(weekdayWindows, new Date("2026-09-19T02:00:00Z")),
    ).toBe(false)
    expect(
      isPeakPricingTime(dailyWindows, new Date("2026-09-19T13:59:00Z")),
    ).toBe(true)
    expect(
      isPeakPricingTime(dailyWindows, new Date("2026-09-19T14:00:00Z")),
    ).toBe(false)
  })

  test("ignores off-peak prices when no peak window is configured", () => {
    expect(
      resolveTokenUsageCost({
        at: deepseekOffPeakTime,
        input_tokens: 1_000,
        model: "custom-model",
        output_tokens: 1_000,
        pricing: {
          input: 1,
          offPeak: {
            input: 0.1,
            output: 0.2,
          },
          output: 2,
        },
        pricingCurrency: "USD",
        providerName: "anthropic",
        source: "provider",
      }),
    ).toEqual({
      currency: "USD",
      source: "config",
      total_cost_nanos: 3_000_000,
    })
  })

  test("records DeepSeek costs from the cached models.dev catalog", async () => {
    setSystemTime(deepseekOffPeakTime)
    recordTokenUsageEvent({
      cache_read_input_tokens: 2_000,
      endpoint: "provider_messages",
      input_tokens: 1_000,
      model: "deepseek-flash",
      output_tokens: 3_000,
      providerName: "deepseek",
      source: "provider",
    })

    const page = await fetchEventsPage()
    expect(page.items[0]?.cost).toEqual({
      amount: 0.001956,
      currency: "USD",
      source: "models.dev",
      total_cost_nanos: 1_956_000,
    })
  })

  test("uses cached Kimi pricing in USD for Kimi and DashScope", () => {
    installModelsDevCatalog({
      ...modelsDevProviderCatalogFixture,
      "kimi-code-plan-cn": {
        models: Object.fromEntries(
          ["k3", "k3-256k"].map((id) => [
            id,
            { id, cost: { input: 3, output: 15, cache_read: 0.3 } },
          ]),
        ),
      },
    })
    const expectedCosts = [
      {
        currency: "USD",
        model: "k3",
        providerName: "kimi",
        totalCostNanos: 48_600_000,
      },
      {
        currency: "USD",
        model: "k3-256k",
        providerName: "kimi",
        totalCostNanos: 48_600_000,
      },
      {
        currency: "USD",
        model: "kimi-k3",
        providerName: "dashscope",
        totalCostNanos: 48_600_000,
      },
    ]

    for (const expected of expectedCosts) {
      expect(
        resolveTokenUsageCost({
          cache_read_input_tokens: 2_000,
          input_tokens: 1_000,
          model: expected.model,
          output_tokens: 3_000,
          providerName: expected.providerName,
          source: "provider",
        }),
      ).toEqual({
        currency: expected.currency,
        source: "models.dev",
        total_cost_nanos: expected.totalCostNanos,
      })
    }
    expect(
      resolveTokenUsageCost(buildPricedUsage("kimi/kimi-k3", "dashscope")),
    ).toBeNull()
  })

  test("only falls back to interaction id when no real session id exists", async () => {
    const recordWithFallback = createCopilotTokenUsageRecorder({
      endpoint: "responses",
      fallbackSessionId: "interaction-session",
      model: "gpt-test",
    })
    const recordWithRealSession = createCopilotTokenUsageRecorder({
      endpoint: "responses",
      fallbackSessionId: "ignored-interaction-session",
      model: "gpt-test",
      sessionId: "real-session",
    })

    recordWithFallback({
      input_tokens: 5,
    })
    recordWithRealSession({
      input_tokens: 7,
    })

    const page = await fetchEventsPage(10)
    expect(page.items).toHaveLength(2)
    expect(page.items[0]?.session_id).toBe("real-session")
    expect(page.items[1]?.session_id).toBe("interaction-session")
  })

  test("supports calendar-to-date and lifetime periods", async () => {
    const outside = localDate(2026, 3, 30, 23)
    const monthStart = localDate(2026, 4, 1, 0)
    const weekEvent = localDate(2026, 4, 12)
    const now = localDate(2026, 4, 15, 15, 30)

    setSystemTime(outside)
    recordTokenUsageEvent({
      endpoint: "responses",
      input_tokens: 1,
      model: "outside",
      source: "copilot",
    })
    setSystemTime(monthStart)
    recordTokenUsageEvent({
      endpoint: "responses",
      input_tokens: 2,
      model: "month-start",
      source: "copilot",
    })
    setSystemTime(weekEvent)
    recordTokenUsageEvent({
      endpoint: "responses",
      input_tokens: 4,
      model: "week-event",
      source: "copilot",
    })
    setSystemTime(now)
    recordTokenUsageEvent({
      endpoint: "responses",
      input_tokens: 8,
      model: "now",
      source: "copilot",
    })
    setSystemTime(localDate(2026, 4, 15, 18))
    recordTokenUsageEvent({
      endpoint: "responses",
      input_tokens: 16,
      model: "future",
      source: "copilot",
    })
    setSystemTime(now)

    const app = createTokenUsageApp()
    const summary = async (period: string) => {
      const response = await app.request(`/token-usage?period=${period}`)
      expect(response.status).toBe(200)
      return (await response.json()) as TokenUsageSummary
    }
    const week = await summary("this_week")
    expect(week.range.start_ms).toBe(localDate(2026, 4, 11, 0).getTime())
    expect(week.range.end_ms).toBe(now.getTime() + 1)
    expect(week.totals.input_tokens).toBe(12)
    const month = await summary("this_month")
    expect(month.range.start_ms).toBe(monthStart.getTime())
    expect(month.range.end_ms).toBe(now.getTime() + 1)
    expect(month.totals.input_tokens).toBe(14)
    const lifetime = await summary("lifetime")
    expect(lifetime.range.start_ms).toBe(outside.getTime())
    expect(lifetime.range.end_ms).toBe(now.getTime() + 1)
    expect(lifetime.totals.input_tokens).toBe(15)

    const dailyResponse = await app.request(
      "/token-usage/daily?period=this_week",
    )
    const daily = (await dailyResponse.json()) as TokenUsageDailySummary
    expect(daily.days).toHaveLength(5)
    expect(daily.days[1]?.totals.input_tokens).toBe(4)
    expect(daily.days[4]?.totals.input_tokens).toBe(8)

    const monthDailyResponse = await app.request(
      "/token-usage/daily?period=this_month",
    )
    const monthDaily =
      (await monthDailyResponse.json()) as TokenUsageDailySummary
    expect(monthDaily.days).toHaveLength(15)
    expect(monthDaily.days[0]?.totals.input_tokens).toBe(2)

    const eventsResponse = await app.request(
      "/token-usage/events?period=lifetime",
    )
    const events = (await eventsResponse.json()) as TokenUsageEventsPage
    expect(events.total).toBe(4)
  })

  test("buckets daily usage by runtime local days when SQLite uses another timezone", async () => {
    // Changing TZ at runtime moves the JavaScript timezone but not SQLite's
    // 'localtime', reproducing hosts where the two disagree.
    const originalTz = process.env.TZ
    const originalZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    process.env.TZ = "Pacific/Kiritimati"
    try {
      setSystemTime(localDate(2026, 4, 1, 0))
      recordTokenUsageEvent({
        endpoint: "responses",
        input_tokens: 3,
        model: "day-start",
        source: "copilot",
      })
      setSystemTime(localDate(2026, 4, 2))

      const response = await createTokenUsageApp().request(
        "/token-usage/daily?period=this_month",
      )
      const daily = (await response.json()) as TokenUsageDailySummary

      expect(daily.days.map((day) => day.date)).toEqual([
        "2026-05-01",
        "2026-05-02",
      ])
      expect(daily.days[0]?.totals.input_tokens).toBe(3)
      expect(daily.days[0]?.byModel.map((model) => model.model)).toEqual([
        "day-start",
      ])
    } finally {
      // Deleting TZ alone keeps the current zone, so restore it explicitly.
      process.env.TZ = originalTz ?? originalZone
      if (originalTz === undefined) Reflect.deleteProperty(process.env, "TZ")
    }
  })

  test("returns an empty lifetime range when there are no events", async () => {
    setSystemTime(localDate(2026, 4, 15))
    const app = createTokenUsageApp()
    const summaryResponse = await app.request("/token-usage?period=lifetime")
    const dailyResponse = await app.request(
      "/token-usage/daily?period=lifetime",
    )
    const summary = (await summaryResponse.json()) as TokenUsageSummary
    const daily = (await dailyResponse.json()) as TokenUsageDailySummary

    expect(summary.range.start_ms).toBe(summary.range.end_ms)
    expect(summary.totals.request_count).toBe(0)
    expect(daily.range.start_ms).toBe(daily.range.end_ms)
    expect(daily.days).toEqual([])
  })

  test("maps legacy period names to the renamed periods", async () => {
    const now = localDate(2026, 4, 15, 15, 30)
    setSystemTime(now)
    const app = createTokenUsageApp()
    const legacyPeriods: Array<[string, TokenUsagePeriod]> = [
      ["day", "today"],
      ["week", "last_7_days"],
      ["month", "last_30_days"],
    ]

    for (const [legacy, expected] of legacyPeriods) {
      const response = await app.request(`/token-usage?period=${legacy}`)
      expect(response.status).toBe(200)
      const summary = (await response.json()) as TokenUsageSummary
      expect(summary.period).toBe(expected)
      expect(summary.range.end_ms).toBe(now.getTime() + 1)
    }

    const weekResponse = await app.request("/token-usage?period=week")
    const weekSummary = (await weekResponse.json()) as TokenUsageSummary
    expect(weekSummary.range.start_ms).toBe(localDate(2026, 4, 9, 0).getTime())
  })

  test("returns daily token usage buckets by model with total tokens", async () => {
    setSystemTime(localDate(2026, 4, 8))
    recordTokenUsageEvent({
      endpoint: "chat_completions",
      input_tokens: 999,
      model: "outside-week",
      output_tokens: 1,
      source: "copilot",
    })

    setSystemTime(localDate(2026, 4, 12, 10))
    recordTokenUsageEvent({
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 2,
      endpoint: "chat_completions",
      input_tokens: 10,
      model: "gpt-a",
      output_tokens: 3,
      source: "copilot",
      total_nano_aiu: 100,
    })
    recordTokenUsageEvent({
      cache_read_input_tokens: 4,
      endpoint: "responses",
      input_tokens: 20,
      model: "gpt-b",
      output_tokens: 5,
      source: "copilot",
      total_nano_aiu: 200,
    })

    setSystemTime(localDate(2026, 4, 14, 9))
    recordTokenUsageEvent({
      endpoint: "messages",
      input_tokens: 6,
      model: "gpt-a",
      output_tokens: 4,
      source: "copilot",
      total_nano_aiu: 300,
      total_tokens: 100,
    })

    setSystemTime(localDate(2026, 4, 15))
    const response = await createTokenUsageApp().request(
      "/token-usage/daily?period=last_7_days",
    )
    expect(response.status).toBe(200)

    const daily = (await response.json()) as TokenUsageDailySummary
    expect(daily.period).toBe("last_7_days")
    expect(daily.days).toHaveLength(7)
    expect(daily.totals).toEqual({
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 6,
      costs: [
        {
          amount: 0.000000006,
          currency: "USD",
          total_cost_nanos: 6,
        },
      ],
      input_tokens: 36,
      output_tokens: 12,
      request_count: 3,
      total_nano_aiu: 600,
      total_tokens: 145,
    })
    expect(daily.byModel.map((model) => model.model)).toEqual([
      "gpt-a",
      "gpt-b",
    ])
    expect(daily.byModel[0]?.total_tokens).toBe(116)
    expect(daily.byModel[0]?.total_nano_aiu).toBe(400)

    const firstDay = daily.days[0]
    expect(firstDay?.date).toBe(localDateLabel(localDate(2026, 4, 9)))
    expect(firstDay?.totals.total_tokens).toBe(0)

    const may12 = daily.days.find(
      (day) => day.date === localDateLabel(localDate(2026, 4, 12)),
    )
    expect(may12?.totals).toEqual({
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 6,
      costs: [
        {
          amount: 0.000000003,
          currency: "USD",
          total_cost_nanos: 3,
        },
      ],
      input_tokens: 30,
      output_tokens: 8,
      request_count: 2,
      total_nano_aiu: 300,
      total_tokens: 45,
    })
    expect(may12?.byModel.map((model) => model.model)).toEqual([
      "gpt-b",
      "gpt-a",
    ])

    const may14 = daily.days.find(
      (day) => day.date === localDateLabel(localDate(2026, 4, 14)),
    )
    expect(may14?.totals.total_tokens).toBe(100)
    expect(may14?.byModel[0]?.model).toBe("gpt-a")
    expect(may14?.byModel[0]?.total_tokens).toBe(100)
  })

  test("returns empty daily buckets and falls back invalid period to today", async () => {
    setSystemTime(localDate(2026, 4, 15))
    const response = await createTokenUsageApp().request(
      "/token-usage/daily?period=invalid",
    )
    expect(response.status).toBe(200)

    const daily = (await response.json()) as TokenUsageDailySummary
    expect(daily.period).toBe("today")
    expect(daily.days).toHaveLength(1)
    expect(daily.days[0]?.date).toBe(localDateLabel(localDate(2026, 4, 15)))
    expect(daily.days[0]?.totals.total_tokens).toBe(0)
    expect(daily.byModel).toEqual([])
    expect(daily.totals.request_count).toBe(0)
  })
})

describe("token usage sessions page", () => {
  test("aggregates per session and paginates on the server", async () => {
    for (const [sessionId, tokens] of [
      ["session-a", 10],
      ["session-a", 20],
      ["session-b", 5],
      ["session-c", 50],
    ] as const) {
      recordTokenUsageEvent({
        endpoint: "messages",
        input_tokens: tokens,
        model: "gpt-test",
        output_tokens: 0,
        sessionId,
        source: "copilot",
      })
    }

    const fetchPage = async (page: number) => {
      const response = await createTokenUsageApp().request(
        `/token-usage/sessions?period=today&page=${page}&page_size=2`,
      )
      expect(response.status).toBe(200)
      return (await response.json()) as TokenUsageSessionsPage
    }

    const first = await fetchPage(1)
    expect(first.total).toBe(3)
    expect(first.total_pages).toBe(2)
    expect(
      first.items.map((row) => [
        row.session_id,
        row.request_count,
        row.total_tokens,
      ]),
    ).toEqual([
      ["session-c", 1, 50],
      ["session-a", 2, 30],
    ])

    const second = await fetchPage(2)
    expect(second.items.map((row) => row.session_id)).toEqual(["session-b"])
    expect((await fetchPage(3)).items).toEqual([])
  })
})
