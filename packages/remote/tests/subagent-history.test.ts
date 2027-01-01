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

test("image replay requires matching generation status and path even with identical labels", () => {
  const image = live("image", "Artwork", {
    role: "status",
    imageStatus: "completed",
    generatedImage: "/tmp/one.png",
  })
  const detail = { messages: [image] }
  expect(
    replayedItems(detail, [{ ...image, imageStatus: "generating" }], 1),
  ).toEqual([])
  expect(
    replayedItems(detail, [{ ...image, generatedImage: "/tmp/two.png" }], 1),
  ).toEqual([])
  expect(replayedItems(detail, [{ ...image }], 1)).toEqual([image])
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

test("completed tool replay adds missing metadata without reinterpreting multiline shell text", () => {
  const command = "git status --short\nExit 999 · 99 ms"
  const header = "Command execution: completed"
  const text = header + "\n" + command
  const summary = live("call", text, { role: "tool" })
  const exit = header + " · Exit 0\n" + command
  const time = header + " · 25 ms\n" + command
  const full = header + " · Exit 0 · 25 ms\n" + command
  const saved = { ...summary, text: full }
  for (const value of [text, exit, time]) {
    const item = { ...summary, text: value }
    expect(replayedItems({ messages: [saved] }, [item], 1)).toEqual([item])
    expect(replayedItems({ messages: [item] }, [saved], 1)).toEqual([])
  }
  expect(mergeToolMetrics(header, full)).toBe(full)
  expect(mergeToolMetrics(exit, header + " · 25 ms")).toBe(full)
  expect(mergeToolMetrics(exit, time)).toBe(full)
  expect(mergeToolMetrics(time, exit)).toBe(full)
  expect(
    mergeToolMetrics(full, header + " · Exit -1 · 42 ms\n" + command),
  ).toBe(full)
  expect(mergeToolMetrics(text, "Command execution: failed · Exit 1")).toBe(
    text,
  )
  expect(mergeToolMetrics(text, text + "\nunknown")).toBe(text)
  expect(mergeToolMetrics(text, text)).toBe(text)
  expect(replayedItems({ messages: [saved] }, [summary], 0)).toEqual([])
  // Other tool summaries retain their existing reported duration footer.
  expect(
    mergeToolMetrics(
      "MCP tool: completed\nworkspace / search_files",
      "MCP tool: completed\nworkspace / search_files\n25 ms",
    ),
  ).toBe("MCP tool: completed\nworkspace / search_files\n25 ms")
})

test("a web search query is never reinterpreted as a tool duration", () => {
  const liveText = "Web search: completed\nlatency"
  const savedText = liveText + "\n250 ms"
  expect(mergeToolMetrics(liveText, savedText)).toBe(liveText)
  expect(mergeToolMetrics(savedText, liveText)).toBe(savedText)
  const item = live("search", liveText, { role: "tool" })
  expect(
    replayedItems({ messages: [{ ...item, text: savedText }] }, [item], 1),
  ).toEqual([])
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
