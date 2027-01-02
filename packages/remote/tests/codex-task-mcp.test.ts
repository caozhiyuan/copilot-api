import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CodexTaskMcp } from "../src/server/codex/task-mcp"
import { CodexController } from "../src/server/codex"
import { taskToolFailure } from "../src/server/codex/task-tools"
import type { CodexRpc } from "../src/server/codex/rpc"
import type { Options, RecordValue } from "../src/server/codex/types"
import { object } from "../src/server/codex/values"
import { setupCodex } from "./fixtures/codex"

type Endpoint = { url: string; http_headers: Record<string, string> }

function endpoint(config: RecordValue): Endpoint {
  return config["mcp_servers.codex_tui"] as Endpoint
}

function rpcBody(method: string, params: unknown = {}, id: unknown = 1) {
  return { jsonrpc: "2.0", id, method, params }
}

function http(
  ep: Endpoint,
  body: unknown,
  options: {
    headers?: Record<string, string>
    method?: string
    suffix?: string
  } = {},
) {
  return fetch(ep.url + (options.suffix ?? ""), {
    method: options.method ?? "POST",
    headers: {
      ...ep.http_headers,
      "Content-Type": "application/json",
      ...options.headers,
    },
    ...(options.method === "GET" ? {} : { body: JSON.stringify(body) }),
  })
}

async function rpc(
  ep: Endpoint,
  method: string,
  params: unknown = {},
  id: unknown = 1,
) {
  const response = await http(ep, rpcBody(method, params, id))
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  return object(await response.json())
}

function callParams(
  threadId = "thread",
  turnId = "turn",
  name = "list_threads",
  args: unknown = {},
) {
  return { name, arguments: args, _meta: { threadId, turnId, callId: "call" } }
}

let home: string
let mcp: CodexTaskMcp
let tokens: Set<string>
let calls: [string, string, string, unknown, unknown][]
let held: (() => void) | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "remote-task-mcp-"))
  tokens = new Set()
  calls = []
  held = undefined
  mcp = new CodexTaskMcp({
    authorizedToken: (hash) => tokens.has(hash),
    async call(...args) {
      calls.push(args)
      if (args[3] === "hold")
        await new Promise<void>((resolve) => {
          held = resolve
        })
      if (args[3] === "error") throw new Error("PRIVATE_NATIVE_ERROR")
      if (!["list_threads", "read_thread", "hold"].includes(String(args[3])))
        return taskToolFailure("Unknown tool.")
      return {
        success: true,
        contentItems: [{ type: "inputText", text: "result" }],
      }
    },
  })
  await mcp.start(home)
})

afterEach(async () => {
  held?.()
  await mcp.close()
  await rm(home, { recursive: true, force: true })
})

test("MCP authenticates native clients and exposes only the two read-only task tools", async () => {
  const registration = mcp.registration({})
  expect(registration).toBeDefined()
  if (!registration) throw new Error("Expected registration")
  const ep = endpoint(registration.config)
  const port = (await readFile(join(home, "task-tools-port"), "utf8")).trim()
  expect(ep.url).toBe("http://127.0.0.1:" + port + "/mcp")
  const token = ep.http_headers.Authorization.slice(7)
  expect(registration.hash).toBe(
    createHash("sha256").update(token).digest("hex"),
  )
  expect(port).not.toContain(token)
  expect(
    (await http(ep, rpcBody("tools/list"), { headers: { Authorization: "" } }))
      .status,
  ).toBe(401)
  expect(
    (
      await http(ep, rpcBody("tools/list"), {
        headers: { Authorization: "Bearer " + "a".repeat(64) },
      })
    ).status,
  ).toBe(401)
  const invalidOrigins: NonNullable<Parameters<typeof http>[2]>[] = [
    { headers: { Origin: "http://localhost" } },
    { suffix: "?x=1" },
    { suffix: "/x" },
    { headers: { Host: "example.invalid" } },
  ]
  for (const options of invalidOrigins) {
    expect((await http(ep, rpcBody("tools/list"), options)).status).toBe(403)
  }
  expect((await http(ep, {}, { method: "GET" })).status).toBe(405)
  expect(
    (await rpc(ep, "initialize", { protocolVersion: "2025-11-25" })).result,
  ).toMatchObject({
    protocolVersion: "2025-11-25",
    capabilities: { tools: {} },
    serverInfo: { name: "codex_tui" },
  })
  expect(
    (await rpc(ep, "initialize", { protocolVersion: "unknown" })).result,
  ).toMatchObject({ protocolVersion: "2025-03-26" })
  expect(
    (await http(ep, { jsonrpc: "2.0", method: "notifications/initialized" }))
      .status,
  ).toBe(202)
  expect((await rpc(ep, "ping")).result).toEqual({})
  const listed = await rpc(ep, "tools/list")
  const tools = object(listed.result).tools as RecordValue[]
  expect(tools.map((tool) => tool.name)).toEqual([
    "list_threads",
    "read_thread",
  ])
  for (const tool of tools)
    expect(tool.annotations).toEqual({ readOnlyHint: true })
  expect(object(tools[0].inputSchema).additionalProperties).toBe(false)
  expect(object(tools[1].inputSchema).required).toEqual(["threadId"])
  expect(JSON.stringify(listed)).not.toContain(token)
  expect((await rpc(ep, "unknown")).error).toMatchObject({ code: -32601 })
  expect((await rpc(ep, "ping", {}, null)).error).toMatchObject({
    code: -32600,
  })
  expect(
    object(await (await http(ep, { invalid: true })).json()).error,
  ).toMatchObject({ code: -32600 })
  const malformed = await fetch(ep.url, {
    method: "POST",
    headers: ep.http_headers,
    body: "{",
  })
  expect(object(await malformed.json()).error).toMatchObject({ code: -32600 })
  expect((await http(ep, { oversized: "x".repeat(20 * 1024) })).status).toBe(
    413,
  )
  registration.release()
  expect((await http(ep, rpcBody("tools/list"))).status).toBe(401)
  tokens.add(registration.hash)
  expect((await rpc(ep, "tools/list")).result).toEqual(listed.result)
  await mcp.close()
  await mcp.start(home)
  expect((await rpc(ep, "tools/list")).result).toEqual(listed.result)
  expect(
    mcp.registration({ mcp_servers: { codex_tui: { enabled: false } } }),
  ).toBeUndefined()
  expect(mcp.registration(null)).toBeUndefined()
  expect(mcp.registration([])).toBeUndefined()
  await mcp.close()
  expect(mcp.registration({})).toBeUndefined()
  await writeFile(join(home, "task-tools-port"), "garbage")
  await expect(mcp.start(home)).rejects.toThrow(
    "Task tool endpoint unavailable",
  )
  await rm(join(home, "task-tools-port"))
  await expect(mcp.start(home, true)).rejects.toThrow(
    "Task tool endpoint unavailable",
  )
  await mcp.start(home)
  const fixedPort = (
    await readFile(join(home, "task-tools-port"), "utf8")
  ).trim()
  const collision = new CodexTaskMcp({
    authorizedToken: () => false,
    call: async () => taskToolFailure("Unavailable."),
  })
  try {
    await expect(collision.start(home, true)).rejects.toThrow()
    expect((await readFile(join(home, "task-tools-port"), "utf8")).trim()).toBe(
      fixedPort,
    )
    expect(collision.registration({})).toBeUndefined()
  } finally {
    await collision.close()
  }
})

test("MCP validates native turn metadata and does not double-dispatch an in-flight call", async () => {
  const registration = mcp.registration({})
  if (!registration) throw new Error("Expected registration")
  const ep = endpoint(registration.config)
  const native = { thread_id: "thread", turn_id: "turn" }
  for (const metadata of [native, JSON.stringify(native)]) {
    const result = await rpc(ep, "tools/call", {
      name: "read_thread",
      arguments: { threadId: "target" },
      _meta: { "x-codex-turn-metadata": metadata },
    })
    expect(result.result).toEqual({
      content: [{ type: "text", text: "result" }],
      isError: false,
    })
  }
  expect(calls).toEqual([
    [
      registration.hash,
      "thread",
      "turn",
      "read_thread",
      { threadId: "target" },
    ],
    [
      registration.hash,
      "thread",
      "turn",
      "read_thread",
      { threadId: "target" },
    ],
  ])
  for (const meta of [
    {},
    { "x-codex-turn-metadata": "not json" },
    { threadId: "x".repeat(129), turnId: "turn" },
    { threadId: "thread", turnId: "x".repeat(129) },
    { threadId: "thread", turnId: "turn", callId: "x".repeat(129) },
    { threadId: "other", turnId: "turn", "x-codex-turn-metadata": native },
    { threadId: "thread", turnId: "other", "x-codex-turn-metadata": native },
  ]) {
    expect(
      (await rpc(ep, "tools/call", { name: "list_threads", _meta: meta }))
        .result,
    ).toMatchObject({ isError: true })
  }
  expect(calls).toHaveLength(2)
  const first = rpc(ep, "tools/call", callParams("thread", "turn", "hold"))
  for (let i = 0; i < 100 && !held; i++) await Bun.sleep(10)
  expect(held).toBeDefined()
  expect(
    (await rpc(ep, "tools/call", callParams("thread", "turn", "hold"))).result,
  ).toMatchObject({ isError: true })
  expect(calls).toHaveLength(3)
  held?.()
  expect((await first).result).toMatchObject({ isError: false })
  expect(
    (await rpc(ep, "tools/call", callParams("thread", "turn", "unknown")))
      .result,
  ).toMatchObject({ isError: true })
  const error = await rpc(
    ep,
    "tools/call",
    callParams("thread", "turn", "error"),
  )
  expect(error.result).toMatchObject({ isError: true })
  expect(JSON.stringify(error)).not.toContain("PRIVATE_NATIVE_ERROR")
})

const remote = setupCodex()

test("controller binds task token to its actual owned turn and never exposes it in snapshots or plain index", async () => {
  await remote.controller.close()
  await remote.startController({ taskTools: true })
  const client = remote.controller as unknown as {
    options: Options
    rpc: CodexRpc
  }
  client.options.sharedDaemon = true
  const native = spyOn(client.rpc, "write")
  const turn = await remote.parallelTask("parallel-task")
  const command = native.mock.calls
    .map(([message]) => message)
    .find((message) => message.method === "thread/start")
  expect(command).toBeDefined()
  const ep = endpoint(object(object(command?.params).config))
  const token = ep.http_headers.Authorization.slice(7)
  const hash = createHash("sha256").update(token).digest("hex")
  const persisted = await readFile(join(remote.data, "threads.json"), "utf8")
  expect(persisted).toContain(hash)
  expect(persisted).not.toContain(token)
  expect(JSON.stringify(remote.controller.snapshot(turn.id))).not.toContain(
    hash,
  )
  expect(JSON.stringify(remote.controller.snapshot(turn.id))).not.toContain(
    token,
  )
  const caller = {
    id: turn.id,
    cwd: remote.project,
    modelProvider: "current",
    name: "Caller",
    source: "cli",
    status: { type: "active" },
    parentThreadId: null,
    ephemeral: false,
    updatedAt: 1,
  }
  const other = {
    ...caller,
    id: "other",
    name: "Unimported sibling",
    status: { type: "idle" },
  }
  const subagent = {
    ...other,
    id: "child",
    name: "Safe child",
    parentThreadId: other.id,
    source: { subAgent: { thread_spawn: { parent_thread_id: other.id } } },
  }
  const nativeThreads = [caller, other, subagent]
  const archived = new Set<string>()
  const foreignAccounts = new Set<string>()
  const read = client.rpc.readOnlyCall.bind(client.rpc)
  const reads = spyOn(client.rpc, "readOnlyCall").mockImplementation(
    async (method, params, resume) => {
      const selected = nativeThreads.find(
        (thread) => thread.id === params.threadId,
      )
      if (method === "thread/read" && selected) return { thread: selected }
      if (method === "thread/list" && Array.isArray(params.modelProviders))
        return {
          data: nativeThreads
            .filter(
              (thread) =>
                !archived.has(thread.id)
                && !foreignAccounts.has(thread.id)
                && (params.parentThreadId === undefined
                  || thread.parentThreadId === params.parentThreadId)
                && (!Array.isArray(params.includedThreadIds)
                  || params.includedThreadIds.includes(thread.id)),
            )
            .map((thread) =>
              (
                params.parentThreadId === undefined
                && thread.parentThreadId !== null
              ) ?
                { ...thread, parentThreadId: null }
              : thread,
            ),
          nextCursor: null,
        }
      if (
        method === "thread/turns/list"
        && [other.id, subagent.id].includes(String(params.threadId))
      )
        return {
          data: [
            {
              id: "other-turn",
              status: "completed",
              items: [
                {
                  id: "answer",
                  type: "agentMessage",
                  text: "Safe sibling answer",
                },
                {
                  id: "private",
                  type: "commandExecution",
                  aggregatedOutput: "PRIVATE_OUTPUT",
                },
              ],
            },
          ],
          nextCursor: null,
        }
      return read(method, params, resume)
    },
  )
  try {
    const list = await rpc(ep, "tools/call", callParams(turn.id, turn.turn))
    expect(list.result).toMatchObject({ isError: false })
    expect(JSON.stringify(list)).toContain("Unimported sibling")
    const result = await rpc(
      ep,
      "tools/call",
      callParams(turn.id, turn.turn, "read_thread", {
        threadId: other.id,
        includeOutputs: true,
      }),
    )
    expect(result.result).toMatchObject({ isError: false })
    expect(JSON.stringify(result)).toContain("Safe sibling answer")
    expect(JSON.stringify(result)).not.toContain("PRIVATE_OUTPUT")
    expect(JSON.stringify(list)).not.toContain("Safe child")
    const readChild = () =>
      rpc(
        ep,
        "tools/call",
        callParams(turn.id, turn.turn, "read_thread", {
          threadId: subagent.id,
          includeOutputs: true,
        }),
      )
    const childResult = await readChild()
    expect(childResult.result).toMatchObject({ isError: false })
    expect(JSON.stringify(childResult)).toContain("Safe child")
    expect(JSON.stringify(childResult)).toContain("Safe sibling answer")
    expect(JSON.stringify(childResult)).not.toContain("PRIVATE_OUTPUT")
    archived.add(other.id)
    expect((await readChild()).result).toMatchObject({ isError: true })
    archived.clear()
    foreignAccounts.add(subagent.id)
    expect((await readChild()).result).toMatchObject({ isError: true })
    foreignAccounts.clear()
    const original = { ...subagent }
    for (const overrides of [
      {
        source: { subAgent: { thread_spawn: { parent_thread_id: caller.id } } },
      },
      { ephemeral: true },
      { cwd: join(remote.project, "outside") },
      { modelProvider: "other" },
      { updatedAt: -1 },
      { status: { type: "unknown" } },
    ]) {
      Object.assign(subagent, overrides)
      expect((await readChild()).result).toMatchObject({ isError: true })
      Object.assign(subagent, original)
    }

    expect(
      (await rpc(ep, "tools/call", callParams(turn.id, "forged-turn"))).result,
    ).toMatchObject({ isError: true })
    expect(
      (await rpc(ep, "tools/call", callParams(other.id, turn.turn))).result,
    ).toMatchObject({ isError: true })
    expect(
      (await rpc(ep, "tools/call", callParams(turn.id, turn.turn, "unknown")))
        .result,
    ).toMatchObject({ isError: true })
    remote.injectNative(turn.id, "turn/completed", {
      turn: { id: turn.turn, status: "completed" },
    })
    remote.injectNative(turn.id, "turn/started", { turn: { id: "external" } })
    expect(remote.controller.snapshot(turn.id).busy).toBe(true)
    expect(
      (await rpc(ep, "tools/call", callParams(turn.id, "external"))).result,
    ).toMatchObject({ isError: true })
    const historical = native.mock.calls.map(([message]) => message.method)
    expect(
      historical.filter((method) => method === "thread/resume"),
    ).toHaveLength(0)
  } finally {
    reads.mockRestore()
    native.mockRestore()
  }
  await remote.controller.close()
  await remote.startController({ taskTools: true })
  expect(
    Array.isArray(object((await rpc(ep, "tools/list")).result).tools),
  ).toBe(true)
  expect(
    (await rpc(ep, "tools/call", callParams(turn.id, turn.turn))).result,
  ).toMatchObject({ isError: true })
})

test("only cold resume registers a task MCP; existing native transport is left intact", async () => {
  await remote.controller.close()
  await remote.startController({ taskTools: true })
  const client = remote.controller as unknown as { rpc: CodexRpc }
  const oldCall = client.rpc.call.bind(client.rpc)
  const resumes: RecordValue[] = []
  const mocked = spyOn(client.rpc, "call").mockImplementation(
    async (method, params) => {
      if (method === "thread/resume") {
        resumes.push(params)
        // The ordinary fixture predates thread-scoped MCP overrides.
        const { config: _config, ...nativeParams } = params
        return oldCall(method, nativeParams)
      }
      return oldCall(method, params)
    },
  )
  try {
    await remote.controller.listHistory("p")
    await remote.controller.resumeHistory("p", "history-cli")
    expect(resumes).toHaveLength(1)
    const ep = endpoint(object(resumes[0].config))
    expect(ep.url).toMatch(/^http:\/\/127\.0\.0\.1:/)
    const token = ep.http_headers.Authorization.slice(7)
    const hash = createHash("sha256").update(token).digest("hex")
    expect(await readFile(join(remote.data, "threads.json"), "utf8")).toContain(
      hash,
    )
    expect(
      Array.isArray(object((await rpc(ep, "tools/list")).result).tools),
    ).toBe(true)
    await remote.controller.resumeHistory("p", "history-desktop")
    expect(resumes).toHaveLength(2)
    expect(resumes[1].config).toBeUndefined()
    const oldRead = client.rpc.readOnlyCall.bind(client.rpc)
    const configured = spyOn(client.rpc, "readOnlyCall").mockImplementation(
      async (method, params, resume) => {
        if (method === "config/read")
          return {
            config: {
              model: "m",
              mcp_servers: {
                codex_tui: { url: "http://native-tui.invalid/mcp" },
              },
            },
          }
        return oldRead(method, params, resume)
      },
    )
    try {
      const first = await remote.controller.listHistory("p")
      await remote.controller.listHistory("p", first.nextCursor!)
      await remote.controller.resumeHistory("p", "history-exec")
      expect(resumes).toHaveLength(3)
      expect(resumes[2].config).toBeUndefined()
    } finally {
      configured.mockRestore()
    }
  } finally {
    mocked.mockRestore()
  }
})

test("cold resume updates only the local token hash and shared startup refuses a lost endpoint", async () => {
  const localIndex = join(remote.data, "threads.json")
  await remote.controller.close()
  await remote.startController({ taskTools: true })
  const stripOverride = (rpc: CodexRpc) => {
    const original = rpc.call.bind(rpc)
    return spyOn(rpc, "call").mockImplementation((method, params) => {
      if (method !== "thread/resume") return original(method, params)
      const { config: _config, ...rest } = params
      return original(method, rest)
    })
  }
  let client = remote.controller as unknown as {
    rpc: CodexRpc
    options: Options
  }
  let mocked = stripOverride(client.rpc)
  try {
    await remote.controller.listHistory("p")
    await remote.controller.resumeHistory("p", "history-cli")
  } finally {
    mocked.mockRestore()
  }
  const hashes = async () => {
    const entries = JSON.parse(
      await readFile(localIndex, "utf8"),
    ) as RecordValue[]
    return entries.find((entry) => entry.id === "history-cli")
      ?.taskToolTokenHashes as string[]
  }
  const original = await hashes()
  expect(original).toHaveLength(1)
  await remote.controller.close()
  await remote.startController({ taskTools: true })
  client = remote.controller as unknown as { rpc: CodexRpc; options: Options }
  mocked = stripOverride(client.rpc)
  try {
    await remote.controller.selectThread("history-cli")
  } finally {
    mocked.mockRestore()
  }
  const updated = await hashes()
  expect(updated).toHaveLength(2)
  expect(updated[1]).toBe(original[0])
  expect(updated[0]).not.toBe(original[0])
  expect(
    JSON.stringify(remote.controller.snapshot("history-cli")),
  ).not.toContain(updated[0])
  await remote.controller.close()
  await rm(join(remote.data, "task-tools-port"))
  const shared = new CodexController({ ...client.options, sharedDaemon: true })
  try {
    await expect(shared.start()).rejects.toThrow(
      "Cannot restore the private Codex task-tools endpoint",
    )
  } finally {
    await shared.close()
  }
  // Ordinary isolated mode may still run without the optional tools.
  await remote.startController({ taskTools: true })
  expect(remote.controller.snapshot().projects).toHaveLength(1)
})
