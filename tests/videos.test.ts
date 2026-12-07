import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createConsola } from "consola"
import { Hono } from "hono"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  invalidateConfigCache,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { requestContext } from "~/lib/http/request-context"
import { getCredentialSlotId } from "@copilot-api/runtime/providers/upstream-cooldown"
import {
  getProviderUpstreamCredential,
  selectProviderConfigByUpstreamCredential,
} from "@copilot-api/runtime/providers/upstream-credential"
import { observeHttpQuota } from "~/lib/providers/upstream-quota-cooldown"
import { openSqliteDatabase } from "~/lib/storage/sqlite"
import { state } from "@copilot-api/runtime/state"
import {
  closeUsageStore,
  getTokenUsageDailySummary,
  getTokenUsageEventsPage,
  getTokenUsageSessionsPage,
  getTokenUsageSummary,
  pruneTokenUsageEvents,
  recordTokenUsageEvent,
} from "~/lib/token-usage"
import { xaiUsdTicksToCost } from "~/lib/token-usage/pricing"
import {
  getApiKeyQuotaUsage,
  saveVideoUsageJob,
  startVideoUsageSettlement,
} from "~/lib/token-usage/store"
import { recordVideoResultUsage } from "~/lib/token-usage/videos"
import { getVideoUsageJob } from "~/lib/video-settlement"
import { videoRouteDependencies, videoRoutes } from "~/routes/videos/route"
import { createServer } from "~/server"
import {
  settlePendingVideoUsage,
  videoUsageSettlementDependencies,
} from "~/services/xai/video-usage-settlement"
import { forwardXaiVideos, XaiVideosRequestError } from "~/services/xai/videos"

const model = "xai/grok-imagine-video-1.5"
const originalFetch = globalThis.fetch
const originalConfigPath = PATHS.CONFIG_PATH
const originalDependencies = { ...videoRouteDependencies }
const originalSettlementDependencies = { ...videoUsageSettlementDependencies }
const originalDbPath = process.env.COPILOT_API_SQLITE_DB_PATH
const originalVerbose = state.verbose
const fetchMock = mock(
  (_input: Parameters<typeof fetch>[0], _init?: RequestInit) =>
    Promise.resolve(Response.json({ request_id: "video-job" })),
)
const resolveProviderMock = mock((_name: string) =>
  Promise.resolve<ResolvedProviderConfig | null>(providerConfig),
)
let providerConfig: ResolvedProviderConfig
let tempDir: string
const doneResult = {
  status: "done",
  video: {
    url: "https://vidgen.x.ai/clip.mp4",
    duration: 8,
    respect_moderation: true,
  },
  model: "grok-imagine-video-1.5",
  usage: { cost_in_usd_ticks: 11_300_000_000 },
  progress: 100,
}

const events = () =>
  getTokenUsageEventsPage({ period: "today", page: 1, pageSize: 20 })

function writeConfig(upstreamTransport: Record<string, number> = {}): void {
  fs.writeFileSync(PATHS.CONFIG_PATH, JSON.stringify({ upstreamTransport }))
  invalidateConfigCache()
}

function createApp() {
  const app = new Hono()
  app.route("/videos", videoRoutes)
  app.route("/v1/videos", videoRoutes)
  return app
}

function getUpstreamUrl(callIndex: number): string {
  const input = fetchMock.mock.calls[callIndex][0]
  return input instanceof Request ? input.url : input.toString()
}

function generate(
  payload: unknown = { model, prompt: "A paper boat on a lake" },
  signal?: AbortSignal,
) {
  return createApp().request("/v1/videos/generations", {
    method: "POST",
    body: JSON.stringify(payload),
    signal,
  })
}

beforeEach(async () => {
  await closeUsageStore()
  process.env.COPILOT_API_SQLITE_DB_PATH = ":memory:"
  state.verbose = false
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-videos-"))
  PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
  writeConfig()
  providerConfig = {
    name: "xai",
    type: "openai-responses",
    baseUrl: "https://api.x.ai",
    apiKey: "xai-key",
    authType: "authorization",
  }
  videoRouteDependencies.resolveMappedModel = (value) => value
  resolveProviderMock.mockReset()
  resolveProviderMock.mockImplementation(() => Promise.resolve(providerConfig))
  videoRouteDependencies.resolveProviderConfig = resolveProviderMock
  videoUsageSettlementDependencies.resolveProviderConfig = resolveProviderMock
  fetchMock.mockReset()
  fetchMock.mockImplementation(() =>
    Promise.resolve(Response.json({ request_id: "video-job" })),
  )
  globalThis.fetch = Object.assign(fetchMock, { preconnect: () => {} })
})

afterEach(async () => {
  await closeUsageStore()
  if (originalDbPath === undefined)
    Reflect.deleteProperty(process.env, "COPILOT_API_SQLITE_DB_PATH")
  else process.env.COPILOT_API_SQLITE_DB_PATH = originalDbPath
  state.verbose = originalVerbose
  globalThis.fetch = originalFetch
  Object.assign(videoRouteDependencies, originalDependencies)
  Object.assign(
    videoUsageSettlementDependencies,
    originalSettlementDependencies,
  )
  PATHS.CONFIG_PATH = originalConfigPath
  invalidateConfigCache()
  if (!tempDir.startsWith(path.join(os.tmpdir(), "copilot-api-videos-"))) {
    throw new Error("Invalid test directory")
  }
  Bun.gc(true)
  await fs.promises.rm(tempDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 20,
  })
})

describe("video routes", () => {
  test("persists usage while shutdown drains the video poll and SQLite writes", async () => {
    const previousInline = process.env.COPILOT_API_SQLITE_INLINE
    process.env.COPILOT_API_SQLITE_INLINE = "0"
    try {
      const dbPath = path.join(tempDir, "shutdown-usage.sqlite")
      process.env.COPILOT_API_SQLITE_DB_PATH = dbPath
      const apiKey = { id: "owner", key: "fixture-key" }
      const job = {
        provider_name: "xai",
        request_id: "video-job",
        api_key_id: apiKey.id,
        api_key_name: null,
        model: doneResult.model,
        trace_id: "video-trace",
        session_id: "video-session",
        settled: 0,
        next_poll_at_ms: null,
      }
      await saveVideoUsageJob(job)

      const locker = await openSqliteDatabase(dbPath)
      locker.exec("BEGIN IMMEDIATE")
      const finishPoll = Promise.withResolvers<void>()
      const usageRecorded = Promise.withResolvers<void>()
      startVideoUsageSettlement(async () => {
        await finishPoll.promise
        try {
          await recordVideoResultUsage(Response.json(doneResult), {
            providerConfig,
            requestId: job.request_id,
            defaultModel: job.model,
            job,
          })
        } finally {
          usageRecorded.resolve()
        }
      })

      const closing = closeUsageStore()
      try {
        finishPoll.resolve()
        await usageRecorded.promise
        // The video write stays queued while the store drains its worker.
        await Bun.sleep(20)
        recordTokenUsageEvent({
          source: "provider",
          endpoint: "responses",
          providerName: "xai",
          model: "grok-4",
          apiKey,
          cost: 0.25,
        })
      } finally {
        locker.exec("COMMIT")
        locker.close?.()
        await closing
      }

      expect((await events()).total).toBe(2)
      expect((await getApiKeyQuotaUsage(apiKey)).usedAmount).toBe(1.38)
    } finally {
      await closeUsageStore()
      if (previousInline === undefined)
        delete process.env.COPILOT_API_SQLITE_INLINE
      else process.env.COPILOT_API_SQLITE_INLINE = previousInline
    }
  })

  test("settles persisted video jobs after restart and charges results once after history pruning", async () => {
    process.env.COPILOT_API_SQLITE_DB_PATH = path.join(
      tempDir,
      "key-video.sqlite",
    )
    const key = {
      id: "owner",
      key: "secret",
      quota: { period: "lifetime" as const, amount: 10 },
    }
    const run = <T>(apiKey: typeof key, callback: () => T): T =>
      requestContext.run(
        {
          apiKey,
          traceId: "video-key",
          startTime: Date.now(),
          userAgent: "video-client",
          sessionAffinity: undefined,
          parentSessionId: undefined,
        },
        callback,
      )
    await getApiKeyQuotaUsage(key)
    expect((await run(key, () => generate())).status).toBe(200)
    expect(
      (
        await run({ ...key, id: "other" }, () =>
          createApp().request("/v1/videos/video-job"),
        )
      ).status,
    ).toBe(403)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const pollTime = Date.now() + 10_000
    const signal = new AbortController().signal
    fetchMock.mockResolvedValueOnce(Response.json({ status: "pending" }))
    await settlePendingVideoUsage(signal, pollTime)
    expect((await getApiKeyQuotaUsage(key)).usedAmount).toBe(0)
    await closeUsageStore()

    providerConfig.apiKey = "rotated-xai-key"
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json(doneResult)),
    )
    await settlePendingVideoUsage(signal, pollTime + 60_000)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(await getApiKeyQuotaUsage(key)).toMatchObject({
      usedAmount: 1.13,
      remainingAmount: 8.87,
    })
    expect((await events()).items).toMatchObject([
      {
        api_key_id: "owner",
        trace_id: "video-key",
        upstream_credential: getCredentialSlotId("xai-key"),
      },
    ])
    await pruneTokenUsageEvents({
      nowMs: Date.now() + 2 * 86_400_000,
      retentionDays: 1,
    })
    expect((await events()).items).toHaveLength(0)

    for (let i = 0; i < 3; i++)
      expect(
        (await run(key, () => createApp().request("/v1/videos/video-job")))
          .status,
      ).toBe(200)
    expect(await getApiKeyQuotaUsage(key)).toMatchObject({
      usedAmount: 1.13,
      remainingAmount: 8.87,
    })
    await closeUsageStore()
    expect((await getApiKeyQuotaUsage(key)).usedAmount).toBe(1.13)
    expect((await events()).items).toHaveLength(0)
  })

  test("records the video generation credential without a gateway API key", async () => {
    const app = createServer()
    const generation = await app.request("/v1/videos/generations", {
      method: "POST",
      body: JSON.stringify({ model, prompt: "A paper boat" }),
    })
    expect(generation.status).toBe(200)
    await settlePendingVideoUsage(
      new AbortController().signal,
      Date.now() + 60_000,
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)

    providerConfig.apiKey = "different-poll-key"
    fetchMock.mockResolvedValueOnce(Response.json(doneResult))
    expect((await app.request("/v1/videos/video-job")).status).toBe(200)
    expect((await events()).items).toMatchObject([
      { api_key_id: null, upstream_credential: getCredentialSlotId("xai-key") },
    ])
  })

  test("resumes settlement for jobs stored in legacy pending usage events", async () => {
    process.env.COPILOT_API_SQLITE_DB_PATH = path.join(
      tempDir,
      "legacy-video.sqlite",
    )
    const key = { id: "legacy-owner", key: "test-key" }
    requestContext.run(
      {
        apiKey: key,
        traceId: "legacy-video",
        startTime: Date.now(),
        userAgent: "",
        sessionAffinity: "legacy-video-session",
        parentSessionId: undefined,
      },
      () =>
        recordTokenUsageEvent({
          source: "provider",
          providerName: "xai",
          endpoint: "videos_generations",
          model: doneResult.model,
          cost: 0,
          upstreamRequestId: "pending:legacy-job",
        }),
    )
    await closeUsageStore()
    fetchMock.mockResolvedValueOnce(Response.json(doneResult))
    await settlePendingVideoUsage(new AbortController().signal)
    expect(getUpstreamUrl(0)).toBe("https://api.x.ai/v1/videos/legacy-job")
    expect((await getApiKeyQuotaUsage(key)).usedAmount).toBe(1.13)
  })

  test("defers unavailable OAuth jobs so newer jobs can settle", async () => {
    videoUsageSettlementDependencies.resolveProviderConfig = (
      _name,
      _getAzureAccessToken,
      options,
    ) => {
      if (options?.oauthAccountId === "removed") {
        return Promise.reject(new Error("Bound xAI account is unavailable"))
      }
      return Promise.resolve(
        options?.oauthAccountId === "unconfigured" ? null : providerConfig,
      )
    }
    const key = { id: "video-owner", key: "test-key" }
    const accounts = [
      "removed",
      "removed",
      "unconfigured",
      "unconfigured",
      "healthy",
    ]
    for (const [index, accountId] of accounts.entries()) {
      await saveVideoUsageJob({
        provider_name: "xai",
        request_id: `video-${index}`,
        api_key_id: key.id,
        api_key_name: null,
        oauth_account_id: accountId,
        model: doneResult.model,
        trace_id: "video-trace",
        session_id: "video-session",
      })
    }

    const { signal } = new AbortController()
    const pollTime = Date.now() + 10_000
    fetchMock.mockResolvedValueOnce(Response.json(doneResult))
    await settlePendingVideoUsage(signal, pollTime)
    expect(fetchMock).not.toHaveBeenCalled()

    await settlePendingVideoUsage(signal, pollTime + 5_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getUpstreamUrl(0)).toBe("https://api.x.ai/v1/videos/video-4")
    expect((await getApiKeyQuotaUsage(key)).usedAmount).toBe(1.13)
  })

  test("aborts in-flight settlement fetches on shutdown and stops polling on 404 or unbilled done results", async () => {
    await saveVideoUsageJob({
      provider_name: "xai",
      request_id: "job-404",
      api_key_id: "owner",
      api_key_name: null,
      model: doneResult.model,
      trace_id: "trace-404",
      session_id: "session-404",
    })
    await saveVideoUsageJob({
      provider_name: "xai",
      request_id: "job-unbilled-done",
      api_key_id: "owner",
      api_key_name: null,
      model: doneResult.model,
      trace_id: "trace-unbilled",
      session_id: "session-unbilled",
    })

    const pollTime = Date.now() + 10_000
    fetchMock.mockImplementation((input) => {
      const url = input instanceof Request ? input.url : input.toString()
      if (url.endsWith("/job-404")) {
        return Promise.resolve(new Response("Not found", { status: 404 }))
      }
      return Promise.resolve(
        Response.json({ status: "done", model: doneResult.model, usage: {} }),
      )
    })

    await settlePendingVideoUsage(new AbortController().signal, pollTime)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Neither terminal job should be polled again on subsequent cycles.
    await settlePendingVideoUsage(
      new AbortController().signal,
      pollTime + 120_000,
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Verify an in-flight settlement fetch aborts when the settlement signal aborts.
    await saveVideoUsageJob({
      provider_name: "xai",
      request_id: "job-hung",
      api_key_id: "owner",
      api_key_name: null,
      model: doneResult.model,
      trace_id: "trace-hung",
      session_id: "session-hung",
    })
    let inFlightSignal: AbortSignal | undefined
    const fetchStarted = Promise.withResolvers<void>()
    fetchMock.mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          inFlightSignal = init?.signal ?? undefined
          fetchStarted.resolve()
          inFlightSignal?.addEventListener(
            "abort",
            () => reject(new Error("Settlement aborted")),
            { once: true },
          )
        }),
    )

    const shutdownController = new AbortController()
    const settlementPromise = settlePendingVideoUsage(
      shutdownController.signal,
      pollTime + 240_000,
    )
    await fetchStarted.promise
    shutdownController.abort()
    await settlementPromise
    expect(inFlightSignal?.aborted).toBe(true)
  })

  test("persists native video costs in SQLite and usage summaries without tokens", async () => {
    const dbPath = path.join(tempDir, "usage.sqlite")
    process.env.COPILOT_API_SQLITE_DB_PATH = dbPath
    const body = JSON.stringify(doneResult, null, 2)
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(body, { headers: { "content-type": "application/json" } }),
      ),
    )
    const response = await requestContext.run(
      {
        traceId: "video-trace",
        startTime: Date.now(),
        userAgent: "video-client",
        sessionAffinity: "video-session",
        parentSessionId: undefined,
      },
      () => createApp().request("/v1/videos/video-job"),
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(body)
    const page = await events()
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      source: "provider",
      endpoint: "videos_generations",
      provider_name: "xai",
      model: "grok-imagine-video-1.5",
      trace_id: "video-trace",
      user_agent: "video-client",
      session_id: "video-session",
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      cost: {
        amount: 1.13,
        currency: "USD",
        source: "upstream",
        total_cost_nanos: 1_130_000_000,
      },
    })
    const summary = await getTokenUsageSummary("today")
    expect(summary.totals.request_count).toBe(1)
    expect(summary.totals.costs[0]?.amount).toBe(1.13)
    expect(summary.byModel[0]?.costs[0]?.amount).toBe(1.13)
    expect(
      (await getTokenUsageDailySummary("today")).days[0]?.totals.costs[0]
        ?.amount,
    ).toBe(1.13)
    expect(
      (
        await getTokenUsageSessionsPage({
          period: "today",
          page: 1,
          pageSize: 20,
        })
      ).items[0]?.costs[0]?.amount,
    ).toBe(1.13)

    await closeUsageStore()
    const db = await openSqliteDatabase(dbPath)
    try {
      expect(
        db
          .prepare(
            "SELECT upstream_request_id, cost_currency, total_cost_nanos, cost_source FROM token_usage_events",
          )
          .get(),
      ).toEqual({
        upstream_request_id: "video-job",
        cost_currency: "USD",
        total_cost_nanos: 1_130_000_000,
        cost_source: "upstream",
      })
    } finally {
      db.close?.()
    }
  })

  test("deduplicates concurrent result queries and still deduplicates after reopening SQLite", async () => {
    process.env.COPILOT_API_SQLITE_DB_PATH = path.join(tempDir, "usage.sqlite")
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json(doneResult)),
    )
    await Promise.all(
      [
        "/videos/video-job",
        "/v1/videos/video-job",
        "/videos/video-job?trace=two",
      ].map(async (url) => {
        const response = await createApp().request(url)
        expect(await response.json()).toEqual(doneResult)
      }),
    )
    expect((await events()).total).toBe(1)
    await closeUsageStore()
    await (await createApp().request("/videos/video-job")).text()
    expect((await events()).total).toBe(1)
    await (await createApp().request("/videos/another-job")).text()
    expect((await events()).total).toBe(2)
    expect((await getTokenUsageSummary("today")).totals.costs[0]?.amount).toBe(
      2.26,
    )
  })

  test("keeps ordinary usage events when no upstream task ID is supplied", async () => {
    for (let index = 0; index < 2; index++) {
      recordTokenUsageEvent({
        source: "provider",
        providerName: "xai",
        endpoint: "responses",
        model: "grok-4",
        cost: 0.25,
      })
    }
    expect((await events()).total).toBe(2)
    expect((await getTokenUsageSummary("today")).totals.costs[0]?.amount).toBe(
      0.5,
    )
  })

  test("counts a completed zero-dollar video without estimating token costs", async () => {
    providerConfig.models = {
      "grok-imagine-video-1.5": { pricing: { input: 100, output: 100 } },
    }
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        Response.json({ ...doneResult, usage: { cost_in_usd_ticks: 0 } }),
      ),
    )
    await (await createApp().request("/videos/video-job")).text()
    const page = await events()
    expect(page.total).toBe(1)
    expect(page.items[0]?.cost?.amount).toBe(0)
  })

  test.each([
    { usage: undefined },
    { usage: null },
    { usage: [] },
    { usage: "text" },
    { usage: {} },
    { usage: { cost_in_usd_ticks: -1 } },
    { usage: { cost_in_usd_ticks: "11300000000" } },
  ])("ignores missing or invalid video usage %#", async ({ usage }) => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json({ ...doneResult, usage })),
    )
    await (await createApp().request("/videos/video-job")).text()
    expect((await events()).total).toBe(0)
  })

  test.each([undefined, "pending", "failed", "expired"])(
    "does not bill a %s video even when usage is present",
    async (status) => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(Response.json({ ...doneResult, status })),
      )
      await (await createApp().request("/videos/video-job")).text()
      expect((await events()).total).toBe(0)
    },
  )

  test.each(["", "{", "null", "[]", "42", '"text"'])(
    "preserves invalid result JSON without creating usage: %s",
    async (body) => {
      fetchMock.mockImplementation(() => Promise.resolve(new Response(body)))
      const response = await createApp().request("/videos/video-job")
      expect(await response.text()).toBe(body)
      expect((await events()).total).toBe(0)
    },
  )

  test.each([undefined, "", "  ", 42])(
    "uses the supported model when the result omits a valid model: %s",
    async (resultModel) => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(Response.json({ ...doneResult, model: resultModel })),
      )
      await (await createApp().request("/videos/video-job")).text()
      expect((await events()).items[0]?.model).toBe("grok-imagine-video-1.5")
    },
  )

  test("does not bill failed HTTP responses or submission acknowledgements", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json(doneResult, { status: 500 })),
    )
    const result = await createApp().request("/videos/video-job")
    expect(result.status).toBe(500)
    expect(await result.json()).toEqual(doneResult)
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json(doneResult)),
    )
    await (await generate()).text()
    expect((await events()).total).toBe(0)
  })

  test("preserves result body read failures without recording usage", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error("Video result interrupted"))
            },
          }),
        ),
      ),
    )
    const response = await createApp().request("/videos/video-job")
    expect(response.status).toBe(200)
    const error: unknown = await response
      .text()
      .catch((cause: unknown) => cause)
    expect(String(error)).toContain("Video result interrupted")
    expect((await events()).total).toBe(0)
  })

  test("logs full query result bodies only when verbose is enabled", async () => {
    const records: Array<{ label: string; value: unknown }> = []
    const debugLogger = createConsola({
      level: 5,
      throttle: 0,
      reporters: [
        {
          log(logObj) {
            records.push({
              label: String(logObj.args[0]),
              value: JSON.parse(String(logObj.args[1])) as unknown,
            })
          },
        },
      ],
    })
    videoRouteDependencies.debugJson = (_logger, label, value) =>
      originalDependencies.debugJson(debugLogger, label, value)
    const body = JSON.stringify(
      { ...doneResult, details: "完整视频结果 ".repeat(5000) },
      null,
      2,
    )
    fetchMock.mockImplementation(() => Promise.resolve(new Response(body)))
    await (await createApp().request("/videos/video-job")).text()
    expect(records).toEqual([])

    state.verbose = true
    await (await createApp().request("/videos/video-job")).text()
    expect(records).toEqual([
      { label: "videos.result.response.body", value: { body } },
    ])
    await (await generate()).text()
    expect(records).toHaveLength(1)
    const errorBody = "<html>Upstream unavailable</html>"
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response(errorBody, { status: 503 })),
    )
    await (await createApp().request("/videos/video-job")).text()
    expect(records[1]).toEqual({
      label: "videos.result.response.body",
      value: { body: errorBody },
    })
    expect((await events()).total).toBe(1)
  })

  test.each([undefined, null, "11300000000", -1, NaN, Infinity, -Infinity])(
    "rejects invalid xAI cost ticks: %s",
    (ticks) => expect(xaiUsdTicksToCost(ticks)).toBeUndefined(),
  )
  test.each(["/videos", "/v1/videos"])(
    "registers authenticated submit and result endpoints at %s",
    async (prefix) => {
      const app = createServer({ getApiKeys: () => ["gateway-key"] })
      const headers = {
        authorization: "Bearer gateway-key",
        "x-api-key": "gateway-key",
        "chatgpt-account-id": "client-account",
        cookie: "client-cookie",
        "user-agent": "video-client",
      }
      const response = await app.request(`${prefix}/generations?trace=one`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, prompt: "A paper boat" }),
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ request_id: "video-job" })

      const result = await app.request(`${prefix}/video-job`, { headers })
      expect(result.status).toBe(200)
      await result.text()
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(resolveProviderMock.mock.calls).toEqual([["xai"], ["xai"]])
      expect(getUpstreamUrl(0)).toBe(
        "https://api.x.ai/v1/videos/generations?trace=one",
      )
      expect(getUpstreamUrl(1)).toBe("https://api.x.ai/v1/videos/video-job")
      expect(fetchMock.mock.calls[0][1]?.method).toBe("POST")
      expect(fetchMock.mock.calls[1][1]?.method).toBe("GET")
      expect(fetchMock.mock.calls[1][1]?.body).toBeUndefined()
      for (const [, init] of fetchMock.mock.calls) {
        const upstreamHeaders = new Headers(init?.headers)
        expect(upstreamHeaders.get("authorization")).toBe("Bearer xai-key")
        expect(upstreamHeaders.get("content-type")).toBe("application/json")
        expect(upstreamHeaders.get("user-agent")).toBe("video-client")
        for (const name of ["x-api-key", "chatgpt-account-id", "cookie"]) {
          expect(upstreamHeaders.has(name)).toBe(false)
        }
      }
    },
  )

  test.each(["/videos", "/v1/videos"])(
    "rejects missing or invalid gateway credentials at %s",
    async (prefix) => {
      const app = createServer({ getApiKeys: () => ["gateway-key"] })
      for (const authorization of [undefined, "Bearer wrong-key"]) {
        for (const method of ["POST", "GET"]) {
          const response = await app.request(
            `${prefix}/${method === "POST" ? "generations" : "video-job"}`,
            {
              method,
              headers: authorization ? { authorization } : {},
              body: method === "POST" ? JSON.stringify({ model }) : undefined,
            },
          )
          expect(response.status).toBe(401)
          await response.text()
        }
      }
      expect(fetchMock).not.toHaveBeenCalled()
      expect(resolveProviderMock).not.toHaveBeenCalled()
    },
  )

  test("applies model mappings and removes the provider prefix", async () => {
    const resolveModel = mock((value: string) =>
      value === "my-video" ? model : value,
    )
    videoRouteDependencies.resolveMappedModel = resolveModel
    const response = await generate({ model: "my-video", prompt: "A boat" })
    expect(response.status).toBe(200)
    await response.text()
    expect(resolveModel).toHaveBeenCalledWith("my-video")
    expect(await new Response(fetchMock.mock.calls[0][1]?.body).json()).toEqual(
      { model: "grok-imagine-video-1.5", prompt: "A boat" },
    )
  })

  test("uses the configured upstream base URL for submissions and queries", async () => {
    providerConfig.baseUrl = "https://video-proxy.example/custom"
    const submitted = await generate()
    expect(submitted.status).toBe(200)
    await submitted.text()
    const result = await createApp().request("/videos/video-job")
    expect(result.status).toBe(200)
    await result.text()
    expect(getUpstreamUrl(0)).toBe(
      "https://video-proxy.example/custom/v1/videos/generations",
    )
    expect(getUpstreamUrl(1)).toBe(
      "https://video-proxy.example/custom/v1/videos/video-job",
    )
  })

  test.each([
    {
      prompt: "A boat",
      duration: 5,
      aspect_ratio: "16:9",
      resolution: "720p",
      generate_audio: false,
    },
    { image: { url: "https://example.com/first.png" } },
    {
      reference_images: [{ url: "https://example.com/person.png" }],
      reference_audios: [{ voice_id: "eve" }],
      last_frame: { url: "https://example.com/last.png" },
      storage_options: { filename: "clip.mp4", public_url: true },
    },
  ])("preserves native generation parameters %#", async (parameters) => {
    const response = await generate({ ...parameters, model })
    expect(response.status).toBe(200)
    await response.text()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await new Response(fetchMock.mock.calls[0][1]?.body).json()).toEqual(
      { ...parameters, model: "grok-imagine-video-1.5" },
    )
  })

  test.each(["", "{", "null", "[]", "42", '"text"', "true"])(
    "rejects invalid JSON objects: %s",
    async (body) => {
      const response = await createApp().request("/videos/generations", {
        method: "POST",
        body,
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toHaveProperty(
        "error.type",
        "invalid_request_error",
      )
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each([undefined, null, 1, "", "  "])(
    "rejects a missing or invalid model: %s",
    async (value) => {
      const response = await generate({ model: value, prompt: "A boat" })
      expect(response.status).toBe(400)
      await response.text()
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each([
    "grok-imagine-video-1.5",
    "xai/grok-imagine-image-2.0",
    "xai/grok-imagine-video",
    "other/grok-imagine-video-1.5",
    "xai/",
  ])("rejects unsupported model %s without falling back", async (value) => {
    const response = await generate({ model: value })
    expect(response.status).toBe(400)
    await response.text()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(resolveProviderMock).not.toHaveBeenCalled()
  })

  test("validates the mapped model rather than the original alias", async () => {
    videoRouteDependencies.resolveMappedModel = () => "codex/sora-2"
    const response = await generate()
    expect(response.status).toBe(400)
    await response.text()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test.each(["POST", "GET"])(
    "returns 404 for unavailable xAI on %s",
    async (method) => {
      resolveProviderMock.mockResolvedValue(null)
      const response =
        method === "POST" ?
          await generate()
        : await createApp().request("/videos/video-job")
      expect(response.status).toBe(404)
      expect(await response.json()).toHaveProperty(
        "error.message",
        "Provider 'xai' not found or disabled",
      )
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each(["pending", "done", "expired", "failed"])(
    "preserves native %s result bodies",
    async (status) => {
      const body = {
        status,
        model: "grok-imagine-video-1.5",
        video:
          status === "done" ?
            {
              url: "https://vidgen.x.ai/clip.mp4",
              duration: 5,
              respect_moderation: true,
            }
          : null,
        progress: status === "done" ? 100 : 0,
        usage: { cost_in_usd_ticks: 1 },
      }
      fetchMock.mockImplementation(() => Promise.resolve(Response.json(body)))
      const response = await createApp().request("/v1/videos/video-job")
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(body)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    },
  )

  test.each([400, 401, 403, 404, 429, 500, 503])(
    "passes through upstream HTTP %s without retries",
    async (status) => {
      const body =
        '{"error":{"code":"upstream_error","message":"Cannot generate"}}'
      fetchMock.mockImplementation(() =>
        Promise.resolve(
          new Response(body, {
            status,
            headers: {
              "content-type": "application/json",
              "retry-after": "10",
              "x-request-id": "upstream-id",
              "content-length": "9999",
              "content-encoding": "gzip",
              connection: "keep-alive",
            },
          }),
        ),
      )
      for (const method of ["POST", "GET"]) {
        const response =
          method === "POST" ?
            await generate()
          : await createApp().request("/videos/video-job")
        expect(response.status).toBe(status)
        expect(await response.text()).toBe(body)
        expect(response.headers.get("retry-after")).toBe("10")
        expect(response.headers.get("x-request-id")).toBe("upstream-id")
        for (const name of [
          "content-length",
          "content-encoding",
          "connection",
        ]) {
          expect(response.headers.has(name)).toBe(false)
        }
      }
      expect(fetchMock).toHaveBeenCalledTimes(2)
    },
  )

  test("keeps request IDs inside a single encoded path segment", async () => {
    const response = await createApp().request(
      "/videos/job%3Fpart%23fragment?trace=one",
    )
    expect(response.status).toBe(200)
    await response.text()
    expect(getUpstreamUrl(0)).toBe(
      "https://api.x.ai/v1/videos/job%3Fpart%23fragment?trace=one",
    )
  })

  test.each(["job%2Fother", "job%5Cother", "%20"])(
    "rejects invalid request ID %s",
    async (requestId) => {
      const response = await createApp().request(`/videos/${requestId}`)
      expect(response.status).toBe(400)
      await response.text()
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each([".", "..", ""])(
    "rejects path traversal ID %s before dispatch",
    async (requestId) => {
      const error: unknown = await forwardXaiVideos(
        providerConfig,
        new Request("http://localhost/videos/job"),
        { operation: "result", requestId },
      ).catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(XaiVideosRequestError)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each(["POST", "GET"])(
    "forwards network failures on %s without retries",
    async (method) => {
      fetchMock.mockRejectedValue(new Error("Upstream unavailable"))
      const response =
        method === "POST" ?
          await generate()
        : await createApp().request("/videos/video-job")
      expect(response.status).toBe(500)
      expect(await response.json()).toHaveProperty(
        "error.message",
        "Upstream unavailable",
      )
      expect(fetchMock).toHaveBeenCalledTimes(1)
    },
  )

  test.each(["POST", "GET"])(
    "applies the configured headers timeout on %s",
    async (method) => {
      writeConfig({ headersTimeoutMs: 20 })
      fetchMock.mockImplementation(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal
            signal?.addEventListener(
              "abort",
              () => reject(new Error("Fetch aborted")),
              {
                once: true,
              },
            )
          }),
      )
      const response =
        method === "POST" ?
          await generate()
        : await createApp().request("/videos/video-job")
      expect(response.status).toBe(504)
      expect(await response.json()).toHaveProperty(
        "error.type",
        "upstream_timeout",
      )
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
    },
  )

  test.each(["POST", "GET"])(
    "does not dispatch a cancelled %s request",
    async (method) => {
      const controller = new AbortController()
      controller.abort()
      const response =
        method === "POST" ?
          await generate(undefined, controller.signal)
        : await createApp().request("/videos/video-job", {
            signal: controller.signal,
          })
      expect(response.status).toBe(499)
      await response.text()
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test("rechecks cancellation after resolving credentials", async () => {
    const controller = new AbortController()
    resolveProviderMock.mockImplementation(() => {
      controller.abort()
      return Promise.resolve(providerConfig)
    })
    const response = await generate(undefined, controller.signal)
    expect(response.status).toBe(499)
    await response.text()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("does not register provider-scoped or editing endpoints", async () => {
    const app = createServer({ getApiKeys: () => [] })
    for (const endpoint of [
      "/xai/v1/videos/generations",
      "/xai/videos/generations",
      "/v1/videos/edits",
      "/v1/videos/extensions",
    ]) {
      const response = await app.request(endpoint, {
        method: "POST",
        body: JSON.stringify({ model }),
      })
      expect(response.status).toBe(404)
      await response.text()
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("reuses the pooled API key that created a video job for polling, background settlement, and usage attribution", async () => {
    const keyA = "xai-team-a-secret-1111"
    const keyB = "xai-team-b-secret-2222"
    providerConfig = {
      name: "xai",
      type: "openai-responses",
      baseUrl: "https://api.x.ai",
      apiKey: keyA,
      apiKeys: [keyA, keyB],
      apiKeyStrategy: "failover",
      authType: "authorization",
    }
    const keyBCredential = getProviderUpstreamCredential({
      ...providerConfig,
      apiKey: keyB,
    })
    expect(selectProviderConfigByUpstreamCredential(providerConfig, null)).toBe(
      providerConfig,
    )
    expect(
      selectProviderConfigByUpstreamCredential(
        { ...providerConfig, authType: "oauth2" },
        keyBCredential,
      ).apiKey,
    ).toBe(keyA)
    expect(
      selectProviderConfigByUpstreamCredential(
        providerConfig,
        getProviderUpstreamCredential(providerConfig),
      ),
    ).toBe(providerConfig)

    await observeHttpQuota(
      {
        provider: "xai",
        credentialId: getCredentialSlotId(keyA),
        target: { model: "grok-imagine-video-1.5" },
      },
      Response.json(
        { error: { code: "quota_exceeded", resets_in_seconds: 3600 } },
        { status: 402 },
      ),
    )

    const authHeaders: Array<string | null> = []
    fetchMock.mockImplementation((input, init) => {
      authHeaders.push(new Headers(init?.headers).get("authorization"))
      const url = input instanceof Request ? input.url : input.toString()
      if (url.endsWith("/videos/generations")) {
        return Promise.resolve(Response.json({ request_id: "pooled-job" }))
      }
      if (authHeaders.length === 2) {
        return Promise.resolve(
          Response.json({ status: "pending", progress: 25 }),
        )
      }
      return Promise.resolve(Response.json(doneResult))
    })

    const app = createApp()
    const created = await requestContext.run(
      {
        apiKey: { id: "video-client", name: "Video Client", key: "gw-token" },
        traceId: "pooled-video-trace",
        startTime: Date.now(),
        userAgent: "fixture",
        rootSessionId: "pooled-video-session",
        sessionAffinity: undefined,
        parentSessionId: undefined,
      },
      () =>
        app.request("/v1/videos/generations", {
          method: "POST",
          body: JSON.stringify({ model, prompt: "A lighthouse" }),
        }),
    )
    expect(created.status).toBe(200)
    await created.text()

    const savedJob = await getVideoUsageJob("xai", "pooled-job")
    expect(savedJob?.upstream_credential).toBe(keyBCredential)

    const polled = await requestContext.run(
      {
        apiKey: { id: "video-client", name: "Video Client", key: "gw-token" },
        traceId: "pooled-video-poll",
        startTime: Date.now(),
        userAgent: "fixture",
        rootSessionId: "pooled-video-session",
        sessionAffinity: undefined,
        parentSessionId: undefined,
      },
      () => app.request("/v1/videos/pooled-job"),
    )
    expect(polled.status).toBe(200)
    await polled.text()

    await settlePendingVideoUsage(
      new AbortController().signal,
      Date.now() + 10_000,
    )

    expect(authHeaders).toEqual([
      `Bearer ${keyB}`,
      `Bearer ${keyB}`,
      `Bearer ${keyB}`,
    ])
    const usage = await events()
    expect(usage.items[0]?.upstream_credential).toBe(keyBCredential)
  })
})
