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
const channel = "copilot-api:config:revision:v1"

async function eventually<T>(
  sample: () => T | Promise<T>,
  matches: (value: T) => boolean,
): Promise<T> {
  const deadline = Date.now() + 4000
  do {
    const value = await sample()
    if (matches(value)) return value
    await Bun.sleep(20)
  } while (Date.now() < deadline)
  throw new Error("Timed out waiting for Redis configuration notification")
}

// Run against dedicated test services; the PG role must have CREATEDB.
test.skipIf(!pgUrl || !redisUrl)(
  "Redis propagates committed PG revisions without gateway requests and remains optional",
  async () => {
    const db = "copilot_config_redis_" + randomBytes(8).toString("hex")
    const sql = new SQL({ url: pgUrl!, max: 1, connectionTimeout: 3 })
    const destination = new URL(pgUrl!)
    destination.pathname = "/" + db
    const key = randomBytes(32).toString("base64")
    const external = createPostgresConfigStore(destination.href, key)
    const monitor = new RedisClient(redisUrl)
    const publisher = new RedisClient(redisUrl)
    const home = await mkdtemp(path.join(tmpdir(), "copilot-pg-redis-"))
    const clients: Array<Awaited<ReturnType<typeof startGateway>>> = []
    let relay: Awaited<ReturnType<typeof startTcpRelay>> | undefined
    let pgRelay: Awaited<ReturnType<typeof startTcpRelay>> | undefined
    let created = false
    const messages: Array<string> = []
    const adminKey = "fixture-redis-admin"
    const clientKey = "fixture-redis-client"
    const nextKey = "fixture-redis-replacement"
    const auth = {
      adminApiKey: adminKey,
      apiKeyConfigs: [{ id: "original", key: clientKey, enabled: true }],
    }

    function request(
      base: string,
      endpoint: string,
      apiKey: string,
      method = "GET",
      body?: unknown,
    ): Promise<Response> {
      return fetch(base + endpoint, {
        method,
        headers: {
          "x-api-key": apiKey,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      })
    }

    try {
      await sql`CREATE DATABASE ${sql(db)}`
      created = true
      await prepareClusterSchema(destination.href)
      await external.provision({
        auth,
        modelMappings: { alias: "gpt-5-mini" },
      })
      await monitor.subscribe(channel, (message) => messages.push(message))
      relay = await startTcpRelay(new URL(redisUrl!), 6379)
      const a = await startGateway(
        path.join(home, "a"),
        destination.href,
        key,
        relay.url,
      )
      clients.push(a)
      pgRelay = await startTcpRelay(destination, 5432)
      const b = await startGateway(
        path.join(home, "b"),
        pgRelay.url,
        key,
        relay.url,
      )
      clients.push(b)
      await Promise.all([a.ready, b.ready])

      await eventually(
        () => publisher.send("PUBSUB", ["NUMSUB", channel]),
        (result: [string, number]) => Number(result[1]) >= 3,
      )
      expect(await b.snapshot()).toEqual({
        revision: 1,
        modelMappings: { alias: "gpt-5-mini" },
      })

      const write = await request(
        a.base,
        "/admin/config/model-mappings",
        adminKey,
        "POST",
        {
          modelMappings: { alias: ["dash/qwen-plus", "gpt-5-mini"] },
        },
      )
      expect(write.status).toBe(200)
      await write.body?.cancel()
      await eventually(
        () => messages.length,
        (count) => count > 0,
      )
      expect(messages).toEqual(["2"])

      // No HTTP to node B after readiness. IPC observes its existing in-memory
      // snapshot without reading PostgreSQL or participating in invalidation.
      const refresh = await eventually(
        () => b.snapshot(),
        ({ revision }) => revision === 2,
      )
      expect(refresh.modelMappings).toEqual({
        alias: ["dash/qwen-plus", "gpt-5-mini"],
      })

      await external.write(
        {
          auth: { adminApiKey: adminKey },
          modelMappings: { alias: "gpt-5.4" },
        },
        2,
      )
      await publisher.publish(channel, "1")
      await publisher.publish(channel, "2")
      await eventually(
        () => messages.length,
        (count) => count >= 3,
      )
      expect(messages.slice(0, 3)).toEqual(["2", "1", "2"])
      await Bun.sleep(100)
      expect(await b.snapshot()).toEqual(refresh)

      await publisher.publish(channel, "3")
      const updated = await eventually(
        () => b.snapshot(),
        ({ revision }) => revision === 3,
      )
      expect(updated.modelMappings).toEqual({ alias: "gpt-5.4" })

      // Only B loses PostgreSQL. Redis stays connected and there is no second
      // publication or HTTP request to B to trigger a fresh read.
      const dbRelay = pgRelay
      dbRelay.pause()
      await external.write(
        {
          auth: { adminApiKey: adminKey },
          modelMappings: { alias: "gpt-5.5" },
        },
        3,
      )
      await publisher.publish(channel, "4")
      await eventually(
        () => dbRelay.rejectedConnections,
        (count) => count > 0,
      )
      expect(await b.snapshot()).toEqual(updated)
      dbRelay.resume()
      expect(
        await eventually(
          () => b.snapshot(),
          ({ revision }) => revision === 4,
        ),
      ).toEqual({ revision: 4, modelMappings: { alias: "gpt-5.5" } })

      // Forcibly close both subscribers and publishers, without changing the
      // backing PG or Redis instances or any other test's connections.
      relay.stop()
      const revoked = await request(
        a.base,
        "/admin/api-keys/original",
        adminKey,
        "DELETE",
      )
      // PostgreSQL committed, but the invalidation outcome could not be
      // confirmed. The caller must inspect the authoritative key list.
      expect(revoked.status).toBe(503)
      await revoked.body?.cancel()
      const replacement = await request(
        a.base,
        "/admin/api-keys",
        adminKey,
        "PUT",
        {
          id: "replacement",
          key: nextKey,
          enabled: true,
        },
      )
      expect(replacement.status).toBe(503)
      await replacement.body?.cancel()
      expect(await external.read()).toMatchObject({
        revision: 4,
        config: { auth: { adminApiKey: adminKey } },
      })
      expect(await external.listClientKeys()).toEqual([
        { id: "replacement", key: nextKey, enabled: true },
      ])

      const denied = await request(b.base, "/token-usage", clientKey)
      expect(denied.status).toBe(401)
      await denied.body?.cancel()
      const allowed = await request(b.base, "/token-usage", nextKey)
      expect(allowed.status).toBe(200)
      await allowed.body?.cancel()

      expect(await Promise.all(clients.map((client) => client.stop()))).toEqual(
        [0, 0],
      )
    } finally {
      relay?.stop()
      pgRelay?.stop()
      for (const { gateway } of clients) {
        if (gateway.exitCode === null) gateway.kill("SIGKILL")
      }
      await Promise.allSettled(
        clients.flatMap(({ gateway, ready }) => [gateway.exited, ready]),
      )
      monitor.close()
      publisher.close()
      await external.close()
      try {
        if (created) await sql`DROP DATABASE ${sql(db)} WITH (FORCE)`
      } finally {
        await sql.close({ timeout: 2 })
        await rm(home, { recursive: true, force: true })
      }
    }
  },
  30_000,
)
