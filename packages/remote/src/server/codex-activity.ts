import type { TurnActivity, RecordValue } from "./codex-types"
import { object, string } from "./codex-values"
import { MAX_MESSAGES } from "./codex-messages"

const reasoningMethods = new Set([
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
])

export function itemLifecycle(method: string): boolean {
  return method === "item/started" || method === "item/completed"
}

export function reasoningEvent(method: string, params: RecordValue): boolean {
  return (
    reasoningMethods.has(method)
    || (itemLifecycle(method) && object(params.item).type === "reasoning")
  )
}

export function activityItemId(method: string, params: RecordValue): string {
  return string(itemLifecycle(method) ? object(params.item).id : params.itemId)
}

// Only track opaque bounded IDs and a coarse phase. Reading, storing or
// exposing reasoning/summary text is intentionally not part of the tracker.
export class TurnActivityTracker {
  private reasoning = new Set<string>()
  private responding = new Set<string>()
  private settled = new Set<string>()

  get phase(): TurnActivity {
    return (
      this.responding.size ? "responding"
      : this.reasoning.size ? "thinking"
      : "working"
    )
  }

  hasSettled(id: string) {
    return this.settled.has(id)
  }

  reset() {
    this.reasoning.clear()
    this.responding.clear()
    this.settled.clear()
  }

  private remember(set: Set<string>, id: string) {
    set.add(id)
    if (set.size > MAX_MESSAGES) set.delete(set.values().next().value!)
  }

  observe(method: string, params: RecordValue): boolean {
    const item = object(params.item)
    const id = activityItemId(method, params)
    if (!id || id.length > 128 || this.hasSettled(id)) return false
    const before = this.phase
    const reasoning = reasoningEvent(method, params)
    const publicText =
      itemLifecycle(method) ?
        item.type === "agentMessage" || item.type === "plan"
      : method === "item/agentMessage/delta" || method === "item/plan/delta"
    if (!reasoning && !publicText) return false
    if (method === "item/completed") {
      this.reasoning.delete(id)
      this.responding.delete(id)
      this.remember(this.settled, id)
    } else if (reasoning) {
      this.remember(this.reasoning, id)
    } else if (string(itemLifecycle(method) ? item.text : params.delta)) {
      this.remember(this.responding, id)
    }
    return this.phase !== before
  }
}
