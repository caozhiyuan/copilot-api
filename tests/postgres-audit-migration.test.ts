import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"

import { createPostgresConfigStore } from "@copilot-api/runtime/config/postgres-config-store"
import postgres from "postgres"

import { createPostgresUsageStore } from "~/lib/token-usage/configured-operations"
import { migrateClusterDatabase } from "../scripts/cluster-postgres/migrate"

const primary =
  process.env.COPILOT_API_TEST_POSTGRES_URL
  ?? process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL

async function withTestDatabase(
  task: (sql: postgres.Sql, url: string) => Promise<void>,
) {
  const maintenance = postgres(primary!, { max: 1, onnotice: () => {} })
  const name = "audit_migration_" + randomBytes(8).toString("hex")
  const target = new URL(primary!)
  target.pathname = "/" + name
  let sql: postgres.Sql | undefined
  let created = false
  try {
    await maintenance`CREATE DATABASE ${maintenance(name)}`
    created = true
    sql = postgres(target.href, { max: 1, onnotice: () => {} })
    await task(sql, target.href)
  } finally {
    await sql?.end()
    if (created) await maintenance`DROP DATABASE ${maintenance(name)}`
    await maintenance.end()
  }
}

const usageTables = [
  "api_key_quota_usage",
  "api_key_video_jobs",
  "copilot_chat_attachments",
  "oauth_session_accounts",
  "request_traces",
  "token_usage_events",
]
const configTables = ["client_api_keys", "document", "oauth_account"]

async function assertAuditColumns(
  sql: postgres.Sql,
  schema: string,
  tables: string[],
) {
  const rows = await sql<
    Array<{
      table_name: string
      column_name: string
      data_type: string
      is_nullable: string
    }>
  >`
    SELECT table_name, column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema = ${schema}
      AND column_name IN ('created_by', 'created_at', 'updated_by', 'updated_at', 'deleted')
    ORDER BY table_name, column_name
  `
  expect([...rows]).toEqual(
    tables.flatMap((table) =>
      [
        ["created_at", "timestamp with time zone"],
        ["created_by", "text"],
        ["deleted", "boolean"],
        ["updated_at", "timestamp with time zone"],
        ["updated_by", "text"],
      ].map(([name, type]) => ({
        table_name: table,
        column_name: name,
        data_type: type,
        is_nullable: "NO",
      })),
    ),
  )
}

test.skipIf(!primary)(
  "one cluster baseline creates all nine audited tables and reruns without changing data",
  async () => {
    await withTestDatabase(async (sql, url) => {
      const config = createPostgresConfigStore(
        url,
        randomBytes(32).toString("base64"),
      )
      try {
        await expect(config.provision({})).rejects.toThrow()
        expect(
          (
            await sql`SELECT to_regnamespace('copilot_config') IS NULL AS untouched`
          )[0].untouched,
        ).toBe(true)
        // Run the operator entry point on two independent connections. Exactly
        // one installer wins; the other observes the committed baseline.
        const install = async () => {
          const child = Bun.spawn(
            [process.execPath, "scripts/cluster-postgres/migrate.ts"],
            {
              env: { ...process.env, COPILOT_API_POSTGRES_URL: url },
              stdout: "pipe",
              stderr: "pipe",
            },
          )
          const [exit, output, error] = await Promise.all([
            child.exited,
            child.stdout.text(),
            child.stderr.text(),
          ])
          expect(error).toBe("")
          expect(exit).toBe(0)
          return output.trim()
        }
        const messages = await Promise.all([install(), install()])
        expect(messages.sort()).toEqual([
          "Installed PostgreSQL cluster schema version 4.",
          "PostgreSQL cluster schema is already initialized.",
        ])
        await assertAuditColumns(sql, "copilot_config", configTables)
        await assertAuditColumns(sql, "copilot_usage", usageTables)
        await config.provision({ auth: { adminApiKey: "fixture-admin" } })
        expect(await migrateClusterDatabase(sql)).toInclude("already")
        expect((await config.read()).revision).toBe(1)
      } finally {
        await config.close()
      }
      await sql`INSERT INTO copilot_config.client_api_keys (id, encrypted_key, key_fingerprint)
        VALUES ('key-id','fixture','fingerprint')`
      await sql`INSERT INTO copilot_usage.copilot_chat_attachments (account_key,image_sha256,attachment_url,updated_at_ms)
        VALUES ('fixture-account','fixture-sha','old-url',1735689600000)`
      await sql`INSERT INTO copilot_usage.token_usage_events (usage_event_id,created_at_ms,created_at_utc,trace_id,source,endpoint,model)
        VALUES ('00000000-0000-4000-8000-000000000001',0,'fixture','trace','provider','responses','fixture-model')`
      // Old natural-key records survive and cannot conflict with a new active row.
      await sql`UPDATE copilot_config.client_api_keys SET deleted=true WHERE id='key-id'`
      await sql`INSERT INTO copilot_config.client_api_keys (id, encrypted_key, key_fingerprint)
      VALUES ('key-id','replacement','fingerprint')`
      await expect(sql`INSERT INTO copilot_config.client_api_keys (id,encrypted_key,key_fingerprint)
      VALUES ('other-id','duplicate','fingerprint')`).rejects.toThrow()
      expect(
        (
          await sql`SELECT count(*)::int AS count FROM copilot_config.client_api_keys`
        )[0]?.count,
      ).toBe(2)
      await sql`UPDATE copilot_usage.copilot_chat_attachments SET deleted=true`
      await sql`INSERT INTO copilot_usage.copilot_chat_attachments (account_key,image_sha256,attachment_url,updated_at_ms)
      VALUES ('fixture-account','fixture-sha','new-url',1735689600457)`
      expect([
        ...(await sql`SELECT attachment_url, deleted FROM copilot_usage.copilot_chat_attachments ORDER BY row_id`),
      ]).toEqual([
        { attachment_url: "old-url", deleted: true },
        { attachment_url: "new-url", deleted: false },
      ])
      // Global billing identities, including tombstones, still fence replay.
      await sql`UPDATE copilot_usage.token_usage_events SET deleted=true`
      await expect(sql`INSERT INTO copilot_usage.token_usage_events (usage_event_id, created_at_ms, created_at_utc, trace_id, source, endpoint, model)
      VALUES ('00000000-0000-4000-8000-000000000001',0,'fixture','trace','provider','responses','fixture-model')`).rejects.toThrow()
      expect(
        (
          await sql`SELECT count(*)::int AS count FROM copilot_usage.token_usage_events`
        )[0]?.count,
      ).toBe(1)
    })
  },
)

test.skipIf(!primary)(
  "refuses to change untracked or legacy cluster schemas",
  async () => {
    await withTestDatabase(async (sql) => {
      await sql`CREATE SCHEMA copilot_config`
      await expect(migrateClusterDatabase(sql)).rejects.toThrow(
        "fresh database",
      )
      expect(
        (
          await sql`SELECT to_regnamespace('copilot_usage') IS NULL AS untouched`
        )[0].untouched,
      ).toBe(true)
      await sql`CREATE SCHEMA copilot_usage`
      await sql`CREATE TABLE copilot_usage.schema_migrations (version integer PRIMARY KEY, imported_snapshot text)`
      await sql`INSERT INTO copilot_usage.schema_migrations VALUES (1, 'original'), (2, NULL), (3, NULL)`
      await expect(migrateClusterDatabase(sql)).rejects.toThrow(
        "fresh database",
      )
      expect(
        (
          await sql`SELECT imported_snapshot FROM copilot_usage.schema_migrations WHERE version=1`
        )[0].imported_snapshot,
      ).toBe("original")
      expect(
        (
          await sql`SELECT to_regclass('copilot_config.oauth_account') IS NULL AS untouched`
        )[0].untouched,
      ).toBe(true)
    })
  },
)

test.skipIf(!primary)(
  "persists, filters and expires trace JSON on the shared store",
  async () => {
    await withTestDatabase(async (sql, url) => {
      await migrateClusterDatabase(sql)
      const store = createPostgresUsageStore(url)
      try {
        const trace = {
          request_id: "request-1",
          trace_id: "test",
          created_at_ms: 123,
          api_key_id: "test-key",
          requested_model: "team",
          actual_model: "m",
          provider_name: "p",
          outcome: "error" as const,
          status: 503,
          duration_ms: 30.5,
          first_token_ms: null,
          attempt_count: 1,
          detail: {
            version: 1 as const,
            client: "API",
            protocol: "messages" as const,
            stream: true,
            attempts: [{ provider: "p", model: "m", startMs: 0, status: 503 }],
          },
        }
        await store.writeRequestTrace(trace)
        await store.writeRequestTrace(trace)
        await migrateClusterDatabase(sql)
        const filter = {
          apiKeyId: "test-key",
          traceId: "test",
          startMs: 0,
          page: 1,
          pageSize: 20,
        }
        const page = await store.listRequestTraces(filter)
        expect(page.total).toBe(1)
        expect(page.items[0]).not.toHaveProperty("detail")
        expect(await store.getRequestTrace("request-1", "other")).toBeNull()
        const result = await store.getRequestTrace("request-1", "test-key")
        expect(result?.detail).toEqual(trace.detail)
        expect(result?.usage).toEqual([])
        await store.pruneRequestTraces(124)
        expect((await store.listRequestTraces(filter)).total).toBe(0)
      } finally {
        await store.close()
      }
    })
  },
)
