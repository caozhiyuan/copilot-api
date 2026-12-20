import { openConfigStoreForCommand, reportConfigCommandError } from "./shared"

try {
  if (process.argv.length !== 2)
    throw new Error("Usage: bun scripts/config-postgres/migrate-client-keys.ts")
  const store = openConfigStoreForCommand()
  try {
    const revision = await store.migrateClientKeys()
    console.log(
      "PostgreSQL client key migration complete (revision " + revision + ")",
    )
  } finally {
    await store.close()
  }
} catch (error) {
  reportConfigCommandError(error)
}
