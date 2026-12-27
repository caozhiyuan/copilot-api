#!/usr/bin/env node
import { createInterface } from "node:readline"
import { createInterface as createAsyncInterface } from "node:readline/promises"
import { Writable } from "node:stream"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import { serve } from "@hono/node-server"

import { CodexController } from "./server/codex"
import {
  acquireLock,
  changePassword,
  createConfig,
  loadConfig,
  remoteHome,
} from "./server/config"
import { createApp, hashPassword } from "./server/http"

const usage = `Usage:
  copilot-remote init --project <directory> [--project <directory>]
      [--port 4747] [--origin https://remote.internal.example]
      [--codex <absolute-path-to-codex>] [--password-stdin]
  copilot-remote start
  copilot-remote passwd [--password-stdin]

Default bind: 127.0.0.1:4747. A corporate HTTPS reverse proxy is required
for remote access. Use the host's existing Codex credentials and policies.
`

async function readPassword(fromStdin: boolean): Promise<string> {
  if (fromStdin) {
    const input = createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
      terminal: false,
    })
    for await (const line of input) {
      input.close()
      return line
    }
    throw new Error("No password supplied on stdin.")
  }
  if (!process.stdin.isTTY)
    throw new Error("A terminal or --password-stdin is required.")
  // Suppress readline's character echo; never print or write plaintext passwords.
  const muted = new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    },
  })
  const input = createAsyncInterface({
    input: process.stdin,
    output: muted,
    terminal: true,
  })
  const abort = new AbortController()
  input.once("SIGINT", () => abort.abort())
  try {
    process.stderr.write("Remote password: ")
    const password = await input.question("", { signal: abort.signal })
    process.stderr.write("\nConfirm password: ")
    const confirm = await input.question("", { signal: abort.signal })
    process.stderr.write("\n")
    if (password !== confirm) throw new Error("Passwords do not match.")
    return password
  } finally {
    input.close()
  }
}

async function start(home: string) {
  const release = await acquireLock(home)
  const config = await loadConfig(home).catch(async (error: unknown) => {
    await release()
    throw error
  })
  // The CLI, not the browser, supplies the transport options. The server
  // always binds to loopback, including when an HTTPS origin is configured.
  let notify = () => {}
  let updateTimer: ReturnType<typeof setTimeout> | undefined
  const controller = new CodexController({
    projects: config.projects,
    dataDir: home,
    codexPath: config.codexPath,
    onChange: () => {
      // Coalesce token deltas into at most ~13 snapshots/sec, not one full
      // transcript serialization per token.
      if (updateTimer) return
      updateTimer = setTimeout(() => {
        updateTimer = undefined
        notify()
      }, 75)
      updateTimer.unref()
    },
  })
  let server: ReturnType<typeof serve> | undefined
  let closeApp: (() => void) | undefined
  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    clearTimeout(updateTimer)
    closeApp?.()
    server?.close()
    await controller.close()
    await release()
  }
  const onSignal = () => {
    void shutdown()
      .then(() => process.exit(0))
      .catch(() => process.exit(1))
  }
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)
  try {
    await controller.start()
    const app = createApp({
      controller,
      origin: config.origin,
      passwordHash: config.passwordHash,
      webDir: fileURLToPath(new URL("./web/", import.meta.url)),
    })
    notify = () => app.notify()
    closeApp = () => app.close()
    server = serve(
      { fetch: app.app.fetch, hostname: "127.0.0.1", port: config.port },
      () => {
        console.log(
          `Copilot Remote listening on 127.0.0.1:${config.port} (origin: ${config.origin})`,
        )
      },
    )
    server.once("error", () => {
      console.error(
        "Could not start the loopback HTTP server. Check the port and try again.",
      )
      void shutdown().finally(() => process.exit(1))
    })
  } catch (error) {
    await shutdown()
    throw error
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!command || command === "--help" || command === "-h") {
    console.log(usage)
    return
  }
  const home = remoteHome()
  if (command === "start") {
    if (args.length) throw new Error(usage)
    await start(home)
    return
  }
  if (command === "init" || command === "passwd") {
    const { values } = parseArgs({
      args,
      options:
        command === "init" ?
          {
            project: { type: "string", multiple: true },
            port: { type: "string" },
            origin: { type: "string" },
            codex: { type: "string" },
            "password-stdin": { type: "boolean" },
          }
        : { "password-stdin": { type: "boolean" } },
      strict: true,
    })
    const release = await acquireLock(home)
    try {
      const passwordHash = await hashPassword(
        await readPassword(values["password-stdin"] === true),
      )
      if (command === "init") {
        const paths =
          Array.isArray(values.project) ?
            values.project.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : []
        if (!paths.length) {
          throw new Error("Supply at least one --project directory.")
        }
        await createConfig(home, {
          paths,
          port: values.port === undefined ? undefined : Number(values.port),
          origin: typeof values.origin === "string" ? values.origin : undefined,
          codexPath:
            typeof values.codex === "string" ? values.codex : undefined,
          passwordHash,
        })
        console.log(`Remote configured in ${home}. Run copilot-remote start.`)
      } else {
        await changePassword(home, passwordHash)
        console.log("Password updated.")
      }
    } finally {
      await release()
    }
    return
  }
  throw new Error(usage)
}

main().catch((error: unknown) => {
  // Error messages are local operator diagnostics only. Do not dump credentials,
  // child stderr or upstream response bodies.
  console.error(
    error instanceof Error ? error.message : "Copilot Remote failed.",
  )
  process.exitCode = 1
})
