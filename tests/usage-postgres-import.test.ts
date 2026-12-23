import { Database } from "bun:sqlite"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import postgres from "postgres"

import { persistApiKeyQuotaLedger } from "~/lib/auth/api-key-quota-store"
import type { SqliteDatabase, SqliteStatement } from "~/lib/storage/sqlite"
import { initializeTokenUsageDb } from "~/lib/token-usage/db"

import { importSqliteRuntimeState } from "../scripts/usage-postgres/import-state"
import { importSqliteUsageSnapshot } from "../scripts/usage-postgres/import-sqlite"
import { migrateUsageDatabase } from "../scripts/usage-postgres/migrate"

const maintenanceUrl = process.env.COPILOT_API_TEST_POSTGRES_URL
const database = `copilot_usage_import_test_${process.pid}_${crypto.randomUUID().slice(0, 8)}`

let maintenance: postgres.Sql | undefined
let sql: postgres.Sql
let snapshotPath: string
let scratch: string | undefined
let created = false

beforeAll(async () => {
  if (!maintenanceUrl) return
  maintenance = postgres(maintenanceUrl, { max: 1, onnotice: () => {} })
  await maintenance`CREATE DATABASE ${maintenance(database)}`
  created = true
  const target = new URL(maintenanceUrl)
  target.pathname = `/${database}`
  sql = postgres(target.href, { max: 1, onnotice: () => {} })
  scratch = await mkdtemp(path.join(tmpdir(), "copilot-usage-import-"))
  snapshotPath = path.join(scratch, "usage.sqlite")
})

// Bun sqlite statements finalize only on GC, which can keep the snapshot
// files locked on Windows after the database is closed.
async function removeTestDirectory(path: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await rm(path, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 20,
      })
      return
    } catch (error) {
      lastError = error
      if (
        typeof error !== "object"
        || error === null
        || !("code" in error)
        || error.code !== "EBUSY"
      ) {
        throw error
      }
      Bun.gc(true)
      await Bun.sleep(10)
    }
  }
  throw lastError
}

afterAll(async () => {
  try {
    await sql?.end()
    if (created && maintenance) {
      await maintenance`DROP DATABASE ${maintenance(database)}`
    }
  } finally {
    await maintenance?.end()
    if (scratch) await removeTestDirectory(scratch)
  }
})

function makeSnapshot(): void {
  const db = new Database(snapshotPath)
  try {
    // Fixtures use the production SQLite schema and quota ledger.
    const source: SqliteDatabase = {
      exec: (sql) => {
        db.exec(sql)
      },
      prepare: <Row>(sql: string): SqliteStatement<Row> =>
        db.prepare<Row, Array<string | number | null>>(sql),
    }
    initializeTokenUsageDb(source)
    const insert = db.prepare(`
      INSERT INTO token_usage_events (created_at_ms, created_at_utc, trace_id, source,
        endpoint, model, api_key_id, api_key_cost_nanos, input_tokens, output_tokens,
        total_tokens, request_id, first_token_ms, request_outcome)
      VALUES (1733011200000, '2024-12-01T00:00:00.000Z', 'trace', 'copilot',
        'responses', 'test-model', 'test-key', ?, 2, 3, 5, 'request', 0.75, 'completed')
    `)
    insert.run(7)
    persistApiKeyQuotaLedger(source)
    db.exec("DELETE FROM token_usage_events WHERE id = 1")
    insert.run(11)
    db.exec(`
      INSERT INTO api_key_video_jobs (provider_name, request_id, api_key_id, model,
        trace_id, session_id, settled)
      VALUES ('test-provider', 'test-video', 'test-key', 'test-model', 'trace', '', 3)
    `)
    db.exec(
      `INSERT INTO oauth_session_accounts VALUES ('test-provider', 'test-key', 'session', 'account')`,
    )
  } finally {
    db.close()
  }
}

function updateSnapshot(query: string): void {
  const db = new Database(snapshotPath)
  try {
    db.exec(query)
  } finally {
    db.close()
  }
}

test.skipIf(!maintenanceUrl)(
  "migrates and imports SQLite atomically with quota reconciliation and safe reruns",
  async () => {
    // Simulate an already running v1 pilot, including its existing metadata.
    await sql`CREATE SCHEMA copilot_usage`
    await sql`CREATE TABLE copilot_usage.schema_migrations (version INTEGER PRIMARY KEY, imported_snapshot TEXT)`
    await sql.unsafe(
      await readFile(
        new URL("../scripts/usage-postgres/schema-v1.sql", import.meta.url),
        "utf8",
      ),
    )
    await sql`INSERT INTO copilot_usage.schema_migrations VALUES (1, 'previous-import')`
    expect(await migrateUsageDatabase(sql)).toInclude("Installed")
    expect(await migrateUsageDatabase(sql)).toInclude("already")
    expect([
      ...(await sql`SELECT version, imported_snapshot FROM copilot_usage.schema_migrations ORDER BY version`),
    ]).toEqual([
      { version: 1, imported_snapshot: "previous-import" },
      { version: 2, imported_snapshot: null },
      { version: 3, imported_snapshot: null },
    ])
    await sql`UPDATE copilot_usage.schema_migrations SET imported_snapshot = NULL WHERE version = 1`
    const oldSnapshotPath = path.join(path.dirname(snapshotPath), "old.sqlite")
    const oldSnapshot = new Database(oldSnapshotPath)
    oldSnapshot.close()
    await expect(
      importSqliteUsageSnapshot(sql, oldSnapshotPath),
    ).rejects.toThrow("older or incompatible schema")
    makeSnapshot()
    await sql`INSERT INTO copilot_usage.schema_migrations (version) VALUES (99)`
    await expect(migrateUsageDatabase(sql)).rejects.toThrow("Unsupported")
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow(
      "migration before importing",
    )
    await sql`DELETE FROM copilot_usage.schema_migrations WHERE version = 99`
    await sql`
      INSERT INTO copilot_usage.api_key_quota_usage (api_key_id, period, period_start_ms, used_cost_nanos)
      VALUES ('existing-key', 'lifetime', 0, 1)
    `
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow(
      "not empty",
    )
    await sql`UPDATE copilot_usage.api_key_quota_usage SET deleted = true WHERE api_key_id = 'existing-key'`
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow(
      "not empty",
    )
    await sql`DELETE FROM copilot_usage.api_key_quota_usage WHERE api_key_id = 'existing-key'`
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow()
    const [empty] = await sql`
    SELECT COUNT(*)::int AS events FROM copilot_usage.token_usage_events
  `
    expect(empty.events).toBe(0)
    const [rolledBack] = await sql`
      SELECT COUNT(*)::int AS buckets FROM copilot_usage.api_key_quota_usage
    `
    expect(rolledBack.buckets).toBe(0)
    updateSnapshot("UPDATE api_key_video_jobs SET settled = 0")
    updateSnapshot(
      "UPDATE token_usage_events SET api_key_cost_nanos = 9007199254740993",
    )
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow(
      "outside the exact integer range",
    )
    updateSnapshot("UPDATE token_usage_events SET api_key_cost_nanos = 11")

    expect(await importSqliteUsageSnapshot(sql, snapshotPath)).toInclude(
      "1 usage events, 3 quota buckets, and 1 video jobs",
    )
    expect(await importSqliteUsageSnapshot(sql, snapshotPath)).toInclude(
      "already",
    )
    const [event] = await sql`
    SELECT id::text, first_token_ms FROM copilot_usage.token_usage_events
  `
    expect(event).toEqual({ id: "2", first_token_ms: 0.75 })
    const buckets = await sql`
    SELECT used_cost_nanos::text AS nanos FROM copilot_usage.api_key_quota_usage
    ORDER BY period
  `
    expect([...buckets]).toEqual([
      { nanos: "18" },
      { nanos: "18" },
      { nanos: "18" },
    ])
    const [job] =
      await sql`SELECT request_id, settled FROM copilot_usage.api_key_video_jobs`
    expect(job).toEqual({ request_id: "test-video", settled: 0 })
    const [existingBinding] =
      await sql`SELECT count(*)::int AS count FROM copilot_usage.oauth_session_accounts`
    expect(existingBinding.count).toBe(0)

    updateSnapshot(
      "INSERT INTO copilot_chat_attachments VALUES ('account','hash','https://example.invalid/image',1000)",
    )
    await sql`INSERT INTO copilot_usage.copilot_chat_attachments (account_key,image_sha256,attachment_url,updated_at_ms,deleted) VALUES ('existing','hash','fixture',1,true)`
    await expect(importSqliteRuntimeState(sql, snapshotPath)).rejects.toThrow(
      "empty target",
    )
    await sql`DELETE FROM copilot_usage.copilot_chat_attachments WHERE account_key='existing'`
    expect(await importSqliteRuntimeState(sql, snapshotPath)).toInclude(
      "Imported",
    )
    expect(await importSqliteRuntimeState(sql, snapshotPath)).toInclude(
      "already",
    )
    const [binding] =
      await sql`SELECT account_id FROM copilot_usage.oauth_session_accounts WHERE provider='test-provider'`
    expect(binding.account_id).toBe("account")
    const [attachment] =
      await sql`SELECT image_sha256 FROM copilot_usage.copilot_chat_attachments WHERE account_key='account'`
    expect(attachment.image_sha256).toBe("hash")
    updateSnapshot("UPDATE copilot_chat_attachments SET updated_at_ms=1001")
    await expect(importSqliteRuntimeState(sql, snapshotPath)).rejects.toThrow(
      "different runtime state",
    )
    updateSnapshot("UPDATE token_usage_events SET output_tokens = 4")
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow(
      "different SQLite snapshot",
    )
    const [inserted] = await sql`
    INSERT INTO copilot_usage.token_usage_events (created_at_ms, created_at_utc, trace_id,
      source, endpoint, model)
    VALUES (1733011200000, '2024-12-01T00:00:00.000Z', 'new', 'copilot', 'responses', 'test-model')
    RETURNING id::text
  `
    expect(inserted.id).toBe("3")
  },
  15_000,
)
