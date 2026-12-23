import postgres from "postgres"

export class PostgresCliError extends Error {}

export async function runPostgresCli(
  operation: (sql: postgres.Sql) => Promise<string>,
): Promise<void> {
  let sql: postgres.Sql | undefined
  try {
    const url = process.env.COPILOT_API_POSTGRES_URL
    if (!url) {
      throw new PostgresCliError(
        "Set COPILOT_API_POSTGRES_URL to the target cluster database.",
      )
    }
    sql = postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 10 })
    console.info(await operation(sql))
  } catch (error) {
    // Driver messages can contain connection details or values from the snapshot.
    const code =
      error instanceof postgres.PostgresError ? ` (${error.code})` : ""
    console.error(
      error instanceof PostgresCliError ?
        error.message
      : `PostgreSQL operation failed${code}. Check database access, schema and any input file.`,
    )
    process.exitCode = 1
  } finally {
    await sql?.end({ timeout: 5 })
  }
}
