import { randomBytes } from "node:crypto"
import { createPostgresConfigStore } from "@copilot-api/runtime/config/postgres-config-store"
import {
  startSharedConfig,
  stopSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import { existsSync } from "node:fs"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Hono } from "hono"
import postgres from "postgres"

import { getApiKeyQuotaAdmission } from "~/lib/auth/api-key-quota-runtime"
import { apiKeyPolicyMiddleware } from "~/lib/auth/api-key-policy"
import { requestContext } from "~/lib/http/request-context"
import { providerResponsesHandlerDependencies } from "~/routes/provider/responses/handler"
import { createServer } from "~/server"
import { makePostgresSessionResolver } from "@copilot-api/cluster/usage/postgres-sessions"
import { createPostgresUsageStore } from "~/lib/token-usage/configured-operations"
import {
  closeUsageStore,
  getUsageWorker,
  startLedgerAdmission,
} from "~/lib/token-usage/runtime"
import type {
  PersistedTokenUsageEvent,
  VideoUsageJob,
} from "@copilot-api/core/types/token-usage"

import { migrateClusterDatabase } from "../scripts/cluster-postgres/migrate"

const maintenanceUrl = process.env.COPILOT_API_TEST_POSTGRES_URL
const database = `usage_runtime_${process.pid}_${crypto.randomUUID().slice(0, 8)}`
const postgresUrlEnv = "COPILOT_API_POSTGRES_URL"
const dbPathEnv = "COPILOT_API_SQLITE_DB_PATH"
const inlineEnv = "COPILOT_API_SQLITE_INLINE"
const now = Date.parse("2026-06-15T12:00:00.000Z")
let maintenance: postgres.Sql | undefined
let targetUrl: URL
let created = false

beforeAll(async () => {
  if (!maintenanceUrl) return
  maintenance = postgres(maintenanceUrl, { max: 1, onnotice: () => {} })
  await maintenance`CREATE DATABASE ${maintenance(database)}`
  created = true
  targetUrl = new URL(maintenanceUrl)
  targetUrl.pathname = `/${database}`
  const migration = postgres(targetUrl.href, { max: 1, onnotice: () => {} })
  try {
    await migrateClusterDatabase(migration)
  } finally {
    await migration.end()
  }
  const encryptionKey = randomBytes(32).toString("base64")
  const config = createPostgresConfigStore(targetUrl.href, encryptionKey)
  const previousPg = process.env.COPILOT_API_POSTGRES_URL
  const previousKey = process.env.COPILOT_API_CONFIG_ENCRYPTION_KEY
  try {
    await config.provision({
      auth: {
        adminApiKey: "fixture-admin",
        apiKeyConfigs: [{ id: "gateway", key: "fixture-gateway-key" }],
      },
    })
    process.env.COPILOT_API_POSTGRES_URL = targetUrl.href
    process.env.COPILOT_API_CONFIG_ENCRYPTION_KEY = encryptionKey
    await startSharedConfig()
  } finally {
    await config.close()
    if (previousPg === undefined) delete process.env.COPILOT_API_POSTGRES_URL
    else process.env.COPILOT_API_POSTGRES_URL = previousPg
    if (previousKey === undefined)
      delete process.env.COPILOT_API_CONFIG_ENCRYPTION_KEY
    else process.env.COPILOT_API_CONFIG_ENCRYPTION_KEY = previousKey
  }
})

afterAll(async () => {
  await stopSharedConfig()
  try {
    if (created && maintenance) {
      await maintenance`DROP DATABASE ${maintenance(database)}`
    }
  } finally {
    await maintenance?.end()
  }
})

function makeEvent(
  overrides: Partial<PersistedTokenUsageEvent> = {},
): PersistedTokenUsageEvent {
  return {
    api_key_cost_nanos: 7,
    api_key_id: "fixture-key",
    api_key_name: "Test Key",
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    cost_currency: "USD",
    cost_source: "pricing",
    created_at_ms: now,
    created_at_utc: new Date(now).toISOString(),
    duration_ms: null,
    endpoint: "responses",
    first_token_ms: null,
    input_tokens: 13,
    model: "fixture-model",
    output_tokens: 17,
    provider_name: "fixture-provider",
    request_id: "fixture-request",
    request_outcome: null,
    safeguard_duration_ms: null,
    session_id: "fixture-session",
    source: "provider",
    total_cost_nanos: 7,
    total_nano_aiu: null,
    total_tokens: 30,
    trace_id: "fixture-trace",
    upstream_request_id: "fixture-upstream",
    user_agent: "",
    user_id: "",
    ...overrides,
  }
}

test.skipIf(!maintenanceUrl)(
  "independent gateways bind one account, preserve scope and honor shared cooldowns",
  async () => {
    const clients = [0, 1].map(() =>
      postgres(targetUrl.href, {
        max: 1,
        connection: { search_path: "copilot_usage,pg_catalog" },
      }),
    )
    const cooldowns = [
      { credentialId: "oauth:busy", retryAt: now + 5000 },
      { credentialId: "oauth:later", retryAt: now + 6000 },
    ]
    const [left, right] = clients.map((client) =>
      makePostgresSessionResolver(client, () => Promise.resolve(cooldowns)),
    )
    try {
      const winners = await Promise.all([
        left("p", "k", "session", ["busy", "first"], {}, now),
        right("p", "k", "session", ["later", "second"], {}, now),
      ])
      expect(winners[0]).toEqual(winners[1])
      expect(["first", "second"]).toContain(winners[0].accountId ?? "")
      expect(await right("p", "k", "session", [], {}, now)).toEqual(winners[0])
      expect(
        await left("p", "other-key", "session", ["third"], {}, now),
      ).toEqual({ accountId: "third" })
      expect(
        await right("other-provider", "k", "session", ["fourth"], {}, now),
      ).toEqual({ accountId: "fourth" })
      expect(
        await right("p", "k", "probe", ["later", "busy"], {}, now),
      ).toEqual({ retryAt: now + 5000 })
      expect(
        await right("p", "k", "probe", ["busy", "ok"], {}, now, false),
      ).toEqual({ accountId: "ok" })
      expect(await left("p", "k", "probe", [], {}, now)).toEqual({
        accountId: undefined,
      })
      expect(await left("p", "k", undefined, ["ok"], {}, now)).toEqual({
        accountId: "ok",
      })
      await clients[0]`UPDATE oauth_session_accounts SET deleted = true
        WHERE provider = 'p' AND api_key_id = 'k' AND session_id = 'session'`
      await expect(
        right("p", "k", "session", ["third"], {}, now),
      ).rejects.toThrow("deleted")
      await expect(
        right("p", "k", "session", ["third"], {}, now, false),
      ).rejects.toThrow("deleted")
      const [tombstone] =
        await clients[0]`SELECT account_id, deleted FROM oauth_session_accounts
        WHERE provider = 'p' AND api_key_id = 'k' AND session_id = 'session'`
      expect(tombstone).toEqual({
        account_id: winners[0].accountId,
        deleted: true,
      })
    } finally {
      await Promise.all(clients.map((client) => client.end()))
    }
  },
)

test.skipIf(!maintenanceUrl)(
  "PG attachment reuse and invalidation are scoped to account, hash and the rejected URL",
  async () => {
    const left = createPostgresUsageStore(targetUrl.href)
    const right = createPostgresUsageStore(targetUrl.href)
    const inspector = postgres(targetUrl.href, { max: 1 })
    const one = { hash: "same-hash", url: "https://example.invalid/first" }
    const two = { ...one, url: "https://example.invalid/second" }
    try {
      await left.saveCopilotChatAttachments("one", [one, one])
      await right.saveCopilotChatAttachments("one", [two])
      await right.saveCopilotChatAttachments("two", [two])
      expect(await right.readCopilotChatAttachments("one", [one.hash])).toEqual(
        [one],
      )
      await right.deleteCopilotChatAttachments("one", [one])
      await left.saveCopilotChatAttachments("one", [two])
      await right.deleteCopilotChatAttachments("one", [one])
      expect(await left.readCopilotChatAttachments("one", [one.hash])).toEqual([
        two,
      ])
      expect(await left.readCopilotChatAttachments("two", [one.hash])).toEqual([
        two,
      ])
      expect(
        await left.readCopilotChatAttachments("three", [one.hash]),
      ).toEqual([])
      await left.pruneTokenUsageEvents(Date.now() + 1)
      expect(await right.readCopilotChatAttachments("two", [one.hash])).toEqual(
        [],
      )
      const history =
        await inspector`SELECT attachment_url, deleted, created_by, updated_by
        FROM copilot_usage.copilot_chat_attachments WHERE account_key = 'one' ORDER BY row_id`
      expect([...history]).toEqual([
        {
          attachment_url: one.url,
          deleted: true,
          created_by: "system",
          updated_by: "system",
        },
        {
          attachment_url: two.url,
          deleted: true,
          created_by: "system",
          updated_by: "system",
        },
      ])
      await right.saveCopilotChatAttachments("one", [one])
      expect(await left.readCopilotChatAttachments("one", [one.hash])).toEqual([
        one,
      ])
    } finally {
      await Promise.all([left.close(), right.close(), inspector.end()])
    }
  },
)

test.skipIf(!maintenanceUrl || !process.env.COPILOT_API_TEST_REDIS_URL)(
  "independent Bun gateway worker processes share PG attachments/bindings and Redis cooldowns; Redis outages do not rebind",
  async () => {
    const redisUrl = process.env.COPILOT_API_TEST_REDIS_URL!
    const provider = `process-test-${crypto.randomUUID()}`
    const scratch = await mkdtemp(path.join(tmpdir(), "gateway-state-process-"))
    const script = `
      import { closeUsageStore, getUsageWorker, getUsageStoreReadiness } from "./src/lib/token-usage/runtime"
      import { executeWithProviderKeyFailover } from "./src/services/upstream-failover"
      const w = getUsageWorker(), p = process.env.FIXTURE_PROVIDER, now = Date.now()
      const image = {hash:"fixture-hash",url:"https://example.invalid/fixture"}
      try {
        if (process.env.FIXTURE_MODE === "write") {
          await w.execute("writeUpstreamQuotaCooldown",p,"oauth:busy",{},now+60000,now)
          await w.execute("saveCopilotChatAttachments",p,[image])
          const result = await w.execute("resolveOAuthSessionAccount",p,"k","s",["busy","ok"],{},now)
          console.log(JSON.stringify(result))
        } else if (process.env.FIXTURE_MODE === "read") {
          const bound = await w.execute("resolveOAuthSessionAccount",p,"k","s",[],{},now)
          const chosen = await w.execute("resolveOAuthSessionAccount",p,"k","s2",["busy","next"],{},now)
          const images = await w.execute("readCopilotChatAttachments",p,[image.hash])
          console.log(JSON.stringify([bound,chosen,images.length]))
        } else {
          const bound = await w.execute("resolveOAuthSessionAccount",p,"k","s",[],{},now)
          let called = false, status = 0
          try {
            await executeWithProviderKeyFailover({name:p,type:"openai-responses",baseUrl:"https://upstream.invalid",apiKey:"fixture-1",apiKeys:["fixture-1","fixture-2"],authType:"authorization"},()=>{called=true;return Promise.resolve(new Response())})
          } catch (err) { status = err.response?.status }
          console.log(JSON.stringify([bound,status,called,(await getUsageStoreReadiness()).status]))
        }
      } finally {
        await closeUsageStore()
      }
    `
    async function run(mode: string, url: string) {
      const localPath = path.join(scratch, mode + ".sqlite")
      const proc = Bun.spawn([process.execPath, "-e", script], {
        env: {
          ...process.env,
          COPILOT_API_SQLITE_DB_PATH: localPath,
          COPILOT_API_POSTGRES_URL: targetUrl.href,
          COPILOT_API_SQLITE_INLINE: "0",
          COPILOT_API_REDIS_URL: url,
          FIXTURE_PROVIDER: provider,
          FIXTURE_MODE: mode,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        proc.stdout.text(),
        proc.stderr.text(),
      ])
      if (code) throw new Error(`isolated gateway fixture failed: ${stderr}`)
      expect(existsSync(localPath)).toBe(false)
      return JSON.parse(stdout.trim()) as unknown
    }
    try {
      expect(await run("write", redisUrl)).toEqual({ accountId: "ok" })
      expect(await run("read", redisUrl)).toEqual([
        { accountId: "ok" },
        { accountId: "next" },
        1,
      ])
      expect(await run("offline", "redis://127.0.0.1:1")).toEqual([
        { accountId: "ok" },
        503,
        false,
        "degraded",
      ])
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
  30_000,
)

test.skipIf(!maintenanceUrl)(
  "the gateway only blocks requests that need cooldown routing when Redis is down",
  async () => {
    const provider = "quota-redis-fixture"
    let upstreamCalls = 0
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        upstreamCalls++
        return Response.json({ id: "resp_fixture", output: [] })
      },
    })
    const previousResolver =
      providerResponsesHandlerDependencies.resolveProviderConfig
    const redisUrlEnv = "COPILOT_API_REDIS_URL"
    const prior = [postgresUrlEnv, redisUrlEnv, inlineEnv].map(
      (key) => [key, process.env[key]] as const,
    )
    try {
      await closeUsageStore()
      process.env[postgresUrlEnv] = targetUrl.href
      process.env[redisUrlEnv] = "redis://127.0.0.1:1"
      process.env[inlineEnv] = "1"
      let apiKeys = ["fixture-upstream-key"]
      providerResponsesHandlerDependencies.resolveProviderConfig = (name) =>
        Promise.resolve(
          name === provider ?
            {
              name,
              type: "openai-responses",
              baseUrl: new URL("/v1", upstream.url).href,
              apiKey: apiKeys[0],
              apiKeys,
              authType: "authorization",
            }
          : null,
        )
      const gateway = createServer({
        getApiKeys: () => ["fixture-gateway-key"],
      })
      const request = () =>
        gateway.request(`/${provider}/v1/responses`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer fixture-gateway-key",
          },
          body: JSON.stringify({ model: "fixture-model", input: "fixture" }),
        })

      await startLedgerAdmission()
      expect((await request()).status).toBe(200)
      expect(upstreamCalls).toBe(1)
      expect((await gateway.request("/health")).status).toBe(503)

      apiKeys = ["fixture-upstream-key", "fixture-backup-key"]
      const blocked = await request()
      expect(blocked.status).toBe(503)
      expect(await blocked.json()).toMatchObject({
        error: { message: "Shared upstream quota cooldowns unavailable" },
      })
      expect(upstreamCalls).toBe(1)
    } finally {
      providerResponsesHandlerDependencies.resolveProviderConfig =
        previousResolver
      void upstream.stop(true)
      try {
        await closeUsageStore()
      } finally {
        for (const [key, previous] of prior) {
          if (previous === undefined) Reflect.deleteProperty(process.env, key)
          else process.env[key] = previous
        }
      }
    }
  },
  15_000,
)

test.skipIf(!maintenanceUrl)(
  "ledger readiness rejects a read-only PostgreSQL session",
  async () => {
    const readonlyUrl = new URL(targetUrl)
    readonlyUrl.searchParams.set("default_transaction_read_only", "on")
    const readonly = createPostgresUsageStore(readonlyUrl.href)
    const writable = createPostgresUsageStore(targetUrl.href)
    try {
      await writable.ready()
      await expect(readonly.ready()).rejects.toThrow()
    } finally {
      await Promise.all([readonly.close(), writable.close()])
    }
  },
)

const page = { page: 1, pageSize: 10, period: "today" } as const

test.skipIf(!maintenanceUrl)(
  "PG accounts once on duplicate concurrent inserts, records timing, and keeps quota after retention",
  async () => {
    const first = createPostgresUsageStore(targetUrl.href)
    const second = createPostgresUsageStore(targetUrl.href)
    const inspector = postgres(targetUrl.href, { max: 1 })
    try {
      await Promise.all([first.ready(), second.ready()])
      const event = makeEvent()
      const writes = await Promise.all([
        first.writeTokenUsageEvent(event),
        second.writeTokenUsageEvent(event),
      ])
      expect(writes.filter(Boolean)).toHaveLength(1)

      await first.writeTokenUsageTiming({
        id: "fixture-request",
        firstTokenMs: 125,
        durationMs: 1000,
        safeguardDurationMs: 25,
        outcome: "completed",
      })
      const events = await second.getTokenUsageEventsPage(page, now + 1)
      expect(events.items).toHaveLength(1)
      expect(events.items[0]).toMatchObject({
        duration_ms: 1000,
        first_token_ms: 125,
        safeguard_duration_ms: 25,
        request_outcome: "completed",
        total_tokens: 30,
      })

      const buckets = (await second.readQuotaBuckets(0, 0)).filter(
        (bucket) => bucket.api_key_id === "fixture-key",
      )
      expect(
        await second.readQuotaBuckets(0, 0, ["absent", "fixture-key"]),
      ).toEqual(buckets)
      expect(await second.readQuotaBuckets(0, 0, ["absent"])).toEqual([])
      expect(await second.readQuotaBuckets(0, 0, [])).toEqual([])
      expect(buckets).toHaveLength(3)
      expect(buckets.map((bucket) => bucket.used_cost_nanos)).toEqual([7, 7, 7])
      expect(await first.pruneTokenUsageEvents(now + 1)).toBe(1)
      expect(await first.pruneTokenUsageEvents(now + 1)).toBe(0)
      expect(await second.writeTokenUsageEvent(event)).toBe(false)
      // Late timing from the already retired request may not alter its history.
      await first.writeTokenUsageTiming({
        id: "fixture-request",
        firstTokenMs: 1,
        durationMs: 1,
        safeguardDurationMs: 1,
        outcome: "completed",
      })
      const [retained] =
        await inspector`SELECT duration_ms, deleted, created_by, updated_by
        FROM copilot_usage.token_usage_events WHERE request_id = 'fixture-request'
        AND upstream_request_id = 'fixture-upstream'`
      expect(retained).toEqual({
        duration_ms: 1000,
        deleted: true,
        created_by: "system",
        updated_by: "system",
      })
      expect(
        (await second.getTokenUsageEventsPage(page, now + 1)).items,
      ).toEqual([])
      expect(
        (await second.readQuotaBuckets(0, 0)).filter(
          (bucket) => bucket.api_key_id === "fixture-key",
        ),
      ).toEqual(buckets)
    } finally {
      await Promise.all([first.close(), second.close(), inspector.end()])
    }
  },
)

test.skipIf(!maintenanceUrl)(
  "PG settles a durable video job and records its charge once",
  async () => {
    const store = createPostgresUsageStore(targetUrl.href)
    const inspector = postgres(targetUrl.href, { max: 1 })
    try {
      const job: Omit<VideoUsageJob, "settled" | "next_poll_at_ms"> = {
        api_key_id: "video-key",
        api_key_name: "Test Key",
        model: "fixture-model",
        provider_name: "fixture-provider",
        request_id: "fixture-video",
        session_id: "fixture-session",
        trace_id: "fixture-trace",
        upstream_credential: "fixture-credential",
      }
      await store.saveVideoUsageJob(job)
      const saved = await store.getVideoUsageJob(
        job.provider_name,
        job.request_id,
      )
      if (!saved || saved.next_poll_at_ms === null)
        throw new Error("Expected persisted video poll time")
      const nextPoll = saved.next_poll_at_ms + 1000
      expect(await store.deferVideoUsageJob(saved, nextPoll)).toBe(true)
      expect(await store.deferVideoUsageJob(saved, nextPoll + 1000)).toBe(false)
      expect(
        await store.getDueVideoUsageJobs(job.provider_name, nextPoll, 10),
      ).toContainEqual({ ...saved, next_poll_at_ms: nextPoll })
      await store.stopPollingVideoUsageJob(saved)
      expect(
        await store.getDueVideoUsageJobs(job.provider_name, nextPoll, 10),
      ).toEqual([])

      const event = makeEvent({
        api_key_id: job.api_key_id,
        endpoint: "videos_generations",
        upstream_request_id: job.request_id,
      })
      expect(await store.writeTokenUsageEvent(event)).toBe(true)
      expect(await store.writeTokenUsageEvent(event)).toBe(false)
      expect(
        await store.getVideoUsageJob(job.provider_name, job.request_id),
      ).toMatchObject({
        settled: 1,
        next_poll_at_ms: null,
      })
      expect(
        await store.getDueVideoUsageJobs(job.provider_name, nextPoll, 10),
      ).toEqual([])
      const buckets = (await store.readQuotaBuckets(0, 0)).filter(
        (bucket) => bucket.api_key_id === job.api_key_id,
      )
      expect(buckets.map((bucket) => bucket.used_cost_nanos)).toEqual([7, 7, 7])
      await inspector`UPDATE copilot_usage.api_key_video_jobs SET deleted = true
        WHERE provider_name = ${job.provider_name} AND request_id = ${job.request_id}`
      await store.saveVideoUsageJob(job)
      expect(
        await store.getVideoUsageJob(job.provider_name, job.request_id),
      ).toBeUndefined()
      expect(await store.deferVideoUsageJob(saved, nextPoll)).toBe(false)
      expect(await store.writeTokenUsageEvent(event)).toBe(false)
      expect(await store.readQuotaBuckets(0, 0, job.api_key_id)).toEqual(
        buckets,
      )
    } finally {
      await Promise.all([store.close(), inspector.end()])
    }
  },
)

test.skipIf(!maintenanceUrl)(
  "deleted ledger buckets reject balance reads and new charges without resetting spend",
  async () => {
    const store = createPostgresUsageStore(targetUrl.href)
    const inspector = postgres(targetUrl.href, { max: 1 })
    const id = "tombstone-quota"
    const event = makeEvent({
      api_key_id: id,
      upstream_request_id: "quota-initial",
    })
    try {
      expect(await store.writeTokenUsageEvent(event)).toBe(true)
      await inspector`UPDATE copilot_usage.api_key_quota_usage SET deleted = true
        WHERE api_key_id = ${id} AND period = 'lifetime'`
      await expect(store.readQuotaBuckets(0, 0, id)).rejects.toThrow("deleted")
      await expect(
        store.writeTokenUsageEvent({
          ...event,
          upstream_request_id: "quota-retry",
        }),
      ).rejects.toThrow("deleted")
      const [ledger] = await inspector`SELECT used_cost_nanos::int, deleted
        FROM copilot_usage.api_key_quota_usage WHERE api_key_id = ${id} AND period = 'lifetime'`
      expect(ledger).toEqual({ used_cost_nanos: 7, deleted: true })
      const [rolledBack] = await inspector`SELECT count(*)::int AS n
        FROM copilot_usage.token_usage_events WHERE upstream_request_id = 'quota-retry'`
      expect(rolledBack.n).toBe(0)
    } finally {
      // Test-only cleanup keeps this deliberately invalid ledger state from
      // breaking other tests that query balances for every key.
      await inspector`UPDATE copilot_usage.api_key_quota_usage SET deleted = false WHERE api_key_id = ${id}`
      await Promise.all([store.close(), inspector.end()])
    }
  },
)

test.skipIf(!maintenanceUrl)(
  "gateway worker selects PG across restarts and never falls back to a local usage ledger",
  async () => {
    const prior = new Map(
      [postgresUrlEnv, dbPathEnv, inlineEnv].map(
        (key) => [key, process.env[key]] as const,
      ),
    )
    const scratch = await mkdtemp(path.join(tmpdir(), "copilot-usage-runtime-"))
    const localDbPath = path.join(scratch, "runtime.sqlite")
    try {
      await closeUsageStore()
      process.env[dbPathEnv] = localDbPath
      process.env[inlineEnv] = "0"
      process.env[postgresUrlEnv] = targetUrl.href
      const workerEvent = makeEvent({
        api_key_id: "worker-key",
        upstream_request_id: "worker-upstream",
      })
      const stableEvent = makeEvent({
        api_key_id: "stable-worker-key",
        request_id: "same-gateway-request",
        upstream_request_id: null,
        usage_event_id: crypto.randomUUID(),
      })
      const attachment = {
        hash: "fixture-image",
        url: "https://example.com/fixture",
      }
      const worker = getUsageWorker()
      await worker.execute("saveCopilotChatAttachments", "fixture-account", [
        attachment,
      ])
      expect(
        await worker.execute("readCopilotChatAttachments", "fixture-account", [
          attachment.hash,
        ]),
      ).toEqual([attachment])
      expect(await worker.execute("writeTokenUsageEvent", workerEvent)).toBe(
        true,
      )
      expect(await worker.execute("writeTokenUsageEvent", stableEvent)).toBe(
        true,
      )
      await closeUsageStore()
      const restarted = getUsageWorker()
      expect(await restarted.execute("writeTokenUsageEvent", stableEvent)).toBe(
        false,
      )
      expect(
        await restarted.execute("writeTokenUsageEvent", {
          ...stableEvent,
          usage_event_id: crypto.randomUUID(),
        }),
      ).toBe(true)
      expect(
        (await restarted.execute("readQuotaBuckets", 0, 0))
          .filter((bucket) => bucket.api_key_id === "stable-worker-key")
          .map((bucket) => bucket.used_cost_nanos),
      ).toEqual([14, 14, 14])
      expect(await restarted.execute("writeTokenUsageEvent", workerEvent)).toBe(
        false,
      )
      expect(
        (await getUsageWorker().execute("readQuotaBuckets", 0, 0))
          .filter((bucket) => bucket.api_key_id === "worker-key")
          .map((bucket) => bucket.used_cost_nanos),
      ).toEqual([7, 7, 7])
      await closeUsageStore()

      // Attachment/usage calls do not create or read a SQLite file in PG mode.
      expect(existsSync(localDbPath)).toBe(false)
      // Simulate a failed ledger connection; the already-open config pool stays healthy.
      const unavailable = new URL(targetUrl)
      unavailable.pathname += "_missing"
      process.env[postgresUrlEnv] = unavailable.href
      const failed = getUsageWorker()
      await expect(
        failed.execute("writeTokenUsageEvent", workerEvent),
      ).rejects.toThrow()
      await expect(failed.execute("readQuotaBuckets", 0, 0)).rejects.toThrow()
      const app = new Hono()
      app.use("*", apiKeyPolicyMiddleware)
      app.post("/v1/responses", (c) => c.text("unexpected admission"))
      const response = await requestContext.run(
        {
          apiKey: {
            id: "worker-key",
            key: "fixture",
            quota: { period: "lifetime", amount: 1 },
          },
          traceId: "fixture",
          startTime: Date.now(),
          userAgent: "",
          sessionAffinity: undefined,
          parentSessionId: undefined,
        },
        () => app.request("/v1/responses", { method: "POST" }),
      )
      expect(response.status).toBe(503)

      // Exercise the real gateway mount without a quota configured: accounting
      // must remain fail-closed even when the key only provides authentication.
      const gateway = createServer({
        getApiKeys: () => ["fixture-gateway-key"],
      })
      const result = await gateway.request("/v1/responses", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer fixture-gateway-key",
        },
        body: JSON.stringify({
          model: "fixture-provider/fixture-model",
          input: "fixture",
        }),
      })
      expect(result.status).toBe(503)
      expect(result.headers.get("Retry-After")).not.toBeNull()
      expect((await gateway.request("/health")).status).toBe(503)
    } finally {
      try {
        await closeUsageStore()
      } finally {
        for (const [key, previous] of prior) {
          if (previous === undefined) Reflect.deleteProperty(process.env, key)
          else process.env[key] = previous
        }
        await rm(scratch, { recursive: true, force: true })
      }
    }
  },
  30_000,
)

test.skipIf(!maintenanceUrl)(
  "gateway quota admission sees externally committed spend without a worker restart",
  async () => {
    const previous = process.env[postgresUrlEnv]
    const previousPath = process.env[dbPathEnv]
    const remote = createPostgresUsageStore(targetUrl.href)
    const key = {
      id: "authoritative-key",
      key: "fixture-key",
      quota: { period: "lifetime", amount: 0.000000007 },
    } as const
    try {
      await closeUsageStore()
      process.env[dbPathEnv] = ":memory:"
      process.env[postgresUrlEnv] = targetUrl.href
      expect(await getApiKeyQuotaAdmission(key)).toMatchObject({
        usedCostNanos: 0,
        remainingCostNanos: 7,
      })
      expect(
        await remote.writeTokenUsageEvent(
          makeEvent({
            api_key_id: key.id,
            upstream_request_id: "other-instance-upstream",
          }),
        ),
      ).toBe(true)
      expect(await getApiKeyQuotaAdmission(key)).toMatchObject({
        usedCostNanos: 7,
        remainingCostNanos: 0,
      })
    } finally {
      try {
        await Promise.all([remote.close(), closeUsageStore()])
      } finally {
        if (previous === undefined)
          Reflect.deleteProperty(process.env, postgresUrlEnv)
        else process.env[postgresUrlEnv] = previous
        if (previousPath === undefined)
          Reflect.deleteProperty(process.env, dbPathEnv)
        else process.env[dbPathEnv] = previousPath
      }
    }
  },
  30_000,
)

for (const inline of ["0", "1"]) {
  test.skipIf(!maintenanceUrl)(
    `PG worker (inline=${inline}) allows unrelated writes while preserving charge and timing order`,
    async () => {
      const previous = process.env[postgresUrlEnv]
      const previousInline = process.env[inlineEnv]
      const blocker = postgres(targetUrl.href, { max: 1 })
      const id = "blocked-" + inline
      const other = "other-" + inline
      try {
        await closeUsageStore()
        process.env[postgresUrlEnv] = targetUrl.href
        process.env[inlineEnv] = inline
        const worker = getUsageWorker()
        const event = makeEvent({
          api_key_id: id,
          upstream_request_id: id,
          request_id: id,
        })
        await worker.execute("writeTokenUsageEvent", {
          ...event,
          upstream_request_id: id + "-seed",
          request_id: null,
        })
        const pending = await blocker.begin(async (tx) => {
          await tx`SELECT * FROM copilot_usage.api_key_quota_usage
            WHERE api_key_id = ${id} FOR UPDATE`
          const write = worker.execute("writeTokenUsageEvent", event)
          const timing = worker.execute("writeTokenUsageTiming", {
            id,
            firstTokenMs: 50,
            durationMs: 123,
            safeguardDurationMs: null,
            outcome: "completed",
          })
          const balance = worker.execute("readQuotaBuckets", 0, 0, id)
          const report = worker.execute(
            "getTokenUsageEventsPage",
            {
              ...page,
              apiKeyId: id,
            },
            now + 1,
          )
          await worker.execute("checkUsageDatabase")
          expect(
            await worker.execute("writeTokenUsageEvent", {
              ...event,
              api_key_id: other,
              request_id: other,
              upstream_request_id: other,
            }),
          ).toBe(true)
          expect(
            await worker.execute("readQuotaBuckets", 0, 0, other),
          ).toHaveLength(3)
          return { write, timing, balance, report }
        })
        expect(await pending.write).toBe(true)
        await pending.timing
        expect((await pending.balance).map((b) => b.used_cost_nanos)).toEqual([
          14, 14, 14,
        ])
        expect((await pending.report).items[0]).toMatchObject({
          request_id: id,
          duration_ms: 123,
        })
      } finally {
        await Promise.all([closeUsageStore(), blocker.end()])
        if (previous === undefined)
          Reflect.deleteProperty(process.env, postgresUrlEnv)
        else process.env[postgresUrlEnv] = previous
        if (previousInline === undefined)
          Reflect.deleteProperty(process.env, inlineEnv)
        else process.env[inlineEnv] = previousInline
      }
    },
    15_000,
  )
}
