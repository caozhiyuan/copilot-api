import {
  announceConfigRevision,
  openConfigStoreForCommand,
  readValidatedConfig,
  reportConfigCommandError,
} from "./config-shared"

async function main() {
  const [file, ...extra] = process.argv.slice(2)
  if (!file || extra.length) {
    throw new Error(
      "Usage: bun scripts/cluster-postgres/config-seed.ts /path/to/config.json",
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
  console.log(
    "PostgreSQL gateway configuration provisioned (revision 1). Only allowlisted settings are readable in copilot_config.document.settings. Use the Console or config-apply.ts for changes.",
  )
}

try {
  await main()
} catch (error) {
  reportConfigCommandError(error)
}
