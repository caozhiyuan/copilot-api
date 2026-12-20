import {
  announceConfigRevision,
  openConfigStoreForCommand,
  readValidatedConfig,
  reportConfigCommandError,
} from "./shared"

async function main() {
  const [file, ...extra] = process.argv.slice(2)
  if (!file || extra.length) {
    throw new Error(
      "Usage: bun scripts/config-postgres/seed.ts /path/to/config.json",
    )
  }
  const doc = await readValidatedConfig(file)
  const store = openConfigStoreForCommand()
  try {
    await store.provision(doc)
    await announceConfigRevision(1)
  } finally {
    await store.close()
  }
  console.log("PostgreSQL gateway configuration provisioned (revision 1)")
}

try {
  await main()
} catch (error) {
  reportConfigCommandError(error)
}
