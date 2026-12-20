import { PostgresConfigConflictError } from "../../packages/runtime/src/config/postgres-config-store"

import {
  announceConfigRevision,
  openConfigStoreForCommand,
  readValidatedConfig,
  reportConfigCommandError,
} from "./shared"

async function main() {
  const args = process.argv.slice(2)
  const [file, option, rawRevision] = args
  const inspect = args.length === 1 && file === "--show-revision"
  const revision = Number(rawRevision)
  if (
    !inspect
    && (args.length !== 3
      || option !== "--revision"
      || !Number.isSafeInteger(revision)
      || revision < 1
      || !/^[1-9]\d*$/.test(rawRevision ?? ""))
  ) {
    throw new Error(
      "Usage: bun scripts/config-postgres/apply.ts --show-revision | /path/to/config.json --revision N",
    )
  }
  const store = openConfigStoreForCommand()
  try {
    const current = await store.read()
    if (inspect) {
      console.log(current.revision)
      return
    }
    if (current.revision !== revision) throw new PostgresConfigConflictError()
    const doc = await readValidatedConfig(file, current.config)
    const updated = await store.write(doc, revision)
    await announceConfigRevision(updated)
    console.log(
      "PostgreSQL gateway configuration updated (revision " + updated + ")",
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
