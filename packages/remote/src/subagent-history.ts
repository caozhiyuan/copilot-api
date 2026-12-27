import type { SubagentDetail, SubagentLiveItem } from "./server/codex"

export const truncationSuffix = "\n[… display truncated]"

function matchesText(item: SubagentLiveItem, text: string) {
  if (text === item.text) return true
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
    if (!match || match.role !== item.role) continue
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
