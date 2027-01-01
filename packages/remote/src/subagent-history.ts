import type { SubagentDetail, SubagentLiveItem } from "./server/codex"

export const truncationSuffix = "\n[… display truncated]"

// Shell commands can contain arbitrary multiline text. Their metrics are in
// the server-generated heading, never parsed out of the command itself.
function splitToolSummary(text: string) {
  const heading = text.split("\n", 1)[0]
  const command =
    heading === "Command execution" || heading.startsWith("Command execution: ")
  const metrics =
    command ?
      / · (?:(Exit -?\d+)(?: · (\d+ ms))?|(\d+ ms))$/.exec(heading)
    : /\n(?:(Exit -?\d+)(?: · (\d+ ms))?|(\d+ ms))$/.exec(text)
  return {
    body:
      !metrics ? text
      : command ? heading.slice(0, metrics.index) + text.slice(heading.length)
      : text.slice(0, metrics.index),
    exit: metrics?.[1],
    duration: metrics?.[2] ?? metrics?.[3],
    command,
  }
}

export function mergeToolMetrics(live: string, history: string) {
  // Web search has no native timing metrics. A query like "250 ms" is
  // public search text, not a duration to merge from a saved tool summary.
  if (/^Web search(?:[:\n]|$)/.test(live)) return live
  const current = splitToolSummary(live)
  const saved = splitToolSummary(history)
  // One source may have the status line but no command summary.
  if (current.body.split("\n", 1)[0] !== saved.body.split("\n", 1)[0])
    return live
  const body = current.body.includes("\n") ? current.body : saved.body
  const metrics = [
    current.exit ?? saved.exit,
    current.duration ?? saved.duration,
  ].filter(Boolean)
  if (!metrics.length) return live
  if (current.command) {
    const heading = body.split("\n", 1)[0]
    return heading + " · " + metrics.join(" · ") + body.slice(heading.length)
  }
  return body + "\n" + metrics.join(" · ")
}

function matchesText(item: SubagentLiveItem, text: string) {
  if (text === item.text) return true
  if (item.role === "tool" && item.complete)
    return mergeToolMetrics(item.text, text) === text
  if (item.text.endsWith(truncationSuffix)) {
    const prefix = item.text.slice(0, -truncationSuffix.length)
    return item.partial ? text.includes(prefix) : text.startsWith(prefix)
  }
  return item.partial ?
      text.endsWith(item.text)
    : !item.complete && text.startsWith(item.text)
}

// Retire only revisions already visible when this read began. A history page
// can still be behind the live stream even after a turn completion.
export function replayedItems(
  detail: Pick<SubagentDetail, "messages" | "legacyTurnId">,
  items: SubagentLiveItem[],
  watermark: number,
) {
  const { messages, legacyTurnId } = detail
  const persisted = new Map(messages.map((message) => [message.id, message]))
  const claimed = new Set(items.map((item) => item.id))
  const replayed: SubagentLiveItem[] = []
  for (const item of items) {
    if (item.revision > watermark) continue
    let match = persisted.get(item.id)
    // Legacy history reconstructs user and assistant IDs. Consume each
    // synthetic copy at most once, never across turns or in paginated history.
    if (
      !match
      && legacyTurnId
      && item.turnId === legacyTurnId
      && (item.role === "assistant" || item.role === "user")
      && item.text
    ) {
      match = messages.find(
        (message) =>
          message.role === item.role
          && /^item-\d+$/.test(message.id)
          && !claimed.has(message.id)
          && matchesText(item, message.text),
      )
    }
    if (
      !match
      || match.role !== item.role
      || match.imageStatus !== item.imageStatus
      || match.generatedImage !== item.generatedImage
    )
      continue
    claimed.add(match.id)
    if (match === messages[0]) {
      // Older entries fell off the bounded page. Do not append them as new.
      for (const older of items) {
        if (older === item) break
        if (older.revision <= watermark && !persisted.has(older.id))
          replayed.push(older)
      }
    }
    if (
      (item.role === "tool" && !item.complete)
      || !item.text
      || matchesText(item, match.text)
    )
      replayed.push(item)
  }
  return replayed
}
