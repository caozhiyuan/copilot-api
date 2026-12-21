import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"

import { Redis } from "ioredis"

import { createRedisQuotaCooldowns } from "@copilot-api/cluster/quota/redis-quota-cooldowns"

const url = process.env.COPILOT_API_TEST_REDIS_URL

test.each([
  "https://user:secret@example.test",
  "redis://user:secret@example.test/not-a-db",
])("rejects unsupported Redis URLs without disclosing them", (url) => {
  expect(() => createRedisQuotaCooldowns(url)).toThrow(
    "Redis quota cooldown store is unavailable",
  )
})

describe.skipIf(!url)("Redis quota cooldowns", () => {
  test("shares cooldowns across clients, matching scopes and taking maximum expiry", async () => {
    const a = createRedisQuotaCooldowns(url!)
    const b = createRedisQuotaCooldowns(url!)
    const provider = randomUUID()
    const now = Date.now()
    const target = { model: "model:1", serviceTier: "priority" }
    try {
      // A first command works without a prior readiness probe.
      await a.writeUpstreamQuotaCooldown(provider, "a", {}, now + 20_000, now)
      await b.ready()
      await Promise.all([
        a.writeUpstreamQuotaCooldown(
          provider,
          "b",
          { model: target.model },
          now + 23_000,
          now,
        ),
        b.writeUpstreamQuotaCooldown(
          provider,
          "c",
          { serviceTier: target.serviceTier },
          now + 22_000,
          now,
        ),
        a.writeUpstreamQuotaCooldown(provider, "a", target, now + 25_000, now),
        b.writeUpstreamQuotaCooldown(provider, "a", target, now + 21_000, now),
        b.writeUpstreamQuotaCooldown(
          provider,
          "d",
          { ...target, serviceTier: "standard" },
          now + 26_000,
          now,
        ),
        a.writeUpstreamQuotaCooldown(
          `${provider}:model`,
          "e",
          { model: "1" },
          now + 27_000,
          now,
        ),
      ])
      const rows = await b.readUpstreamQuotaCooldowns(provider, target, now)
      expect(
        rows.sort((left, right) =>
          left.credentialId.localeCompare(right.credentialId),
        ),
      ).toEqual([
        { credentialId: "a", retryAt: now + 25_000 },
        { credentialId: "b", retryAt: now + 23_000 },
        { credentialId: "c", retryAt: now + 22_000 },
      ])
      expect(await a.readUpstreamQuotaCooldowns(provider, {}, now)).toEqual([
        { credentialId: "a", retryAt: now + 20_000 },
      ])
      expect(
        await b.readUpstreamQuotaCooldowns(provider, target, now + 25_000),
      ).toEqual([])
    } finally {
      await Promise.all([a.close(), b.close()])
    }
  })

  test("expires a scope at its latest timestamp, even after shorter writes", async () => {
    const a = createRedisQuotaCooldowns(url!)
    const b = createRedisQuotaCooldowns(url!)
    const raw = new Redis(url!)
    const provider = randomUUID()
    const now = Date.now()
    const scope = Buffer.from(JSON.stringify([provider, "", ""])).toString(
      "base64url",
    )
    const key = `copilot-api:quota-cooldowns:v1:${scope}`
    try {
      await Promise.all([a.ready(), b.ready()])
      const later = now + 750
      await a.writeUpstreamQuotaCooldown(provider, "a", {}, later, now)
      await b.writeUpstreamQuotaCooldown(provider, "b", {}, now + 500, now)
      await a.writeUpstreamQuotaCooldown(provider, "expired", {}, now, now)
      expect(await raw.pexpiretime(key)).toBe(later)
      expect(await raw.zscore(key, "expired")).toBeNull()
      await Bun.sleep(Math.max(0, later - Date.now()) + 25)
      expect(await raw.exists(key)).toBe(0)
      expect(
        await b.readUpstreamQuotaCooldowns(provider, {}, Date.now()),
      ).toEqual([])
    } finally {
      raw.disconnect()
      await Promise.all([a.close(), b.close()])
    }
  })

  test("fails instead of silently falling back after close", async () => {
    const adapter = createRedisQuotaCooldowns(url!)
    await adapter.ready()
    await adapter.close()
    await expect(adapter.ready()).rejects.toThrow(
      "Redis quota cooldown store is unavailable",
    )
    await expect(
      adapter.readUpstreamQuotaCooldowns("unused", {}, Date.now()),
    ).rejects.toThrow("Redis quota cooldown store is unavailable")
  })
})
