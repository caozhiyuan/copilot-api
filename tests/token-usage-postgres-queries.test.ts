import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import postgres from "postgres"

import { openSqliteDatabase } from "~/lib/storage/sqlite"
import {
  initializeTokenUsageDb,
  tokenUsageProviderColumn,
} from "~/lib/token-usage/db"
import {
  createPostgresUsageQueryReader,
  makePostgresUsageQueries,
} from "@copilot-api/cluster/usage/postgres-queries"
import { postgresUsageQueryOptions } from "~/lib/token-usage/configured-operations"
import {
  queryTokenUsageDailySummary,
  queryTokenUsageEventsPage,
  queryTokenUsageSessionsPage,
  queryTokenUsageSummary,
} from "~/lib/token-usage/queries"

test("binds repeated PostgreSQL scopes and preserves string IDs", async () => {
  const calls: Array<Array<unknown>> = []
  const unsafe = (query: string, values: Array<unknown>) => {
    calls.push([query, values])
    return Promise.resolve(
      Object.assign([{ total: "123", trace_id: "123", start_ms: null }], {
        columns: [
          { name: "total", type: 20 },
          { name: "trace_id", type: 25 },
          { name: "start_ms", type: 20 },
        ],
      }),
    )
  }
  const reader = createPostgresUsageQueryReader(
    {
      unsafe: unsafe as unknown as postgres.Sql["unsafe"],
    },
    tokenUsageProviderColumn,
  )
  const apiKeyId = "key'?''"
  const { table, all } = reader.scope({
    apiKeyId,
    upstreamCredential: { provider: "custom", credential: "test's credential" },
  })
  const stmt = `SELECT ? AS total FROM ${table()} JOIN ${table("sibling")} USING (id) WHERE created_at_ms >= ?`
  expect(
    await all(
      stmt.replace("WHERE created_at_ms", "WHERE sibling.created_at_ms"),
      1,
      10,
    ),
  ).toEqual([{ total: 123, trace_id: "123", start_ms: null }])
  expect(calls[0][0]).toContain("api_key_id = $2")
  expect(calls[0][0]).toContain("upstream_credential = $7")
  expect(calls[0][0]).not.toContain(apiKeyId)
  expect(calls[0][1]).toEqual([
    1,
    apiKeyId,
    "custom",
    "test's credential",
    apiKeyId,
    "custom",
    "test's credential",
    10,
  ])
  expect(reader.scope({ apiKeyId: null }).table()).toContain(
    "api_key_id IS NULL",
  )
  expect(reader.scope({}).table()).toBe(
    "(SELECT * FROM token_usage_events WHERE NOT deleted) AS token_usage_events",
  )
  await expect(all("SELECT ?")).rejects.toThrow("Missing")
  await expect(all("SELECT 1", 0)).rejects.toThrow("Unexpected")
})

const testUrl = process.env.COPILOT_API_TEST_POSTGRES_URL

test.skipIf(!testUrl)("PostgreSQL gateway queries match SQLite", async () => {
  const schema = `usage_read_${randomUUID().replaceAll("-", "")}`
  const sql = postgres(testUrl ?? "", {
    max: 1,
    connection: { search_path: `${schema},pg_catalog` },
  })
  const sqlite = await openSqliteDatabase(":memory:")
  try {
    await sql`CREATE SCHEMA ${sql(schema)}`
    for (const version of [1, 2, 3]) {
      const ddl = await readFile(
        new URL(
          `../scripts/usage-postgres/schema-v${version}.sql`,
          import.meta.url,
        ),
        "utf8",
      )
      await sql
        .unsafe(
          ddl
            .replaceAll("copilot_usage.", `${schema}.`)
            .replaceAll("copilot_config", `${schema}_config`),
        )
        .simple()
    }
    initializeTokenUsageDb(sqlite)
    const today = Date.parse("2026-06-15T12:00:00.000Z")
    const yesterday = today - 86_400_000
    const key = "team's key?"
    const credential = "oauth:test'credential?"
    const base = {
      created_at_ms: today,
      created_at_utc: new Date(today).toISOString(),
      trace_id: "trace",
      session_id: "first",
      model: "m",
      source: "copilot",
      endpoint: "responses",
      api_key_id: key,
      provider_name: null,
      upstream_credential: credential,
      input_tokens: 20,
      output_tokens: 10,
      total_tokens: 30,
      cost_currency: "USD",
      total_cost_nanos: 4_000_000,
      cost_source: "pricing",
      request_id: "r1",
      request_outcome: "completed",
      first_token_ms: 100.25,
      duration_ms: 900.5,
      safeguard_duration_ms: 50.25,
    }
    const events = [
      base,
      {
        ...base,
        created_at_ms: yesterday,
        created_at_utc: new Date(yesterday).toISOString(),
        session_id: "second",
        trace_id: "earlier",
        request_id: "r2",
        model: "M",
        provider_name: "example",
        source: "provider",
        upstream_credential: "other",
        cost_currency: "CNY",
      },
      {
        ...base,
        trace_id: "anonymous",
        api_key_id: null,
        request_id: "r3",
        request_outcome: "cancelled",
        session_id: "third",
      },
    ]
    await sql`INSERT INTO token_usage_events ${sql(events)}`
    const columns = Object.keys(base)
    const insert = sqlite.prepare(
      `INSERT INTO token_usage_events (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    )
    for (const event of events) insert.run(...Object.values(event))

    const pg = makePostgresUsageQueries(sql, postgresUsageQueryOptions)
    for (const filter of [
      {},
      { apiKeyId: null },
      { apiKeyId: "no-match" },
      { apiKeyId: key },
      {
        apiKeyId: key,
        upstreamCredential: { provider: "github-copilot", credential },
      },
    ]) {
      const query = { ...filter, includeUpstreamCredentials: true }
      const page = {
        period: "lifetime" as const,
        pageSize: 1,
        page: 2,
        ...filter,
        includeUpstreamCredentials: false,
      }
      expect(await pg.getTokenUsageSummary("lifetime", today, query)).toEqual(
        await queryTokenUsageSummary("lifetime", today, query, sqlite),
      )
      expect(
        await pg.getTokenUsageDailySummary("last_7_days", today, filter),
      ).toEqual(
        await queryTokenUsageDailySummary("last_7_days", today, filter, sqlite),
      )
      expect(await pg.getTokenUsageEventsPage(page, today)).toEqual(
        await queryTokenUsageEventsPage(page, today, sqlite),
      )
      expect(await pg.getTokenUsageSessionsPage(page, today)).toEqual(
        await queryTokenUsageSessionsPage(page, today, sqlite),
      )
    }
  } finally {
    sqlite.close?.()
    try {
      await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
    } finally {
      await sql.end()
    }
  }
})
