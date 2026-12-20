import postgres from "postgres"

export class UsagePostgresCliError extends Error {}

export async function runUsagePostgresCli(
  operation: (sql: postgres.Sql) => Promise<string>,
): Promise<void> {
  let sql: postgres.Sql | undefined
  try {
    const url = process.env.COPILOT_API_USAGE_POSTGRES_URL
    if (!url) {
      throw new UsagePostgresCliError(
        "Set COPILOT_API_USAGE_POSTGRES_URL to the target usage database.",
      )
    }
    sql = postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 10 })
    console.info(await operation(sql))
  } catch (error) {
    // Driver messages can contain connection details or values from the snapshot.
    const code =
      error instanceof postgres.PostgresError ? ` (${error.code})` : ""
    console.error(
      error instanceof UsagePostgresCliError ?
        error.message
      : `PostgreSQL usage operation failed${code}. Check database access and the snapshot path.`,
    )
    process.exitCode = 1
  } finally {
    await sql?.end({ timeout: 5 })
  }
}
