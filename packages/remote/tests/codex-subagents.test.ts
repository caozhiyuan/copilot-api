import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("shows last observed parent-thread V1 and V2 subagent metadata without child results", async () => {
  await remote.controller.createThread("p")
  expect(remote.controller.snapshot().subagents).toEqual([])
  await remote.controller.send(
    remote.draftId(),
    "subagents",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !remote.controller.snapshot().busy)
  const agents = remote.controller.snapshot().subagents
  expect(agents.map((agent) => agent.id)).toEqual([
    "child-v1",
    "child-unknown",
    "child-running",
    "child-v2",
    "child-stopped",
  ])
  expect(agents.find((agent) => agent.id === "child-v1")).toEqual({
    id: "child-v1",
    name: "child-v1",
    status: "completed",
    model: "model-a",
    effort: "high",
    prompt: "Check code",
  })
  expect(agents.find((agent) => agent.id === "child-unknown")?.status).toBe(
    "unknown",
  )
  expect(agents.find((agent) => agent.id === "child-running")?.status).toBe(
    "running",
  )
  expect(agents.find((agent) => agent.id === "child-v2")).toEqual({
    id: "child-v2",
    name: "worker",
    status: "completed",
    model: "model-c",
    effort: "xhigh",
    prompt: null,
  })
  expect(agents.find((agent) => agent.id === "child-stopped")).toEqual({
    id: "child-stopped",
    name: "halted",
    status: "interrupted",
    model: null,
    effort: null,
    prompt: null,
  })
  const snapshot = JSON.stringify(remote.controller.snapshot())
  expect(snapshot).not.toContain("PRIVATE_CHILD_RESULT")
  expect(snapshot).not.toContain("FOREIGN_ASSIGNMENT")
  expect(snapshot).not.toContain("/root/worker")
  // A different view has no child metadata; reselecting a loaded parent preserves its own state.
  await remote.controller.createThread("p")
  expect(remote.controller.snapshot().subagents).toEqual([])
  await remote.controller.selectThread("remote-thread")
  expect(remote.controller.snapshot().subagents).toEqual(agents)
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "thread/start")).toHaveLength(1)
  expect(trace.split("\n").filter((m) => m === "thread/resume")).toHaveLength(0)
  expect(trace).not.toContain("thread/read")
  await remote.controller.archiveThread("remote-thread")
  expect(remote.controller.snapshot().subagents).toEqual([])
})

test("bounds last-observed agents and parent-issued metadata sizes", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "bounded-agents",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !remote.controller.snapshot().busy)
  const agents = remote.controller.snapshot().subagents
  expect(agents).toHaveLength(50)
  expect(agents.some((a) => a.id === "child-bounded-0")).toBe(false)
  expect(agents.some((a) => a.id === "child-bounded-69")).toBe(true)
  for (const agent of agents) {
    expect(agent.model?.length).toBeLessThanOrEqual(128)
    expect(agent.effort?.length).toBeLessThanOrEqual(32)
    expect(agent.prompt?.length).toBeLessThanOrEqual(256)
  }
  expect(JSON.stringify(agents)).not.toContain("PRIVATE_CHILD_RESULT")
})

test("revoking a trusted project hides its subagent metadata", async () => {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
  })
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "subagents",
    undefined,
    undefined,
    "1",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().subagents).toHaveLength(5)
  allow = false
  await expect(
    remote.controller.send(
      "remote-thread",
      "revoked",
      undefined,
      undefined,
      "2",
    ),
  ).rejects.toThrow("Unknown thread")
  expect(remote.controller.snapshot().subagents).toEqual([])
})

test("reads bounded paginated and legacy child details using verified parent metadata only", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !remote.controller.snapshot().busy)
  const baseline = remote.controller.snapshot()
  const result = await remote.controller.readSubagent(
    "remote-thread",
    "detail-v2",
  )
  expect(result.available).toBe(true)
  expect(result.parentThreadId).toBe("remote-thread")
  expect(result.agent.id).toBe("detail-v2")
  expect(result.messages.map((m) => m.text)).toEqual([
    "Review task\n[Image]",
    "Command execution: completed · Exit 0 · 120 ms\nbun test --isolate --coverage 'tests/example file.test.ts'",
    "Plan: Check tests",
    "File change: failed\nconfig.ts",
    "Review complete",
    "MCP tool: completed\nworkspace / search_files",
    "Dynamic tool: failed\nrun_check",
    "Parent delegated task",
  ])
  expect(JSON.stringify(result)).not.toContain("PRIVATE_")
  const legacy = await remote.controller.readSubagent(
    "remote-thread",
    "detail-legacy",
  )
  expect(legacy.available).toBe(true)
  expect(legacy.messages).toEqual(result.messages)
  expect(legacy.legacyTurnId).toBe("agent-turn")
  expect(result.legacyTurnId).toBeUndefined()
  expect(remote.controller.snapshot()).toEqual(baseline)
  const calls = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(calls.split("\n").filter((m) => m === "thread/read")).toHaveLength(4)
  expect(
    calls.split("\n").filter((m) => m === "thread/items/list"),
  ).toHaveLength(1)
  expect(
    calls.split("\n").filter((m) => m === "thread/turns/list"),
  ).toHaveLength(1)
  expect(calls).not.toContain("thread/resume")
})

test("streams only a verified open child feed, canonical item completion replaces deltas, and no global data leaks", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !remote.controller.snapshot().busy)
  let notified = 0
  const feed = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-live",
    () => {
      notified++
    },
  )
  expect(feed.detail.available).toBe(true)
  expect(feed.snapshot()).toEqual({
    parentThreadId: "remote-thread",
    childId: "detail-live",
    revision: 0,
    settled: 0,
    items: [],
  })
  await until(() => (feed.snapshot()?.items.length ?? 0) >= 3)
  const live = feed.snapshot()!
  expect(live.items.find((item) => item.id === "live-text")).toMatchObject({
    text: "Live ",
    turnId: "live-turn",
    role: "assistant",
    partial: false,
    complete: false,
  })
  expect(live.items.find((item) => item.id === "suffix")).toMatchObject({
    text: "suffix only",
    partial: true,
    complete: false,
  })
  expect(live.items.find((item) => item.id === "live-tool")?.text).toBe(
    "Command execution: inProgress\ngit status --short",
  )
  expect(JSON.stringify(live)).not.toContain("PRIVATE_")
  await until(() => feed.snapshot()?.settled === 1)
  const done = feed.snapshot()!
  expect(done.revision).toBeGreaterThan(live.revision)
  expect(done.items.find((item) => item.id === "live-text")).toMatchObject({
    text: "Live reply",
    partial: false,
    complete: true,
  })
  expect(done.items.find((item) => item.id === "live-tool")).toMatchObject({
    text: "Command execution: completed · Exit 0 · 25 ms\ngit status --short",
    complete: true,
  })
  expect(JSON.stringify(done)).not.toContain("PRIVATE_")
  expect(notified).toBe(done.revision)
  expect(JSON.stringify(remote.controller.snapshot())).not.toContain(
    "Live reply",
  )
  expect(remote.controller.snapshot().busy).toBe(false)
  feed.close()
  feed.close()
  expect(feed.snapshot()).toBeNull()
  const reopened = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-live",
    () => {},
  )
  expect(reopened.snapshot()?.items).toEqual([])
  reopened.close()
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("thread/resume")
  expect(trace).not.toContain("thread/subscribe")
})

test("bounds live messages and isolates viewers; another view selection does not revoke an authorized feed", async () => {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
  })
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !remote.controller.snapshot().busy)
  await expect(
    remote.controller.watchSubagent(
      "remote-thread",
      "detail-wrong-parent",
      () => {},
    ),
  ).rejects.toThrow()
  await expect(
    remote.controller.watchSubagent(
      "remote-thread",
      "detail-wrong-cwd",
      () => {},
    ),
  ).rejects.toThrow()
  await expect(
    remote.controller.watchSubagent(
      "remote-thread",
      "detail-unsupported",
      () => {},
    ),
  ).rejects.toThrow()
  await expect(
    remote.controller.watchSubagent("remote-thread", "foreign-id", () => {}),
  ).rejects.toThrow()
  remote.injectChild("item/agentMessage/delta", {
    itemId: "no-feed",
    delta: "PRIVATE_NOT_CACHED",
  })
  let invalidations = 0
  const feed = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      invalidations++
    },
  )
  const other = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-legacy",
    () => {},
  )
  expect(feed.snapshot()?.items).toEqual([])
  for (let i = 0; i < 65; i++)
    remote.injectChild("item/agentMessage/delta", {
      itemId: "item-" + i,
      delta: "测试".repeat(10000),
    })
  const bounded = feed.snapshot()!
  expect(bounded.items.length).toBeLessThanOrEqual(50)
  expect(
    bounded.items.every((item) => Buffer.byteLength(item.text) <= 16 * 1024),
  ).toBe(true)
  expect(
    bounded.items.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0),
  ).toBeLessThanOrEqual(128 * 1024)
  expect(bounded.items.length).toBeGreaterThan(0)
  for (const item of bounded.items) {
    expect(item.text).not.toContain("�")
    expect(item.text).toEndWith("[… display truncated]")
  }
  remote.injectChild("item/agentMessage/delta", {
    itemId: "item-64",
    delta: "!",
  })
  expect(feed.snapshot()).toEqual(bounded)
  expect(other.snapshot()?.items).toEqual([])
  expect(JSON.stringify(bounded)).not.toContain("PRIVATE_NOT_CACHED")
  const before = invalidations
  await remote.controller.createThread("p")
  expect(feed.snapshot()).toEqual(bounded)
  expect(other.snapshot()).not.toBeNull()
  expect(invalidations).toBe(before)
  // These viewers own their feed lifetimes; a different browser changing
  // selection must not close them. Project revocation still closes them.
  feed.close()
  other.close()
  await remote.controller.selectThread("remote-thread")
  const revoked = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      invalidations++
    },
  )
  allow = false
  await expect(
    remote.controller.readSubagent("remote-thread", "detail-v2"),
  ).rejects.toThrow()
  expect(revoked.snapshot()).toBeNull()
  expect(remote.controller.snapshot().subagents).toEqual([])
  const finalCount = invalidations
  remote.injectChild("item/agentMessage/delta", {
    itemId: "late",
    delta: "PRIVATE_REVOKED",
  })
  expect(invalidations).toBe(finalCount)
})

test("callback errors unregister a live feed and disconnect invalidates other viewers", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !remote.controller.snapshot().busy)
  const throwing = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      throw new Error("consumer closed")
    },
  )
  remote.injectChild("item/agentMessage/delta", {
    itemId: "one",
    delta: "message",
  })
  expect(throwing.snapshot()).toBeNull()
  const remaining = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {},
  )
  remote.injectChild("item/agentMessage/delta", {
    itemId: "two",
    delta: "fresh",
  })
  expect(remaining.snapshot()?.items.map((item) => item.text)).toEqual([
    "fresh",
  ])
  await remote.controller.close()
  expect(remaining.snapshot()).toBeNull()
})

test("explicit native child cwd or parent changes invalidate verified live feeds immediately", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !remote.controller.snapshot().busy)
  let notifications = 0
  const first = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      notifications++
    },
  )
  remote.injectChild("thread/settings/updated", {
    threadSettings: { cwd: remote.project },
  })
  expect(first.snapshot()).not.toBeNull()
  remote.injectChild("thread/settings/updated", {
    threadSettings: { cwd: remote.root },
  })
  expect(first.snapshot()).toBeNull()
  expect(notifications).toBe(1)

  const second = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      notifications++
    },
  )
  const receiver = remote.controller as unknown as {
    receive: (message: Record<string, unknown>) => void
  }
  receiver.receive({
    method: "thread/started",
    params: {
      thread: {
        id: "detail-v2",
        parentThreadId: "unrelated-parent",
        cwd: remote.project,
      },
    },
  })
  expect(second.snapshot()).toBeNull()
  expect(notifications).toBe(2)
})

test("limits concurrent verified feeds and releases capacity on close", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !remote.controller.snapshot().busy)
  const feeds = []
  for (let i = 0; i < 8; i++)
    feeds.push(
      await remote.controller.watchSubagent(
        "remote-thread",
        "detail-v2",
        () => {},
      ),
    )
  await expect(
    remote.controller.watchSubagent("remote-thread", "detail-v2", () => {}),
  ).rejects.toThrow("Too many subagent feeds")
  feeds[0].close()
  const replacement = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {},
  )
  expect(replacement.snapshot()?.revision).toBe(0)
  replacement.close()
  for (const feed of feeds) feed.close()
})

test("rejects unknown children, wrong parent and cwd before reading history; unsupported is unavailable", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !remote.controller.snapshot().busy)
  await expect(
    remote.controller.readSubagent("foreign-parent", "detail-v2"),
  ).rejects.toThrow("Unknown subagent")
  await expect(
    remote.controller.readSubagent("remote-thread", "foreign-child"),
  ).rejects.toThrow("Unknown subagent")
  await expect(
    remote.controller.readSubagent("remote-thread", "detail-wrong-parent"),
  ).rejects.toThrow("mismatch")
  await expect(
    remote.controller.readSubagent("remote-thread", "detail-wrong-cwd"),
  ).rejects.toThrow("mismatch")
  const missing = await remote.controller.readSubagent(
    "remote-thread",
    "detail-missing",
  )
  expect(missing.reason).toBe("metadata_unavailable")
  expect(missing.messages).toEqual([])
  const ephemeral = await remote.controller.readSubagent(
    "remote-thread",
    "detail-ephemeral",
  )
  expect(ephemeral.reason).toBe("history_unavailable")
  const before = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(before).not.toContain("thread/items/list")
  const unsupported = await remote.controller.readSubagent(
    "remote-thread",
    "detail-unsupported",
  )
  expect(unsupported.reason).toBe("history_unavailable")
  // A valid first metadata check is not enough if child cwd changes during reading.
  await expect(
    remote.controller.readSubagent("remote-thread", "detail-moved"),
  ).rejects.toThrow("mismatch")
})

test("discards an oversized known child read and preserves subsequent parent events", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details-hold",
    undefined,
    undefined,
    "agents",
  )
  await until(() =>
    remote.controller.snapshot().subagents.some((a) => a.id === "detail-big"),
  )
  expect(remote.controller.snapshot().busy).toBe(true)
  const detail = await remote.controller.readSubagent(
    "remote-thread",
    "detail-big",
  )
  expect(detail.available).toBe(false)
  expect(detail.reason).toBe("history_too_large")
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "PARENT_SURVIVED",
  )
  expect(remote.controller.snapshot().error).toBeNull()
  expect(
    (await remote.controller.readSubagent("remote-thread", "detail-v2"))
      .available,
  ).toBe(true)
})

test("timeout never kills parent; late oversized child reply is consumed before new detail", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details-hold",
    undefined,
    undefined,
    "agents",
  )
  await until(() =>
    remote.controller
      .snapshot()
      .subagents.some((a) => a.id === "detail-timeout"),
  )
  const pending = remote.controller.readSubagent(
    "remote-thread",
    "detail-timeout",
  )
  await expect(
    remote.controller.readSubagent("remote-thread", "detail-v2"),
  ).rejects.toThrow("in progress")
  const result = await pending
  expect(result.reason).toBe("read_timeout")
  expect(remote.controller.snapshot().busy).toBe(true)
  // Distinct read-only resource IDs can proceed through bounded slots even
  // while the timed-out oversized result is still draining. A late result
  // must not be applied to a different child or kill the native parent.
  expect(
    (await remote.controller.readSubagent("remote-thread", "detail-v2"))
      .available,
  ).toBe(true)
  // The fixture deliberately delays a 17 MiB response. Allow time for its
  // serialization and drain under root parallel-suite load.
  await until(() => !remote.controller.snapshot().busy, 3500)
  expect(remote.controller.snapshot().error).toBeNull()
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "PARENT_SURVIVED",
  )
  expect(
    (await remote.controller.readSubagent("remote-thread", "detail-v2"))
      .available,
  ).toBe(true)
}, 12000)

test("a delayed child response remains explicitly bound to its parent across other view selections", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !remote.controller.snapshot().busy)
  const pending = remote.controller.readSubagent(
    "remote-thread",
    "detail-delay",
  )
  const observed = pending.then(
    (detail) => detail,
    (error: unknown) => String(error),
  )
  for (let i = 0; i < 100; i++) {
    const calls = await readFile(
      join(remote.project, "fixture-rpc.log"),
      "utf8",
    )
    if (calls.includes("thread/items/list")) break
    await Bun.sleep(10)
  }
  const otherDraft = await remote.controller.createThread("p")
  expect(remote.controller.snapshot(otherDraft).subagents).toEqual([])
  await remote.controller.selectThread("remote-thread")
  expect(await observed).toMatchObject({
    parentThreadId: "remote-thread",
    agent: { id: "detail-delay" },
    available: true,
  })
  expect(
    (await remote.controller.readSubagent("remote-thread", "detail-v2"))
      .available,
  ).toBe(true)
})

test("revoked parent project blocks a delayed child response", async () => {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
  })
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !remote.controller.snapshot().busy)
  const pending = remote.controller.readSubagent(
    "remote-thread",
    "detail-delay",
  )
  const observed = pending.then(
    () => "unexpected",
    (error: unknown) => String(error),
  )
  for (let i = 0; i < 100; i++) {
    const calls = await readFile(
      join(remote.project, "fixture-rpc.log"),
      "utf8",
    )
    if (calls.includes("thread/items/list")) break
    await Bun.sleep(10)
  }
  allow = false
  expect(await observed).toContain("Unknown subagent")
  expect(remote.controller.snapshot().subagents).toEqual([])
})
