import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { setupCodex, until } from "./fixtures/codex"
import { nativeGoal } from "../src/server/codex-goal"

const remote = setupCodex()
test("goal-first draft uses native storage, scoped updates, explicit controls and reconnect", async () => {
  const c = remote.controller
  const draft = await c.createThread("p")
  await expect(c.changeGoal("unowned", "create", "bad", "x")).rejects.toThrow()
  await expect(c.changeGoal(draft, "pause", "bad")).rejects.toThrow()
  await c.changeGoal(draft, "create", "one", "Finish docs")
  const id = c.promotedThreadId(draft)!
  expect(c.snapshot(id).goal).toEqual({
    objective: "Finish docs",
    status: "active",
    timeUsedSeconds: 7,
  })
  expect(c.snapshot(null).goal).toBeNull()
  expect(c.snapshot(id).messages).toEqual([])
  await c.changeGoal(draft, "create", "one", "Finish docs")
  await c.changeGoal(id, "create", "one", "Finish docs")
  await expect(
    c.changeGoal(id, "create", "replace", "Different objective"),
  ).rejects.toThrow()
  await c.changeGoal(id, "pause", "two")
  expect(c.snapshot(id).goal?.status).toBe("paused")
  await c.changeGoal(id, "resume", "three")
  const newer = {
    threadId: id,
    objective: "Native tool update",
    status: "complete",
    timeUsedSeconds: 20,
  }
  remote.injectNative(id, "thread/goal/updated", { goal: newer })
  expect(c.snapshot(id).goal).toMatchObject({
    objective: newer.objective,
    status: "complete",
  })
  const other = await c.createThread("p")
  remote.injectNative(other, "thread/goal/updated", { goal: newer })
  remote.injectNative(id, "thread/goal/updated", {
    goal: { ...newer, threadId: "other" },
  })
  expect(c.snapshot(other).goal).toBeNull()
  const detach = c.retainView(id)
  await until(() => c.snapshot(id).goal?.status === "active")
  detach()
  await c.changeGoal(id, "clear", "four")
  expect(c.snapshot(id).goal).toBeNull()
  const rpc = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(rpc.match(/thread\/goal\/set/g)).toHaveLength(3)
  expect(rpc).not.toContain("turn/start")
})
test("unsupported native goals restore drafts without sending the command as a prompt", async () => {
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_NO_GOALS: "1" } })
  const c = remote.controller
  const draft = await c.createThread("p")
  await expect(
    c.changeGoal(draft, "create", "no-goal", "Ship"),
  ).rejects.toMatchObject({ code: "goal_unavailable" })
  expect(c.snapshot(draft).draft?.id).toBe(draft)
  expect(c.snapshot().threads).toEqual([])
  await c.send(draft, "Hello", undefined, undefined, "ordinary")
  expect(c.promotedThreadId(draft)).not.toBeNull()
})
test("thread-specific disabled goals are not overridden and leave the draft intact", async () => {
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_DISABLED_THREAD_GOALS: "1" } })
  const c = remote.controller
  const draft = await c.createThread("p")
  await expect(
    c.changeGoal(draft, "create", "disabled", "Ship"),
  ).rejects.toMatchObject({ code: "goal_unavailable" })
  expect(c.snapshot(draft).draft?.id).toBe(draft)
  expect(
    await readFile(join(remote.project, "fixture-rpc.log"), "utf8"),
  ).not.toContain("thread/goal/set")
})
test("uncertain native writes stay scoped and cannot be replayed", async () => {
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_UNCERTAIN_GOAL: "1" } })
  const c = remote.controller
  const draft = await c.createThread("p")
  await expect(
    c.changeGoal(draft, "create", "retry", "Do this"),
  ).rejects.toMatchObject({ code: "dispatch_unknown" })
  const id = c.promotedThreadId(draft)!
  for (const scope of [id, draft])
    await expect(
      c.changeGoal(scope, "create", "retry", "Do this"),
    ).rejects.toMatchObject({ code: "dispatch_unknown" })
  expect(c.snapshot(id).goal?.objective).toBe("Do this")
  expect(
    (await readFile(join(remote.project, "fixture-rpc.log"), "utf8")).match(
      /thread\/goal\/set/g,
    ),
  ).toHaveLength(1)
})
test("rejects malformed native data and bounds the public snapshot", () => {
  const userGoal = {
    threadId: "t",
    objective: "x".repeat(5000),
    status: "usageLimited",
    timeUsedSeconds: 5,
  }
  expect(nativeGoal(userGoal, "t")?.objective.length).toBe(4000)
  for (const bad of [
    { threadId: "other" },
    { objective: " " },
    { status: "unknown" },
    { timeUsedSeconds: -1 },
    { timeUsedSeconds: NaN },
  ])
    expect(nativeGoal({ ...userGoal, ...bad }, "t")).toBeUndefined()
})
