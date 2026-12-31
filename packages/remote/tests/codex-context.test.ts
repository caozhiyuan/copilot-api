import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("reports latest real context instead of cumulative tokens and canonical compaction without duplicates", async () => {
  await remote.controller.createThread("p")
  expect(remote.controller.snapshot().contextUsage).toBeNull()
  await remote.controller.send(
    remote.draftId(),
    "context",
    undefined,
    undefined,
    "ctx",
  )
  await until(() => !remote.controller.snapshot().busy)
  const snapshot = remote.controller.snapshot()
  expect(snapshot.contextUsage).toEqual({
    usedTokens: 35000,
    windowTokens: 400000,
  })
  expect(snapshot.messages.filter((m) => m.id === "compact-item")).toEqual([
    {
      id: "compact-item",
      role: "status",
      text: "Context compaction completed",
    },
  ])
  expect(
    snapshot.messages.filter((m) => m.text.includes("ompact")),
  ).toHaveLength(1)

  // Unknown context window and a legitimate zero token event remain distinct.
  await remote.controller.send(
    "remote-thread",
    "context-null",
    undefined,
    undefined,
    "ctx-null",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().contextUsage).toEqual({
    usedTokens: 0,
    windowTokens: null,
  })
  // Do not cap or fabricate percentages when upstream reports above-window use.
  await remote.controller.send(
    "remote-thread",
    "context-overflow",
    undefined,
    undefined,
    "ctx-over",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().contextUsage).toEqual({
    usedTokens: 410000,
    windowTokens: 400000,
  })
})

test("compaction start updates only once and confirms interruption or missing completion accurately", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "context-pending",
    undefined,
    undefined,
    "ctx",
  )
  await until(() =>
    remote.controller
      .snapshot()
      .messages.some((m) => m.text === "Compacting context…"),
  )
  expect(
    remote.controller
      .snapshot()
      .messages.filter((m) => m.id === "pending-compact"),
  ).toHaveLength(1)
  expect(remote.controller.snapshot().compacting).toBe(true)
  await expect(remote.controller.interrupt("remote-thread")).rejects.toThrow()
  // The CLI may still interrupt the native operation.
  remote.injectNative("remote-thread", "turn/completed", {
    turn: { id: "turn", status: "interrupted" },
  })
  await until(() => !remote.controller.snapshot().busy)
  expect(
    remote.controller
      .snapshot()
      .messages.find((m) => m.id === "pending-compact")?.text,
  ).toBe("Context compaction interrupted")
  await remote.controller.send(
    "remote-thread",
    "context-failed",
    undefined,
    undefined,
    "ctx-failed",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(
    remote.controller
      .snapshot()
      .messages.find((m) => m.id === "pending-compact")?.text,
  ).toBe("Context compaction ended without confirmation")
})

test("connection failure ends pending compaction without claiming a compression result", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "context-disconnected",
    undefined,
    undefined,
    "ctx",
  )
  await until(() => !!remote.controller.snapshot().error)
  expect(
    remote.controller
      .snapshot()
      .messages.find((m) => m.id === "pending-compact")?.text,
  ).toBe("Context compaction ended without confirmation")
  expect(remote.controller.snapshot().busy).toBe(false)
})

test("owned resume restores pre-response context event and historical compaction; switch/draft/archive reset usage", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "context",
    undefined,
    undefined,
    "ctx",
  )
  await until(() => !remote.controller.snapshot().busy)
  await remote.controller.createThread("p")
  expect(remote.controller.snapshot().contextUsage).toBeNull()
  await remote.controller.close()
  await remote.startController()
  await remote.controller.selectThread("remote-thread")
  expect(remote.controller.snapshot().contextUsage).toEqual({
    usedTokens: 35000,
    windowTokens: 400000,
  })
  expect(
    remote.controller.snapshot().messages.find((m) => m.id === "compact-item")
      ?.text,
  ).toBe("Context compaction completed")
  await remote.controller.archiveThread("remote-thread")
  expect(remote.controller.snapshot().contextUsage).toBeNull()
})

test("history import buffers only verified native resume context and discards failed import context", async () => {
  await remote.controller.createThread("p")
  await remote.controller.listHistory("p")
  await expect(
    remote.controller.resumeHistory("p", "history-resume-fail"),
  ).rejects.toThrow()
  expect(remote.controller.snapshot().contextUsage).toBeNull()
  await remote.controller.resumeHistory("p", "history-desktop")
  expect(remote.controller.snapshot().contextUsage).toEqual({
    usedTokens: 12345,
    windowTokens: 400000,
  })
  await remote.controller.createThread("p")
  expect(remote.controller.snapshot().contextUsage).toBeNull()
})

test("resuming oversized history shrinks the page, preserves order and restores model settings", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "large-history",
    "m",
    "high",
    "1",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().activeModel).toBe("m")
  expect(remote.controller.snapshot().activeEffort).toBe("high")
  await remote.controller.createThread("p")
  expect(remote.controller.snapshot().activeModel).toBeNull()
  expect(remote.controller.snapshot().activeEffort).toBeNull()
  // A cached live view does not re-read history on every switch. Restart to
  // force the bounded native history read and preserve this regression.
  await remote.controller.close()
  await remote.startController()
  await remote.controller.selectThread("remote-thread")
  const state = remote.controller.snapshot()
  expect(state.messages.map((m) => m.text)).toEqual([
    "Saved reply",
    "Latest reply",
  ])
  expect(state.activeModel).toBe("m")
  expect(state.activeEffort).toBe("high")
  expect(state.error).toBeNull()
  await remote.controller.send(
    "remote-thread",
    "Continue",
    undefined,
    "high",
    "2",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "Continue",
  )
}, 10000)

test("manual compact is idle-only and uses the native item lifecycle", async () => {
  await remote.controller.createThread("p")
  await expect(remote.controller.compact(remote.draftId())).rejects.toThrow()
  await remote.controller.send(
    remote.draftId(),
    "reject-compact",
    undefined,
    undefined,
    "1",
  )
  await until(() => !remote.controller.snapshot().busy)
  const id = "remote-thread"
  await expect(remote.controller.compact(id)).rejects.toThrow()
  expect(remote.controller.snapshot().busy).toBe(false)
  await remote.controller.send(id, "hello", undefined, undefined, "2")
  await until(() => !remote.controller.snapshot().busy)
  const finishCompact = async () => {
    expect(remote.controller.snapshot(id).activeTurnId).toBeNull()
    await writeFile(join(remote.project, id + "-compact-start"), "")
    await until(() =>
      remote.controller
        .snapshot(id)
        .messages.some(
          (m) =>
            m.id.startsWith("manual-turn-") && m.text === "Compacting context…",
        ),
    )
    const snapshot = remote.controller.snapshot(id)
    const item = snapshot.messages.find(
      (m) => m.text === "Compacting context…",
    )!
    const turnId = item.id.slice(0, -"-item".length)
    expect(snapshot.activeTurnId).toBeNull()
    expect(snapshot.busy).toBe(true)
    expect(snapshot.compacting).toBe(true)
    await expect(remote.controller.interrupt(id, turnId)).rejects.toMatchObject(
      {
        code: "stale_turn",
      },
    )
    await writeFile(join(remote.project, id + "-compact-finish"), "")
    await until(() => !remote.controller.snapshot(id).busy)
    expect(
      remote.controller
        .snapshot(id)
        .messages.find((m) => m.id === turnId + "-item")?.text,
    ).toBe("Context compaction completed")
    return turnId
  }
  await remote.controller.compact(id)
  expect(remote.controller.snapshot(id).busy).toBe(true)
  await expect(remote.controller.compact(id)).rejects.toThrow()
  const firstTurn = await finishCompact()
  const other = await remote.parallelTask("parallel-compact")
  await remote.controller.compact(id)
  expect(remote.controller.snapshot(id).busy).toBe(true)
  expect(remote.controller.snapshot(other.id).activeTurnId).toBe(other.turn)
  expect(await finishCompact()).not.toBe(firstTurn)
  expect(remote.controller.snapshot(other.id).busy).toBe(true)
  await remote.controller.interrupt(other.id)
})
