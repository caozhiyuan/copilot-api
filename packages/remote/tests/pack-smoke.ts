import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { once } from "node:events"
import { createServer } from "node:net"
import assert from "node:assert/strict"
import type { Snapshot } from "../src/server/codex"

// Uses the installed npm artifact with a synthetic local stdio child.
// It deliberately sets an isolated HOME/CODEX_HOME and never calls an upstream model.
const root = await realpath(await mkdtemp(join(tmpdir(), "remote-pack-smoke-")))
let processHandle: ChildProcess | undefined
const abort = new AbortController()
const password = "local-fixture-password"
try {
  const project = join(root, "project")
  const data = join(root, "remote")
  await mkdir(project)
  const mock = join(root, "codex")
  await writeFile(
    mock,
    `#!/usr/bin/env node
const { createInterface } = require("node:readline")
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line)
  const respond = (result) => out({ id, result })
  const event = (method, values) => out({ method, params: { threadId: "fixture-thread", ...values } })
  if (method === "initialize") respond({})
  if (method === "model/list") respond({ data: [{ id: "fixture-model", model: "fixture-model" }] })
  if (method === "thread/start") respond({ thread: { id: "fixture-thread", cwd: params.cwd } })
  if (method === "turn/start") {
    event("turn/started", { turn: { id: "fixture-turn" } })
    respond({ turn: { id: "fixture-turn" } })
    event("item/agentMessage/delta", { itemId: "message", delta: "fixture reply" })
    event("item/completed", { item: { type: "agentMessage", id: "message", text: "fixture reply" } })
    event("turn/completed", { turn: { id: "fixture-turn", status: "completed" } })
  }
})`,
    { mode: 0o700 },
  )
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    CODEX_HOME: join(root, "codex-home"),
    COPILOT_REMOTE_HOME: data,
  }
  const portProbe = createServer()
  portProbe.listen(0, "127.0.0.1")
  await once(portProbe, "listening")
  const address = portProbe.address()
  assert.ok(address && typeof address !== "string")
  const port = address.port
  await new Promise<void>((done) => portProbe.close(() => done()))
  const cli = resolve(process.argv[2] || "./dist/cli.js")
  const init = spawnSync(
    process.execPath,
    [
      cli,
      "init",
      "--project",
      project,
      "--codex",
      mock,
      "--port",
      String(port),
      "--password-stdin",
    ],
    {
      env,
      input: password + "\n",
      encoding: "utf8",
      timeout: 15_000,
    },
  )
  assert.equal(init.status, 0, init.stderr)
  processHandle = spawn(process.execPath, [cli, "start"], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  processHandle.stdout?.resume()
  const origin = `http://127.0.0.1:${port}`
  let page: Response | undefined
  for (let i = 0; i < 100; i++) {
    if (processHandle.exitCode !== null)
      throw new Error("Remote exited before listening")
    try {
      page = await fetch(origin)
      break
    } catch {
      await new Promise((done) => setTimeout(done, 50))
    }
  }
  assert.ok(page)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /Copilot Remote/)
  const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  assert.ok(asset)
  assert.equal((await fetch(origin + asset)).status, 200)
  assert.equal((await fetch(origin + "/api/state")).status, 401)
  const post = async (
    endpoint: string,
    body: object,
    auth?: { cookie: string; csrf: string },
  ) => {
    const response = await fetch(origin + "/api/" + endpoint, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...(auth && { Cookie: auth.cookie, "X-CSRF-Token": auth.csrf }),
      },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 200, endpoint)
    return response
  }
  const login = await post("login", { password })
  const setCookie = login.headers.get("set-cookie")
  assert.ok(setCookie)
  const cookie = setCookie.split(";")[0]
  const csrf = ((await login.json()) as { csrf: string }).csrf
  const auth = { cookie, csrf }
  const getState = () =>
    fetch(origin + "/api/state", { headers: { Cookie: cookie ?? "" } }).then(
      async (r) => (await r.json()) as Snapshot,
    )
  const initial = await getState()
  const events = await fetch(origin + "/api/events", {
    headers: { Cookie: cookie ?? "" },
    signal: abort.signal,
  })
  assert.equal(events.status, 200)
  assert.ok(events.body)
  assert.match(
    new TextDecoder().decode((await events.body.getReader().read()).value),
    /event: state/,
  )
  await post("threads", { projectId: initial.projects[0].id }, auth)
  await post(
    "messages",
    {
      threadId: "fixture-thread",
      text: "hello",
      requestId: "fixture-request",
    },
    auth,
  )
  let snapshot: Snapshot | undefined
  for (let i = 0; i < 50; i++) {
    snapshot = await getState()
    if (
      !snapshot.busy
      && snapshot.messages.some((m) => m.text === "fixture reply")
    )
      break
    await new Promise((done) => setTimeout(done, 50))
  }
  assert.ok(snapshot)
  assert.equal(snapshot.busy, false)
  assert.ok(snapshot.messages.some((m) => m.text === "fixture reply"))
  await post("logout-all", {}, auth)
  assert.equal(
    (await fetch(origin + "/api/state", { headers: { Cookie: cookie ?? "" } }))
      .status,
    401,
  )
  console.log(
    "Installed Remote CLI, HTTP auth, assets, SSE and synthetic Codex turn: OK",
  )
} finally {
  abort.abort()
  if (processHandle && processHandle.exitCode === null) {
    const exit = once(processHandle, "exit")
    processHandle.kill("SIGTERM")
    const timer = setTimeout(() => processHandle?.kill("SIGKILL"), 5000)
    try {
      await exit
    } finally {
      clearTimeout(timer)
    }
  }
  await rm(root, { recursive: true, force: true })
}
