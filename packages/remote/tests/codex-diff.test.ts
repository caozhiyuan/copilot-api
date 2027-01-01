import { expect, test } from "bun:test"
import { setupCodex } from "./fixtures/codex"
import type { Options } from "../src/server/codex-types"
import { parseDiff } from "../web/src/TurnDiff"

const remote = setupCodex()
function update(id: string, turnId: string, diff: string) {
  remote.injectNative(id, "turn/diff/updated", { turnId, diff })
}
function finish(id: string, turn: string) {
  remote.injectNative(id, "turn/completed", {
    turn: { id: turn, status: "completed" },
  })
  return remote.controller.snapshot(id).messages.at(-1)!.id
}

test("only the latest matching aggregate is available after the turn, outside snapshots", async () => {
  const a = await remote.parallelTask("parallel-diff-A")
  const b = await remote.parallelTask("parallel-diff-B")
  update(a.id, a.turn, "+earlier")
  update(a.id, a.turn, "+private")
  update(a.id, b.turn, "+wrong")
  update(b.id, a.turn, "+wrong")
  update(a.id, "", "+wrong")
  expect(remote.controller.snapshot(a.id).diffMessageIds).toEqual([])
  const messageId = finish(a.id, a.turn)
  update(a.id, a.turn, "+late")
  finish(b.id, b.turn)
  const snapshot = remote.controller.snapshot(a.id)
  expect(snapshot.diffMessageIds).toEqual([messageId])
  expect(JSON.stringify(snapshot)).not.toContain("private")
  expect(remote.controller.snapshot(b.id).diffMessageIds).toEqual([])
  expect(await remote.controller.readDiff(a.id, messageId)).toBe("+private")
  await expect(remote.controller.readDiff(b.id, messageId)).rejects.toThrow()
  await expect(remote.controller.readDiff(a.id, "other")).rejects.toThrow()
})

test("clear reverted diffs, reject oversized replacements and bound the per-thread cache", async () => {
  const { id, turn } = await remote.parallelTask("parallel-revert")
  update(id, turn, "+before")
  update(id, turn, "")
  finish(id, turn)
  for (const [i, diff] of ["x".repeat(262145), "+\n".repeat(5001)].entries()) {
    const next = "large-" + i
    remote.injectNative(id, "turn/started", { turn: { id: next } })
    update(id, next, "+small")
    update(id, next, diff)
    finish(id, next)
    expect(remote.scopedTexts(id).at(-1)).toContain("Diff too large")
  }
  expect(remote.controller.snapshot(id).diffMessageIds).toEqual([])
  const ids = []
  for (let i = 0; i < 5; i++) {
    const next = "turn-" + i
    remote.injectNative(id, "turn/started", { turn: { id: next } })
    update(id, next, i === 0 ? "+\n".repeat(5000) : "+" + i)
    ids.push(finish(id, next))
    if (!i) expect(remote.controller.snapshot(id).diffMessageIds).toEqual(ids)
  }
  expect(remote.controller.snapshot(id).diffMessageIds).toEqual(ids.slice(1))
  await expect(remote.controller.readDiff(id, ids[0])).rejects.toThrow()
  expect(await remote.controller.readDiff(id, ids[4])).toBe("+4")
  for (let i = 0; i < 201; i++)
    remote.injectNative(id, "item/completed", {
      item: { id: "m" + i, type: "agentMessage", text: "later" },
    })
  expect(remote.controller.snapshot(id).diffMessageIds).toEqual([])
})

test("revalidate imported project trust before returning a cached diff", async () => {
  await remote.controller.close()
  let trusted = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      trusted ? [{ id: "p", name: "P", path: remote.project }] : [],
  })
  const { id, turn } = await remote.parallelTask("parallel-revoke")
  update(id, turn, "+private")
  const messageId = finish(id, turn)
  trusted = false
  await expect(remote.controller.readDiff(id, messageId)).rejects.toThrow()
  expect(remote.controller.snapshot(id).diffMessageIds).toEqual([])
})

test("shared observers can read an observed CLI turn without taking control", async () => {
  const client = remote.controller as unknown as { options: Options }
  client.options.sharedDaemon = true
  const id = "history-cli"
  await remote.controller.listHistory("p")
  await remote.controller.resumeHistory("p", id)
  remote.injectNative(id, "turn/started", { turn: { id: "cli" } })
  update(id, "cli", "+external")
  const messageId = finish(id, "cli")
  expect(await remote.controller.readDiff(id, messageId)).toBe("+external")
})

test("separate files and count only hunk lines, including lines resembling headers", () => {
  const files = parseDiff(
    [
      "diff --git a/src/my file b/src/my file",
      "--- a/src/my file",
      "+++ b/src/my file",
      "@@ -1 +1 @@",
      "--- old",
      "+++ new",
      "@@ -5 +5,2 @@",
      " context",
      "+added",
      "\\ No newline at end of file",
      "diff --git a/deleted b/deleted",
      "--- a/deleted",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone",
      "diff --git a/old b/new",
      "rename from old",
      "rename to new",
      "diff --git a/image.png b/image.png",
      "Binary files differ",
      "",
    ].join("\r\n"),
  )
  expect(files.map((f) => [f.path, f.added, f.removed])).toEqual([
    ["src/my file", 2, 1],
    ["deleted", 0, 1],
    ["new", 0, 0],
    ["image.png", 0, 0],
  ])
  expect(parseDiff("unknown\u202e")[0].lines[0].text).toBe("unknown\\u202e")
})
