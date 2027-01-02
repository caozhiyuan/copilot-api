import { expect, spyOn, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { setupCodex, until } from "./fixtures/codex"
import { createApp, hashPassword } from "../src/server/http"
import { SubagentReadError } from "../src/server/codex/errors"
import type { CodexRpc } from "../src/server/codex/rpc"
import type { Options, RecordValue, Snapshot } from "../src/server/codex/types"
import { maxGoalChars } from "../src/composer"

const remote = setupCodex()
const origin = "https://remote.test"
const password = "fixture-passphrase-only"
const passwordHash = await hashPassword(password)

async function app(sharedDaemon = false) {
  const client = remote.controller as unknown as {
    options: Options
    rpc: CodexRpc
    receive: (message: RecordValue) => void
  }
  client.options.sharedDaemon = sharedDaemon
  const server = createApp({
    controller: remote.controller,
    origin,
    passwordHash,
    webDir: "/nonexistent",
  })
  let auth: Record<string, string> = {}
  function request(path: string, body?: object) {
    return server.app.request(origin + "/api/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        host: "remote.test",
        origin,
        "content-type": "application/json",
        ...auth,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  const login = await request("login", { password })
  expect(login.status).toBe(200)
  auth = {
    cookie: login.headers.get("set-cookie")!.split(";")[0],
    "x-csrf-token": ((await login.json()) as { csrf: string }).csrf,
  }
  async function snapshot(path: string, body?: object) {
    const response = await request(path, body)
    expect(response.status).toBe(200)
    return (await response.json()) as Snapshot
  }
  async function draft() {
    return (await snapshot("threads", { projectId: "p" })).draft!.id
  }
  return { client, request, snapshot, draft, close: () => server.close() }
}

test("stopping four standalone phone goals releases all slots and retains standalone approval policy", async () => {
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_AUTOMATIC_GOAL_TURNS: "1" } })
  const f = await app()
  const write = spyOn(f.client.rpc, "write")
  try {
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      const started = await f.snapshot("goal", {
        threadId: await f.draft(),
        change: "create",
        requestId: "start-" + i,
        objective: "Finish fixture " + i,
      })
      const id = started.activeThreadId!
      expect(started.activeTurnId).not.toBeNull()
      ids.push(id)
      if (!i) {
        f.client.receive({
          id: "unsupported",
          method: "item/permissions/requestApproval",
          params: { threadId: id, turnId: started.activeTurnId },
        })
        expect(write).toHaveBeenCalledWith({
          id: "unsupported",
          error: {
            code: -32601,
            message: "Remote does not support this request",
          },
        })
      }
    }
    expect((await f.snapshot("state")).runningCount).toBe(4)
    const fifth = await f.draft()
    const blocked = await f.request("messages", {
      threadId: fifth,
      requestId: "blocked",
      text: "Hello",
    })
    expect(blocked.status).toBe(409)
    for (const id of ids) {
      const active = remote.controller.snapshot(id)
      const before = write.mock.calls.length
      await f.snapshot("interrupt", {
        threadId: id,
        expectedTurnId: active.activeTurnId!,
      })
      await until(() => !remote.controller.snapshot(id).busy)
      expect(remote.controller.snapshot(id).goal?.status).toBe("paused")
      const methods = write.mock.calls.slice(before).map(([m]) => m.method)
      expect(methods.indexOf("thread/goal/set")).toBeLessThan(
        methods.indexOf("turn/interrupt"),
      )
      expect(methods).toContain("thread/goal/set")
      expect(methods).toContain("turn/interrupt")
    }
    expect((await f.snapshot("state")).runningCount).toBe(0)
    await f.snapshot("messages", {
      threadId: fifth,
      requestId: "now-allowed",
      text: "Hello",
    })
    await until(() => !remote.controller.snapshot(fifth).busy)
    // Resuming a paused goal must register ownership too.
    const id = ids[0]
    const resumed = await f.snapshot("goal", {
      threadId: id,
      change: "resume",
      requestId: "resume",
      expectedGoalId: remote.controller.snapshot(id).goal!.identity,
    })
    expect(resumed.activeTurnId).not.toBeNull()
    await f.snapshot("interrupt", {
      threadId: id,
      expectedTurnId: resumed.activeTurnId!,
    })
    await until(() => !remote.controller.snapshot(id).busy)
    expect(remote.controller.snapshot(id).goal?.status).toBe("paused")
    expect((await f.snapshot("state")).runningCount).toBe(0)
  } finally {
    write.mockRestore()
    f.close()
  }
})

test("standalone Stop does not pause a goal created by another native client", async () => {
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_AUTOMATIC_GOAL_TURNS: "1" } })
  const f = await app()
  try {
    const started = await f.snapshot("messages", {
      threadId: await f.draft(),
      requestId: "first",
      text: "Hello",
    })
    const id = started.activeThreadId!
    await until(() => !remote.controller.snapshot(id).busy)
    await f.client.rpc.call("thread/goal/set", {
      threadId: id,
      origin: "user",
      status: "active",
      objective: "External objective",
    })
    await until(() => !!remote.controller.snapshot(id).activeTurnId)
    const active = remote.controller.snapshot(id)
    await f.snapshot("interrupt", {
      threadId: id,
      expectedTurnId: active.activeTurnId!,
    })
    await until(() => !remote.controller.snapshot(id).busy)
    expect(remote.controller.snapshot(id).goal?.status).toBe("active")
  } finally {
    f.close()
  }
})

for (const sharedDaemon of [false, true]) {
  test(`an externally archived conversation is removed only from Recents (shared=${sharedDaemon})`, async () => {
    const f = await app(sharedDaemon)
    const trace = join(remote.project, "fixture-rpc.log")
    const history = join(remote.project, "fixture-history.json")
    try {
      const started = await f.snapshot("messages", {
        threadId: await f.draft(),
        requestId: "first",
        text: "Hello",
      })
      const id = started.activeThreadId!
      await until(() => !remote.controller.snapshot(id).busy)
      // A separate native client archives this thread without changing Remote's index.
      await f.client.rpc.call("thread/archive", { threadId: id })
      const nativeHistory = await readFile(history, "utf8")
      expect((await f.snapshot("state")).threads.some((t) => t.id === id)).toBe(
        true,
      )
      const after = await f.snapshot("threads/archive", { threadId: id })
      expect(after.threads.some((t) => t.id === id)).toBe(false)
      expect(await readFile(history, "utf8")).toBe(nativeHistory)
      expect(
        (await readFile(trace, "utf8")).match(/thread\/archive/g),
      ).toHaveLength(1)
      expect(
        JSON.parse(await readFile(join(remote.data, "threads.json"), "utf8")),
      ).toEqual([])
    } finally {
      f.close()
    }
  })
}

test("archive retains the index on failed or mismatched archived metadata and still archives a valid thread normally", async () => {
  const f = await app(true)
  try {
    const started = await f.snapshot("messages", {
      threadId: await f.draft(),
      requestId: "first",
      text: "Hello",
    })
    const id = started.activeThreadId!
    await until(() => !remote.controller.snapshot(id).busy)
    const originalRead = f.client.rpc.readOnlyCall.bind(f.client.rpc)
    for (const failure of [
      "timeout",
      "malformed",
      "wrong-id",
      "wrong-project",
      "unarchived",
      "cursor",
    ]) {
      const read = spyOn(f.client.rpc, "readOnlyCall").mockImplementation(
        async (method, params, resume) => {
          if (method !== "thread/list" || params.archived !== true)
            return originalRead(method, params, resume)
          if (failure === "timeout") throw new SubagentReadError("read_timeout")
          if (failure === "malformed") return {}
          if (failure === "cursor")
            return { data: [], nextCursor: "unexpected" }
          const metadata = {
            id: failure === "wrong-id" ? "foreign" : id,
            cwd: failure === "wrong-project" ? remote.root : remote.project,
            source: "cli",
            parentThreadId: null,
            ephemeral: false,
            status: { type: "idle" },
            updatedAt: 1,
            archived: failure !== "unarchived",
          }
          return { data: [metadata], nextCursor: null }
        },
      )
      try {
        expect(
          (await f.request("threads/archive", { threadId: id })).status,
        ).toBe(409)
        expect(
          (await f.snapshot("state")).threads.some((t) => t.id === id),
        ).toBe(true)
      } finally {
        read.mockRestore()
      }
    }
    const trace = join(remote.project, "fixture-rpc.log")
    expect(await readFile(trace, "utf8")).not.toContain("thread/archive")
    expect(
      (await f.snapshot("threads/archive", { threadId: id })).threads,
    ).toEqual([])
    expect(
      (await readFile(trace, "utf8")).match(/thread\/archive/g),
    ).toHaveLength(1)
  } finally {
    f.close()
  }
})

test("goal endpoint respects the UI UTF-16 limit without relaxing other field limits", async () => {
  const f = await app()
  try {
    for (const objective of [
      "字".repeat(1334),
      "字".repeat(maxGoalChars),
      "😀".repeat(maxGoalChars / 2),
      "x".repeat(maxGoalChars),
    ]) {
      const started = await f.snapshot("goal", {
        threadId: await f.draft(),
        change: "create",
        requestId: "goal",
        objective,
      })
      expect(started.goal?.objective).toBe(objective)
      const id = started.activeThreadId!
      await f.snapshot("goal", {
        threadId: id,
        change: "clear",
        requestId: "clear",
        expectedGoalId: started.goal!.identity,
      })
    }
    const threadId = await f.draft()
    for (const objective of [
      "字".repeat(maxGoalChars + 1),
      "😀".repeat(maxGoalChars / 2 + 1),
      " ",
    ]) {
      expect(
        (
          await f.request("goal", {
            threadId,
            change: "create",
            requestId: "invalid",
            objective,
          })
        ).status,
      ).toBe(400)
    }
    expect(
      (
        await f.request("goal", {
          threadId,
          change: "create",
          requestId: "字".repeat(43),
          objective: "ok",
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await f.request("goal", {
          threadId,
          change: "create",
          requestId: "large-body",
          objective: "字".repeat(128 * 1024),
        })
      ).status,
    ).toBe(400)
  } finally {
    f.close()
  }
})
