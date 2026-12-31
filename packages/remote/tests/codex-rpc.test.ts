import { tmpdir } from "node:os"
import { expect, spyOn, test } from "bun:test"
import { CodexHistory } from "../src/server/codex-history"
import { CodexRpc } from "../src/server/codex-rpc"

test("lost read replies release both global and per-resource slots without settling a retry", async () => {
  const rpc = new CodexRpc({
    failed: () => {},
    receive: () => {},
    startTimedOut: () => {},
    lateResponse: () => {},
  })
  const ids: number[] = []
  rpc.write = (message) => {
    ids.push(Number(message.id))
  }
  const read = (cwd: string) => rpc.readOnlyCall("thread/list", { cwd })
  const original = globalThis.setTimeout
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((
    ...args: Parameters<typeof setTimeout>
  ) => {
    if (args[1] === 6000) args[1] = 10
    return original(...args)
  }) as typeof setTimeout)
  try {
    const lost = Array.from({ length: 8 }, (_, i) =>
      expect(read(String(i))).rejects.toMatchObject({ reason: "read_timeout" }),
    )
    await expect(read("extra")).rejects.toMatchObject({
      reason: "read_timeout",
    })
    expect(ids).toHaveLength(8)
    await Promise.all(lost)
  } finally {
    clock.mockRestore()
  }
  const retry = read("0")
  rpc.respond({ id: ids[0], result: "stale" })
  await expect(read("0")).rejects.toMatchObject({ reason: "read_timeout" })
  expect(ids).toHaveLength(9)
  rpc.respond({ id: ids[8], result: "fresh" })
  expect(await retry).toBe("fresh")
})

// This fixture stands in for the native raw-byte proxy, not a JSONL server.
// It exits unless Remote uses the explicit, non-lifecycle command.
const proxy = `
const { connect } = require("node:net");
if (process.argv.slice(-2).join(" ") !== "app-server proxy") process.exit(8);
const socket = connect(Number(process.env.MOCK_PORT), "127.0.0.1");
socket.on("error", () => process.exit(9));
process.stdin.pipe(socket).pipe(process.stdout);
`
test("shared daemon uses framed messages, preserves read limits and only closes the client", async () => {
  const limits: number[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      backpressureLimit: 32 * 1024 * 1024,
      message(socket, data) {
        const { id, method, params } = JSON.parse(String(data)) as {
          id: number
          method: string
          params: { limit: number }
        }
        if (method === "thread/turns/list") {
          limits.push(params.limit)
          const turn =
            params.limit === 20 ?
              { items: [{ text: "x".repeat(17 * 1024 * 1024) }] }
            : { id: "latest" }
          return void socket.send(
            JSON.stringify({ id, result: { data: [turn] } }),
          )
        }
        if (method === "oversized-notification")
          return void socket.send(
            JSON.stringify({
              method: "notice",
              params: "x".repeat(17 * 1024 * 1024),
            }),
          )
        if (method === "broken") return void socket.send("not json")
        const result =
          method === "thread/list" ? "x".repeat(2 * 1024 * 1024 + 1) : method
        socket.send(JSON.stringify({ id, result }))
      },
    },
  })
  const rpc: CodexRpc = new CodexRpc({
    receive: (message) => rpc.respond(message),
    failed: (message) => rpc.disconnect(message, () => {}),
    startTimedOut: () => {},
    lateResponse: () => {},
  })
  const options = {
    codexPath: process.execPath,
    codexArgs: ["-e", proxy, "--"],
    sharedDaemon: true,
    projects: [],
    dataDir: tmpdir(),
    onChange: () => {},
    env: { ...process.env, MOCK_PORT: String(server.port) },
  }
  try {
    await rpc.start(options)
    expect(await rpc.call("initialize", {})).toBe("initialize")
    await expect(
      rpc.readOnlyCall("thread/list", { cwd: "/" }),
    ).rejects.toMatchObject({ reason: "history_too_large" })
    const history = new CodexHistory({
      child: () => rpc.process,
      threads: () => [],
      refreshProjects: async () => {},
      readOnlyCall: (method, params, resume) =>
        rpc.readOnlyCall(method, params, resume),
      projects: () => [],
      project: () => {
        throw new Error("Unexpected project lookup")
      },
    })
    expect(await history.readRecentTurns("t")).toEqual([{ id: "latest" }])
    expect(limits).toEqual([20, 10])
    expect(await rpc.call("ready", {})).toBe("ready")
    await expect(rpc.call("oversized-notification", {})).rejects.toMatchObject({
      code: "disconnected",
      message: "Codex protocol response exceeds size limit",
    })
    await rpc.close()
    await rpc.start(options)
    expect(await rpc.call("initialize", {})).toBe("initialize")
    await expect(rpc.call("broken", {})).rejects.toMatchObject({
      code: "disconnected",
    })
  } finally {
    await rpc.close()
    await server.stop(true)
  }
}, 15000)
