import { expect, spyOn, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("interrupts a turn without allowing overlapping turns", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "hold",
    undefined,
    undefined,
    "1",
  )
  await expect(
    remote.controller.send(
      "remote-thread",
      "overlap",
      undefined,
      undefined,
      "2",
    ),
  ).rejects.toThrow()
  await expect(
    remote.controller.archiveThread("remote-thread"),
  ).rejects.toThrow("in progress")
  await remote.controller.interrupt("remote-thread")
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "Turn interrupted",
  )
})

test("steers only the exact native active turn, uses native user item once, and does not start another turn", async () => {
  await remote.controller.createThread("p")
  const draft = remote.draftId()
  expect(remote.controller.snapshot().activeTurnId).toBeNull()
  await expect(
    remote.controller.steer(draft, "turn", "text", "draft"),
  ).rejects.toMatchObject({ code: "unknown_thread" })
  await remote.controller.send(draft, "hold", undefined, undefined, "start")
  expect(remote.controller.snapshot().activeTurnId).toBe("turn")
  await expect(
    remote.controller.steer("remote-thread", "stale", "wrong turn", "wrong"),
  ).rejects.toMatchObject({ code: "stale_turn" })
  await expect(
    remote.controller.steer("child-v1", "turn", "child", "child"),
  ).rejects.toMatchObject({ code: "unknown_thread" })
  await expect(
    remote.controller.steer("remote-thread", "turn", "  ", "empty"),
  ).rejects.toThrow()
  await remote.controller.steer(
    "remote-thread",
    "turn",
    "Continue with this",
    "steer-1",
  )
  await remote.controller.steer(
    "remote-thread",
    "turn",
    "Continue with this",
    "steer-1",
  )
  expect(remote.controller.snapshot().busy).toBe(true)
  expect(remote.controller.snapshot().activeTurnId).toBe("turn")
  expect(
    remote.controller
      .snapshot()
      .messages.filter((m) => m.id === "steered-steer-1"),
  ).toEqual([
    { id: "steered-steer-1", role: "user", text: "Continue with this" },
  ])
  await remote.controller.interrupt("remote-thread")
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().activeTurnId).toBeNull()
  // Lost successful ACK replay is idempotent even after the turn completed.
  await remote.controller.steer(
    "remote-thread",
    "turn",
    "Continue with this",
    "steer-1",
  )
  await expect(
    remote.controller.steer("remote-thread", "turn", "too late", "new-request"),
  ).rejects.toMatchObject({ code: "stale_turn" })
  await remote.controller.send(
    "remote-thread",
    "hold-next",
    undefined,
    undefined,
    "start-next",
  )
  expect(remote.controller.snapshot().activeTurnId).toBe("turn-next")
  await expect(
    remote.controller.steer("remote-thread", "turn", "stale", "new-request"),
  ).rejects.toMatchObject({ code: "stale_turn" })
  await expect(
    remote.controller.steer(
      "remote-thread",
      "turn-next",
      "reused request",
      "steer-1",
    ),
  ).rejects.toMatchObject({ code: "stale_turn" })
  await remote.controller.steer(
    "remote-thread",
    "turn-next",
    "Next turn steer",
    "steer-2",
  )
  const trace = (
    await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  ).split("\n")
  expect(trace.filter((m) => m === "turn/start")).toHaveLength(2)
  expect(trace.filter((m) => m === "turn/steer")).toHaveLength(2)
  expect(trace.filter((m) => m === "turn/interrupt")).toHaveLength(1)
  await remote.controller.interrupt("remote-thread")
})

test("steer preserves pending approval and Stop remains usable before ACK", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "approval",
    undefined,
    undefined,
    "start",
  )
  await until(() => remote.controller.snapshot().approvals.length === 1)
  const approval = remote.controller.snapshot().approvals[0]
  const pending = remote.controller.steer(
    "remote-thread",
    "turn",
    "delayed-ack",
    "steer",
  )
  await until(() =>
    remote.controller.snapshot().messages.some((m) => m.id === "steered-steer"),
  )
  await expect(
    remote.controller.steer("remote-thread", "turn", "delayed-ack", "steer"),
  ).rejects.toMatchObject({ code: "busy" })
  expect(remote.controller.snapshot().approvals).toEqual([approval])
  await remote.controller.approve("remote-thread", approval.id, "accept")
  await until(() => !remote.controller.snapshot().busy)
  await pending
  expect(remote.controller.snapshot().activeTurnId).toBeNull()
  expect(remote.controller.snapshot().approvals).toEqual([])
  await remote.controller.send(
    "remote-thread",
    "hold",
    undefined,
    undefined,
    "second",
  )
  const stopping = remote.controller.steer(
    "remote-thread",
    "turn",
    "delayed-ack",
    "stop",
  )
  await until(() =>
    remote.controller.snapshot().messages.some((m) => m.id === "steered-stop"),
  )
  await remote.controller.interrupt("remote-thread")
  await until(() => !remote.controller.snapshot().busy)
  await stopping
  expect(remote.controller.snapshot().activeTurnId).toBeNull()
  const trace = (
    await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  ).split("\n")
  expect(trace.filter((m) => m === "turn/steer")).toHaveLength(2)
  expect(trace.filter((m) => m === "turn/interrupt")).toHaveLength(1)
})

test("native steer rejection is explicit but ambiguous delivery is never replayed or stops the turn", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "hold",
    undefined,
    undefined,
    "start",
  )
  for (const [text, code] of [
    ["native-stale", "stale_turn"],
    ["native-mismatch", "stale_turn"],
    ["native-compact", "codex_rejected"],
  ] as const) {
    await expect(
      remote.controller.steer("remote-thread", "turn", text, "rejected"),
    ).rejects.toMatchObject({ code })
  }
  await remote.controller.steer("remote-thread", "turn", "accepted", "rejected")
  for (const text of ["native-unknown", "bad-ack"]) {
    await expect(
      remote.controller.steer("remote-thread", "turn", text, text),
    ).rejects.toMatchObject({ code: "dispatch_unknown" })
    await expect(
      remote.controller.steer("remote-thread", "turn", text, text),
    ).rejects.toMatchObject({ code: "dispatch_unknown" })
  }
  expect(remote.controller.snapshot().busy).toBe(true)
  expect(remote.controller.snapshot().activeTurnId).toBe("turn")
  expect(
    remote.controller
      .snapshot()
      .messages.filter((m) => m.id === "steered-native-unknown"),
  ).toHaveLength(1)
  expect(JSON.stringify(remote.controller.snapshot())).not.toContain("PRIVATE_")
  const trace = (
    await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  ).split("\n")
  expect(trace.filter((m) => m === "turn/steer")).toHaveLength(6)
  expect(trace.filter((m) => m === "turn/start")).toHaveLength(1)
  expect(trace).not.toContain("turn/interrupt")
  await remote.controller.interrupt("remote-thread")
})

async function withShortRpcTimeout(run: () => Promise<void>) {
  const originalSetTimeout = globalThis.setTimeout
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((
    ...args: Parameters<typeof setTimeout>
  ) => {
    if (args[1] === 60_000) args[1] = 50
    return originalSetTimeout(...args)
  }) as typeof setTimeout)
  try {
    await run()
  } finally {
    clock.mockRestore()
  }
}

test("late start and compact rejections release only the affected slot", async () => {
  const other = await remote.parallelTask("parallel-A")
  const id = await remote.controller.createThread("p")
  await remote.controller.send(
    id,
    "late-compact",
    undefined,
    undefined,
    "start",
  )
  const thread = remote.controller.snapshot(id).activeThreadId!
  await until(() => !remote.controller.snapshot(thread).busy)
  for (const action of [
    () => remote.controller.compact(thread),
    () =>
      remote.controller.send(
        thread,
        "late-reject",
        undefined,
        undefined,
        "next",
      ),
  ]) {
    await withShortRpcTimeout(async () => {
      await expect(action()).rejects.toMatchObject({ code: "dispatch_unknown" })
    })
    expect(remote.controller.snapshot(thread)).toMatchObject({
      busy: true,
      activeTurnId: null,
      runningCount: 2,
    })
    await until(() => !remote.controller.snapshot(thread).busy)
    expect(remote.controller.snapshot(other.id)).toMatchObject({
      activeTurnId: other.turn,
      runningCount: 1,
    })
  }
  await remote.controller.send(thread, "retry", undefined, undefined, "retry")
  await until(() => !remote.controller.snapshot(thread).busy)
})

for (const text of ["late-accept", "late-start"]) {
  test(text + " restores Stop without releasing a running turn", async () => {
    const draft = await remote.controller.createThread("p")
    await withShortRpcTimeout(async () => {
      await expect(
        remote.controller.send(draft, text, undefined, undefined, text),
      ).rejects.toMatchObject({ code: "dispatch_unknown" })
    })
    if (text === "late-start")
      await until(() => remote.scopedTexts(draft).includes("still running"))
    else
      await until(
        () => remote.controller.snapshot(draft).activeTurnId === "turn",
      )
    expect(remote.controller.snapshot(draft).busy).toBe(true)
    await remote.controller.interrupt("remote-thread", "turn")
    await until(() => !remote.controller.snapshot(draft).busy)
  })
}

test("a timed-out steer ACK leaves the native parent alive and cannot be replayed", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "hold",
    undefined,
    undefined,
    "start",
  )
  const lateAck = spyOn(
    remote.controller as unknown as {
      lateResponse: (message: Record<string, unknown>) => void
    },
    "lateResponse",
  )
  try {
    await withShortRpcTimeout(async () => {
      await expect(
        remote.controller.steer(
          "remote-thread",
          "turn",
          "delayed-ack",
          "timeout",
        ),
      ).rejects.toMatchObject({ code: "dispatch_unknown" })
    })
    expect(remote.controller.snapshot().busy).toBe(true)
    expect(remote.controller.snapshot().activeTurnId).toBe("turn")
    expect(remote.controller.snapshot().error).toBeNull()
    // Wait for the late success ACK to be handled; it is intentionally not
    // treated as a reason to replay.
    await until(() => lateAck.mock.calls.length > 0)
    expect(lateAck.mock.calls[0]?.[0]).toMatchObject({
      result: { turnId: "turn" },
    })
    await expect(
      remote.controller.steer(
        "remote-thread",
        "turn",
        "delayed-ack",
        "timeout",
      ),
    ).rejects.toMatchObject({ code: "dispatch_unknown" })
    expect(
      remote.controller
        .snapshot()
        .messages.filter((m) => m.id === "steered-timeout"),
    ).toHaveLength(1)
    await remote.controller.interrupt("remote-thread")
    await until(() => !remote.controller.snapshot().busy)
    expect(remote.controller.snapshot().activeTurnId).toBeNull()
  } finally {
    lateAck.mockRestore()
  }
})

test("revoked project hides native turn id and prevents steer without stopping an active turn", async () => {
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
    "hold",
    undefined,
    undefined,
    "start",
  )
  expect(remote.controller.snapshot().activeTurnId).toBe("turn")
  allow = false
  await expect(
    remote.controller.steer("remote-thread", "turn", "denied", "steer"),
  ).rejects.toMatchObject({ code: "unknown_thread" })
  expect(remote.controller.snapshot().activeTurnId).toBeNull()
  expect(remote.controller.snapshot().busy).toBe(true)
  expect(remote.controller.snapshot().messages).toEqual([])
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("turn/steer")
  await remote.controller.interrupt("remote-thread")
  await until(() => !remote.controller.snapshot().busy)
})
