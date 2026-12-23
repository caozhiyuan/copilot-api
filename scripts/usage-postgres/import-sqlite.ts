import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"

import type postgres from "postgres"

import { readApiKeyQuotaLedger } from "~/lib/auth/api-key-quota-store"
import type { SqliteDatabase, SqliteStatement } from "~/lib/storage/sqlite"

import { runUsagePostgresCli, UsagePostgresCliError } from "./shared"

const BATCH_SIZE = 500
const eventColumns = [
  "id",
  "created_at_ms",
  "created_at_utc",
  "trace_id",
  "session_id",
  "user_id",
  "user_agent",
  "source",
  "endpoint",
  "provider_name",
  "model",
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "total_tokens",
  "total_nano_aiu",
  "cost_currency",
  "total_cost_nanos",
  "cost_source",
  "api_key_id",
  "api_key_name",
  "api_key_cost_nanos",
  "request_id",
  "upstream_request_id",
  "upstream_credential",
  "root_session_id",
  "first_token_ms",
  "duration_ms",
  "safeguard_duration_ms",
  "request_outcome",
] as const
const otherIntegerEventColumns = [
  "created_at_ms",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "total_nano_aiu",
  "api_key_cost_nanos",
] as const
const videoJobColumns = [
  "provider_name",
  "request_id",
  "api_key_id",
  "api_key_name",
  "upstream_credential",
  "oauth_account_id",
  "model",
  "trace_id",
  "root_session_id",
  "session_id",
  "settled",
  "next_poll_at_ms",
] as const
type EventRow = Record<
  (typeof eventColumns)[number],
  string | number | null
> & {
  id: number
  input_tokens: number
  output_tokens: number
  total_tokens: number
  total_cost_nanos: number | null
}
type VideoJobRow = Record<
  (typeof videoJobColumns)[number],
  string | number | null
> & {
  provider_name: string
  request_id: string
}

function requireCurrentSource(db: Database): void {
  const hasColumns = (table: string, columns: ReadonlyArray<string>) => {
    // Internal constant table names, never user input.
    const existing = new Set(
      db
        .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => row.name),
    )
    return columns.every((column) => existing.has(column))
  }
  if (
    !hasColumns("token_usage_events", eventColumns)
    || !hasColumns("api_key_video_jobs", videoJobColumns)
    || !hasColumns("api_key_quota_usage", [
      "api_key_id",
      "period",
      "period_start_ms",
      "used_cost_nanos",
    ])
    || !hasColumns("api_key_quota_checkpoint", ["id", "event_id"])
  ) {
    throw new UsagePostgresCliError(
      "SQLite snapshot uses an older or incompatible schema. Start and stop the current SQLite gateway before taking a new snapshot.",
    )
  }
}

function safeInteger(value: unknown): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new UsagePostgresCliError(
      "SQLite snapshot contains a value outside the exact integer range.",
    )
  }
  return BigInt(value)
}

async function importSnapshot(
  tx: postgres.TransactionSql,
  db: Database,
): Promise<string> {
  await tx`SELECT pg_advisory_xact_lock(28617, 4101)`
  const versions = await tx<
    Array<{ version: number; imported_snapshot: string | null }>
  >`
    SELECT version, imported_snapshot FROM copilot_usage.schema_migrations ORDER BY version
  `
  if (
    versions.length !== 3
    || versions[0].version !== 1
    || versions[1].version !== 2
    || versions[2].version !== 3
  ) {
    throw new UsagePostgresCliError(
      "Run the PostgreSQL usage migration before importing.",
    )
  }
  const existingSnapshot = versions[0].imported_snapshot
  if (!existingSnapshot) {
    await tx`
      LOCK TABLE copilot_usage.token_usage_events, copilot_usage.api_key_quota_usage,
        copilot_usage.api_key_video_jobs IN SHARE ROW EXCLUSIVE MODE
    `
    const [target] = await tx<Array<{ nonempty: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM copilot_usage.token_usage_events)
        OR EXISTS (SELECT 1 FROM copilot_usage.api_key_quota_usage)
        OR EXISTS (SELECT 1 FROM copilot_usage.api_key_video_jobs) AS nonempty
    `
    if (target.nonempty) {
      throw new UsagePostgresCliError(
        "PostgreSQL usage tables are not empty. Import requires a new target database.",
      )
    }
  }

  const digest = createHash("sha256")
  const eventPage = db.query<EventRow, [number]>(`
    SELECT ${eventColumns.join(", ")} FROM token_usage_events
    WHERE id > ? ORDER BY id LIMIT ${BATCH_SIZE}
  `)
  let eventCount = 0
  let lastId = 0
  let inputTokens = 0n
  let outputTokens = 0n
  let totalTokens = 0n
  let costNanos = 0n
  for (
    let rows = eventPage.all(lastId);
    rows.length;
    rows = eventPage.all(lastId)
  ) {
    for (const row of rows) {
      safeInteger(row.id)
      for (const column of otherIntegerEventColumns) {
        if (row[column] !== null) safeInteger(row[column])
      }
      inputTokens += safeInteger(row.input_tokens)
      outputTokens += safeInteger(row.output_tokens)
      totalTokens += safeInteger(row.total_tokens)
      costNanos += safeInteger(row.total_cost_nanos ?? 0)
      digest.update(JSON.stringify(row)).update("\n")
    }
    if (!existingSnapshot) {
      await tx`INSERT INTO copilot_usage.token_usage_events ${tx(rows, ...eventColumns)}`
    }
    eventCount += rows.length
    lastId = rows[rows.length - 1].id
  }

  // Preserve gaps from retention, and do not checkpoint or mutate the source.
  const sequence =
    db
      .query<{ seq: number }, []>(
        "SELECT seq FROM sqlite_sequence WHERE name = 'token_usage_events'",
      )
      .get()?.seq ?? 0
  const nextId = safeInteger(Math.max(lastId, sequence)) + 1n
  digest.update(`sequence:${nextId}\n`)
  const quotaBuckets = readApiKeyQuotaLedger({
    prepare: <Row>(sql: string): SqliteStatement<Row> =>
      db.prepare<Row, Array<string | number | null>>(sql),
    exec: (sql) => {
      db.exec(sql)
    },
  } satisfies SqliteDatabase)
    .snapshot()
    .sort(
      (a, b) =>
        a.api_key_id.localeCompare(b.api_key_id, "en")
        || a.period.localeCompare(b.period, "en")
        || a.period_start_ms - b.period_start_ms,
    )
  let quotaNanos = 0n
  for (const bucket of quotaBuckets) {
    safeInteger(bucket.period_start_ms)
    quotaNanos += safeInteger(bucket.used_cost_nanos)
    digest.update(JSON.stringify(bucket)).update("\n")
  }
  if (!existingSnapshot) {
    for (let i = 0; i < quotaBuckets.length; i += BATCH_SIZE) {
      const rows = quotaBuckets.slice(i, i + BATCH_SIZE)
      await tx`INSERT INTO copilot_usage.api_key_quota_usage ${tx(
        rows,
        "api_key_id",
        "period",
        "period_start_ms",
        "used_cost_nanos",
      )}`
    }
  }

  const videoJobs = db.query<VideoJobRow, []>(`
    SELECT ${videoJobColumns.join(", ")} FROM api_key_video_jobs
    ORDER BY provider_name, request_id
  `)
  let videoJobCount = 0
  let page: Array<VideoJobRow> = []
  for (const job of videoJobs.iterate()) {
    safeInteger(job.settled)
    if (job.next_poll_at_ms !== null) safeInteger(job.next_poll_at_ms)
    digest.update(JSON.stringify(job)).update("\n")
    page.push(job)
    videoJobCount += 1
    if (page.length === BATCH_SIZE) {
      if (!existingSnapshot) {
        await tx`INSERT INTO copilot_usage.api_key_video_jobs ${tx(page, ...videoJobColumns)}`
      }
      page = []
    }
  }
  if (!existingSnapshot && page.length) {
    await tx`INSERT INTO copilot_usage.api_key_video_jobs ${tx(page, ...videoJobColumns)}`
  }

  const snapshotId = digest.digest("hex")
  if (existingSnapshot) {
    if (snapshotId !== existingSnapshot) {
      throw new UsagePostgresCliError(
        "A different SQLite snapshot has already been imported. Import requires a new target database.",
      )
    }
    return "This SQLite snapshot was already imported; no rows changed."
  }

  const [totals] = await tx<
    Array<
      Record<
        | "events"
        | "input"
        | "output"
        | "tokens"
        | "cost"
        | "buckets"
        | "quota"
        | "jobs",
        string
      >
    >
  >`
    SELECT COUNT(*)::text AS events,
      COALESCE(SUM(input_tokens), 0)::text AS input,
      COALESCE(SUM(output_tokens), 0)::text AS output,
      COALESCE(SUM(total_tokens), 0)::text AS tokens,
      COALESCE(SUM(total_cost_nanos), 0)::text AS cost,
      (SELECT COUNT(*)::text FROM copilot_usage.api_key_quota_usage) AS buckets,
      (SELECT COALESCE(SUM(used_cost_nanos), 0)::text FROM copilot_usage.api_key_quota_usage) AS quota,
      (SELECT COUNT(*)::text FROM copilot_usage.api_key_video_jobs) AS jobs
    FROM copilot_usage.token_usage_events
  `
  if (
    totals.events !== String(eventCount)
    || totals.input !== String(inputTokens)
    || totals.output !== String(outputTokens)
    || totals.tokens !== String(totalTokens)
    || totals.cost !== String(costNanos)
    || totals.buckets !== String(quotaBuckets.length)
    || totals.quota !== String(quotaNanos)
    || totals.jobs !== String(videoJobCount)
  ) {
    throw new UsagePostgresCliError(
      "PostgreSQL import reconciliation failed; no rows were committed.",
    )
  }
  // nextId is derived from validated integers, not a string from the user. ALTER
  // is transactional (unlike setval), so rollback restores the sequence too.
  await tx.unsafe(
    `ALTER TABLE copilot_usage.token_usage_events ALTER COLUMN id RESTART WITH ${nextId}`,
  )
  await tx`UPDATE copilot_usage.schema_migrations SET imported_snapshot = ${snapshotId} WHERE version = 1`
  return `Imported and reconciled ${eventCount} usage events, ${quotaBuckets.length} quota buckets, and ${videoJobCount} video jobs.`
}

export async function importSqliteUsageSnapshot(
  sql: postgres.Sql,
  filename: string,
): Promise<string> {
  const db = new Database(filename, { readonly: true })
  try {
    // All source reads must see the same snapshot (even if given a WAL database).
    db.exec("BEGIN")
    requireCurrentSource(db)
    return await sql.begin((tx) => importSnapshot(tx, db))
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  await runUsagePostgresCli(async (sql) => {
    if (process.argv.length !== 3) {
      throw new UsagePostgresCliError(
        "Usage: bun scripts/usage-postgres/import-sqlite.ts /path/to/copilot-api.sqlite",
      )
    }
    return importSqliteUsageSnapshot(sql, process.argv[2])
  })
}
