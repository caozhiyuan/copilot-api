import { readFile } from "node:fs/promises"

import type { SharedProvider } from "../packages/runtime/src/auth/shared-oauth"
import {
  openOAuthBackend,
  OAUTH_CHANNEL,
} from "../packages/runtime/src/auth/shared-oauth-store"
import { publishConfigRevisionOnce } from "../packages/runtime/src/config/config-revision-notifier"

const USAGE =
  "Usage: bun scripts/oauth-postgres.ts init | seed PROVIDER FILE [--scope S] | status PROVIDER ACCOUNT [--scope S] | repair PROVIDER FILE --revision N [--scope S]"
async function main(args: string[]) {
  const [verb, providerName, input, ...rest] = args
  const provider = providerName as SharedProvider
  if (
    verb === "init" ?
      args.length !== 1
    : !["seed", "status", "repair"].includes(verb ?? "")
      || !["github-copilot", "xai", "codex"].includes(provider)
      || !input
      || rest.length % 2
  )
    throw new Error(USAGE)
  let revision: number | undefined
  let scope: string | undefined
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i],
      value = rest[i + 1]
    if (name === "--scope" && !scope && value?.length) scope = value
    else if (
      name === "--revision"
      && verb === "repair"
      && revision === undefined
      && /^[1-9]\d*$/.test(value ?? "")
      && Number.isSafeInteger(Number(value))
    )
      revision = Number(value)
    else throw new Error(USAGE)
  }
  if (verb === "repair" && !revision) throw new Error(USAGE)
  if (provider === "github-copilot" && !scope)
    throw new Error(
      "Specify the GitHub credential scope, for example --scope github.com/copilot.",
    )
  if (provider !== "github-copilot" && scope !== undefined)
    throw new Error(USAGE)
  const client = openOAuthBackend()
  try {
    if (verb === "init") {
      await client.provision()
      console.log("Shared OAuth storage initialized.")
      return
    }
    if (verb === "status") {
      const status = await client.status(provider, input, scope)
      if (!status) throw new Error("Account not provisioned.")
      console.log(JSON.stringify(status))
      return
    }
    let data: unknown
    try {
      data = JSON.parse(await readFile(input, "utf8")) as unknown
    } catch {
      throw new Error("Cannot read credential JSON from the specified file.")
    }
    const next = await client.seed(provider, data, scope, revision)
    const announced = await publishConfigRevisionOnce(
      process.env.COPILOT_API_REDIS_URL ?? "",
      next,
      OAUTH_CHANNEL,
    )
    console.log(
      "OAuth credential committed at revision "
        + next
        + (announced ? "." : (
          "; Redis notification unconfirmed. PostgreSQL holds the committed revision."
        )),
    )
  } finally {
    await client.close()
  }
}
try {
  await main(process.argv.slice(2))
} catch (error) {
  // Messages in input/DB/upstream errors can contain complete credentials.
  const message = error instanceof Error ? error.message : ""
  const allowed =
    message === USAGE
    || [
      "Cannot read credential JSON from the specified file.",
      "Account not provisioned.",
      "Specify the GitHub credential scope, for example --scope github.com/copilot.",
      "Repair requires newly authorized credentials, not the previous refresh token.",
      "Account already present or revision changed; no credentials overwritten.",
      "Invalid OAuth credential document",
      "Credential revision changed.",
    ].includes(message)
  console.error(
    allowed ? message : (
      "Shared OAuth operation failed or could not be confirmed. Check configuration and inspect the current revision before retrying."
    ),
  )
  process.exitCode = 1
}
