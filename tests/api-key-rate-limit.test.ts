import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test"
import { Hono } from "hono"
import { cors } from "hono/cors"
import { streamSSE } from "hono/streaming"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { apiKeyPolicyMiddleware } from "~/lib/auth/api-key-policy"
import {
  ApiKeyRateLimiter,
  getApiKeyRateLimitUsage,
  isRateLimitedRequest,
  resetApiKeyRateLimits,
} from "~/lib/auth/api-key-rate-limit"
import { reloadServerConfig } from "~/services/config-reload"
import { invalidateConfigCache } from "@copilot-api/runtime/config/config-store"
import { forwardError, HTTPError } from "~/lib/http/error"
import { requestContext } from "~/lib/http/request-context"
import { traceIdMiddleware } from "~/lib/http/trace"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { recordTokenUsageEvent } from "~/lib/token-usage"
import { closeUsageStore } from "~/lib/token-usage/store"
import type { GatewayApiKeyConfig } from "@copilot-api/core/types/api-key"
import { createServer } from "~/server"

describe("ApiKeyRateLimiter", () => {
  test("returns null when no rate limits are configured", () => {
    const limiter = new ApiKeyRateLimiter(() => 1_000)
    expect(limiter.acquire({ id: "none", key: "k" })).toBeNull()
    expect(limiter.acquire({ id: "empty", key: "k", rateLimit: {} })).toBeNull()
  })

  test("enforces sliding-window RPM with exact Retry-After recovery", () => {
    let now = 10_000
    const limiter = new ApiKeyRateLimiter(() => now)
    const key: GatewayApiKeyConfig = {
      id: "rpm-key",
      key: "k",
      rateLimit: { rpm: 2 },
    }

    const first = limiter.acquire(key)
    expect(first?.allowed).toBe(true)
    if (first?.allowed) {
      expect(first.headers).toEqual({
        limitRequests: 2,
        remainingRequests: 1,
        resetRequestsSec: 60,
      })
      first.lease.release()
    }

    now = 25_000
    const second = limiter.acquire(key)
    expect(second?.allowed).toBe(true)
    if (second?.allowed) {
      expect(second.headers.remainingRequests).toBe(0)
      second.lease.release()
    }

    now = 30_000
    const blocked = limiter.acquire(key)
    expect(blocked?.allowed).toBe(false)
    if (blocked && !blocked.allowed) {
      expect(blocked.code).toBe("api_key_rpm_exceeded")
      expect(blocked.retryAfterSec).toBe(40)
      expect(blocked.headers).toEqual({
        limitRequests: 2,
        remainingRequests: 0,
        resetRequestsSec: 40,
      })
    }

    // First bucket (10s) expires at 70s, opening 1 slot while 25s bucket remains.
    now = 70_000
    const recovered = limiter.acquire(key)
    expect(recovered?.allowed).toBe(true)
    if (recovered?.allowed) {
      expect(recovered.headers.remainingRequests).toBe(0)
      recovered.lease.release()
    }
  })

  test("enforces sliding-window TPM with soft-overshoot debt and exact Retry-After", () => {
    let now = 0
    const limiter = new ApiKeyRateLimiter(() => now)
    const key: GatewayApiKeyConfig = {
      id: "tpm-key",
      key: "k",
      rateLimit: { tpm: 1_000 },
    }

    const first = limiter.acquire(key)
    expect(first?.allowed).toBe(true)
    if (first?.allowed) {
      expect(first.headers).toEqual({
        limitTokens: 1_000,
        remainingTokens: 1_000,
        resetTokensSec: 0,
      })
      first.lease.settleTokens(100)
      first.lease.settleTokens(0)
      first.lease.settleTokens(-50)
      first.lease.settleTokens(Number.NaN)
      first.lease.release()
    }

    // Second request settles 1,200 tokens at t=10s -> total 1,300 >= 1,000.
    now = 10_000
    const second = limiter.acquire(key)
    expect(second?.allowed).toBe(true)
    if (second?.allowed) {
      second.lease.settleTokens(1_200)
      second.lease.release()
    }

    // At t=15s, expiring only the t=0s bucket (100) still leaves 1,200 >= 1,000,
    // so Retry-After must wait until the t=10s bucket expires at t=70s (55s).
    now = 15_000
    const blocked = limiter.acquire(key)
    expect(blocked?.allowed).toBe(false)
    if (blocked && !blocked.allowed) {
      expect(blocked.code).toBe("api_key_tpm_exceeded")
      expect(blocked.retryAfterSec).toBe(55)
      expect(blocked.headers).toEqual({
        limitTokens: 1_000,
        remainingTokens: 0,
        resetTokensSec: 55,
      })
    }

    // At t=60s (100 expired, 1200 still active) it must remain blocked for 10s.
    now = 60_000
    const stillBlocked = limiter.acquire(key)
    expect(stillBlocked?.allowed).toBe(false)
    if (stillBlocked && !stillBlocked.allowed) {
      expect(stillBlocked.retryAfterSec).toBe(10)
    }

    now = 70_000
    const allowed = limiter.acquire(key)
    expect(allowed?.allowed).toBe(true)
    if (allowed?.allowed) allowed.lease.release()
  })

  test("enforces maxConcurrency, supports idempotent release and refund rollback", () => {
    let now = 5_000
    const limiter = new ApiKeyRateLimiter(() => now)
    const key: GatewayApiKeyConfig = {
      id: "conc-key",
      key: "k",
      rateLimit: { maxConcurrency: 1, rpm: 1 },
    }

    const first = limiter.acquire(key)
    expect(first?.allowed).toBe(true)

    const blocked = limiter.acquire(key)
    expect(blocked?.allowed).toBe(false)
    if (blocked && !blocked.allowed) {
      expect(blocked.code).toBe("api_key_concurrency_exceeded")
      expect(blocked.retryAfterSec).toBe(1)
    }

    expect(limiter.inspect(key)).toMatchObject({
      requestsInWindow: 1,
      tokensInWindow: 0,
      activeRequests: 1,
      remainingRequests: 0,
      remainingTokens: null,
      remainingConcurrency: 0,
    })

    // Refunding rolls back both concurrency and RPM, and double release is a no-op.
    if (first?.allowed) {
      first.lease.release({ refundRequest: true })
      first.lease.release({ refundRequest: true })
    }

    expect(limiter.inspect(key)).toMatchObject({
      requestsInWindow: 0,
      activeRequests: 0,
      remainingRequests: 1,
      remainingConcurrency: 1,
    })

    now = 6_000
    const retried = limiter.acquire(key)
    expect(retried?.allowed).toBe(true)
    if (retried?.allowed) retried.lease.release()
  })

  test("syncKeys and pruneIdle clean up stale states without losing active keys", () => {
    let now = 1_000
    const limiter = new ApiKeyRateLimiter(() => now)
    const keyA: GatewayApiKeyConfig = {
      id: "a",
      key: "ka",
      rateLimit: { rpm: 10 },
    }
    const keyB: GatewayApiKeyConfig = {
      id: "b",
      key: "kb",
      rateLimit: { rpm: 10 },
    }

    const leaseA = limiter.acquire(keyA)
    const leaseB = limiter.acquire(keyB)
    if (leaseA?.allowed) leaseA.lease.release()

    // syncKeys removes keyA while keeping keyB (and vice versa).
    limiter.syncKeys(["b"])
    expect(limiter.inspect(keyA).requestsInWindow).toBe(0)
    expect(limiter.inspect(keyB).activeRequests).toBe(1)

    // pruneIdle must not evict an in-flight key even after idle TTL.
    now = 200_000
    limiter.pruneIdle()
    expect(limiter.inspect(keyB).activeRequests).toBe(1)

    // Releasing a long-lived lease refreshes lastActiveAt so teardown token
    // settlement right after release is not lost to an immediate pruneIdle().
    if (leaseB?.allowed) leaseB.lease.release()
    limiter.pruneIdle()
    if (leaseB?.allowed) leaseB.lease.settleTokens(400)
    expect(limiter.inspect(keyB)).toMatchObject({
      activeRequests: 0,
      tokensInWindow: 400,
    })

    // Once idle TTL elapses after the last release/settlement, state is evicted.
    now = 320_000
    limiter.pruneIdle()
    expect(limiter.inspect(keyB).activeRequests).toBe(0)
    expect(limiter.inspect(keyB).requestsInWindow).toBe(0)
    expect(limiter.inspect(keyB).tokensInWindow).toBe(0)
  })

  test("ignores future-stamped buckets if system clock moves backward", () => {
    let now = 100_000
    const limiter = new ApiKeyRateLimiter(() => now)
    const key: GatewayApiKeyConfig = {
      id: "clock",
      key: "k",
      rateLimit: { rpm: 1 },
    }

    const first = limiter.acquire(key)
    expect(first?.allowed).toBe(true)
    if (first?.allowed) first.lease.release()

    now = 10_000
    const afterJumpBack = limiter.acquire(key)
    expect(afterJumpBack?.allowed).toBe(true)
    if (afterJumpBack?.allowed) afterJumpBack.lease.release()
  })
})

describe("isRateLimitedRequest", () => {
  test.each([
    ["POST", "/chat/completions", true],
    ["POST", "/v1/chat/completions", true],
    ["POST", "/responses", true],
    ["POST", "/v1/responses", true],
    ["POST", "/codex/responses", true],
    ["POST", "/codex/v1/responses", true],
    ["POST", "/v1/messages", true],
    ["POST", "/anthropic/v1/messages", true],
    ["POST", "/v1/messages/", true],
    ["POST", "/embeddings", true],
    ["POST", "/v1/embeddings", true],
    ["POST", "/alpha/search", true],
    ["POST", "/codex/v1/alpha/search", true],
    ["POST", "/images/generations", true],
    ["POST", "/xai/v1/images/edits", true],
    ["POST", "/v1/videos/generations", true],
    ["POST", "/v1beta/models/gemini-2.5-pro:generateContent", true],
    ["POST", "/v1beta/models/gemini-2.5-pro:streamGenerateContent", true],
    ["POST", "/v1beta/models/gemini-2.5-pro\n:generateContent", true],
    ["POST", "/v1beta/models/gemini-2.5-pro\r:streamGenerateContent", true],
    ["POST", "/v1beta/models/gemini-2.5-pro\u2028:generateContent", true],
    ["POST", "/v1beta/models/gemini-2.5-pro\u2029:streamGenerateContent", true],
    ["POST", "/v1/messages/count_tokens", false],
    ["POST", "/anthropic/v1/messages/count_tokens", false],
    ["POST", "/v1beta:batchCreate", false],
    ["POST", "/admin/config/reload", false],
    ["GET", "/models", false],
    ["GET", "/v1/videos/req_123", false],
  ])("%s %s -> %s", (method, requestPath, expected) => {
    expect(isRateLimitedRequest(method, requestPath)).toBe(expected)
  })
})

describe("apiKeyPolicyMiddleware rate limiting", () => {
  let home: string
  let originalPath: string
  let originalDb: string | undefined

  beforeEach(async () => {
    resetApiKeyRateLimits()
    await closeUsageStore().catch(() => {})
    originalPath = PATHS.CONFIG_PATH
    originalDb = process.env.COPILOT_API_SQLITE_DB_PATH
    home = fs.mkdtempSync(path.join(os.tmpdir(), "api-key-rate-limit-"))
    PATHS.CONFIG_PATH = path.join(home, "config.json")
    process.env.COPILOT_API_SQLITE_DB_PATH = path.join(home, "usage.sqlite")
    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({ auth: { apiKeyConfigs: [] } }),
    )
    invalidateConfigCache()
  })

  afterEach(async () => {
    setSystemTime()
    resetApiKeyRateLimits()
    await closeUsageStore().catch(() => {})
    PATHS.CONFIG_PATH = originalPath
    if (originalDb === undefined) delete process.env.COPILOT_API_SQLITE_DB_PATH
    else process.env.COPILOT_API_SQLITE_DB_PATH = originalDb
    invalidateConfigCache()
    fs.rmSync(home, { recursive: true, force: true })
  })

  function createTestApp(key?: GatewayApiKeyConfig) {
    const app = new Hono()
    app.onError((error, c) => forwardError(c, error))
    app.use("*", traceIdMiddleware)
    app.use("*", async (_c, next) => {
      const context = requestContext.getStore()
      if (context) context.apiKey = key
      await next()
    })
    app.use("*", apiKeyPolicyMiddleware)

    app.post("/v1/messages/count_tokens", (c) => c.json({ input_tokens: 42 }))
    app.post("/v1/messages", async (c) => {
      const body = await c.req.json<{
        input?: number
        output?: number
        cacheRead?: number
        cacheCreation?: number
        duplicateUpstreamId?: string
        secondCallTokens?: number
        throwError?: boolean
      }>()
      if (body.throwError) {
        throw new Error("boom")
      }
      const event = {
        source: "copilot" as const,
        endpoint: "messages" as const,
        model: "claude-sonnet-4",
        input_tokens: body.input ?? 0,
        output_tokens: body.output ?? 0,
        cache_read_input_tokens: body.cacheRead ?? 0,
        cache_creation_input_tokens: body.cacheCreation ?? 0,
        ...(body.duplicateUpstreamId ?
          { upstreamRequestId: body.duplicateUpstreamId }
        : {}),
      }
      recordTokenUsageEvent(event)
      if (body.duplicateUpstreamId) {
        // Duplicate upstream request ID must not double-count TPM.
        recordTokenUsageEvent(event)
      }
      if (body.secondCallTokens) {
        recordTokenUsageEvent({
          source: "copilot",
          endpoint: "responses",
          model: "gpt-5",
          input_tokens: body.secondCallTokens,
        })
      }
      return c.json({ ok: true })
    })

    return app
  }

  test("enforces RPM and total-token TPM without requiring SQLite and skips count_tokens", async () => {
    // Break SQLite path to verify rate limiting works without SQLite.
    process.env.COPILOT_API_SQLITE_DB_PATH = home
    setSystemTime(new Date("2026-06-01T00:00:00.000Z"))

    const key: GatewayApiKeyConfig = {
      id: "limited",
      key: "sk-limited",
      rateLimit: { rpm: 3, tpm: 1_000 },
    }
    const app = createTestApp(key)

    // count_tokens is excluded from rate limiting.
    for (let i = 0; i < 5; i++) {
      const countRes = await app.request("/v1/messages/count_tokens", {
        method: "POST",
      })
      expect(countRes.status).toBe(200)
      expect(countRes.headers.get("X-RateLimit-Limit-Requests")).toBeNull()
    }

    // Request 1 consumes total_tokens = 200 + 100 + 300 + 100 + 50 (second call) = 750.
    // Duplicate upstreamRequestId must not double-count.
    const res1 = await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        input: 200,
        output: 100,
        cacheRead: 300,
        cacheCreation: 100,
        duplicateUpstreamId: "up-1",
        secondCallTokens: 50,
      }),
    })
    expect(res1.status).toBe(200)
    expect(res1.headers.get("X-RateLimit-Limit-Requests")).toBe("3")
    expect(res1.headers.get("X-RateLimit-Remaining-Requests")).toBe("2")
    expect(res1.headers.get("X-RateLimit-Limit-Tokens")).toBe("1000")
    expect(res1.headers.get("X-RateLimit-Remaining-Tokens")).toBe("1000")

    // Request 2 consumes 400 more -> total 1,150 >= 1,000.
    const res2 = await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: 400 }),
    })
    expect(res2.status).toBe(200)
    expect(res2.headers.get("X-RateLimit-Remaining-Tokens")).toBe("250")

    // Request 3 is blocked by TPM before hitting the handler.
    const res3 = await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: 10 }),
    })
    expect(res3.status).toBe(429)
    expect(res3.headers.get("X-RateLimit-Source")).toBe("gateway")
    expect(Number(res3.headers.get("Retry-After"))).toBe(60)
    expect(await res3.json()).toEqual({
      error: {
        message: "API key token rate limit (TPM) exceeded",
        type: "rate_limit_error",
        code: "api_key_tpm_exceeded",
      },
    })

    // Advance 60 seconds -> window slides clear and requests succeed again.
    setSystemTime(new Date("2026-06-01T00:01:00.000Z"))
    const res4 = await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: 10 }),
    })
    expect(res4.status).toBe(200)
  })

  test("holds concurrency during SSE streaming and releases on completion, cancel, abort, or error", async () => {
    const key: GatewayApiKeyConfig = {
      id: "stream-key",
      key: "sk-stream",
      rateLimit: { maxConcurrency: 1, tpm: 500 },
    }
    let releaseStream: (() => void) | undefined

    const app = new Hono()
    app.onError((error, c) => forwardError(c, error))
    app.use("*", traceIdMiddleware)
    app.use("*", async (_c, next) => {
      const context = requestContext.getStore()
      if (context) context.apiKey = key
      await next()
    })
    app.use("*", apiKeyPolicyMiddleware)
    app.post("/v1/responses", (c) =>
      streamSSE(c, async (stream) => {
        try {
          await stream.writeSSE({ data: "chunk-1" })
          await new Promise<void>((resolve) => {
            releaseStream = resolve
          })
          await stream.writeSSE({ data: "chunk-2" })
        } finally {
          recordTokenUsageEvent({
            source: "copilot",
            endpoint: "responses",
            model: "gpt-5",
            input_tokens: 300,
            output_tokens: 250,
          })
        }
      }),
    )
    app.post("/v1/chat/completions", () => {
      throw new Error("handler failed")
    })

    // 1. Open SSE stream and read first chunk; concurrency slot remains held.
    const sseRes = await app.request("/v1/responses", { method: "POST" })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get("X-RateLimit-Limit-Tokens")).toBe("500")
    const reader = sseRes.body!.getReader()
    const firstChunk = await reader.read()
    expect(firstChunk.done).toBe(false)

    const concurrentRes = await app.request("/v1/responses", { method: "POST" })
    expect(concurrentRes.status).toBe(429)
    expect(concurrentRes.headers.get("Retry-After")).toBe("1")
    expect(concurrentRes.headers.get("X-RateLimit-Source")).toBe("gateway")
    expect(await concurrentRes.json()).toMatchObject({
      error: { code: "api_key_concurrency_exceeded" },
    })

    // Finish SSE stream -> releases concurrency slot and settles 550 tokens (>= 500).
    releaseStream?.()
    while (!(await reader.read()).done) {
      // drain
    }
    expect(await getApiKeyRateLimitUsage(key)).toMatchObject({
      activeRequests: 0,
      tokensInWindow: 550,
    })

    // Next request is now blocked by TPM (not concurrency).
    const tpmBlocked = await app.request("/v1/responses", { method: "POST" })
    expect(tpmBlocked.status).toBe(429)
    expect(await tpmBlocked.json()).toMatchObject({
      error: { code: "api_key_tpm_exceeded" },
    })

    // 2. Test reader.cancel() and AbortController abort release concurrency.
    resetApiKeyRateLimits()
    const cancelRes = await app.request("/v1/responses", { method: "POST" })
    const cancelReader = cancelRes.body!.getReader()
    await cancelReader.read()
    expect((await getApiKeyRateLimitUsage(key)).activeRequests).toBe(1)
    await cancelReader.cancel()
    releaseStream?.()
    expect((await getApiKeyRateLimitUsage(key)).activeRequests).toBe(0)

    const abortController = new AbortController()
    const abortRes = await app.request("/v1/responses", {
      method: "POST",
      signal: abortController.signal,
    })
    expect(abortRes.status).toBe(200)
    expect((await getApiKeyRateLimitUsage(key)).activeRequests).toBe(1)
    abortController.abort()
    expect((await getApiKeyRateLimitUsage(key)).activeRequests).toBe(0)
    releaseStream?.()
    await Bun.sleep(10)
    // Even after abort releases concurrency, upstream usage reported on teardown still counts toward TPM.
    expect(
      (await getApiKeyRateLimitUsage(key)).tokensInWindow,
    ).toBeGreaterThanOrEqual(550)

    // 3. Handler error releases concurrency slot cleanly.
    resetApiKeyRateLimits()
    const errRes = await app.request("/v1/chat/completions", { method: "POST" })
    expect(errRes.status).toBe(500)
    expect((await getApiKeyRateLimitUsage(key)).activeRequests).toBe(0)
  })

  test("rolls back RPM and concurrency if spending quota rejects the request", async () => {
    const key: GatewayApiKeyConfig = {
      id: "both",
      key: "sk-both",
      quota: { period: "lifetime", amount: 0 },
      rateLimit: { rpm: 1, maxConcurrency: 1 },
    }
    const app = createTestApp(key)
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: 10 }),
    })
    expect(res.status).toBe(429)
    expect(await res.json()).toMatchObject({
      error: { code: "api_key_quota_exceeded" },
    })
    expect(res.headers.get("X-RateLimit-Remaining-Requests")).toBeNull()
    expect(await getApiKeyRateLimitUsage(key)).toMatchObject({
      requestsInWindow: 0,
      activeRequests: 0,
      remainingRequests: 1,
      remainingConcurrency: 1,
    })
  })

  test("exposes rate limit usage on /admin/api-keys/usage and prunes removed keys on reload", async () => {
    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        auth: {
          adminApiKey: "admin-key",
          apiKeyConfigs: [
            {
              id: "k-limited",
              key: "sk-limited",
              rateLimit: { rpm: 5, tpm: 1000, maxConcurrency: 2 },
            },
            {
              id: "k-plain",
              key: "sk-plain",
            },
          ],
        },
      }),
    )
    invalidateConfigCache()
    const server = createServer()

    const usageBefore = (await (
      await server.request("/admin/api-keys/usage", {
        headers: { "x-api-key": "admin-key" },
      })
    ).json()) as Array<{ id: string; rateLimit?: Record<string, unknown> }>

    const limitedEntry = usageBefore.find((entry) => entry.id === "k-limited")
    const plainEntry = usageBefore.find((entry) => entry.id === "k-plain")
    expect(limitedEntry?.rateLimit).toEqual({
      requestsInWindow: 0,
      tokensInWindow: 0,
      activeRequests: 0,
      remainingRequests: 5,
      remainingTokens: 1000,
      remainingConcurrency: 2,
      requestsResetAt: null,
      tokensResetAt: null,
    })
    expect(plainEntry?.rateLimit).toBeUndefined()

    // Trigger a request on k-limited, then remove it and reload config.
    const app = createTestApp({
      id: "k-limited",
      key: "sk-limited",
      rateLimit: { rpm: 5, tpm: 1000, maxConcurrency: 2 },
    })
    await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: 120 }),
    })
    expect(
      await getApiKeyRateLimitUsage({
        id: "k-limited",
        key: "sk-limited",
        rateLimit: { rpm: 5, tpm: 1000, maxConcurrency: 2 },
      }),
    ).toMatchObject({
      requestsInWindow: 1,
      tokensInWindow: 120,
    })

    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        auth: {
          adminApiKey: "admin-key",
          apiKeyConfigs: [{ id: "k-plain", key: "sk-plain" }],
        },
      }),
    )
    await reloadServerConfig()

    expect(
      await getApiKeyRateLimitUsage({
        id: "k-limited",
        key: "sk-limited",
        rateLimit: { rpm: 5, tpm: 1000, maxConcurrency: 2 },
      }),
    ).toMatchObject({
      requestsInWindow: 0,
      tokensInWindow: 0,
    })
  })

  test("blocks percent-encoded line terminators on Gemini /v1beta/models routes on createServer()", async () => {
    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        auth: {
          apiKeyConfigs: [
            {
              id: "gemini-rl",
              key: "sk-gemini",
              rateLimit: { rpm: 1, tpm: 100, maxConcurrency: 1 },
            },
          ],
        },
      }),
    )
    invalidateConfigCache()
    const server = createServer()

    // First request hits rate limiter (consumes the 1 RPM slot even if downstream validation fails).
    const first = await server.request(
      "/v1beta/models/gemini-2.5-pro%0A:generateContent",
      {
        method: "POST",
        headers: {
          "x-api-key": "sk-gemini",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      },
    )
    expect(first.status).not.toBe(429)
    expect(first.headers.get("X-RateLimit-Limit-Requests")).toBe("1")
    expect(first.headers.get("X-RateLimit-Remaining-Requests")).toBe("0")

    // Subsequent %0A and %0D requests must be rejected with 429 by the gateway limiter.
    for (const encodedPath of [
      "/v1beta/models/gemini-2.5-pro%0A:generateContent",
      "/v1beta/models/gemini-2.5-pro%0D:streamGenerateContent",
    ]) {
      const blocked = await server.request(encodedPath, {
        method: "POST",
        headers: {
          "x-api-key": "sk-gemini",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      })
      expect(blocked.status).toBe(429)
      expect(blocked.headers.get("X-RateLimit-Source")).toBe("gateway")
      expect(await blocked.json()).toMatchObject({
        error: { code: "api_key_rpm_exceeded" },
      })
    }
  })

  test("preserves upstream 429 headers and applies authoritative gateway headers on admitted raw and JSON responses", async () => {
    const key: GatewayApiKeyConfig = {
      id: "headers-key",
      key: "sk-headers",
      rateLimit: { rpm: 10, tpm: 5_000 },
    }

    const buildApp = (withCors: boolean) => {
      const app = new Hono()
      app.onError((error, c) => forwardError(c, error))
      app.use("*", traceIdMiddleware)
      if (withCors) app.use("*", cors())
      app.use("*", async (_c, next) => {
        const context = requestContext.getStore()
        if (context) context.apiKey = key
        await next()
      })
      app.use("*", apiKeyPolicyMiddleware)

      app.post("/v1/images/generations", () => {
        return new Response(
          JSON.stringify({ error: { message: "upstream limited" } }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "33",
              "x-ratelimit-remaining-requests": "0",
            },
          },
        )
      })
      app.post("/v1/images/edits", () => {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-limit-requests": "999",
            "x-ratelimit-remaining-requests": "998",
          },
        })
      })
      app.post("/v1/responses", () => {
        throw new HTTPError(
          "Upstream rate limited",
          new Response(JSON.stringify({ error: { message: "upstream 429" } }), {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "17",
              "x-ratelimit-remaining-requests": "0",
            },
          }),
        )
      })
      return app
    }

    for (const withCors of [true, false]) {
      resetApiKeyRateLimits()
      const app = buildApp(withCors)

      // Raw proxy 429 preserves upstream rate-limit headers without gateway clobbering.
      const proxy429 = await app.request("/v1/images/generations", {
        method: "POST",
      })
      expect(proxy429.status).toBe(429)
      expect(proxy429.headers.get("retry-after")).toBe("33")
      expect(proxy429.headers.get("x-ratelimit-remaining-requests")).toBe("0")
      expect(proxy429.headers.get("x-ratelimit-limit-tokens")).toBeNull()
      expect(proxy429.headers.get("x-ratelimit-source")).toBeNull()

      // Raw proxy 200 consistently receives authoritative gateway headers (even without cors()).
      const proxy200 = await app.request("/v1/images/edits", { method: "POST" })
      expect(proxy200.status).toBe(200)
      expect(proxy200.headers.get("x-ratelimit-limit-requests")).toBe("10")
      expect(proxy200.headers.get("x-ratelimit-remaining-requests")).toBe("8")
      expect(proxy200.headers.get("x-ratelimit-limit-tokens")).toBe("5000")

      // HTTPError(429) forwarded via forwardError preserves upstream headers without mixing gateway headers.
      const httpErr429 = await app.request("/v1/responses", { method: "POST" })
      expect(httpErr429.status).toBe(429)
      expect(httpErr429.headers.get("retry-after")).toBe("17")
      expect(httpErr429.headers.get("x-ratelimit-remaining-requests")).toBe("0")
      expect(httpErr429.headers.get("x-ratelimit-limit-tokens")).toBeNull()
      expect(httpErr429.headers.get("x-ratelimit-source")).toBeNull()
    }
  })

  test("returns live rateLimit usage on /admin/api-keys/usage without SQLite for uncapped keys while failing closed for capped keys", async () => {
    process.env.COPILOT_API_SQLITE_DB_PATH = home
    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        auth: {
          adminApiKey: "admin-key",
          apiKeyConfigs: [
            {
              id: "k-rl-only",
              key: "sk-rl-only",
              rateLimit: { rpm: 10, tpm: 2000, maxConcurrency: 2 },
            },
          ],
        },
      }),
    )
    invalidateConfigCache()
    const server = createServer()

    const uncappedRes = await server.request("/admin/api-keys/usage", {
      headers: { "x-api-key": "admin-key" },
    })
    expect(uncappedRes.status).toBe(200)
    expect(await uncappedRes.json()).toEqual([
      {
        id: "k-rl-only",
        currency: "USD",
        usedAmount: 0,
        remainingAmount: null,
        resetsAt: null,
        rateLimit: {
          requestsInWindow: 0,
          tokensInWindow: 0,
          activeRequests: 0,
          remainingRequests: 10,
          remainingTokens: 2000,
          remainingConcurrency: 2,
          requestsResetAt: null,
          tokensResetAt: null,
        },
      },
    ])

    // When a key has a spending quota and SQLite fails, the endpoint still surfaces an error.
    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        auth: {
          adminApiKey: "admin-key",
          apiKeyConfigs: [
            {
              id: "k-capped",
              key: "sk-capped",
              quota: { period: "lifetime", amount: 5 },
              rateLimit: { rpm: 10 },
            },
          ],
        },
      }),
    )
    invalidateConfigCache()
    const cappedRes = await server.request("/admin/api-keys/usage", {
      headers: { "x-api-key": "admin-key" },
    })
    expect(cappedRes.status).toBe(500)
  })
})
