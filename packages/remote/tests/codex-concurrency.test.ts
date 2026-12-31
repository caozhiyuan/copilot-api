import { expect, test } from "bun:test"
import { mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("runs two native parents concurrently, isolates interleaved items and settings, and targets Stop/Steer exactly", async () => {
  const a = await remote.parallelTask("parallel-A", "p", "m", "high", {
    plan: true,
    fast: true,
  })
  const b = await remote.parallelTask("parallel-B", "p", "basic")
  expect(a.id).not.toBe(b.id)
  expect(a.turn).not.toBe(b.turn)
  // The final text delta and token usage can arrive in separate RPC reads.
  await until(
    () =>
      remote.scopedTexts(a.id).includes("parallel-A first tail")
      && remote.scopedTexts(b.id).includes("parallel-B first tail")
      && remote.controller.snapshot(a.id).contextUsage !== null
      && remote.controller.snapshot(b.id).contextUsage !== null,
  )
  expect(remote.controller.snapshot(a.draft).activeThreadId).toBe(a.id)
  expect(remote.controller.snapshot(a.draft).materializedDraftId).toBe(a.draft)
  expect(remote.controller.snapshot(a.id)).toMatchObject({
    activeThreadId: a.id,
    activeTurnId: a.turn,
    activeModel: "m",
    activeEffort: "high",
    plan: true,
    fast: true,
    busy: true,
    contextUsage: { usedTokens: 111, windowTokens: 400000 },
  })
  expect(remote.controller.snapshot(b.id)).toMatchObject({
    activeThreadId: b.id,
    activeTurnId: b.turn,
    activeModel: "basic",
    plan: false,
    fast: false,
    busy: true,
    contextUsage: { usedTokens: 222, windowTokens: 400000 },
  })
  expect(remote.scopedTexts(a.id)).not.toContain("parallel-B first tail")
  expect(remote.scopedTexts(b.id)).not.toContain("parallel-A first tail")
  expect(JSON.stringify(remote.controller.snapshot(a.id))).not.toContain(
    "PRIVATE_FOREIGN_PARALLEL",
  )
  expect(JSON.stringify(remote.controller.snapshot(b.id))).not.toContain(
    "PRIVATE_FOREIGN_PARALLEL",
  )
  expect(remote.controller.snapshot(null)).toMatchObject({
    activeThreadId: null,
    messages: [],
    approvals: [],
    subagents: [],
    runningCount: 2,
  })
  expect(
    remote.controller.snapshot(null).threads.filter((t) => t.busy),
  ).toHaveLength(2)
  expect(remote.controller.snapshot("unowned-parent").messages).toEqual([])
  await remote.controller.selectThread(a.id)
  expect(remote.controller.snapshot().activeThreadId).toBe(a.id)
  await expect(
    remote.controller.send(a.id, "overlap", undefined, undefined, "overlap"),
  ).rejects.toThrow()
  await expect(
    remote.controller.steer(a.id, b.turn, "cross-turn", "cross-turn"),
  ).rejects.toMatchObject({ code: "stale_turn" })
  // Selection has no bearing on the explicit target of a steer.
  await remote.controller.steer(b.id, b.turn, "steer B only", "parallel-steer")
  await remote.controller.steer(b.id, b.turn, "steer B only", "parallel-steer")
  expect(
    remote.scopedTexts(b.id).filter((text) => text === "steer B only"),
  ).toHaveLength(1)
  expect(remote.scopedTexts(a.id)).not.toContain("steer B only")
  await expect(remote.controller.archiveThread(b.id)).rejects.toThrow()
  await remote.controller.interrupt(a.id)
  await until(() => !remote.controller.snapshot(a.id).busy)
  expect(remote.scopedTexts(a.id)).toContain("Turn interrupted")
  expect(remote.controller.snapshot(b.id).activeTurnId).toBe(b.turn)
  expect(remote.controller.snapshot(b.id).busy).toBe(true)
  await remote.controller.archiveThread(a.id)
  expect(remote.controller.snapshot(a.id).activeThreadId).toBeNull()
  expect(remote.controller.snapshot(b.id).busy).toBe(true)
  await remote.controller.steer(b.id, b.turn, "parallel-fail", "fail-b")
  await until(() => !remote.controller.snapshot(b.id).busy)
  expect(remote.scopedTexts(b.id)).toContain("Turn failed")
  expect(remote.controller.snapshot(null).runningCount).toBe(0)
  const trace = (
    await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  ).split("\n")
  expect(trace.filter((method) => method === "turn/start")).toHaveLength(2)
  expect(trace.filter((method) => method === "turn/steer")).toHaveLength(2)
  expect(trace.filter((method) => method === "turn/interrupt")).toHaveLength(1)
  expect(trace.filter((method) => method === "thread/resume")).toHaveLength(0)
})

test("caps active native parents at four, never materializes an over-limit draft, and releases on completion", async () => {
  const tasks: Awaited<ReturnType<typeof remote.parallelTask>>[] = []
  for (const tag of ["parallel-A", "parallel-B", "parallel-C", "parallel-D"])
    tasks.push(await remote.parallelTask(tag))
  expect(remote.controller.snapshot(null)).toMatchObject({
    runningCount: 4,
    maxActiveThreads: 4,
  })
  const extra = await remote.controller.createThread("p")
  await expect(
    remote.controller.send(extra, "parallel-E", undefined, undefined, "limit"),
  ).rejects.toThrow()
  expect(remote.controller.snapshot(extra).draft?.id).toBe(extra)
  expect(remote.controller.snapshot(null).threads).toHaveLength(4)
  await remote.controller.interrupt(tasks[0].id)
  await until(() => !remote.controller.snapshot(tasks[0].id).busy)
  await remote.controller.send(
    extra,
    "parallel-E",
    undefined,
    undefined,
    "limit",
  )
  const final = remote.controller.snapshot(extra)
  expect(final.activeTurnId).toBeTruthy()
  expect(final.draft).toBeNull()
  expect(remote.controller.snapshot(null).runningCount).toBe(4)
  await Promise.all(
    tasks.slice(1).map((task) => remote.controller.interrupt(task.id)),
  )
  await remote.controller.interrupt(final.activeThreadId!)
  await until(() => remote.controller.snapshot(null).runningCount === 0)
  expect(remote.controller.snapshot(null).threads).toHaveLength(5)
})

test("child reads and feeds are scoped to two concurrently running verified parents", async () => {
  const a = await remote.parallelTask("parallel-child-A")
  const b = await remote.parallelTask("parallel-child-B")
  const ca = "detail-parallel-" + a.id
  const cb = "detail-parallel-" + b.id
  await until(
    () =>
      remote.controller.snapshot(a.id).subagents.length === 1
      && remote.controller.snapshot(b.id).subagents.length === 1,
  )
  expect(remote.controller.snapshot(a.id).subagents[0].id).toBe(ca)
  expect(remote.controller.snapshot(b.id).subagents[0].id).toBe(cb)
  await expect(remote.controller.readSubagent(a.id, cb)).rejects.toThrow()
  await expect(remote.controller.readSubagent(b.id, ca)).rejects.toThrow()
  const fa = await remote.controller.watchSubagent(a.id, ca, () => {})
  const fb = await remote.controller.watchSubagent(b.id, cb, () => {})
  expect(fa.detail.messages.map((m) => m.text)).toContain(
    "parallel-child-A history",
  )
  expect(fb.detail.messages.map((m) => m.text)).toContain(
    "parallel-child-B history",
  )
  await remote.controller.selectThread(a.id)
  await until(
    () =>
      fa.snapshot()?.items.some((m) => m.text === "parallel-child-A live")
        === true
      && fb.snapshot()?.items.some((m) => m.text === "parallel-child-B live")
        === true,
  )
  expect(fa.snapshot()?.items.map((m) => m.text)).not.toContain(
    "parallel-child-B live",
  )
  expect(fb.snapshot()?.items.map((m) => m.text)).not.toContain(
    "parallel-child-A live",
  )
  await remote.controller.interrupt(a.id)
  await until(() => !remote.controller.snapshot(a.id).busy)
  await remote.controller.archiveThread(a.id)
  expect(fa.snapshot()).toBeNull()
  expect(fb.snapshot()).not.toBeNull()
  expect(remote.controller.snapshot(b.id).busy).toBe(true)
  fb.close()
  await remote.controller.interrupt(b.id)
})

test("revoking one project hides only that parent's content and approvals, other project keeps running", async () => {
  const other = join(remote.root, "other-project")
  await mkdir(other)
  let allow = true
  await remote.controller.close()
  await remote.startController({
    projects: [{ id: "q", name: "Other", path: other }],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
  })
  const a = await remote.parallelTask("parallel-A")
  const b = await remote.parallelTask("parallel-B", "q")
  allow = false
  await expect(
    remote.controller.steer(a.id, a.turn, "blocked", "revoked-a"),
  ).rejects.toThrow()
  expect(remote.controller.snapshot(a.id).messages).toEqual([])
  expect(remote.controller.snapshot(a.id).activeTurnId).toBeNull()
  expect(remote.controller.snapshot(null).threads.map((t) => t.id)).toEqual([
    b.id,
  ])
  expect(remote.controller.snapshot(b.id).activeTurnId).toBe(b.turn)
  await remote.controller.interrupt(a.id) // stop remains available on the now-hidden live parent
  await remote.controller.steer(b.id, b.turn, "parallel-finish", "finish-b")
  await until(() => !remote.controller.snapshot(b.id).busy)
  expect(remote.scopedTexts(b.id)).toContain("Turn completed")
})

test("simultaneous admissions serialize the index and reserve at most four parent slots", async () => {
  const drafts = await Promise.all(
    Array.from({ length: 5 }, () => remote.controller.createThread("p")),
  )
  expect(new Set(drafts).size).toBe(5)
  const results = await Promise.allSettled(
    drafts.map((draft, i) =>
      remote.controller.send(
        draft,
        "parallel-slot-" + i,
        undefined,
        undefined,
        "slot-" + i,
      ),
    ),
  )
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4)
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(1)
  const overview = remote.controller.snapshot(null)
  expect(overview.runningCount).toBe(4)
  expect(overview.threads).toHaveLength(4)
  const index = JSON.parse(
    await readFile(join(remote.data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(new Set(index.map((t) => t.id))).toEqual(
    new Set(overview.threads.map((t) => t.id)),
  )
  for (let i = 0; i < drafts.length; i++) {
    const state = remote.controller.snapshot(drafts[i])
    if (results[i].status === "fulfilled")
      expect(state.activeTurnId).toBeTruthy()
    else expect(state.draft?.id).toBe(drafts[i])
  }
  await Promise.all(
    overview.threads.map((t) => remote.controller.interrupt(t.id)),
  )
  await until(() => remote.controller.snapshot(null).runningCount === 0)
})

test("a terminal event from a previous native turn cannot corrupt a new turn or another running parent", async () => {
  const a = await remote.parallelTask("parallel-A")
  const b = await remote.parallelTask("parallel-B")
  await remote.controller.interrupt(a.id)
  await until(() => !remote.controller.snapshot(a.id).busy)
  await remote.controller.send(
    a.id,
    "parallel-A-next",
    undefined,
    undefined,
    "next-a",
  )
  const next = remote.controller.snapshot(a.id).activeTurnId!
  expect(next).not.toBe(a.turn)
  await until(
    () => remote.controller.snapshot(a.id).contextUsage?.usedTokens === 222,
  )
  const receiver = remote.controller as unknown as {
    receive(message: Record<string, unknown>): void
  }
  receiver.receive({
    method: "item/agentMessage/delta",
    params: {
      threadId: a.id,
      turnId: a.turn,
      itemId: "same-reply",
      delta: "PRIVATE_STALE_PARENT",
    },
  })
  receiver.receive({
    method: "turn/completed",
    params: { threadId: a.id, turn: { id: a.turn, status: "completed" } },
  })
  receiver.receive({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: a.id,
      turnId: a.turn,
      tokenUsage: { last: { totalTokens: 999 }, modelContextWindow: 400000 },
    },
  })
  expect(remote.controller.snapshot(a.id).contextUsage?.usedTokens).toBe(222)
  expect(remote.controller.snapshot(a.id).activeTurnId).toBe(next)
  await expect(remote.controller.interrupt(a.id, a.turn)).rejects.toMatchObject(
    {
      code: "stale_turn",
    },
  )
  expect(remote.controller.snapshot(a.id).activeTurnId).toBe(next)
  expect(remote.controller.snapshot(b.id).activeTurnId).toBe(b.turn)
  expect(JSON.stringify(remote.controller.snapshot(a.id))).not.toContain(
    "PRIVATE_STALE_PARENT",
  )
  expect(JSON.stringify(remote.controller.snapshot(b.id))).not.toContain(
    "PRIVATE_STALE_PARENT",
  )
  await remote.controller.interrupt(a.id)
  await remote.controller.interrupt(b.id)
})

test("concurrent history resume keeps the winning browser's loaded state", async () => {
  const id = "history-cli"
  await remote.controller.listHistory("p")
  await Promise.all([
    remote.controller.resumeHistory("p", id),
    expect(remote.controller.resumeHistory("p", id)).rejects.toMatchObject({
      code: "busy",
    }),
  ])
  expect(remote.controller.snapshot(id).activeThreadId).toBe(id)
  expect(remote.scopedTexts(id)).toContain("Prior Codex reply")
  expect(
    remote.controller.snapshot(null).threads.filter((t) => t.id === id),
  ).toHaveLength(1)
})

test("reply deltas and usage notify the native and original draft views, completion broadcasts", async () => {
  const task = await remote.parallelTask("parallel-A")
  await until(() => remote.controller.snapshot(task.id).contextUsage !== null)
  expect(remote.changes.slice(-2)).toEqual([
    [task.id, task.draft],
    [task.id, task.draft],
  ])
  await remote.controller.interrupt(task.id, task.turn)
  await until(() => !remote.controller.snapshot(task.id).busy)
  expect(remote.changes.at(-1)).toEqual([undefined, undefined])
})

test("draft capacity protects each live viewer and refuses eviction when all drafts are viewed", async () => {
  const c = remote.controller
  const ids = await Promise.all(
    Array.from({ length: 32 }, () => c.createThread("p")),
  )
  const release = ids.map((id) => c.retainView(id))
  const second = c.retainView(ids[0])
  release[0]()
  await expect(c.createThread("p")).rejects.toMatchObject({ code: "busy" })
  release[1]()
  const next = await c.createThread("p")
  expect(c.snapshot(ids[0]).draft?.id).toBe(ids[0])
  expect(c.snapshot(ids[1]).activeThreadId).toBeNull()
  expect(c.snapshot(next).draft?.id).toBe(next)
  second()
  for (const close of release.slice(2)) close()
})

test("evicts the least recently selected idle thread without archiving or disrupting active views", async () => {
  const c = remote.controller
  const running = await remote.parallelTask("parallel-A")
  const draft = await c.createThread("p")
  const releaseDraft = c.retainView(draft)
  const ids: string[] = []
  let releasePromoted = () => {}
  for (let i = 0; i < 62; i++) {
    const id = await c.createThread("p")
    if (!i) releasePromoted = c.retainView(id)
    await c.send(id, "Message " + i, undefined, undefined, "request-" + i)
    await until(() => !c.snapshot(id).busy)
    ids.push(c.snapshot(id).activeThreadId!)
  }
  await c.selectThread(ids[1])
  const next = await c.createThread("p")
  expect(c.snapshot(next).draft?.id).toBe(next)
  expect(c.snapshot(ids[2]).activeThreadId).toBeNull()
  expect(c.snapshot().threads.some((t) => t.id === ids[2])).toBe(true)
  await c.selectThread(ids[2])
  expect(remote.scopedTexts(ids[2])).toContain("Saved reply")
  expect(c.snapshot(ids[0]).activeThreadId).toBe(ids[0])
  expect(c.snapshot(ids[1]).activeThreadId).toBe(ids[1])
  expect(c.snapshot(draft).draft?.id).toBe(draft)
  expect(c.snapshot(running.id).activeTurnId).toBe(running.turn)
  const calls = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(calls).toContain("thread/unsubscribe")
  expect(calls).not.toContain("thread/archive")
  releaseDraft()
  releasePromoted()
}, 15000)
