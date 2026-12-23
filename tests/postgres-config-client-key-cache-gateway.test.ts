import { prepareClusterSchema } from "./fixtures/postgres-cluster-schema"
import { RedisClient, SQL } from "bun"
import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { createPostgresConfigStore } from "@copilot-api/runtime/config/postgres-config-store"
import { startGateway, startTcpRelay } from "./fixtures/postgres-config-gateway"

const pgUrl = process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL
const redisUrl = process.env.COPILOT_API_TEST_CONFIG_REDIS_URL
const cachePrefix = "copilot-api:client-key-auth:v1:"

async function eventually<T>(
  sample: () => Promise<T>,
  matches: (value: T) => boolean,
) {
  const until = Date.now() + 8000
  do {
    const value = await sample()
    if (matches(value)) return value
    await Bun.sleep(40)
  } while (Date.now() < until)
  throw new Error("Expected shared client key state was not reached")
}

test.skipIf(!pgUrl || !redisUrl)(
  "two real gateways use indexed cache misses, invalidate edits and repair a delayed backfill",
  async () => {
    const database = "copilot_client_keys_" + randomBytes(8).toString("hex")
    const root = new SQL({ url: pgUrl!, max: 1, connectionTimeout: 3 })
    const url = new URL(pgUrl!)
    url.pathname = "/" + database
    const encryptionKey = randomBytes(32).toString("base64")
    const db = new SQL({ url: url.href, max: 2, connectionTimeout: 3 })
    const redis = new RedisClient(redisUrl)
    const home = await mkdtemp(path.join(tmpdir(), "copilot-client-key-cache-"))
    const store = createPostgresConfigStore(url.href, encryptionKey)
    const clients: Array<Awaited<ReturnType<typeof startGateway>>> = []
    const cacheKeys = new Set<string>()
    let created = false
    let redisRelay: Awaited<ReturnType<typeof startTcpRelay>> | undefined
    let pgRelay: Awaited<ReturnType<typeof startTcpRelay>> | undefined
    const admin = randomBytes(24).toString("hex")
    const initial = randomBytes(24).toString("hex")
    const replacement = randomBytes(24).toString("hex")
    const record = { id: "stable-id", key: initial, enabled: true }
    const protectedPath = "/token-usage"
    const managementPath = "/admin/api-keys"

    async function request(
      base: string,
      endpoint: string,
      key: string,
      method = "GET",
      body?: unknown,
    ) {
      return fetch(base + endpoint, {
        method,
        headers: {
          "x-api-key": key,
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      })
    }
    async function status(
      expected: number,
      ...args: Parameters<typeof request>
    ) {
      const result = await request(...args)
      expect(result.status).toBe(expected)
      await result.body?.cancel()
    }
    async function cacheAddress() {
      const [row] = await db<Array<{ key_fingerprint: string }>>`
        SELECT key_fingerprint FROM copilot_config.client_api_keys WHERE id = 'stable-id' AND NOT deleted
      `
      const address = cachePrefix + row.key_fingerprint
      expect(row.key_fingerprint).toMatch(/^[a-f0-9]{64}$/)
      expect(address).not.toContain(initial)
      expect(address).not.toContain(replacement)
      cacheKeys.add(address)
      return address
    }
    try {
      await root`CREATE DATABASE ${root(database)}`
      created = true
      await prepareClusterSchema(url.href)
      await store.provision({
        auth: { adminApiKey: admin, isolateApiKeyUsage: true },
      })
      redisRelay = await startTcpRelay(new URL(redisUrl!), 6379)
      pgRelay = await startTcpRelay(url, 5432)
      const a = await startGateway(
        path.join(home, "a"),
        url.href,
        encryptionKey,
        redisRelay.url,
      )
      clients.push(a)
      const b = await startGateway(
        path.join(home, "b"),
        pgRelay.url,
        encryptionKey,
        redisRelay.url,
      )
      clients.push(b)
      await Promise.all([a.ready, b.ready])

      await status(401, b.base, protectedPath, initial)
      await status(200, a.base, managementPath, admin, "PUT", record)
      await status(200, b.base, protectedPath, initial)
      const oldAddress = await cacheAddress()
      // Let the creation's delayed invalidation finish so the edit below
      // independently proves that its own second DEL runs.
      await eventually(
        () => redis.get(oldAddress),
        (value) => value === null,
      )
      await status(200, b.base, protectedPath, initial)
      const cached = await redis.get(oldAddress)
      expect(cached).not.toBeNull()
      expect(cached).not.toContain(initial)
      expect(JSON.parse(cached!)).toMatchObject({
        id: record.id,
        enabled: true,
      })
      expect(JSON.parse(cached!)).not.toHaveProperty("key")
      const ttl = Number(await redis.send("TTL", [oldAddress]))
      expect(ttl).toBeGreaterThan(3590)
      expect(ttl).toBeLessThanOrEqual(3600)

      // Historical usage belongs to the stable ID, not to the presented key.
      await db`INSERT INTO copilot_usage.token_usage_events
        (created_at_ms, created_at_utc, trace_id, source, endpoint, model, total_tokens, api_key_id)
        VALUES (${Date.now()}, ${new Date().toISOString()}, 'history', 'fixture', '/responses', 'fixture', 17, ${record.id})`
      const before = await request(
        b.base,
        protectedPath + "/events?period=lifetime",
        initial,
      )
      expect(before.status).toBe(200)
      const history = (await before.json()) as {
        items: unknown[]
        total: number
      }
      expect(JSON.stringify(history)).toContain("history")

      await status(200, a.base, managementPath, admin, "PUT", {
        ...record,
        enabled: false,
      })
      await status(401, b.base, protectedPath, initial)
      // Reproduce a stale cache fill from an in-flight pre-commit lookup
      // after the first DEL. The real delayed DEL must remove it.
      await redis.send("SET", [oldAddress, cached!, "EX", "3600"])
      await eventually(
        () => redis.get(oldAddress),
        (value) => value === null,
      )
      await status(401, b.base, protectedPath, initial)

      const policy = {
        ...record,
        key: replacement,
        name: "edited",
        allowedModels: ["fixture"],
        quota: { period: "lifetime", amount: 12 },
        rateLimit: { rpm: 120, tpm: 10000, maxConcurrency: 3 },
      }
      await status(200, a.base, managementPath, admin, "PUT", policy)
      await status(401, b.base, protectedPath, initial)
      await status(200, b.base, protectedPath, replacement)
      const address = await cacheAddress()
      expect(address).not.toBe(oldAddress)
      const edited: unknown = JSON.parse((await redis.get(address))!)
      expect(edited).toMatchObject({
        id: record.id,
        name: "edited",
        enabled: true,
        allowedModels: ["fixture"],
        quota: policy.quota,
        rateLimit: policy.rateLimit,
      })
      expect(JSON.stringify(edited)).not.toContain(replacement)
      const after = await request(
        b.base,
        protectedPath + "/events?period=lifetime",
        replacement,
      )
      expect(after.status).toBe(200)
      expect(await after.json()).toMatchObject({
        items: history.items,
        total: history.total,
      })
      expect((await store.read()).config.auth).not.toHaveProperty(
        "apiKeyConfigs",
      )
      const [stored] = await db<
        Array<{ encrypted_key: string }>
      >`SELECT encrypted_key FROM copilot_config.client_api_keys WHERE id = 'stable-id' AND NOT deleted`
      expect(stored?.encrypted_key).not.toContain(replacement)

      // Insert a large synthetic index population. Decoy ciphertexts are
      // intentionally invalid: any unrelated row decryption fails this test.
      await db`INSERT INTO copilot_config.client_api_keys (id, encrypted_key, key_fingerprint)
        SELECT 'decoy-' || i, 'not-decryptable', encode(sha256(convert_to('decoy-' || i, 'UTF8')), 'hex')
        FROM generate_series(1, 100000) AS i`
      await db`ANALYZE copilot_config.client_api_keys`
      const fingerprint = address.slice(cachePrefix.length)
      const [plan] = await db<
        Array<Record<string, unknown>>
      >`EXPLAIN (ANALYZE, FORMAT JSON)
        SELECT row_to_json(k) AS row FROM copilot_config.document d
        LEFT JOIN copilot_config.client_api_keys k ON NOT k.deleted AND k.key_fingerprint = ${fingerprint}
        WHERE d.singleton AND NOT d.deleted AND d.client_key_version = 2 AND NOT pg_is_in_recovery()`
      const planText = JSON.stringify(plan)
      expect(planText).toContain("Index Scan")
      expect(planText).toContain('"Actual Rows":1')
      expect(planText).not.toMatch(
        /"Node Type":"Seq Scan"[^}]*"Relation Name":"client_api_keys"/,
      )

      // Let the rotation's delayed deletion finish before witnessing a
      // deterministic cache hit; no unrelated decoy may be decrypted.
      await eventually(
        () => redis.get(address),
        (value) => value === null,
      )
      // Cache miss must load only its matching row, not read/decrypt decoys.
      await redis.del(address)
      await status(200, b.base, protectedPath, replacement)
      expect(await redis.get(address)).not.toBeNull()
      // An exclusive table lock witnesses the hit performs no key-table SQL.
      // Document revision and usage reads remain independently available.
      await db.begin(async (tx) => {
        await tx`LOCK TABLE copilot_config.client_api_keys IN ACCESS EXCLUSIVE MODE`
        await status(200, b.base, protectedPath, replacement)
      })

      await db`DELETE FROM copilot_config.client_api_keys WHERE id LIKE 'decoy-%'`
      // Expire rather than deleting the entry: a later request must fill it
      // again and restore the configured one-hour expiration.
      await redis.send("PEXPIRE", [address, "1"])
      await eventually(
        () => redis.get(address),
        (value) => value === null,
      )
      await status(200, b.base, protectedPath, replacement)
      expect(Number(await redis.send("TTL", [address]))).toBeGreaterThan(3590)
      // Redis loss must use the authoritative PostgreSQL indexed lookup.
      redisRelay.pause()
      await status(200, b.base, protectedPath, replacement)
      await status(401, b.base, protectedPath, initial)
      pgRelay.pause()
      await status(503, b.base, protectedPath, replacement)
      pgRelay.resume()
      await eventually(
        async () => {
          const result = await request(b.base, protectedPath, replacement)
          await result.body?.cancel()
          return result.status
        },
        (value) => value === 200,
      )
      redisRelay.resume()
      await redis.del(address)
      await eventually(
        async () => {
          await status(200, a.base, protectedPath, replacement)
          return redis.get(address)
        },
        (value) => value !== null,
      )
      await status(200, a.base, managementPath + "/stable-id", admin, "DELETE")
      await status(401, b.base, protectedPath, replacement)
      for (const activeOnly of [false, true]) {
        const options = await request(
          b.base,
          managementPath + "/options?name=edited&activeOnly=" + activeOnly,
          admin,
        )
        expect(options.status).toBe(200)
        expect(await options.json()).toEqual({ items: [], hasMore: false })
      }
      const [usage] = await db<
        Array<{ api_key_id: string; total_tokens: number }>
      >`SELECT api_key_id, total_tokens FROM copilot_usage.token_usage_events WHERE trace_id = 'history'`
      expect(usage?.api_key_id).toBe(record.id)
      expect(Number(usage?.total_tokens)).toBe(17)
      // Revocation hides the key, not the ledger. Reusing the internal ID
      // deliberately inherits its historical charges, never a fresh budget.
      await db`INSERT INTO copilot_usage.api_key_quota_usage
        (api_key_id, period, period_start_ms, used_cost_nanos)
        VALUES (${record.id}, 'lifetime', 0, 12000000000)`
      await status(200, a.base, managementPath, admin, "PUT", policy)
      await status(200, b.base, protectedPath, replacement)
      const denied = await request(
        b.base,
        "/v1/responses",
        replacement,
        "POST",
        {
          model: "fixture",
          input: "test",
        },
      )
      expect(denied.status).toBe(429)
      expect(await denied.json()).toMatchObject({
        error: { code: "api_key_quota_exceeded" },
      })
      const generations = await db<
        Array<{ deleted: boolean; updated_by: string }>
      >`
        SELECT deleted, updated_by FROM copilot_config.client_api_keys
        WHERE id = ${record.id} ORDER BY row_id`
      expect([...generations]).toEqual([
        { deleted: true, updated_by: "admin" },
        { deleted: false, updated_by: "admin" },
      ])
    } finally {
      redisRelay?.stop()
      pgRelay?.stop()
      for (const { gateway } of clients)
        if (gateway.exitCode === null) gateway.kill("SIGKILL")
      await Promise.allSettled(
        clients.flatMap(({ gateway, ready }) => [gateway.exited, ready]),
      )
      for (const cacheKey of cacheKeys)
        await redis.del(cacheKey).catch(() => {})
      redis.close()
      await store.close()
      await db.close({ timeout: 2 })
      try {
        if (created) await root`DROP DATABASE ${root(database)} WITH (FORCE)`
      } finally {
        await root.close({ timeout: 2 })
        await rm(home, { recursive: true, force: true })
      }
    }
  },
  60_000,
)
