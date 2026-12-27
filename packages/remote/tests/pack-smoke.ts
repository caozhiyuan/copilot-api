import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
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
const threads = new Map()
let sequence = 0
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line)
  const respond = (result) => out({ id, result })
  const reject = (message) => out({ id, error: { code: -32602, message } })
  const event = (method, threadId, values) => out({ method, params: { threadId, ...values } })
  const thread = threads.get(params?.threadId)
  if (method === "initialize") respond({})
  if (method === "model/list") respond({ data: [{ id: "fixture-model", model: "fixture-model" }] })
  if (method === "thread/start") {
    const fresh = { id: "fixture-thread-" + (++sequence), cwd: params.cwd, status: { type: "idle" }, turns: [] }
    threads.set(fresh.id, fresh)
    respond({ thread: fresh })
  }
  if (method === "thread/read") {
    if (!thread || thread.archived) return reject("Unknown thread")
    if (params.includeTurns && !thread.turns.length) return reject("Empty thread history is not materialized")
    respond({ thread: { ...thread, turns: params.includeTurns ? thread.turns : [] } })
  }
  if (method === "thread/resume") {
    if (!thread || thread.archived || !thread.turns.length) return reject("Cannot resume an empty, unknown, or archived thread")
    respond({ thread })
  }
  if (method === "thread/archive") {
    if (!thread || thread.archived) return reject("Unknown thread")
    thread.archived = true
    respond({})
  }
  if (method === "thread/unsubscribe") respond({})
  if (method === "turn/start") {
    if (!thread || thread.archived) return reject("Unknown thread")
    const turnId = thread.id + "-turn-" + (thread.turns.length + 1)
    const message = { type: "agentMessage", id: turnId + "-message", text: "fixture reply: " + params.input[0].text }
    const turn = {
      id: turnId, status: "completed",
      items: [{ type: "userMessage", id: turnId + "-user", content: params.input }, message],
    }
    event("turn/started", thread.id, { turn: { id: turnId } })
    respond({ turn: { id: turnId } })
    event("item/agentMessage/delta", thread.id, { itemId: message.id, delta: message.text })
    event("item/completed", thread.id, { item: message })
    thread.turns.push(turn)
    event("turn/completed", thread.id, { turn: { id: turnId, status: "completed" } })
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
  const importProjects = process.argv.includes("--import-codex-projects")
  const otherProject = join(root, "not-explicitly-registered")
  await mkdir(otherProject)
  await mkdir(env.CODEX_HOME)
  const codexConfig = join(env.CODEX_HOME, "config.toml")
  const trustedPath = importProjects ? project : otherProject
  const trustedConfig = `model = "fixture-model"\nsecret_fixture = "never-expose-test"\n[projects.${JSON.stringify(trustedPath)}]\ntrust_level = "trusted"\n`
  await writeFile(codexConfig, trustedConfig)
  const projectArgs =
    importProjects ? ["--import-codex-projects"] : ["--project", project]
  const portProbe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  })
  const port = portProbe.port!
  await portProbe.stop(true)
  const origin = `https://127.0.0.1:${port}`
  const cli = resolve(process.argv[2] || "./dist/cli.js")
  const missingHost = spawnSync(
    process.execPath,
    [
      cli,
      "init",
      "--project",
      project,
      "--port",
      String(port),
      "--password-stdin",
    ],
    { env, input: password + "\n", encoding: "utf8", timeout: 15_000 },
  )
  assert.notEqual(missingHost.status, 0)
  assert.match(missingHost.stderr, /host/i)
  const init = spawnSync(
    process.execPath,
    [
      cli,
      "init",
      ...projectArgs,
      "--codex",
      mock,
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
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
  const config = JSON.parse(
    await readFile(join(data, "config.json"), "utf8"),
  ) as {
    host: string
    port: number
    origin: string
    tls: { cert: string; key: string }
    importCodexProjects: boolean
  }
  assert.equal(config.host, "127.0.0.1")
  assert.equal(config.port, port)
  assert.equal(config.origin, origin)
  assert.equal(config.importCodexProjects, importProjects)
  assert.ok(config.tls.cert)
  assert.ok(config.tls.key)
  const ca = await readFile(join(dirname(config.tls.cert), "ca.pem"), "utf8")
  const request = (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (!headers.has("Host")) headers.set("Host", new URL(origin).host)
    return fetch(origin + path, { ...init, headers, tls: { ca } })
  }
  // The second mode imports an explicit certificate and its key. The first
  // initialization above provisions temporary test fixtures; no system trust
  // store is read or modified.
  const provided = process.argv.includes("--provided-cert")
  if (provided) {
    const imported = join(root, "imported")
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "init",
        ...projectArgs,
        "--codex",
        mock,
        "--port",
        String(port),
        "--host",
        "127.0.0.1",
        "--origin",
        origin,
        "--cert",
        config.tls.cert,
        "--key",
        config.tls.key,
        "--password-stdin",
      ],
      {
        env: { ...env, COPILOT_REMOTE_HOME: imported },
        input: password + "\n",
        encoding: "utf8",
        timeout: 15_000,
      },
    )
    assert.equal(result.status, 0, result.stderr)
    env.COPILOT_REMOTE_HOME = imported
  }
  const configFile = join(env.COPILOT_REMOTE_HOME, "config.json")
  const configText = await readFile(configFile, "utf8")
  const validConfig = JSON.parse(configText) as Record<string, unknown>
  // A startup with missing TLS files, or a mismatched SAN, must fail closed
  // before spawning a Codex session or creating any listener.
  try {
    for (const invalidConfig of [
      { ...validConfig, tls: undefined },
      { ...validConfig, origin: `https://localhost:${port}` },
    ]) {
      await writeFile(configFile, JSON.stringify(invalidConfig))
      const failed = spawnSync(process.execPath, [cli, "start"], {
        env,
        encoding: "utf8",
        timeout: 10_000,
      })
      assert.notEqual(failed.status, 0)
      assert.match(failed.stderr, /TLS|Subject Alternative Name/i)
    }
  } finally {
    await writeFile(configFile, configText)
  }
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
  // A client without the locally generated CA must not trust the server.
  await assert.rejects(
    fetch(origin + "/", {
      keepalive: false,
      signal: AbortSignal.timeout(3000),
    }),
    /certificate|issuer|self.signed|TLS/i,
  )
  // There is no plaintext listener or HTTP login pathway, even on loopback.
  const plaintext = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: "POST",
    headers: {
      Origin: `http://127.0.0.1:${port}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ password }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => undefined)
  if (plaintext) {
    assert.ok(plaintext.status >= 400)
    assert.equal(plaintext.headers.get("set-cookie"), null)
  }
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
  assert.equal(/(?:^|; )Secure(?:;|$)/i.test(setCookie), true)
  const cookie = setCookie.split(";")[0]
  const csrf = ((await login.json()) as { csrf: string }).csrf
  const auth = { cookie, csrf }
  const getState = () =>
    request("/api/state", { headers: { Cookie: cookie ?? "" } }).then(
      async (r) => (await r.json()) as Snapshot,
    )
  const initial = await getState()
  // A trusted Codex project is not implicitly Remote-authorized without the flag.
  assert.equal(initial.projects.length, 1)
  assert.equal(initial.projects[0].name, "project")
  assert.ok(!JSON.stringify(initial).includes("never-expose-test"))
  assert.ok(!JSON.stringify(initial).includes(project))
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
  const projectId = initial.projects[0].id
  const createThread = async () => {
    const response = await post("threads", { projectId }, auth)
    const created = (await response.json()) as Snapshot
    assert.ok(created.activeThreadId)
    assert.equal(created.messages.length, 0)
    return created.activeThreadId
  }
  const send = async (threadId: string, text: string, requestId: string) => {
    await post("messages", { threadId, text, requestId }, auth)
    let snapshot: Snapshot | undefined
    const reply = "fixture reply: " + text
    for (let i = 0; i < 50; i++) {
      snapshot = await getState()
      if (!snapshot.busy && snapshot.messages.some((m) => m.text === reply))
        break
      await new Promise((done) => setTimeout(done, 50))
    }
    assert.ok(snapshot)
    assert.equal(snapshot.activeThreadId, threadId)
    assert.equal(snapshot.busy, false)
    assert.ok(snapshot.messages.some((m) => m.text === reply))
  }
  const firstThread = await createThread()
  await send(firstThread, "hello", "fixture-request-1")
  const secondThread = await createThread()
  assert.notEqual(firstThread, secondThread)
  assert.equal((await getState()).threads.length, 2)

  // A materialized conversation can restore its history. Returning to the
  // new empty conversation must use the supported lightweight thread/read
  // path, not thread/resume (the fixture rejects empty resume).
  const selectedFirst = await post(
    "threads/select",
    { threadId: firstThread },
    auth,
  )
  const firstSnapshot = (await selectedFirst.json()) as Snapshot
  assert.equal(firstSnapshot.activeThreadId, firstThread)
  assert.ok(
    firstSnapshot.messages.some((m) => m.text === "fixture reply: hello"),
  )
  const selectedSecond = await post(
    "threads/select",
    { threadId: secondThread },
    auth,
  )
  const secondSnapshot = (await selectedSecond.json()) as Snapshot
  assert.equal(secondSnapshot.activeThreadId, secondThread)
  assert.equal(secondSnapshot.messages.length, 0)
  await send(secondThread, "second", "fixture-request-2")

  const archived = await post(
    "threads/archive",
    { threadId: firstThread },
    auth,
  )
  const archivedSnapshot = (await archived.json()) as Snapshot
  assert.equal(archivedSnapshot.activeThreadId, secondThread)
  assert.deepEqual(
    archivedSnapshot.threads.map((thread) => thread.id),
    [secondThread],
  )
  const rejectedSelect = await request("/api/threads/select", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify({ threadId: firstThread }),
  })
  assert.equal(rejectedSelect.status, 409)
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
  assert.match(replay, /fixture reply: second/)
  if (importProjects) {
    await writeFile(
      codexConfig,
      trustedConfig.replace(
        'trust_level = "trusted"',
        'trust_level = "untrusted"',
      ),
    )
    const headers = {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    }
    for (const [path, body] of [
      ["/api/threads", { projectId: initial.projects[0].id }],
      ["/api/threads/select", { threadId: secondThread }],
      [
        "/api/messages",
        {
          threadId: secondThread,
          text: "revoked",
          requestId: "revoked-request",
        },
      ],
    ] as const) {
      const revoked = await request(path, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      })
      assert.equal(revoked.status, 409, path)
    }
    assert.equal((await getState()).projects.length, 0)
  }
  await post("logout-all", {}, auth)
  assert.equal(
    (await request("/api/state", { headers: { Cookie: cookie ?? "" } })).status,
    401,
  )
  console.log(
    `Installed Bun Remote CLI (${
      importProjects ? "imported Codex projects"
      : provided ? "provided certificate"
      : "generated certificate"
    }), auth, assets, SSE, conversation switching and archive: OK`,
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
