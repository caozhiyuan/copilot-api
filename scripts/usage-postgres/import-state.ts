// Separate from the immutable v1 usage snapshot: existing deployments may have
// moved their ledger to PostgreSQL before exporting local account/attachment state.
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import type postgres from "postgres"

import { runUsagePostgresCli, UsagePostgresCliError } from "./shared"

const tables = [
  [
    "oauth_session_accounts",
    ["provider", "api_key_id", "session_id", "account_id"],
  ],
  [
    "copilot_chat_attachments",
    ["account_key", "image_sha256", "attachment_url", "updated_at_ms"],
  ],
] as const

export async function importSqliteRuntimeState(
  sql: postgres.Sql,
  filename: string,
): Promise<string> {
  const db = new Database(filename, { readonly: true })
  try {
    db.exec("BEGIN")
    return await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(28617,4101)`
      const versions = await tx<
        Array<{ version: number; imported_snapshot: string | null }>
      >`SELECT version, imported_snapshot FROM copilot_usage.schema_migrations ORDER BY version`
      if (
        versions.length !== 3
        || versions[0].version !== 1
        || versions[1].version !== 2
        || versions[2].version !== 3
      )
        throw new UsagePostgresCliError(
          "Run the matching PostgreSQL usage migration first.",
        )
      const previous = versions[1].imported_snapshot
      await tx`LOCK TABLE copilot_usage.oauth_session_accounts, copilot_usage.copilot_chat_attachments IN SHARE ROW EXCLUSIVE MODE`
      if (!previous) {
        const [row] =
          await tx`SELECT EXISTS(SELECT 1 FROM copilot_usage.oauth_session_accounts)
          OR EXISTS(SELECT 1 FROM copilot_usage.copilot_chat_attachments) AS nonempty`
        if (row.nonempty)
          throw new UsagePostgresCliError(
            "Runtime state import requires empty target state tables. Stop all gateways before cutover.",
          )
      }
      const digest = createHash("sha256")
      for (const [name, cols] of tables) {
        digest.update(name).update("\n")
        const rows = db.query<Record<string, string | number>, []>(
          `SELECT ${cols.join(",")} FROM ${name} ORDER BY ${cols.join(",")}`,
        )
        let batch: Array<Record<string, string | number>> = []
        let count = 0
        const flush = async () => {
          if (!previous && batch.length)
            await tx`INSERT INTO ${tx(`copilot_usage.${name}`)} ${tx(batch, ...cols)}`
          batch = []
        }
        for (const row of rows.iterate()) {
          if (
            name === "copilot_chat_attachments"
            && !Number.isSafeInteger(row.updated_at_ms)
          )
            throw new UsagePostgresCliError(
              "Invalid attachment timestamp in SQLite snapshot.",
            )
          digest.update(JSON.stringify(row)).update("\n")
          count++
          if (!previous) batch.push(row)
          if (batch.length === 500) await flush()
        }
        await flush()
        if (!previous) {
          const [total] =
            await tx`SELECT count(*)::text AS n FROM ${tx(`copilot_usage.${name}`)}`
          if (total.n !== String(count))
            throw new UsagePostgresCliError(
              "Runtime state import count mismatch; rolled back.",
            )
        }
      }
      const id = digest.digest("hex")
      if (previous) {
        if (previous !== id)
          throw new UsagePostgresCliError(
            "A different runtime state snapshot has already been imported.",
          )
        return "This runtime state snapshot was already imported."
      }
      await tx`UPDATE copilot_usage.schema_migrations SET imported_snapshot = ${id} WHERE version = 2`
      return "Imported OAuth session bindings and Copilot attachment cache."
    })
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  await runUsagePostgresCli(async (sql) => {
    if (process.argv.length !== 3)
      throw new UsagePostgresCliError(
        "Usage: bun scripts/usage-postgres/import-state.ts /path/to/copilot-api.sqlite",
      )
    return importSqliteRuntimeState(sql, process.argv[2])
  })
}
