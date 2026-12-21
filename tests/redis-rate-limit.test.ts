import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { Hono } from "hono"

import { RedisRateLimitStore } from "@copilot-api/cluster/rate-limit/redis-rate-limit-store"
import {
  ApiKeyRateLimiter,
  setSharedRateLimitStore,
} from "~/lib/auth/api-key-rate-limit"
import { apiKeyPolicyMiddleware } from "~/lib/auth/api-key-policy"
import { forwardError } from "~/lib/http/error"
import { traceIdMiddleware } from "~/lib/http/trace"
import { requestContext } from "~/lib/http/request-context"

const url = process.env.COPILOT_API_TEST_REDIS_URL
const stores: RedisRateLimitStore[] = []
function instance(ttl = 60_000) {
  const store = new RedisRateLimitStore(url!, ttl)
  stores.push(store)
  return store
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  setSharedRateLimitStore(undefined)
})
describe.skipIf(!url)("Redis Client API key rate limits", () => {
  test("live stream renews, expired owner cannot release a replacement or keep serving", async () => {
    const a = instance(600),
      b = instance(600)
    const key = {
      id: randomUUID(),
      key: "fixture",
      rateLimit: { maxConcurrency: 1 },
    }
    setSharedRateLimitStore(a)
    const app = new Hono()
    app.use("*", traceIdMiddleware)
    app.use("*", async (_c, next) => {
      requestContext.getStore()!.apiKey = key
      await next()
    })
    app.use("*", apiKeyPolicyMiddleware)
    let signal: AbortSignal | undefined
    app.post("/v1/responses", async (c) => {
      expect(await c.req.json()).toEqual({ stream: true })
      signal = c.req.raw.signal
      return new Response(
        new ReadableStream({
          start(controller) {
            signal!.addEventListener("abort", () => controller.close(), {
              once: true,
            })
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      )
    })
    const response = await app.request("/v1/responses", {
      method: "POST",
      body: '{"stream":true}',
    })
    await Bun.sleep(850)
    expect((await b.acquire(key))?.allowed).toBe(false)
    const raw = new Bun.RedisClient(url)
    try {
      const leases = `copilot-api:rl:{${createHash("sha256").update(key.id).digest("hex")}}:leases`
      await raw.del(leases) // simulate lost ownership, only touching this test's unique key
      const replacement = await b.acquire(key)
      if (!replacement?.allowed) throw new Error("replacement failed")
      await response.text()
      expect(signal?.aborted).toBe(true)
      expect((await b.inspect(key)).activeRequests).toBe(1)
      await replacement.lease.release()
    } finally {
      raw.close()
    }
  })
})

test.each(["lease", "client"])(
  "reports the first abort source before headers: %s",
  async (source) => {
    const client = new AbortController()
    const lost = new AbortController()
    const limiter = new ApiKeyRateLimiter()
    const key = { id: "fixture", key: "fixture", rateLimit: { rpm: 5 } }
    setSharedRateLimitStore({
      inspect: (k) => limiter.inspect(k),
      acquire(k) {
        const decision = limiter.acquire(k)
        if (!decision?.allowed) return decision
        return { ...decision, lease: { ...decision.lease, lost: lost.signal } }
      },
    })
    const app = new Hono()
    app.use("*", traceIdMiddleware)
    app.use("*", async (_c, next) => {
      requestContext.getStore()!.apiKey = key
      await next()
    })
    app.use("*", apiKeyPolicyMiddleware)
    app.post("/v1/images/generations", (c) => {
      if (source === "client") client.abort()
      lost.abort(new Error("lease lost"))
      return forwardError(c, new DOMException("Aborted", "AbortError"))
    })
    const res = await app.request("/v1/images/generations", {
      method: "POST",
      signal: client.signal,
    })
    expect(res.status).toBe(source === "lease" ? 503 : 499)
    if (source === "lease") {
      expect(await res.json()).toMatchObject({
        error: { code: "api_key_rate_limit_unavailable" },
      })
    }
    expect(limiter.inspect(key).activeRequests).toBe(0)
  },
)

test("Redis outage fails closed (503) rather than admitting locally", async () => {
  const store = new RedisRateLimitStore("redis://127.0.0.1:1")
  stores.push(store)
  setSharedRateLimitStore(store)
  const app = new Hono()
  app.use("*", traceIdMiddleware)
  app.use("*", async (_c, next) => {
    requestContext.getStore()!.apiKey = {
      id: "fixture",
      key: "fixture",
      rateLimit: { rpm: 5 },
    }
    await next()
  })
  app.use("*", apiKeyPolicyMiddleware)
  app.post("/v1/responses", () => new Response("should not run"))
  const res = await app.request("/v1/responses", { method: "POST" })
  expect(res.status).toBe(503)
  expect(await res.json()).toMatchObject({
    error: { code: "api_key_rate_limit_unavailable" },
  })
})
