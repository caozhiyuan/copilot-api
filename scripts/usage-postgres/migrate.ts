import { readFile } from "node:fs/promises"

import type postgres from "postgres"

import { runUsagePostgresCli, UsagePostgresCliError } from "./shared"

export async function migrateUsageDatabase(sql: postgres.Sql): Promise<string> {
  const schemas = await Promise.all(
    [1, 2].map((v) =>
      readFile(new URL(`./schema-v${v}.sql`, import.meta.url), "utf8"),
    ),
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
    if (
      versions.length > schemas.length
      || versions.some((row, index) => row.version !== index + 1)
    ) {
      throw new UsagePostgresCliError(
        "Unsupported PostgreSQL usage schema version.",
      )
    }
    if (versions.length === schemas.length)
      return "PostgreSQL usage schema is already at version 2."
    for (let index = versions.length; index < schemas.length; index++) {
      await tx.unsafe(schemas[index])
      await tx`INSERT INTO copilot_usage.schema_migrations (version) VALUES (${index + 1})`
    }
    return "Installed PostgreSQL usage schema version 2."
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
