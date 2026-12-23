import { readFile } from "node:fs/promises"

import type postgres from "postgres"

import { runUsagePostgresCli, UsagePostgresCliError } from "./shared"

export async function migrateUsageDatabase(sql: postgres.Sql): Promise<string> {
  const schemas = await Promise.all(
    [1, 2, 3].map((v) =>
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
    // v3 adds audit metadata; it does not convert the older encrypted config
    // or client key representation. Refuse that upgrade before changing data.
    const [compatibility] = await tx<Array<{ incompatible: boolean }>>`
      SELECT
        (to_regclass('copilot_config.document') IS NOT NULL AND (
          SELECT count(*) FROM pg_attribute
          WHERE attrelid = to_regclass('copilot_config.document')
            AND NOT attisdropped
            AND attname IN ('settings', 'encrypted_secrets', 'client_key_version')
        ) <> 3)
        OR (to_regclass('copilot_config.client_api_keys') IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM pg_attribute
          WHERE attrelid = to_regclass('copilot_config.client_api_keys')
            AND NOT attisdropped AND attname = 'key_fingerprint'
        )) AS incompatible
    `
    if (compatibility?.incompatible)
      throw new UsagePostgresCliError(
        "Incompatible PostgreSQL configuration schema. Back up the old database and seed a fresh configuration schema using a verified current configuration before upgrading.",
      )
    if (versions.length === schemas.length)
      return "PostgreSQL usage schema is already at version 3."
    for (let index = versions.length; index < schemas.length; index++) {
      await tx.unsafe(schemas[index])
      await tx`INSERT INTO copilot_usage.schema_migrations (version) VALUES (${index + 1})`
    }
    return "Installed PostgreSQL usage schema version 3."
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
