import type { SubagentLiveItem, SubagentLiveUpdate } from "./server/codex"

type TextAppend = Omit<SubagentLiveItem, "text"> & {
  offset: number
  append: string
}

export type SubagentPatch = Omit<SubagentLiveUpdate, "items"> & {
  baseRevision: number
  items: (SubagentLiveItem | TextAppend)[]
}

// Activity can coalesce several native events. Diff against the last public
// frame actually sent on this connection, never against a global revision.
export function subagentPatch(
  base: SubagentLiveUpdate,
  next: SubagentLiveUpdate,
): SubagentPatch | null {
  if (
    base.parentThreadId !== next.parentThreadId
    || base.childId !== next.childId
    || base.revision >= next.revision
    || base.items.length > next.items.length
  )
    return null
  const items: SubagentPatch["items"] = []
  for (const [index, item] of next.items.entries()) {
    const old = base.items[index]
    if (old && (old.id !== item.id || old.role !== item.role)) return null
    if (old?.revision === item.revision) continue
    if (old && item.role === "assistant" && item.text.startsWith(old.text)) {
      const { text, ...fields } = item
      items.push({
        ...fields,
        offset: old.text.length,
        append: text.slice(old.text.length),
      })
    } else items.push(item)
  }
  return { ...next, baseRevision: base.revision, items }
}

export function applySubagentPatch(
  base: SubagentLiveUpdate | undefined,
  patch: SubagentPatch,
): SubagentLiveUpdate | null {
  if (
    !base
    || base.parentThreadId !== patch.parentThreadId
    || base.childId !== patch.childId
    || base.revision !== patch.baseRevision
    || !Number.isSafeInteger(patch.revision)
    || patch.revision <= base.revision
  )
    return null
  const items = new Map(base.items.map((item) => [item.id, item]))
  for (const change of patch.items) {
    const old = items.get(change.id)
    if (old && old.role !== change.role) return null
    if ("append" in change) {
      const { offset, append, ...fields } = change
      if (
        old?.role !== "assistant"
        || old.text.length !== offset
        || typeof append !== "string"
      )
        return null
      items.set(change.id, { ...fields, text: old.text + append })
    } else items.set(change.id, change)
  }
  return {
    parentThreadId: patch.parentThreadId,
    childId: patch.childId,
    revision: patch.revision,
    settled: patch.settled,
    ...(patch.activity && { activity: patch.activity }),
    items: [...items.values()],
  }
}
