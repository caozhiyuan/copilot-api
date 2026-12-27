import { expect, test } from "bun:test"
import type { SubagentLiveItem } from "../src/server/codex"
import {
  mergeToolMetrics,
  replayedItems,
  truncationSuffix,
} from "../src/subagent-history"

function live(
  id: string,
  text: string,
  fields: Partial<SubagentLiveItem> = {},
): SubagentLiveItem {
  return {
    id,
    turnId: "turn",
    role: "assistant",
    text,
    complete: true,
    partial: false,
    revision: 1,
    ...fields,
  }
}

test("legacy replay matches synthetic copies one-to-one within the same turn only", () => {
  const first = live("native-a", "OK")
  const second = live("native-b", "OK")
  const messages = [live("item-13", "OK")]
  const legacy = { messages, legacyTurnId: "turn" }
  expect(replayedItems(legacy, [first, second], 1)).toEqual([first])
  expect(replayedItems({ messages }, [first], 1)).toEqual([])
  expect(replayedItems(legacy, [{ ...first, turnId: "next" }], 1)).toEqual([])
  expect(replayedItems(legacy, [{ ...first, role: "user" }], 1)).toEqual([])
  expect(replayedItems(legacy, [first], 0)).toEqual([])
})

test("history settles a missed tool completion without rolling back a newer event", () => {
  const start = live("call", "Command execution: inProgress", {
    role: "tool",
    complete: false,
  })
  const done = live("call", "Command execution: completed", { role: "tool" })
  expect(replayedItems({ messages: [done] }, [start], 1)).toEqual([start])
  expect(replayedItems({ messages: [start] }, [done], 1)).toEqual([])
  expect(
    replayedItems({ messages: [done] }, [{ ...start, revision: 2 }], 1),
  ).toEqual([])
})

test("completed tool replay adds missing metrics and preserves newer live details", () => {
  const text = "Command execution: completed\ngit status --short"
  const summary = live("call", text, { role: "tool" })
  const exit = text + "\nExit 0"
  const time = text + "\n25 ms"
  const full = text + "\nExit 0 · 25 ms"
  const saved = { ...summary, text: full }
  for (const value of [text, exit, time]) {
    const item = { ...summary, text: value }
    expect(replayedItems({ messages: [saved] }, [item], 1)).toEqual([item])
    expect(replayedItems({ messages: [item] }, [saved], 1)).toEqual([])
  }
  expect(mergeToolMetrics("Command execution: completed", full)).toBe(full)
  expect(mergeToolMetrics(exit, "Command execution: completed\n25 ms")).toBe(
    full,
  )
  expect(mergeToolMetrics(exit, time)).toBe(full)
  expect(mergeToolMetrics(time, exit)).toBe(full)
  expect(mergeToolMetrics(full, text + "\nExit -1 · 42 ms")).toBe(full)
  expect(mergeToolMetrics(text, "Command execution: failed\nExit 1")).toBe(text)
  expect(mergeToolMetrics(text, text + "\nunknown")).toBe(text)
  expect(mergeToolMetrics(text, text)).toBe(text)
  expect(replayedItems({ messages: [saved] }, [summary], 0)).toEqual([])
})

test("a bounded history drops older overlay entries and preserves the live tail", () => {
  const older = live("a", "old")
  const first = live("b", "first")
  const last = live("c", "last")
  const tail = live("d", "newer")
  expect(
    replayedItems({ messages: [first, last] }, [older, first, last, tail], 1),
  ).toEqual([older, first, last])
})

test("a full reply replaces its clipped UTF-8 preview but a stale history prefix does not", () => {
  const text = "我".repeat(6000) + "END"
  const history = { messages: [live("one", text)] }
  const preview = live("one", text.slice(0, 5450) + truncationSuffix)
  expect(replayedItems(history, [preview], 1)).toEqual([preview])
  expect(
    replayedItems({ messages: [live("one", "我")] }, [preview], 1),
  ).toEqual([])
  const suffix = live("one", "END", { partial: true, complete: false })
  expect(replayedItems(history, [suffix], 1)).toEqual([suffix])
  const newer = live("one", text + " newer")
  expect(replayedItems(history, [newer], 1)).toEqual([])
})
