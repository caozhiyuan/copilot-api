/**
 * Opt-in real daemon integration. Run after building Remote:
 *   CODEX_BIN="$(command -v codex)" bun packages/remote/tests/native-daemon-smoke.ts
 * Requires Codex 0.180+ with a working private AF_UNIX socket and Linux/macOS.
 * A unique CODEX_HOME, local HTTP mock, and fixture-only credentials are used.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  stat,
  rm,
  writeFile,
} from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { once } from "node:events"
import { createServer } from "node:net"

const codex = process.env.CODEX_BIN
assert.ok(
  codex && isAbsolute(codex),
  "Set CODEX_BIN to an absolute native Codex executable path",
)
const cli = resolve(import.meta.dir, "../dist/cli.js")
assert.ok(await Bun.file(cli).exists(), "Build Remote before this smoke")
const root = await realpath(
  await mkdtemp(join(homedir(), ".remote-daemon-smoke-")),
)
await chmod(root, 0o700)
const codeHome = join(root, "code")
const home = join(root, "home")
const project = join(root, "project")
const data = join(root, "remote")
await mkdir(join(codeHome, "app-server-daemon"), {
  recursive: true,
  mode: 0o700,
})
await mkdir(join(codeHome, "app-server-control"), { mode: 0o700 })
await mkdir(home, { mode: 0o700 })
await mkdir(project, { mode: 0o700 })

// Never inherit tokens, proxy variables, or the user's default CODEX_HOME.
const env = {
  HOME: home,
  CODEX_HOME: codeHome,
  COPILOT_REMOTE_HOME: data,
  PATH: dirname(process.execPath) + ":" + (process.env.PATH ?? ""),
  LANG: "C.UTF-8",
  FIXTURE_API_KEY: "fixture-only-not-a-secret",
  NO_PROXY: "*",
}
let suppliedTurns = 0
const gate = Promise.withResolvers<void>()
const provider = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (req.method === "GET" && path.endsWith("/models"))
      return Response.json({ data: [] })
    if (req.method !== "POST" || !path.endsWith("/responses"))
      return new Response("Unexpected fixture request", { status: 400 })
    const body = (await req.json()) as { model?: string }
    suppliedTurns++
    const index = suppliedTurns
    if (index === 2) await gate.promise
    const text = "MOCK_REPLY_" + index
    const id = "msg_" + index
    const part = { type: "output_text", text, annotations: [] }
    const item = {
      id,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [part],
    }
    const response = (finished: boolean) => ({
      id: "resp_" + index,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: finished ? "completed" : "in_progress",
      model: body.model ?? "gpt-5",
      output: finished ? [item] : [],
      usage:
        finished ?
          {
            input_tokens: 10,
            output_tokens: 3,
            total_tokens: 13,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          }
        : null,
    })
    const events = [
      { type: "response.created", response: response(false) },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...item, status: "in_progress", content: [] },
      },
      {
        type: "response.content_part.added",
        item_id: id,
        output_index: 0,
        content_index: 0,
        part: { ...part, text: "" },
      },
      {
        type: "response.output_text.delta",
        item_id: id,
        output_index: 0,
        content_index: 0,
        delta: text,
      },
      {
        type: "response.output_text.done",
        item_id: id,
        output_index: 0,
        content_index: 0,
        text,
      },
      {
        type: "response.content_part.done",
        item_id: id,
        output_index: 0,
        content_index: 0,
        part,
      },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: response(true) },
    ]
    return new Response(
      events
        .map(
          (event, n) =>
            "data: "
            + JSON.stringify({ ...event, sequence_number: n })
            + "\n\n",
        )
        .join(""),
      {
        headers: { "Content-Type": "text/event-stream" },
      },
    )
  },
})
await writeFile(
  join(codeHome, "app-server-daemon/settings.json"),
  JSON.stringify({
    remoteControlEnabled: false,
    shutdownGraceSeconds: 0,
    updater: { autoUpdateEnabled: false, updateIntervalMinutes: 120 },
  }),
)
await writeFile(
  join(codeHome, "config.toml"),
  `
model = "gpt-5"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
check_for_update_on_startup = false

[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${provider.port}/v1"
env_key = "FIXTURE_API_KEY"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
`,
)

async function run(exe: string, args: string[], input = "") {
  const proc = Bun.spawn([exe, ...args], {
    env,
    cwd: project,
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => proc.kill(), 90000)
  try {
    const [out, err, status] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    assert.equal(status, 0, args.join(" ") + "\n" + out + "\n" + err)
    return out
  } finally {
    clearTimeout(timer)
  }
}
async function port() {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const result = address.port
  server.close()
  await once(server, "close")
  return result
}
async function eventually<T>(fn: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const result = await fn()
    if (result !== undefined) return result
    await Bun.sleep(100)
  }
  throw new Error("Timed out waiting for fixture")
}
const password = "fixture-login-password"
const listen = await port()
const origin = "http://127.0.0.1:" + listen
let remote: ReturnType<typeof spawn> | undefined
let daemonStarted = false
let cookie = ""
let csrf = ""
async function api(path: string, body?: object) {
  const response = await fetch(origin + "/api/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  assert.ok(
    response.ok,
    path + ": " + response.status + " " + (await response.clone().text()),
  )
  if (path === "login")
    cookie = response.headers.get("set-cookie")?.split(";")[0] ?? ""
  return response.json() as Promise<Record<string, unknown>>
}
try {
  await run(codex, ["app-server", "daemon", "start"])
  daemonStarted = true
  await run(codex, ["app-server", "daemon", "version"])
  // Reported JSON fields vary; this is 0.180's documented local control socket.
  const socket = join(codeHome, "app-server-control", "app-server-control.sock")
  assert.ok((await stat(socket)).isSocket(), "Missing isolated daemon socket")
  const address = "unix://" + socket
  console.log("Native daemon ready in isolated home")
  await run("git", ["init", "--quiet"])
  const first = await run(codex, [
    "exec",
    "--remote",
    address,
    "--json",
    "CLI first",
  ])
  const events = first
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  const thread = events.find(
    (event) => event.type === "thread.started",
  )?.thread_id
  assert.ok(typeof thread === "string" && first.includes("MOCK_REPLY_1"), first)
  assert.equal(suppliedTurns, 1)
  await run(
    process.execPath,
    [
      cli,
      "init",
      "--host",
      "127.0.0.1",
      "--port",
      String(listen),
      "--loopback-http",
      "--project",
      project,
      "--codex",
      codex,
      "--password-stdin",
    ],
    password + "\n",
  )
  remote = spawn(process.execPath, [cli, "start", "--shared-daemon"], {
    env,
    cwd: project,
    stdio: ["ignore", "inherit", "inherit"],
  })
  await eventually(async () => {
    if (remote?.exitCode !== null)
      throw new Error("Remote exited before opening the daemon")
    try {
      return (await fetch(origin)).ok ? true : undefined
    } catch {
      return undefined
    }
  })
  const login = await api("login", { password })
  csrf = String(login.csrf)
  const state = await api("state")
  const projects = state.projects as { id: string }[]
  assert.equal(projects.length, 1)
  const projectId = projects[0].id
  const listed = await api("history/list", { projectId })
  assert.ok(
    (listed.entries as { id: string }[]).some((entry) => entry.id === thread),
    JSON.stringify(listed),
  )
  // Hold a real CLI turn open across the first Remote subscription.
  const running = run(codex, [
    "exec",
    "--remote",
    address,
    "--json",
    "resume",
    thread,
    "CLI active",
  ])
  try {
    await eventually(() =>
      Promise.resolve(suppliedTurns === 2 ? true : undefined),
    )
    const resumed = await api("history/resume", { projectId, threadId: thread })
    assert.equal(resumed.activeThreadId, thread)
    assert.match(JSON.stringify(resumed.messages), /MOCK_REPLY_1/)
    assert.equal(resumed.activeTurnId, null)
    const expectedTurnId = resumed.takeoverTurnId
    assert.ok(typeof expectedTurnId === "string", JSON.stringify(resumed))
    // Pinning is only Remote metadata, even for the CLI's running turn.
    const pinned = await api("threads/pin", { threadId: thread, pinned: true })
    assert.ok(
      (pinned.threads as { id: string; pinned?: boolean }[]).some(
        (entry) => entry.id === thread && entry.pinned,
      ),
    )
    assert.equal(
      (await api("state?threadId=" + encodeURIComponent(thread)))
        .takeoverTurnId,
      expectedTurnId,
    )
    const controlled = await api("takeover", {
      threadId: thread,
      expectedTurnId,
    })
    assert.equal(controlled.activeTurnId, expectedTurnId)
  } finally {
    gate.resolve()
    await running
  }
  const read = () => api("state?threadId=" + encodeURIComponent(thread))
  await eventually(async () => {
    const snapshot = await read()
    return !snapshot.busy && !snapshot.activeTurnId ? true : undefined
  })
  console.log(
    "PASS: observed live CLI turn, took control, released on completion",
  )
  await api("messages", {
    threadId: thread,
    text: "Remote third",
    requestId: "daemon-smoke-2",
  })
  await eventually(async () => {
    const snapshot = await api("state?threadId=" + encodeURIComponent(thread))
    return (
        JSON.stringify(snapshot.messages).includes("MOCK_REPLY_3")
          && snapshot.busy === false
      ) ?
        snapshot
      : undefined
  })
  assert.equal(suppliedTurns, 3)
  // Remove releases only Remote's idle subscription/index, never native history.
  const removed = await api("threads/remove", { threadId: thread })
  assert.ok(
    !(removed.threads as { id: string }[]).some((entry) => entry.id === thread),
  )
  const stillListed = await api("history/list", { projectId })
  assert.ok(
    (stillListed.entries as { id: string }[]).some(
      (entry) => entry.id === thread,
    ),
  )
  const recovered = await api("history/resume", { projectId, threadId: thread })
  assert.equal(recovered.activeThreadId, thread)
  assert.match(JSON.stringify(recovered.messages), /MOCK_REPLY_3/)
  assert.ok(
    (recovered.threads as { id: string; pinned?: boolean }[]).some(
      (entry) => entry.id === thread && !entry.pinned,
    ),
  )
  console.log(
    "PASS: pinned live CLI thread, removed idle Remote recent, resumed same unarchived native history",
  )
  const afterRemote = await run(codex, [
    "exec",
    "--remote",
    address,
    "--json",
    "resume",
    thread,
    "CLI fourth",
  ])
  assert.ok(afterRemote.includes("MOCK_REPLY_4"), afterRemote)
  assert.equal(suppliedTurns, 4)
  remote.kill("SIGTERM")
  if (remote.exitCode === null) await once(remote, "exit")
  remote = undefined
  const afterStop = await run(codex, [
    "exec",
    "--remote",
    address,
    "--json",
    "resume",
    thread,
    "CLI after Remote stopped",
  ])
  assert.ok(afterStop.includes("MOCK_REPLY_5"), afterStop)
  console.log(
    "PASS: native CLI -> Remote -> native CLI, same thread ID; daemon survived Remote shutdown",
  )
} finally {
  if (remote && remote.exitCode === null) {
    remote.kill("SIGTERM")
    await once(remote, "exit")
  }
  if (daemonStarted)
    await run(codex, ["app-server", "daemon", "stop"]).catch(() => {})
  await provider.stop(true)
  await rm(root, { recursive: true, force: true })
}
