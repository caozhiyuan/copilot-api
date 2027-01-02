import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setupCodex, until } from "./fixtures/codex"
import { nativeGoal } from "../src/server/codex/goal"

const remote = setupCodex()
test("goal-first draft uses native storage, scoped updates, explicit controls and reconnect", async () => {
  const c = remote.controller
  const draft = await c.createThread("p")
  await expect(
    c.changeGoal("unowned", "create", "bad", { objective: "x" }),
  ).rejects.toThrow()
  await expect(c.changeGoal(draft, "pause", "bad")).rejects.toThrow()
  await c.changeGoal(draft, "create", "one", { objective: "Finish docs" })
  const id = c.promotedThreadId(draft)!
  expect(c.snapshot(id).goal).toMatchObject({
    objective: "Finish docs",
    status: "active",
    timeUsedSeconds: 7,
  })
  expect(c.snapshot(null).goal).toBeNull()
  expect(c.snapshot(id).messages).toEqual([])
  await c.changeGoal(draft, "create", "one", { objective: "Finish docs" })
  await c.changeGoal(id, "create", "one", { objective: "Finish docs" })
  await expect(
    c.changeGoal(id, "create", "replace", { objective: "Different objective" }),
  ).rejects.toThrow()
  const expectedGoalId = c.snapshot(id).goal!.identity
  await c.changeGoal(id, "pause", "two", { expectedGoalId })
  expect(c.snapshot(id).goal?.status).toBe("paused")
  await c.changeGoal(id, "resume", "three", { expectedGoalId })
  const newer = {
    threadId: id,
    objective: "Native tool update",
    status: "complete",
    timeUsedSeconds: 20,
    createdAt: 123,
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
  await c.changeGoal(id, "clear", "four", { expectedGoalId })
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
    c.changeGoal(draft, "create", "no-goal", { objective: "Ship" }),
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
    c.changeGoal(draft, "create", "disabled", { objective: "Ship" }),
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
    c.changeGoal(draft, "create", "retry", { objective: "Do this" }),
  ).rejects.toMatchObject({ code: "dispatch_unknown" })
  const id = c.promotedThreadId(draft)!
  for (const scope of [id, draft])
    await expect(
      c.changeGoal(scope, "create", "retry", { objective: "Do this" }),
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
    createdAt: 123,
  }
  expect(nativeGoal(userGoal, "t")?.objective.length).toBe(4000)
  for (const bad of [
    { threadId: "other" },
    { objective: " " },
    { status: "unknown" },
    { timeUsedSeconds: -1 },
    { createdAt: undefined },
    { createdAt: -1 },
    { timeUsedSeconds: NaN },
  ])
    expect(nativeGoal({ ...userGoal, ...bad }, "t")).toBeUndefined()
})

test("Plan blocks goal activation without consuming a slot or blocking pause and clear", async () => {
  const c = remote.controller
  const draft = await c.createThread("p")
  const blocked = { code: "goal_plan_mode" }
  await expect(
    c.changeGoal(draft, "create", "blocked", {
      objective: "Start",
      plan: true,
    }),
  ).rejects.toMatchObject(blocked)
  expect(c.promotedThreadId(draft)).toBeNull()
  expect(c.snapshot(draft).runningCount).toBe(0)
  await c.changeGoal(draft, "create", "start", { objective: "Start" })
  const id = c.promotedThreadId(draft)!
  const expectedGoalId = c.snapshot(id).goal!.identity
  const enablePlan = () =>
    remote.injectNative(id, "thread/settings/updated", {
      threadSettings: {
        model: "m",
        effort: "high",
        collaborationMode: { mode: "plan" },
      },
    })
  enablePlan()
  await c.changeGoal(id, "pause", "pause", { expectedGoalId })
  await expect(
    c.changeGoal(id, "resume", "resume", { expectedGoalId }),
  ).rejects.toMatchObject(blocked)
  expect(c.snapshot(id).goal?.status).toBe("paused")
  expect(c.snapshot(id).runningCount).toBe(0)
  await c.changeGoal(id, "resume", "resume", { expectedGoalId, plan: false })
  expect(c.snapshot(id).goal?.status).toBe("active")
  expect(c.snapshot(id).plan).toBe(false)
  enablePlan()
  await c.changeGoal(id, "clear", "clear", { expectedGoalId })
  await expect(
    c.changeGoal(id, "create", "new", { objective: "New" }),
  ).rejects.toMatchObject(blocked)
  expect(c.snapshot(id).goal).toBeNull()
  const rpc = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(rpc.match(/thread\/start/g)).toHaveLength(1)
  expect(rpc.match(/thread\/goal\/set/g)).toHaveLength(3)
})

test("apply all selected settings before native automatic continuation, including resume", async () => {
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_MODEL: "basic" } })
  const c = remote.controller
  const draft = await c.createThread("p")
  await c.changeGoal(draft, "create", "settings", {
    objective: "Implement this",
    model: "m",
    effort: "xhigh",
    fast: true,
    plan: false,
  })
  const id = c.promotedThreadId(draft)!
  expect(c.snapshot(id)).toMatchObject({
    activeModel: "m",
    activeEffort: "xhigh",
    fast: true,
    plan: false,
  })
  const expectedGoalId = c.snapshot(id).goal!.identity
  await c.changeGoal(id, "pause", "pause", { expectedGoalId })
  await c.changeGoal(id, "resume", "resume", {
    expectedGoalId,
    plan: false,
    fast: false,
    effort: "max",
  })
  const settings = (
    await readFile(join(remote.project, "fixture-goal-settings.log"), "utf8")
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown)
  expect(settings).toEqual([
    {
      threadId: id,
      serviceTier: "priority",
      collaborationMode: {
        mode: "default",
        settings: {
          model: "m",
          reasoning_effort: "xhigh",
          developer_instructions: null,
        },
      },
    },
    {
      threadId: id,
      serviceTier: null,
      collaborationMode: {
        mode: "default",
        settings: {
          model: "m",
          reasoning_effort: "max",
          developer_instructions: null,
        },
      },
    },
  ])
  const mutations = (
    await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  )
    .split("\n")
    .filter((method) =>
      ["thread/settings/update", "thread/goal/set", "turn/start"].includes(
        method,
      ),
    )
  expect(mutations).toEqual([
    "thread/settings/update",
    "thread/goal/set",
    "thread/goal/set",
    "thread/settings/update",
    "thread/goal/set",
  ])
  expect(c.snapshot(id)).toMatchObject({
    activeModel: "m",
    activeEffort: "max",
    fast: false,
    plan: false,
  })
})

test("do not activate a goal if native settings update is unsupported", async () => {
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_NO_GOAL_SETTINGS: "1" } })
  const c = remote.controller
  const draft = await c.createThread("p")
  await expect(
    c.changeGoal(draft, "create", "settings", {
      objective: "Do not start with wrong settings",
      effort: "xhigh",
    }),
  ).rejects.toMatchObject({ code: "codex_rejected" })
  expect(c.snapshot(draft).draft?.id).toBe(draft)
  expect(
    await readFile(join(remote.project, "fixture-rpc.log"), "utf8"),
  ).not.toContain("thread/goal/set")
})

test("stale goal controls cannot mutate a replacement even without an SSE event", async () => {
  const c = remote.controller
  const draft = await c.createThread("p")
  await c.changeGoal(draft, "create", "a", { objective: "Goal A" })
  const id = c.promotedThreadId(draft)!
  const expectedGoalId = c.snapshot(id).goal!.identity
  const replacement = {
    threadId: id,
    objective: "Goal B",
    status: "active",
    createdAt: 987,
    timeUsedSeconds: 0,
  }
  await writeFile(
    join(remote.project, "fixture-replace-goal.json"),
    JSON.stringify(replacement),
  )
  // The phone still shows A when it confirms clearing it; the native DB
  // already holds B. The authoritative check must refuse the mutation.
  expect(c.snapshot(id).goal!.objective).toBe("Goal A")
  for (const change of ["clear", "pause", "resume"] as const) {
    await expect(
      c.changeGoal(id, change, change, { expectedGoalId }),
    ).rejects.toMatchObject({ code: "goal_changed" })
    expect(c.snapshot(id).goal!.objective).toBe("Goal B")
  }
  expect(
    await readFile(join(remote.project, "fixture-rpc.log"), "utf8"),
  ).not.toContain("thread/goal/clear")
  const current = c.snapshot(id).goal!.identity
  expect(current).not.toBe(expectedGoalId)
  await c.changeGoal(id, "clear", "new-clear", { expectedGoalId: current })
  expect(c.snapshot(id).goal).toBeNull()
})

test("observed native clear invalidates same-second replacement with identical objective", async () => {
  const c = remote.controller
  const draft = await c.createThread("p")
  await c.changeGoal(draft, "create", "seed", { objective: "Repeat" })
  const id = c.promotedThreadId(draft)!
  const data = {
    threadId: id,
    objective: "Repeat",
    status: "paused",
    createdAt: 123,
    timeUsedSeconds: 0,
  }
  remote.injectNative(id, "thread/goal/updated", { goal: data })
  const before = c.snapshot(id).goal!.identity
  remote.injectNative(id, "thread/goal/cleared", {})
  remote.injectNative(id, "thread/goal/updated", { goal: data })
  expect(c.snapshot(id).goal!.identity).not.toBe(before)
  expect(nativeGoal(data, id)?.identity).toBe(
    nativeGoal({ ...data, status: "active", timeUsedSeconds: 8 }, id)?.identity,
  )
})
