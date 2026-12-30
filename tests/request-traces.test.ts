import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  handleMessagesWithSafeguards,
  safeguardsRouteDependencies,
} from "~/routes/messages/safeguards-route"
import { Hono } from "hono"
import { UpstreamHeadersTimeoutError } from "@copilot-api/runtime/http/http-error"
import { InlineUsageWorker } from "~/lib/token-usage/worker-client"
import { usageDatabaseOperations } from "~/lib/token-usage/operations"
import { getConfig } from "@copilot-api/runtime/config/config-store"
import { validateConfigContent } from "@copilot-api/core/config-editor"
import type {
  RequestTrace,
  TracePage,
} from "@copilot-api/core/types/token-usage"
import { rememberUpstreamCredential } from "@copilot-api/runtime/providers/upstream-credential"
import {
  requestContext,
  prepareUpstreamAttempt,
} from "~/lib/http/request-context"
import { traceIdMiddleware } from "~/lib/http/trace"
import {
  requestEventsMiddleware,
  setPluginRequestModel,
} from "~/lib/http/request-events"
import { getUsageWorker, closeUsageStore } from "~/lib/token-usage/runtime"
import { pruneRequestTraces } from "~/lib/token-usage/retention"
import {
  recordTokenUsageEvent,
  getTokenUsageEventsPage,
} from "~/lib/token-usage"
import { requestTraceRoute, tokenUsageRoute } from "~/routes/token-usage/route"
import { runAttempts } from "~/services/execution/attempts"
import { executeWithModelTargetFailover } from "~/services/upstream-failover"

const previous = process.env.COPILOT_API_SQLITE_DB_PATH
const config = getConfig()
const original = config.requestTrace
const originalAuth = config.auth
const path = "/admin/token-usage/traces"
const viewer = "/token-usage/traces"
beforeEach(async () => {
  await closeUsageStore()
  process.env.COPILOT_API_SQLITE_DB_PATH = ":memory:"
  config.requestTrace = undefined
})
afterEach(async () => {
  await closeUsageStore()
  config.requestTrace = original
  config.auth = originalAuth
  if (previous === undefined) delete process.env.COPILOT_API_SQLITE_DB_PATH
  else process.env.COPILOT_API_SQLITE_DB_PATH = previous
})

function app() {
  const server = new Hono()
  server.use(traceIdMiddleware)
  server.use(async (c, next) => {
    const store = requestContext.getStore()
    const key = c.req.header("x-client")
    if (store && key) store.apiKey = { id: key, key: "private-value" }
    await next()
  })
  server.use(requestEventsMiddleware(undefined, 0))
  server.route(path, requestTraceRoute)
  server.route(viewer, requestTraceRoute)
  server.route("/token-usage", tokenUsageRoute)
  return server
}

const post = async (server: Hono, url: string, key = "") => {
  const response = await server.request(url, {
    method: "POST",
    headers: {
      "x-trace-id": "shared",
      "user-agent": "Claude-Code/private-value",
      "x-client": key,
    },
    body: "private-prompt",
  })
  await response.text()
  return response.status
}
const list = async (server: Hono, filter = "") =>
  (await server.request(path + filter)).json() as Promise<TracePage>
const detail = async (server: Hono, id: string) =>
  (await server.request(path + "/" + id)).json() as Promise<RequestTrace>

test.each([
  { "user-agent": "T3Code/0.180.0", "x-codex-client": "codex" },
  { "user-agent": "copilot-remote/0.180.0" },
] as Array<Record<string, string>>)(
  "labels Codex-compatible requests without replacing their UA (%j)",
  async (headers) => {
    const server = app()
    server.post("/responses", (c) =>
      c.text(requestContext.getStore()?.userAgent ?? ""),
    )
    const response = await server.request("/responses", {
      method: "POST",
      headers: new Headers(headers),
    })
    expect(await response.text()).toBe(headers["user-agent"])
    const page = await list(server)
    expect(page.total).toBe(1)
    expect((await detail(server, page.items[0].request_id)).detail.client).toBe(
      "Codex",
    )
  },
)

test("nested account and model retries are single attempts, with usage and a redacted export", async () => {
  config.requestTrace = { mode: "errors" }
  const server = app()
  server.post("/v1/messages", async () => {
    setPluginRequestModel("private-alias", true)
    const result = await executeWithModelTargetFailover({
      requestedModel: "private-alias",
      mappingSource: "team",
      targets: ["private-a", "private-b"],
      execute: async (target) => {
        if (target === "private-a") {
          prepareUpstreamAttempt("model-a", "provider-a", "messages")
          return (
            await runAttempts({
              ordered: ["secret-1", "secret-2"].map((id) => ({
                id,
                value: id,
              })),
              credential: (candidate) => ({
                credentialId: candidate.id,
                provider: "provider-a",
              }),
              execute: (candidate) => {
                rememberUpstreamCredential("provider-a", candidate.value)
                return Promise.resolve(
                  new Response("private-error", { status: 429 }),
                )
              },
            })
          ).response
        }
        rememberUpstreamCredential("provider-b", "private-email")
        prepareUpstreamAttempt(
          "model-b",
          "provider-b",
          "responses",
          "websocket",
        )
        requestContext.getStore()?.requestTiming?.recordFirstToken()
        await Bun.sleep(2)
        recordTokenUsageEvent({
          source: "copilot",
          endpoint: "messages",
          model: "model-b",
          input_tokens: 8,
          output_tokens: 3,
          cache_read_input_tokens: 2,
          cost: 0.005,
        })
        return new Response("private-answer")
      },
    })
    return result.response
  })
  expect(await post(server, "/v1/messages", "client-a")).toBe(200)
  const page = await list(
    server,
    "?api_key_id=client-a&trace_id=shared&outcome=completed",
  )
  expect(page.total).toBe(1)
  expect(page.items[0]).not.toHaveProperty("detail")
  const id = page.items[0].request_id
  const trace = await detail(server, id)
  expect(trace).toMatchObject({
    outcome: "completed",
    attempt_count: 3,
    actual_model: "model-b",
    requested_model: "private-alias",
    provider_name: "provider-b",
  })
  expect(trace.detail).toMatchObject({
    protocol: "messages",
    stream: true,
    client: "Claude Code",
    mapping: { source: "team", targets: ["private-a", "private-b"] },
  })
  const [one, two, three] = trace.detail.attempts
  expect(one).toMatchObject({
    status: 429,
    retry: "credential",
    failure: "rate_limit",
  })
  expect(two).toMatchObject({
    status: 429,
    retry: "model",
    provider: "provider-a",
    model: "model-a",
  })
  expect(three).toMatchObject({
    status: 200,
    protocol: "responses",
    transport: "websocket",
  })
  expect(one.account).toBeTruthy()
  expect(one.account).not.toBe(two.account)
  expect(three.startMs).toBeGreaterThanOrEqual(two.startMs)
  expect(trace.usage[0]).toMatchObject({
    input_tokens: 8,
    output_tokens: 3,
    cache_read_input_tokens: 2,
  })
  expect(trace.usage[0].output_tokens_per_second).toBeGreaterThan(0)
  expect(JSON.stringify(trace)).not.toMatch(
    /private-(?:prompt|error|answer|value|email)|secret-|client-a/u,
  )
  const exported = await (
    await server.request(path + "/" + id + "?export=1")
  ).text()
  expect(exported).toContain("rate_limit")
  expect(exported).not.toMatch(
    /private|team|model-a|model-b|provider-a|secret|key:|shared|client-a/u,
  )
  expect(
    (await server.request(path + "/" + id + "?api_key_id=other&export=1"))
      .status,
  ).toBe(404)
  expect((await server.request(viewer)).status).toBe(404)
  const headers = { "x-client": "client-a" }
  const request = viewer + "/" + id
  const response = await server.request(request, { headers })
  expect(response.headers.get("cache-control")).toBe("no-store")
  const safe = (await response.json()) as RequestTrace
  expect(safe.detail.attempts).toHaveLength(3)
  expect(safe.detail.attempts[0]).toMatchObject({
    status: 429,
    failure: "rate_limit",
  })
  expect(safe.usage[0].input_tokens).toBe(8)
  expect(safe.usage[0].model).toBe("model-b")
  const history = (await (
    await server.request(viewer, { headers })
  ).json()) as TracePage
  expect(history.items[0].usage_models).toEqual(["model-b"])
  expect(JSON.stringify(history)).not.toMatch(
    /private|team|model-a|provider-[ab]/u,
  )
  expect(JSON.stringify(safe)).not.toMatch(
    /private|team|model-a|provider-[ab]|secret|key:|client-a|account|mapping|websocket|credential/u,
  )
  expect(
    (await server.request(request + "?export=1", { headers })).status,
  ).toBe(404)
  expect((await server.request(request)).status).toBe(404)
  await pruneRequestTraces(Date.now() + 8 * 86400000)
  expect((await list(server)).total).toBe(0)
  expect(
    (await getTokenUsageEventsPage({ period: "today", page: 1, pageSize: 20 }))
      .total,
  ).toBe(1)
})

test("read-only history groups visible event models by request, not trace ID", async () => {
  config.auth = { ...originalAuth, isolateApiKeyUsage: true }
  const server = app()
  server.post("/responses", (c) => {
    setPluginRequestModel("private-alias")
    for (const model of ["second", "first", "second", "other-key"]) {
      recordTokenUsageEvent({
        source: "copilot",
        endpoint: "responses",
        model,
        input_tokens: 1,
        output_tokens: 1,
        apiKey: model === "other-key" ? { id: "b" } : undefined,
      })
    }
    return c.text("ok")
  })
  server.post("/messages", (c) => c.text("denied", 403))
  await post(server, "/responses", "a")
  await post(server, "/messages", "a")
  const headers = { "x-client": "a" }
  const page = (await (
    await server.request(viewer, { headers })
  ).json()) as TracePage
  expect(page.total).toBe(2)
  const success = page.items.find((row) => row.status === 200)!
  expect(success.usage_models).toEqual(["second", "first"])
  expect(
    page.items.find((row) => row.status === 403)?.usage_models,
  ).toBeUndefined()
  const response = await server.request(viewer + "/" + success.request_id, {
    headers,
  })
  const trace = (await response.json()) as RequestTrace
  expect(trace.usage.map((u) => u.model)).toEqual(["second", "first", "second"])
  expect((await list(server)).items[0]).not.toHaveProperty("usage_models")
})

test("keeps failed requests without usage, exact trace search, pagination and key scoping", async () => {
  const server = app()
  server.post("/responses", (c) => {
    setPluginRequestModel("failed")
    prepareUpstreamAttempt("actual", "example", "responses")
    return c.text("hidden", 429)
  })
  await post(server, "/responses", "key-a")
  await post(server, "/responses")
  const result = await list(
    server,
    "?period=lifetime&trace_id=shared&page_size=1&page=2",
  )
  expect(result.total).toBe(2)
  expect(result.items).toHaveLength(1)
  const trace = await detail(server, result.items[0].request_id)
  expect(trace.usage).toEqual([])
  expect(trace.detail.failure).toBe("rate_limit")
  expect(trace.detail.attempts[0]).toMatchObject({
    status: 429,
    transport: "http",
  })
  expect((await list(server, "?api_key_id=__unattributed__")).total).toBe(1)
  expect((await list(server, "?api_key_id=key-a&outcome=error")).total).toBe(1)
  expect((await list(server, "?trace_id=share")).total).toBe(0)
  expect((await server.request(path + "?trace_id=%27")).status).toBe(400)
  expect((await server.request(path + "/invalid")).status).toBe(404)
  expect((await server.request(path + "/" + crypto.randomUUID())).status).toBe(
    404,
  )
})

test("read-only traces follow usage isolation and ignore key overrides", async () => {
  config.auth = { ...originalAuth, isolateApiKeyUsage: true }
  const server = app()
  server.post("/responses", (c) => {
    setPluginRequestModel("internal-model")
    prepareUpstreamAttempt("actual", "internal-provider", "responses")
    return c.text("hidden", 429)
  })
  await post(server, "/responses", "a")
  await post(server, "/responses", "b")
  const headers = { "x-client": "a" }
  const query = "?api_key_id=b&outcome=error&trace_id=shared"
  const page = (await (
    await server.request(viewer + query, { headers })
  ).json()) as TracePage
  expect(page.total).toBe(1)
  expect(page.items[0].request_id).toBe(
    (await list(server, "?api_key_id=a")).items[0].request_id,
  )
  expect(page.items[0]).toMatchObject({
    requested_model: null,
    actual_model: null,
    provider_name: null,
  })
  const other = (await list(server, "?api_key_id=b")).items[0].request_id
  expect(
    (await server.request(viewer + "/" + other + query, { headers })).status,
  ).toBe(404)

  config.auth.isolateApiKeyUsage = false
  const shared = await server.request(viewer + query, { headers })
  expect(await shared.json()).toMatchObject({ total: 2 })
  const response = await server.request(viewer + "/" + other, { headers })
  expect(response.status).toBe(200)
  const trace = (await response.json()) as RequestTrace
  expect(trace.request_id).toBe(other)
  expect(trace.detail.failure).toBe("rate_limit")
  expect(JSON.stringify(trace)).not.toMatch(
    /internal-model|internal-provider|"actual"/u,
  )
})

test("off, errors, HTTP success with a failed stream, cancellation and retention", async () => {
  const server = app()
  server.post("/chat/completions", (c) => c.text("ok"))
  server.post("/v1/messages", () => {
    const timing = requestContext.getStore()?.requestTiming
    if (timing) timing.protocolFailed = true
    return new Response("partial", {
      headers: { "content-type": "text/event-stream" },
    })
  })
  server.post(
    "/responses",
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1]))
          },
        }),
      ),
  )
  config.requestTrace = { mode: "off" }
  await post(server, "/v1/messages")
  config.requestTrace = { mode: "errors", retentionDays: 2 }
  await post(server, "/chat/completions")
  expect((await list(server)).total).toBe(0)
  await post(server, "/v1/messages")
  const [row] = (await list(server)).items
  expect(row).toMatchObject({ outcome: "error", status: 200 })
  expect((await detail(server, row.request_id)).detail.failure).toBe(
    "stream_error",
  )
  const response = await server.request("/responses", { method: "POST" })
  await response.body?.cancel()
  expect((await list(server, "?outcome=cancelled")).total).toBe(1)
  await pruneRequestTraces(Date.now() + 86400000)
  expect((await list(server)).total).toBe(2)
  await pruneRequestTraces(Date.now() + 3 * 86400000)
  expect((await list(server)).total).toBe(0)
})

test("validates options and keeps trace writes separate from accounting", async () => {
  expect(() =>
    validateConfigContent('{"requestTrace":{"mode":"invalid"}}'),
  ).toThrow()
  expect(() =>
    validateConfigContent('{"requestTrace":{"retentionDays":0}}'),
  ).toThrow()
  expect(() =>
    validateConfigContent('{"requestTrace":{"mode":"all","retentionDays":1}}'),
  ).not.toThrow()
  const server = app()
  server.post("*", (c) => c.text("denied", 403))
  for (const url of [
    "/alpha/search",
    "/images/edits",
    "/images/generations",
    "/models/test:generateContent",
  ]) {
    await post(server, url)
  }
  const page = await getUsageWorker().execute("listRequestTraces", {
    startMs: 0,
    page: 1,
    pageSize: 20,
  })
  expect(page.total).toBe(4)
  for (const row of page.items)
    expect((await detail(server, row.request_id)).detail.failure).toBe("auth")
})

test("attributes timeouts and network failures while keeping the final success", async () => {
  const server = app()
  server.post("/messages", async () => {
    setPluginRequestModel("team")
    const result = await runAttempts({
      ordered: ["a", "b", "c"].map((id) => ({ id, value: id })),
      execute: ({ id }) => {
        prepareUpstreamAttempt(id, "example", "messages")
        if (id === "a") throw new UpstreamHeadersTimeoutError(100)
        if (id === "b")
          throw Object.assign(new Error("private"), { code: "ECONNRESET" })
        return Promise.resolve(new Response("ok"))
      },
    })
    return result.response
  })
  expect(await post(server, "/messages")).toBe(200)
  const row = (await list(server)).items[0]
  const trace = await detail(server, row.request_id)
  expect(trace.detail.attempts.map((a) => a.failure)).toEqual([
    "timeout",
    "network_error",
    undefined,
  ])
  expect(trace.outcome).toBe("completed")
})

test("shared scheduling makes detail and list wait for pending trace writes", async () => {
  const operations: string[] = []
  const worker = new InlineUsageWorker({
    postgres: true,
    handlers: {
      ...usageDatabaseOperations,
      async writeRequestTrace() {
        await Bun.sleep(2)
        operations.push("write")
      },
      getRequestTrace() {
        operations.push("detail")
        return Promise.resolve(null)
      },
      listRequestTraces() {
        operations.push("list")
        return Promise.resolve({ items: [], total: 0 })
      },
      pruneRequestTraces() {
        operations.push("prune")
        return Promise.resolve()
      },
    },
  })
  const row = {
    request_id: "test",
    trace_id: "trace",
    created_at_ms: 1,
    api_key_id: null,
    requested_model: null,
    actual_model: null,
    provider_name: null,
    outcome: "error" as const,
    status: 400,
    duration_ms: 0,
    first_token_ms: null,
    attempt_count: 0,
    detail: {
      version: 1 as const,
      client: "API",
      protocol: "messages" as const,
      stream: false,
      attempts: [],
    },
  }
  await Promise.all([
    worker.execute("writeRequestTrace", row),
    worker.execute("listRequestTraces", { page: 1, pageSize: 1, startMs: 0 }),
    worker.execute("getRequestTrace", "test"),
    worker.execute("pruneRequestTraces", 1),
  ])
  expect(operations[0]).toBe("write")
  expect(operations).toHaveLength(4)
  await worker.terminate()
})

test.each([
  ["all", "completed", 2],
  ["errors", "completed", 0],
  ["errors", "error", 2],
  ["all", "cancelled", 2],
  ["off", "error", 0],
] as const)("Safeguard child traces: %s / %s", async (mode, outcome, count) => {
  config.requestTrace = { mode }
  const previousModel = config.claudeSafeguardsModel
  const previousHandler = safeguardsRouteDependencies.handleCompletionPayload
  config.claudeSafeguardsModel = "review-alias"
  const controller = new AbortController()
  let reviewerId: string | undefined
  try {
    safeguardsRouteDependencies.handleCompletionPayload = async (
      _ctx,
      _payload,
      options,
    ) => {
      reviewerId = options?.requestId
      expect(reviewerId).toBe(requestContext.getStore()?.requestTiming?.id)
      prepareUpstreamAttempt("review-model", "test-provider", "messages")
      recordTokenUsageEvent({
        source: "copilot",
        endpoint: "messages",
        model: "review-model",
        input_tokens: 1,
        output_tokens: 1,
      })
      await Bun.sleep(2)
      if (outcome === "cancelled") controller.abort()
      if (outcome === "error")
        return new Response("private-error", { status: 429 })
      return Response.json({
        content: [
          {
            type: "text",
            text: '{"verdicts":[{"id":"one","outcome":"not_flagged"}]}',
          },
        ],
      })
    }
    const server = app()
    server.post("/v1/messages", (c) =>
      handleMessagesWithSafeguards(c, () => {
        setPluginRequestModel("main")
        return Promise.resolve(
          Response.json({
            content: [
              { type: "tool_use", id: "one", name: "Write", input: {} },
            ],
          }),
        )
      }),
    )
    const res = await server.request("/v1/messages", {
      method: "POST",
      headers: {
        "x-client": "test-key",
        "content-type": "application/json",
        "anthropic-beta": "dangerous-tool-use-2026-09-03",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: "main",
        messages: [{ role: "user", content: "private-prompt" }],
        safeguards: [
          {
            type: "dangerous_tool_use",
            classifier_context: {
              permission_mode: "auto",
              live_cwd: "/work",
              trusted_directories: ["/work"],
            },
          },
        ],
      }),
    })
    await res.text()
    expect(reviewerId).toBeTruthy()
    const rows = (await list(server, "?api_key_id=test-key")).items
    expect(rows).toHaveLength(count)
    if (!count) return
    const parent = await detail(
      server,
      rows.find((r) => r.request_id !== reviewerId)!.request_id,
    )
    expect(parent.detail.safeguardRequestId).toBe(reviewerId)
    expect(parent.detail.safeguardMs).toBeGreaterThan(0)
    expect(parent.detail.safeguardStartMs).toBeGreaterThanOrEqual(0)
    const child = await detail(server, reviewerId!)
    expect(child.trace_id).not.toBe(parent.trace_id)
    const headers = { "x-client": "test-key" }
    const read = async (id: string) =>
      (
        await server.request(viewer + "/" + id, { headers })
      ).json() as Promise<RequestTrace>
    const safe = await read(parent.request_id)
    expect(safe.detail.safeguardMs).toBe(parent.detail.safeguardMs)
    expect(safe.detail.safeguardRequestId).toBe(reviewerId)
    const review = await read(safe.detail.safeguardRequestId!)
    expect(review.detail.client).toBe("Safeguard")
    expect(review.usage[0].model).toBe("review-model")
    expect(await (await server.request(viewer, { headers })).text()).toContain(
      "review-model",
    )
    expect(JSON.stringify(review)).not.toMatch(/review-alias|test-provider/u)
    const otherKey = () =>
      server.request(viewer + "/" + reviewerId, {
        headers: { "x-client": "other" },
      })
    config.auth = { ...originalAuth, isolateApiKeyUsage: true }
    expect((await otherKey()).status).toBe(404)
    config.auth.isolateApiKeyUsage = false
    expect(await (await otherKey()).json()).toEqual(review)
    expect(child).toMatchObject({
      outcome,
      requested_model: "review-alias",
      actual_model: "review-model",
      provider_name: "test-provider",
      status:
        outcome === "cancelled" ? null
        : outcome === "error" ? 429
        : 200,
      detail: { client: "Safeguard", protocol: "messages", stream: false },
    })
    expect(child.attempt_count).toBe(1)
    expect(JSON.stringify(child)).not.toMatch(
      /private-(?:prompt|error|value)|not_flagged/u,
    )
    expect(
      (await server.request(path + "/" + reviewerId + "?api_key_id=other"))
        .status,
    ).toBe(404)
  } finally {
    config.claudeSafeguardsModel = previousModel
    safeguardsRouteDependencies.handleCompletionPayload = previousHandler
  }
})
