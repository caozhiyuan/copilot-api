import { describe, expect, spyOn, test } from "bun:test"
import { randomBytes } from "node:crypto"

import consola from "consola"
import { Redis } from "ioredis"

import { createRedisClientKeyCache } from "../src/config/redis-client-key-cache"

const url = process.env.COPILOT_API_TEST_REDIS_URL
const fingerprint = () => randomBytes(32).toString("hex")
const cacheKey = (hash: string) => "copilot-api:client-key-auth:v1:" + hash
const errorMessage = "Redis client key cache is unavailable"

test.each([
  "https://user:secret@example.test",
  "redis://user:secret@example.test/not-a-db",
])(
  "rejects unsupported Redis URLs without disclosing credentials",
  (badUrl) => {
    expect(() => createRedisClientKeyCache(badUrl)).toThrow(errorMessage)
  },
)

test("unavailable Redis fails with a bounded sanitized error", async () => {
  const cache = createRedisClientKeyCache("redis://user:secret@127.0.0.1:1")
  const start = Date.now()
  try {
    await expect(cache.read(fingerprint())).rejects.toThrow(errorMessage)
    expect(Date.now() - start).toBeLessThan(2500)
  } finally {
    await cache.close()
  }
})

describe.skipIf(!url)("Redis client key cache", () => {
  test("shares only allowlisted fields, including disabled and expired restrictions, and expires after one hour", async () => {
    const a = createRedisClientKeyCache(url!)
    const b = createRedisClientKeyCache(url!)
    const raw = new Redis(url!)
    const hash = fingerprint()
    const record = {
      id: "abc",
      key: "not-a-real-bearer-secret",
      extra: "not-cached",
      name: "test",
      enabled: false,
      expiresAt: "2026-01-01T00:00:00.000Z",
      allowedModels: [],
      quota: {
        amount: 0,
        period: "month" as const,
        extra: "not-cached",
        currency: "EUR",
      },
      rateLimit: { rpm: 1, tpm: 2, maxConcurrency: 3, extra: "not-cached" },
    }
    try {
      expect(await a.read(hash)).toBeNull()
      expect(await raw.exists(cacheKey(hash))).toBe(0)
      await a.write(hash, record)
      expect(await b.read(hash)).toEqual({
        id: "abc",
        name: "test",
        enabled: false,
        expiresAt: record.expiresAt,
        allowedModels: [],
        quota: { amount: 0, period: "month", currency: "EUR" },
        rateLimit: { rpm: 1, tpm: 2, maxConcurrency: 3 },
      })
      const payload = await raw.get(cacheKey(hash))
      expect(payload).not.toContain(record.key)
      expect(payload).not.toContain("not-cached")
      expect(await raw.ttl(cacheKey(hash))).toBeGreaterThanOrEqual(3599)
      expect(await raw.ttl(cacheKey(hash))).toBeLessThanOrEqual(3600)
      await b.write(hash, { id: "abc" })
      expect(await a.read(hash)).toEqual({ id: "abc" })
    } finally {
      await raw.del(cacheKey(hash))
      raw.disconnect()
      await Promise.all([a.close(), b.close()])
    }
  })

  test("malformed, incomplete, or unknown payloads never authorize", async () => {
    const cache = createRedisClientKeyCache(url!)
    const raw = new Redis(url!)
    const hash = fingerprint()
    try {
      await cache.write(hash, { id: "abc" })
      const valid = JSON.parse((await raw.get(cacheKey(hash)))!) as Record<
        string,
        unknown
      >
      for (const payload of [
        "not-json",
        JSON.stringify({ id: "abc" }),
        JSON.stringify({ ...valid, enabled: "false" }),
        JSON.stringify({ ...valid, expiresAt: "invalid" }),
        JSON.stringify({
          ...valid,
          quota: { period: "month", amount: -1, currency: null },
        }),
        JSON.stringify({
          ...valid,
          rateLimit: { rpm: -1, tpm: null, maxConcurrency: null },
        }),
        JSON.stringify({ ...valid, key: "not-a-real-secret" }),
      ]) {
        await raw.set(cacheKey(hash), payload)
        await expect(cache.read(hash)).rejects.toThrow(errorMessage)
      }
      await expect(cache.write(hash, { id: "invalid id" })).rejects.toThrow(
        errorMessage,
      )
      await expect(cache.read("plaintext-secret")).rejects.toThrow(errorMessage)
      expect(await raw.exists(cacheKey("plaintext-secret"))).toBe(0)
    } finally {
      await raw.del(cacheKey(hash))
      raw.disconnect()
      await cache.close()
    }
    await expect(cache.read(hash)).rejects.toThrow(errorMessage)
  })

  test("double delete removes pre-commit cache fills and is drained by short-lived commands", async () => {
    const cache = createRedisClientKeyCache(url!)
    const reader = createRedisClientKeyCache(url!)
    const raw = new Redis(url!)
    const hashes = [fingerprint(), fingerprint()]
    try {
      await cache.invalidate([])
      await Promise.all(hashes.map((hash) => cache.write(hash, { id: "abc" })))
      await cache.invalidate([...hashes, hashes[0]])
      expect(await raw.exists(...hashes.map(cacheKey))).toBe(0)
      await Promise.all(hashes.map((hash) => reader.write(hash, { id: "abc" })))
      await cache.close({ drain: true })
      expect(await raw.exists(...hashes.map(cacheKey))).toBe(0)
    } finally {
      await raw.del(...hashes.map(cacheKey))
      raw.disconnect()
      await Promise.all([cache.close(), reader.close()])
    }
  }, 10000)

  test("second deletion is attempted after immediate failure and logs no secrets", async () => {
    const cache = createRedisClientKeyCache(url!)
    const raw = new Redis(url!)
    const hash = fingerprint()
    const warn = spyOn(consola, "warn").mockImplementation(
      Object.assign(() => {}, { raw: () => {} }),
    )
    try {
      await cache.write(hash, { id: "abc" })
      const del = spyOn(Redis.prototype, "del").mockImplementationOnce(() =>
        Promise.reject(new Error("sensitive raw error " + hash)),
      )
      try {
        await expect(cache.invalidate([hash])).rejects.toThrow(errorMessage)
      } finally {
        del.mockRestore()
      }
      expect(await raw.exists(cacheKey(hash))).toBe(1)
      await cache.close({ drain: true })
      expect(await raw.exists(cacheKey(hash))).toBe(0)
      expect(warn.mock.calls).toEqual([
        ["Redis client key cache invalidation failed"],
      ])
    } finally {
      warn.mockRestore()
      await raw.del(cacheKey(hash))
      raw.disconnect()
      await cache.close()
    }
  }, 10000)

  test("drain reports delayed invalidation failure without exposing Redis details", async () => {
    const cache = createRedisClientKeyCache(url!)
    const hash = fingerprint()
    const warn = spyOn(consola, "warn").mockImplementation(
      Object.assign(() => {}, { raw: () => {} }),
    )
    try {
      await cache.invalidate([hash])
      const del = spyOn(Redis.prototype, "del").mockImplementationOnce(() =>
        Promise.reject(new Error("sensitive raw error " + hash)),
      )
      try {
        await expect(cache.close({ drain: true })).rejects.toThrow(errorMessage)
      } finally {
        del.mockRestore()
      }
      expect(warn.mock.calls).toEqual([
        ["Redis client key cache invalidation failed"],
      ])
    } finally {
      warn.mockRestore()
      await cache.close()
    }
  }, 10000)
})
