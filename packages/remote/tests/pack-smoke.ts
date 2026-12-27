import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { once } from "node:events"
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
    `#!/usr/bin/env bun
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
  const portProbe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  })
  const port = portProbe.port!
  await portProbe.stop(true)
  const proxy = process.argv.includes("--https-proxy")
  const backend = `http://127.0.0.1:${port}`
  // Exercise the exact Host/Origin preserved by a private HTTPS reverse proxy
  // over the loopback HTTP hop, without requiring a real VPN or certificate.
  const origin = proxy ? "https://fixture.example-tailnet.ts.net" : backend
  const request = (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (!headers.has("Host")) headers.set("Host", new URL(origin).host)
    return fetch(backend + path, { ...init, headers })
  }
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
      "--origin",
      origin,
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
  let page: Response | undefined
  for (let i = 0; i < 100; i++) {
    if (processHandle.exitCode !== null)
      throw new Error("Remote exited before listening")
    try {
      page = await request("/")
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
  assert.equal((await request(asset)).status, 200)
  assert.equal((await request("/api/state")).status, 401)
  assert.equal(
    (await request("/", { headers: { Host: "unexpected.example.test" } }))
      .status,
    403,
  )
  assert.equal(
    (
      await request("/api/login", {
        method: "POST",
        headers: {
          Origin: "https://unexpected.example.test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ password }),
      })
    ).status,
    403,
  )
  const post = async (
    endpoint: string,
    body: object,
    auth?: { cookie: string; csrf: string },
  ) => {
    const response = await request("/api/" + endpoint, {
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
  assert.match(setCookie, /HttpOnly/i)
  assert.match(setCookie, /SameSite=Strict/i)
  assert.equal(/(?:^|; )Secure(?:;|$)/i.test(setCookie), proxy)
  const cookie = setCookie.split(";")[0]
  const csrf = ((await login.json()) as { csrf: string }).csrf
  const auth = { cookie, csrf }
  const getState = () =>
    request("/api/state", { headers: { Cookie: cookie ?? "" } }).then(
      async (r) => (await r.json()) as Snapshot,
    )
  const initial = await getState()
  assert.equal(
    (
      await request("/api/threads", {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          Cookie: cookie,
        },
        body: JSON.stringify({ projectId: initial.projects[0].id }),
      })
    ).status,
    403,
  )
  const events = await request("/api/events", {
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
  const reconnected = await request("/api/events", {
    headers: { Cookie: cookie },
    signal: abort.signal,
  })
  assert.equal(reconnected.status, 200)
  assert.ok(reconnected.body)
  const replay = new TextDecoder().decode(
    (await reconnected.body.getReader().read()).value,
  )
  assert.match(replay, /event: state/)
  assert.match(replay, /fixture reply/)
  await post("logout-all", {}, auth)
  assert.equal(
    (await request("/api/state", { headers: { Cookie: cookie ?? "" } })).status,
    401,
  )
  console.log(
    `Installed Bun Remote CLI (${proxy ? "private HTTPS proxy" : "loopback"}), auth, assets, SSE and synthetic Codex turn: OK`,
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
