import { openConfigStoreForCommand, reportConfigCommandError } from "./shared"

async function main() {
  if (process.argv.length !== 2) {
    throw new Error(
      "Usage: bun scripts/config-postgres/migrate.ts (offline only)",
    )
  }
  const store = openConfigStoreForCommand()
  try {
    const count = await store.migrateClientKeys()
    console.log(
      "PostgreSQL client key migration complete (" + count + " rows migrated).",
    )
  } finally {
    await store.close()
  }
}

try {
  await main()
} catch (error) {
  reportConfigCommandError(error)
}
