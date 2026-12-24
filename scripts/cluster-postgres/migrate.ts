import { readFile } from "node:fs/promises"

import type postgres from "postgres"

import { runPostgresCli, PostgresCliError } from "./shared"

export async function migrateClusterDatabase(
  sql: postgres.Sql,
): Promise<string> {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(28617, 4101)`
    const [state] = await tx<Array<{ tracked: boolean; occupied: boolean }>>`
      SELECT to_regclass('copilot_usage.schema_migrations') IS NOT NULL AS tracked,
        (to_regnamespace('copilot_usage') IS NOT NULL OR to_regnamespace('copilot_config') IS NOT NULL) AS occupied
    `
    const traces = await readFile(
      new URL("./request-traces.sql", import.meta.url),
      "utf8",
    )
    if (state.occupied) {
      if (state.tracked) {
        const rows = await tx<
          Array<{ version: number }>
        >`SELECT version FROM copilot_usage.schema_migrations`
        if (rows.length === 1 && rows[0].version === 4) {
          await tx.unsafe(traces).simple()
          return "PostgreSQL cluster schema is already initialized."
        }
      }
      throw new PostgresCliError(
        "Unsupported PostgreSQL cluster schema. Back up the existing database and initialize a fresh database.",
      )
    }
    const ddl = await readFile(new URL("./schema.sql", import.meta.url), "utf8")
    await tx.unsafe(ddl).simple()
    await tx.unsafe(traces).simple()
    return "Installed PostgreSQL cluster schema version 4."
  })
}

if (import.meta.main) {
  await runPostgresCli(async (sql) => {
    if (process.argv.length !== 2) {
      throw new PostgresCliError(
        "Usage: bun scripts/cluster-postgres/migrate.ts",
      )
    }
    return migrateClusterDatabase(sql)
  })
}
