import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { Hono } from "hono"
import { createServer, type Socket } from "node:net"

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
  test("admission across two clients is atomic; release/refund is owner-specific and idempotent", async () => {
    const a = instance(),
      b = instance()
    const key = {
      id: randomUUID(),
      key: "fixture",
      rateLimit: { rpm: 2, tpm: 40, maxConcurrency: 1 },
    }
    expect(await a.acquire({ ...key, rateLimit: {} })).toBeNull()
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).acquire(key)),
    )
    const first = results.find((x) => x?.allowed)
    if (!first?.allowed) throw new Error("no successful admission")
    expect(results.filter((x) => x?.allowed)).toHaveLength(1)
    expect(
      results.filter(
        (x) => x && !x.allowed && x.code === "api_key_concurrency_exceeded",
      ),
    ).toHaveLength(11)
    await Promise.all([
      first.lease.release({ refundRequest: true }),
      first.lease.release({ refundRequest: true }),
    ])
    expect(await b.inspect(key)).toMatchObject({
      activeRequests: 0,
      requestsInWindow: 0,
    })
    const next = await b.acquire(key)
    if (!next?.allowed) throw new Error("refund lost")
    next.lease.settleTokens(10.9)
    next.lease.settleTokens(-1)
    await next.lease.release()
    next.lease.settleTokens(30) // upstream usage may arrive after cancellation
    expect(await b.inspect(key)).toMatchObject({
      tokensInWindow: 40,
      requestsInWindow: 1,
    })
    expect(await a.acquire(key)).toMatchObject({
      allowed: false,
      code: "api_key_tpm_exceeded",
      headers: { remainingTokens: 0, remainingRequests: 1 },
    })
    const unlimitedTokens = { ...key, rateLimit: { rpm: 2 } }
    const last = await a.acquire(unlimitedTokens)
    if (!last?.allowed) throw new Error("admission lost")
    await last.lease.release()
    const blocked = await b.acquire(unlimitedTokens)
    expect(blocked).toMatchObject({
      allowed: false,
      code: "api_key_rpm_exceeded",
      headers: { remainingRequests: 0 },
    })
    if (blocked && !blocked.allowed)
      expect(blocked.retryAfterSec).toBeWithin(1, 61)
  })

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

  test("TPM waits for enough buckets to expire, ignores expired history, then admits", async () => {
    const key = { id: randomUUID(), key: "fixture", rateLimit: { tpm: 5 } }
    const name = `copilot-api:rl:{${createHash("sha256").update(key.id).digest("hex")}}:tok`
    const raw = new Bun.RedisClient(url)
    try {
      const clock = (await raw.send("TIME", [])) as [string, string]
      const sec = Number(clock[0])
      await raw.send("HSET", [
        name,
        String(sec - 65),
        "100",
        String(sec - 35),
        "2",
        String(sec - 15),
        "9",
      ])
      await raw.expire(name, 61)
      const store = instance()
      expect(await store.inspect(key)).toMatchObject({ tokensInWindow: 11 })
      const blocked = await store.acquire(key)
      if (!blocked || blocked.allowed) throw new Error("TPM was not enforced")
      expect(blocked.retryAfterSec).toBeWithin(44, 46)
      expect(blocked.headers.resetTokensSec).toBe(blocked.retryAfterSec)
      await raw.send("HDEL", [name, String(sec - 15)])
      const result = await store.acquire(key)
      expect(result?.allowed).toBe(true)
      if (result?.allowed) await result.lease.release()
    } finally {
      raw.close()
    }
  })
  test("crashed process eventually frees its slot", async () => {
    const a = instance(500),
      b = instance(500)
    const key = {
      id: randomUUID(),
      key: "fixture",
      rateLimit: { maxConcurrency: 1 },
    }
    expect((await a.acquire(key))?.allowed).toBe(true)
    a.close()
    expect((await b.acquire(key))?.allowed).toBe(false)
    await Bun.sleep(650)
    const next = await b.acquire(key)
    expect(next?.allowed).toBe(true)
    if (next?.allowed) await next.lease.release()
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

test("an unresponsive peer cannot leave admission pending indefinitely", async () => {
  const sockets = new Set<Socket>()
  const peer = createServer((socket) => {
    sockets.add(socket)
  })
  await new Promise<void>((resolve) => {
    peer.listen(0, "127.0.0.1", resolve)
  })
  try {
    const address = peer.address()
    if (!address || typeof address === "string") throw new Error("no test port")
    const store = new RedisRateLimitStore(
      `redis://127.0.0.1:${address.port}`,
      400,
    )
    stores.push(store)
    const started = performance.now()
    await expect(
      store.acquire({ id: "timeout", key: "fixture", rateLimit: { rpm: 1 } }),
    ).rejects.toThrow("rate limit store is unavailable")
    expect(performance.now() - started).toBeLessThan(1500)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => peer.close(() => resolve()))
  }
})
