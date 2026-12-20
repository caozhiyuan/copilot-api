import { readFile } from "node:fs/promises"

import type postgres from "postgres"

import { runUsagePostgresCli, UsagePostgresCliError } from "./shared"

export async function migrateUsageDatabase(sql: postgres.Sql): Promise<string> {
  const schema = await readFile(
    new URL("./schema-v1.sql", import.meta.url),
    "utf8",
  )
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(28617, 4101)`
    await tx`CREATE SCHEMA IF NOT EXISTS copilot_usage`
    await tx`
      CREATE TABLE IF NOT EXISTS copilot_usage.schema_migrations (
        version INTEGER PRIMARY KEY,
        imported_snapshot TEXT
      )
    `
    const versions = await tx<Array<{ version: number }>>`
      SELECT version FROM copilot_usage.schema_migrations ORDER BY version
    `
    if (versions.length === 1 && versions[0].version === 1) {
      return "PostgreSQL usage schema is already at version 1."
    }
    if (versions.length) {
      throw new UsagePostgresCliError(
        "Unsupported PostgreSQL usage schema version.",
      )
    }
    await tx.unsafe(schema)
    await tx`INSERT INTO copilot_usage.schema_migrations (version) VALUES (1)`
    return "Installed PostgreSQL usage schema version 1."
  })
}

if (import.meta.main) {
  await runUsagePostgresCli(async (sql) => {
    if (process.argv.length !== 2) {
      throw new UsagePostgresCliError(
        "Usage: bun scripts/usage-postgres/migrate.ts",
      )
    }
    return migrateUsageDatabase(sql)
  })
}
