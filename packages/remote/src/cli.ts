#!/usr/bin/env bun
import { createInterface } from "node:readline"
import { createInterface as createAsyncInterface } from "node:readline/promises"
import { Writable } from "node:stream"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import { CodexController } from "./server/codex"
import {
  acquireLock,
  changePassword,
  createConfig,
  loadConfig,
  remoteHome,
} from "./server/config"
import { createApp, hashPassword, maxMessageBytes } from "./server/http"
import { keepAwake } from "./server/keep-awake"
import { readCodexProjects } from "./server/security/projects"
import { loadTls } from "./server/security/tls"

const usage = `Usage:
  copilot-remote init --host <IPv4> [--project <directory>]... [--import-codex-projects]
      [--port 4151] [--origin https://127.0.0.1:4151]
      [--cert <certificate.pem> --key <private-key.pem>] [--client-ca <ca.pem> | --mtls]
      [--loopback-http [--public-origin <https-origin>]]
      [--codex <absolute-path-to-codex>] [--password-stdin]
  copilot-remote start [--keep-awake] [--shared-daemon]
  copilot-remote passwd [--password-stdin]

Local URL: https://127.0.0.1:4151 by default. Use --loopback-http only
with --host 127.0.0.1 for local HTTP without a certificate. An authorized local
HTTPS reverse proxy may use --public-origin during init. Explicitly choose
--host 127.0.0.1 for local-only access, or an authorized private IPv4.
Supply --project directories or explicitly opt in to trusted Codex project
import with --import-codex-projects. HTTPS credentials are generated locally
without OpenSSL unless you supply your own. Optional --mtls also creates a
password-protected phone.p12. It requires a separate import password;
--password-stdin reads the Remote password, then the import password on
the next line. Use --client-ca instead to trust an existing client CA.
Client certificates do not replace your Remote login password.
Optional --keep-awake requests an idle-sleep inhibitor
while Remote runs (without keeping the screen on).
--shared-daemon attaches to the already running local Codex daemon;
omit it to use a separate app-server.
`

async function readPasswords(
  fromStdin: boolean,
  mtls: boolean,
): Promise<string[]> {
  const labels =
    mtls ? ["Remote password", "Phone import password"] : ["Remote password"]
  if (fromStdin) {
    const input = createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
      terminal: false,
    })
    try {
      const result: string[] = []
      for await (const line of input) {
        result.push(line)
        if (result.length === labels.length) return result
      }
      throw new Error(`Missing ${labels[result.length]} on stdin.`)
    } finally {
      input.close()
    }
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
    const result: string[] = []
    for (const label of labels) {
      process.stderr.write(label + ": ")
      const password = await input.question("", { signal: abort.signal })
      process.stderr.write("\nConfirm password: ")
      const confirm = await input.question("", { signal: abort.signal })
      process.stderr.write("\n")
      if (password !== confirm) throw new Error("Passwords do not match.")
      result.push(password)
    }
    return result
  } finally {
    input.close()
  }
}

async function start(
  home: string,
  preventSleep: boolean,
  sharedDaemon: boolean,
) {
  const release = await acquireLock(home)
  const config = await loadConfig(home).catch(async (error: unknown) => {
    await release()
    throw error
  })
  // Only the local operator may configure an explicitly validated private
  // listener. Plain HTTP is restricted to explicitly configured loopback.
  let notify: (threads?: ReadonlySet<string>) => void = () => {}
  const changedThreads = new Set<string>()
  let broadcast = false
  let updateTimer: ReturnType<typeof setTimeout> | undefined
  const controller = new CodexController({
    projects: config.projects,
    getProjects:
      config.importCodexProjects ? () => readCodexProjects() : undefined,
    dataDir: home,
    codexPath: config.codexPath,
    sharedDaemon,
    taskTools: true,
    onChange: (threadId, draftId) => {
      if (!threadId) broadcast = true
      else {
        changedThreads.add(threadId)
        if (draftId) changedThreads.add(draftId)
      }
      // Coalesce token deltas into at most ~13 snapshots/sec, not one full
      // transcript serialization per token.
      if (updateTimer) return
      updateTimer = setTimeout(() => {
        updateTimer = undefined
        notify(broadcast ? undefined : changedThreads)
        changedThreads.clear()
        broadcast = false
      }, 75)
      updateTimer.unref()
    },
  })
  let server: ReturnType<typeof Bun.serve> | undefined
  let closeApp: (() => void) | undefined
  let stopping = false
  let awake: Promise<() => Promise<void>> | undefined
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    clearTimeout(updateTimer)
    const releaseAwake = await awake
    await releaseAwake?.().catch(() => {
      console.warn("Unable to release keep-awake helper; exiting Remote.")
    })
    closeApp?.()
    await server?.stop(true)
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
    const tls =
      config.tls ? await loadTls(config.tls, config.origin) : undefined
    await controller.start()
    const app = createApp({
      controller,
      origin: config.origin,
      loopbackHttp: config.loopbackHttp,
      publicOrigin: config.publicOrigin,
      passwordHash: config.passwordHash,
      webDir: fileURLToPath(new URL("./web/", import.meta.url)),
    })
    notify = (threads) => app.notify(threads)
    closeApp = () => app.close()
    server = Bun.serve({
      fetch: app.app.fetch,
      hostname: config.host,
      port: config.port,
      tls: tls ? { ...tls, minVersion: "TLSv1.2" } : undefined,
      // SSE sends a heartbeat every 15 seconds; Bun's default 10-second
      // idle timeout would otherwise close quiet connections.
      idleTimeout: 60,
      maxRequestBodySize: maxMessageBytes,
    })
    if (preventSleep) {
      awake = keepAwake().catch(() => {
        console.warn("Keep awake unavailable; Remote is still running.")
        return async () => {}
      })
      await awake
    }
    console.log(
      `Copilot Remote listening on ${tls ? "https" : "http"}://${config.host}:${config.port} (origin: ${config.publicOrigin ?? config.origin})`,
    )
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
    const { values } = parseArgs({
      args,
      options: {
        "keep-awake": { type: "boolean" },
        "shared-daemon": { type: "boolean" },
      },
      strict: true,
    })
    await start(
      home,
      values["keep-awake"] === true,
      values["shared-daemon"] === true,
    )
    return
  }
  if (command === "init" || command === "passwd") {
    const { values } = parseArgs({
      args,
      options:
        command === "init" ?
          {
            project: { type: "string", multiple: true },
            "import-codex-projects": { type: "boolean" },
            host: { type: "string" },
            port: { type: "string" },
            "loopback-http": { type: "boolean" },
            "public-origin": { type: "string" },
            cert: { type: "string" },
            key: { type: "string" },
            "client-ca": { type: "string" },
            mtls: { type: "boolean" },
            origin: { type: "string" },
            codex: { type: "string" },
            "password-stdin": { type: "boolean" },
          }
        : { "password-stdin": { type: "boolean" } },
      strict: true,
    })
    const host = typeof values.host === "string" ? values.host : undefined
    if (command === "init" && !host)
      throw new Error(
        "Supply --host with the exact listener IPv4 (127.0.0.1 for local-only access).",
      )
    const release = await acquireLock(home)
    try {
      const [password, mtlsPassword] = await readPasswords(
        values["password-stdin"] === true,
        values.mtls === true,
      )
      if (mtlsPassword !== undefined && mtlsPassword === password)
        throw new Error(
          "Use a phone import password different from your Remote password.",
        )
      const passwordHash = await hashPassword(password)
      if (command === "init") {
        const paths =
          Array.isArray(values.project) ?
            values.project.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : []
        const importCodexProjects = values["import-codex-projects"] === true
        if (!paths.length && !importCodexProjects) {
          throw new Error(
            "Supply at least one --project directory or explicitly enable --import-codex-projects.",
          )
        }
        const { config, generated } = await createConfig(home, {
          paths,
          mtlsPassword,
          importCodexProjects,
          host: host!,
          loopbackHttp: values["loopback-http"] === true,
          publicOrigin:
            typeof values["public-origin"] === "string" ?
              values["public-origin"]
            : undefined,
          cert: typeof values.cert === "string" ? values.cert : undefined,
          key: typeof values.key === "string" ? values.key : undefined,
          clientCa:
            typeof values["client-ca"] === "string" ?
              values["client-ca"]
            : undefined,
          port: values.port === undefined ? undefined : Number(values.port),
          origin: typeof values.origin === "string" ? values.origin : undefined,
          codexPath:
            typeof values.codex === "string" ? values.codex : undefined,
          passwordHash,
        })
        console.log(`Remote configured in ${home}. Run copilot-remote start.`)
        console.log(`Browser URL: ${config.origin}`)
        if (config.tls?.clientCa)
          console.log("TLS client certificate authentication is required.")
        if (config.publicOrigin)
          console.log(`Proxy URL: ${config.publicOrigin}`)
        if (generated) {
          console.log(`Public server CA certificate: ${generated.ca}`)
          console.log(`CA SHA-256 fingerprint: ${generated.fingerprint}`)
          if (generated.phoneBundle)
            console.log(
              `Client identity: ${generated.phoneBundle}. Transfer securely and import on your phone with its separate import password.`,
            )
          console.log(
            "Verify the fingerprint and install the public CA on your authorized device. Never share the server private key.",
          )
        }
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
