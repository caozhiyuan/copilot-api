import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { publicSubagentDetail } from "../src/server/http/subagent-view"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("only verified current child turns update their own Context before opening history", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "subagents",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !remote.controller.snapshot().busy)
  const parent = "remote-thread"
  const id = "child-running"
  const agent = () =>
    remote.controller.snapshot(parent).subagents.find((a) => a.id === id)!
  const usage = (
    turnId: string,
    usedTokens: unknown,
    modelContextWindow: unknown,
    childId = id,
  ) =>
    remote.injectNative(childId, "thread/tokenUsage/updated", {
      turnId,
      tokenUsage: {
        total: { totalTokens: 9999999 },
        last: { totalTokens: usedTokens },
        modelContextWindow,
      },
    })
  const start = (turnId: string) =>
    remote.injectNative(id, "turn/started", {
      turn: { id: turnId, status: "inProgress" },
    })

  usage("unverified", 35000, 400000)
  expect(agent().contextUsage).toBeUndefined()
  remote.injectNative(id, "thread/started", {
    thread: {
      id,
      parentThreadId: parent,
      cwd: remote.project,
      ephemeral: false,
    },
  })
  start("current")
  usage("other-turn", 35000, 400000)
  usage("current", 35000, 400000, "foreign-child")
  usage("current", 35000, -1)
  usage("current", -1, 400000)
  expect(agent().contextUsage).toBeUndefined()

  usage("current", 35000, 400000)
  expect(agent().contextUsage).toEqual({
    usedTokens: 35000,
    windowTokens: 400000,
  })
  const after = remote.changes.length
  usage("current", 35000, 400000)
  expect(remote.changes).toHaveLength(after)
  expect(remote.controller.snapshot(parent).contextUsage).toBeNull()
  expect(
    remote.controller.snapshot(parent).subagents.filter((a) => a.contextUsage),
  ).toHaveLength(1)

  usage("current", 0, null)
  expect(agent().contextUsage).toEqual({ usedTokens: 0, windowTokens: null })
  remote.injectNative(id, "turn/completed", {
    turn: { id: "current", status: "completed" },
  })
  usage("current", 999, 400000)
  expect(agent().contextUsage).toEqual({ usedTokens: 0, windowTokens: null })
  start("next")
  usage("current", 999, 400000)
  expect(agent().contextUsage).toBeUndefined()
  usage("next", 2000, undefined)
  expect(agent().contextUsage).toEqual({ usedTokens: 2000, windowTokens: null })

  // A changed native cwd revokes the child binding and its last report.
  remote.injectNative(id, "thread/settings/updated", {
    threadSettings: { cwd: join(remote.project, "foreign") },
  })
  usage("next", 3000, 400000)
  expect(agent().contextUsage).toBeUndefined()

  // A different conversation cannot see any of this child's metadata and
  // live observation never needs a history query or native resume.
  await remote.controller.createThread("p")
  expect(remote.controller.snapshot().subagents).toEqual([])
  const calls = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(calls).not.toContain("thread/read")
  expect(calls).not.toContain("thread/resume")
})

test("verified active history seed clears prior-turn context until fresh native usage", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details-late",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !remote.controller.snapshot().busy)
  const id = "detail-late-paginated"
  const context = () =>
    remote.controller.snapshot().subagents.find((a) => a.id === id)
      ?.contextUsage
  remote.injectNative(id, "thread/started", {
    thread: {
      id,
      parentThreadId: "remote-thread",
      cwd: remote.project,
      ephemeral: false,
    },
  })
  remote.injectNative(id, "turn/started", { turn: { id: "previous" } })
  remote.injectNative(id, "thread/tokenUsage/updated", {
    turnId: "previous",
    tokenUsage: { last: { totalTokens: 1234 }, modelContextWindow: 10000 },
  })
  remote.injectNative(id, "turn/completed", {
    turn: { id: "previous", status: "completed" },
  })
  expect(context()?.usedTokens).toBe(1234)
  const feed = await remote.controller.watchSubagent(
    "remote-thread",
    id,
    () => {},
  )
  try {
    expect(feed.detail.available).toBe(true)
    expect(context()).toBeUndefined()
    remote.injectNative(id, "thread/tokenUsage/updated", {
      turnId: "existing-turn",
      tokenUsage: { last: { totalTokens: 2345 }, modelContextWindow: 10000 },
    })
    expect(context()?.usedTokens).toBe(2345)
  } finally {
    feed.close()
  }
})

test("read-only public child details include only reported context usage", () => {
  const detail = {
    parentThreadId: "parent",
    available: true,
    messages: [],
    agent: {
      id: "child",
      name: "Child",
      status: "running" as const,
      model: null,
      effort: null,
      prompt: null,
      contextUsage: { usedTokens: 2000, windowTokens: null },
    },
  }
  expect(publicSubagentDetail(detail).agent.contextUsage).toEqual(
    detail.agent.contextUsage,
  )
  const { contextUsage: _usage, ...agent } = detail.agent
  expect(publicSubagentDetail({ ...detail, agent }).agent).not.toHaveProperty(
    "contextUsage",
  )
})
