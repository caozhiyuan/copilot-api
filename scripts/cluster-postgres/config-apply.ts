import { PostgresConfigConflictError } from "../../packages/runtime/src/config/postgres-config-store"

import {
  announceConfigRevision,
  openConfigStoreForCommand,
  readValidatedConfig,
  splitApplyConfig,
  invalidateClientKeys,
  reportConfigCommandError,
} from "./config-shared"

async function main() {
  const args = process.argv.slice(2)
  const [file, option, rawRevision, offline] = args
  const replaceClientKeys = offline === "--replace-client-keys"
  const inspect = args.length === 1 && file === "--show-revision"
  const revision = Number(rawRevision)
  if (
    !inspect
    && ((args.length !== 3 && !(args.length === 4 && replaceClientKeys))
      || option !== "--revision"
      || !Number.isSafeInteger(revision)
      || revision < 1
      || !/^[1-9]\d*$/.test(rawRevision ?? ""))
  ) {
    throw new Error(
      "Usage: bun scripts/cluster-postgres/config-apply.ts --show-revision | /path/to/config.json --revision N [--replace-client-keys (offline only)]",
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
    const { config, records } = splitApplyConfig(doc, replaceClientKeys)
    let updated: number
    if (records === undefined) {
      updated = await store.write(config, revision)
    } else {
      const result = await store.writeWithClientKeys(config, revision, records)
      updated = result.revision
      await invalidateClientKeys(result.fingerprints)
    }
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
