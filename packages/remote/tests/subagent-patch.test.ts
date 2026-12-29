import { expect, test } from "bun:test"
import type { SubagentLiveUpdate } from "../src/server/codex"
import { applySubagentPatch, subagentPatch } from "../src/subagent-patch"

const base: SubagentLiveUpdate = {
  parentThreadId: "parent",
  childId: "child",
  revision: 2,
  settled: 0,
  activity: "responding",
  items: [
    {
      id: "cmd",
      role: "tool",
      text: "Running",
      partial: false,
      complete: false,
      revision: 1,
    },
    {
      id: "reply",
      role: "assistant",
      text: "Hi 👋",
      partial: true,
      complete: false,
      revision: 2,
    },
  ],
}

test("child patches update individual tools and text, append new items and clear settled activity", () => {
  const [tool, reply] = base.items
  const next: SubagentLiveUpdate = {
    ...base,
    revision: 6,
    items: [
      { ...tool, text: "Done", complete: true, revision: 3 },
      {
        ...reply,
        text: "Hi 👋 again",
        partial: false,
        complete: true,
        revision: 4,
      },
      { ...reply, id: "new", text: "New message", revision: 6 },
    ],
  }
  const patch = subagentPatch(base, next)!
  expect(patch.items[1]).toMatchObject({ append: " again", offset: 5 })
  expect(applySubagentPatch(base, patch)).toEqual(next)
  expect(base.items[1].text).toBe("Hi 👋")
  const settled = { ...next, revision: 7, settled: 1 }
  delete settled.activity
  const status = subagentPatch(next, settled)!
  expect(status.items).toEqual([])
  expect(applySubagentPatch(next, status)).toEqual(settled)
})

test("child truncation, reordered IDs, scope changes and missing deltas require a fresh baseline", () => {
  const [tool, reply] = base.items
  const next = {
    ...base,
    revision: 3,
    items: [tool, { ...reply, text: "Hi 👋!", revision: 3 }],
  }
  expect(subagentPatch(base, { ...next, items: [reply] })).toBeNull()
  expect(subagentPatch(base, { ...next, items: [reply, tool] })).toBeNull()
  expect(subagentPatch(base, { ...next, childId: "other" })).toBeNull()
  const patch = subagentPatch(base, next)!
  expect(applySubagentPatch(undefined, patch)).toBeNull()
  expect(applySubagentPatch(next, patch)).toBeNull()
  expect(
    applySubagentPatch(base, { ...patch, parentThreadId: "other" }),
  ).toBeNull()
  expect(applySubagentPatch(base, { ...patch, baseRevision: 1 })).toBeNull()
  expect(applySubagentPatch({ ...base, items: [tool] }, patch)).toBeNull()
  expect(
    applySubagentPatch(
      { ...base, items: [tool, { ...reply, text: "Hi" }] },
      patch,
    ),
  ).toBeNull()
})
