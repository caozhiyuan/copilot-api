import { prepareClusterSchema } from "./fixtures/postgres-cluster-schema"
import { SQL } from "bun"
import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { createPostgresConfigStore } from "@copilot-api/runtime/config/postgres-config-store"
import { startGateway, startTcpRelay } from "./fixtures/postgres-config-gateway"

const pgUrl = process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL
const redisUrl = process.env.COPILOT_API_TEST_CONFIG_REDIS_URL

async function eventually<T>(
  sample: () => Promise<T>,
  matches: (value: T) => boolean,
  timeout = 38_000,
): Promise<T> {
  const deadline = Date.now() + timeout
  do {
    const value = await sample()
    if (matches(value)) return value
    await Bun.sleep(100)
  } while (Date.now() < deadline)
  throw new Error("Expected cluster hot path state was not reached")
}

test.skipIf(!pgUrl || !redisUrl)(
  "warm model requests bypass PG reads; admin auth remains live and ledger failures recover via periodic probes",
  async () => {
    const database = "copilot_hotpath_" + randomBytes(8).toString("hex")
    const root = new SQL({ url: pgUrl!, max: 1, connectionTimeout: 3 })
    const destination = new URL(pgUrl!)
    destination.pathname = "/" + database
    const db = new SQL({ url: destination.href, max: 2, connectionTimeout: 3 })
    const key = randomBytes(32).toString("base64")
    const configStore = createPostgresConfigStore(destination.href, key)
    const home = await mkdtemp(path.join(tmpdir(), "copilot-hotpath-"))
    const clients: Array<Awaited<ReturnType<typeof startGateway>>> = []
    let relay: Awaited<ReturnType<typeof startTcpRelay>> | undefined
    let created = false
    const admin = randomBytes(24).toString("hex")
    const nextAdmin = randomBytes(24).toString("hex")
    const bearer = randomBytes(24).toString("hex")
    const budgetBearer = randomBytes(24).toString("hex")
    const config = {
      auth: {
        adminApiKey: admin,
        apiKeyConfigs: [
          { id: "ordinary", key: bearer, enabled: true },
          {
            id: "budgeted",
            key: budgetBearer,
            enabled: true,
            quota: { period: "lifetime" as const, amount: 1 },
          },
        ],
      },
      providers: {
        fixture: {
          enabled: true,
          type: "openai-responses",
          baseUrl: "https://hotpath.fixture.invalid/v1",
          apiKey: "mock-provider-key",
          pricingCurrency: "USD",
          models: { "fixture-model": { pricing: { input: 1, output: 1 } } },
        },
      },
      modelMappings: { alias: "fixture/model" },
    }
    async function request(
      base: string,
      endpoint: string,
      token: string,
      body?: unknown,
    ) {
      return fetch(base + endpoint, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "x-api-key": token,
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      })
    }
    async function model(base: string, token = bearer) {
      const res = await request(base, "/fixture/v1/responses", token, {
        model: "fixture-model",
        input: "fixture",
      })
      const payload = await res.json()
      if (res.status === 200)
        expect(payload).toMatchObject({ id: "resp_hotpath_fixture" })
      return res.status
    }
    async function health(base: string) {
      const response = await fetch(base + "/health", {
        signal: AbortSignal.timeout(8000),
      })
      await response.body?.cancel()
      return response.status
    }
    async function adminStatus(base: string, token: string) {
      const res = await request(base, "/admin/config/model-mappings", token)
      await res.body?.cancel()
      return res.status
    }
    try {
      await root`CREATE DATABASE ${root(database)}`
      created = true
      await prepareClusterSchema(destination.href)
      await configStore.provision(config)
      relay = await startTcpRelay(destination, 5432)
      const a = await startGateway(
        path.join(home, "a"),
        destination.href,
        key,
        redisUrl,
        false,
        true,
      )
      clients.push(a)
      const b = await startGateway(
        path.join(home, "b"),
        relay.url,
        key,
        redisUrl,
        false,
        true,
      )
      clients.push(b)
      await Promise.all([a.ready, b.ready])

      expect(await model(a.base)).toBe(200)
      expect(await model(b.base)).toBe(200)
      expect(await model(b.base, budgetBearer)).toBe(200)
      // All primary read sources for an ordinary, non-affinity inference
      // request are locked. The recorded usage event itself can still write.
      await db.begin(async (tx) => {
        await tx`LOCK TABLE copilot_config.document, copilot_config.client_api_keys,
          copilot_usage.schema_migrations IN ACCESS EXCLUSIVE MODE`
        expect(await model(a.base)).toBe(200)
        expect(await model(b.base)).toBe(200)
      })
      await eventually(
        async () =>
          Number(
            (
              await db<
                Array<{ n: number | string }>
              >`SELECT count(*) AS n FROM copilot_usage.token_usage_events WHERE api_key_id = 'ordinary'`
            )[0]?.n,
          ),
        (count) => count >= 4,
        4000,
      )

      // A direct commit intentionally emits no Redis notification. A management
      // request to A must authenticate against PG immediately, while B has no
      // HTTP traffic to opportunistically refresh its cached snapshot.
      await configStore.write(
        {
          ...config,
          auth: { adminApiKey: nextAdmin },
          modelMappings: { alias: "fixture/updated" },
        },
        1,
      )
      expect(await adminStatus(a.base, admin)).toBe(401)
      expect(await adminStatus(a.base, nextAdmin)).toBe(200)
      expect((await b.snapshot()).revision).toBe(1)
      expect(
        await eventually(
          () => b.snapshot(),
          (snapshot) => snapshot.revision === 2,
        ),
      ).toEqual({
        revision: 2,
        modelMappings: { alias: "fixture/updated" },
      })

      // The outage starts just after the last healthy probe. A warm ordinary
      // request can be admitted, but its failing usage write invalidates
      // admission before the next timer tick. A monetary cap still requires PG.
      await Bun.sleep(500)
      relay.pause()
      expect(await model(b.base)).toBe(200)
      expect(await model(b.base, budgetBearer)).toBe(503)
      expect(
        await eventually(
          () => model(b.base),
          (status) => status === 503,
          7000,
        ),
      ).toBe(503)
      expect(await model(a.base)).toBe(200)
      relay.resume()
      expect(await health(b.base)).toBe(503)
      expect(await model(b.base, budgetBearer)).toBe(503)
      expect(
        await eventually(
          () => model(b.base),
          (status) => status === 200,
        ),
      ).toBe(200)
      expect(await health(b.base)).toBe(200)
      expect(await model(b.base, budgetBearer)).toBe(200)
      expect(await Promise.all(clients.map((client) => client.stop()))).toEqual(
        [0, 0],
      )
    } finally {
      relay?.stop()
      for (const { gateway } of clients)
        if (gateway.exitCode === null) gateway.kill("SIGKILL")
      await Promise.allSettled(
        clients.flatMap(({ gateway, ready }) => [gateway.exited, ready]),
      )
      await configStore.close()
      await db.close({ timeout: 2 })
      try {
        if (created) await root`DROP DATABASE ${root(database)} WITH (FORCE)`
      } finally {
        await root.close({ timeout: 2 })
        await rm(home, { recursive: true, force: true })
      }
    }
  },
  100_000,
)
