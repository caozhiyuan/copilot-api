import type {
  SubagentDetail,
  SubagentLiveItem,
  SubagentLiveUpdate,
} from "../../src/server/codex"
import { mergeToolMetrics, replayedItems } from "../../src/subagent-history"

export type DetailOverlay = {
  base?: SubagentLiveUpdate
  covered: ReadonlyMap<string, number>
}

export function emptyDetailOverlay(): DetailOverlay {
  return { covered: new Map() }
}

// Keep the revisions reconciled by completed reads independent of the SSE
// baseline. A read must never retire native events newer than its watermark.
export function reconcileDetail(
  overlay: DetailOverlay,
  detail: SubagentDetail,
  watermark: number,
): DetailOverlay {
  const covered = new Map(overlay.covered)
  for (const item of replayedItems(
    detail,
    overlay.base?.items ?? [],
    watermark,
  ))
    covered.set(item.id, item.revision)
  while (covered.size > 256) {
    const oldest = covered.keys().next().value
    if (oldest === undefined) break
    covered.delete(oldest)
  }
  return { ...overlay, covered }
}

export function visibleOverlay({ base, covered }: DetailOverlay) {
  return (base?.items ?? []).filter(
    (item) => item.revision > (covered.get(item.id) ?? -1),
  )
}

export function detailMessages(
  detail: SubagentDetail | null,
  overlay: SubagentLiveItem[],
) {
  const rendered = new Map(
    (detail?.available ? detail.messages : []).map((item) => [item.id, item]),
  )
  for (const item of overlay) {
    const saved = rendered.get(item.id)
    const text =
      item.role === "tool" && item.complete && saved?.role === "tool" ?
        mergeToolMetrics(item.text, saved.text)
      : item.text
    rendered.set(item.id, {
      ...item,
      text: item.partial ? "… " + text : text,
    })
  }
  return [...rendered.values()]
}
