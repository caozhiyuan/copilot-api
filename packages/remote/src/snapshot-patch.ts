import type { Snapshot } from "./server/codex"

type Message = Snapshot["messages"][number]
type MessageChange =
  | { index: number; message: Message }
  | { index: number; id: string; offset: number; append: string }

// Sequence numbers are local to one stream and restart at each full state.
export type SnapshotPatch = {
  threadId: string
  sequence: number
  fields?: Partial<Omit<Snapshot, "messages" | "activeThreadId">>
  clearActivity?: true
  messages?: MessageChange[]
}

export function applySnapshotPatch(
  base: Snapshot,
  patch: SnapshotPatch,
  expectedSequence: number,
): Snapshot | null {
  if (
    !base.activeThreadId
    || patch.threadId !== base.activeThreadId
    || patch.sequence !== expectedSequence
  )
    return null
  const messages = patch.messages ? base.messages.slice() : base.messages
  for (const change of patch.messages ?? []) {
    const { index } = change
    if (!Number.isInteger(index) || index < 0 || index > messages.length)
      return null
    const old = messages[index]
    if ("append" in change) {
      if (
        old?.role !== "assistant"
        || old.id !== change.id
        || old.text.length !== change.offset
        || typeof change.append !== "string"
      )
        return null
      messages[index] = { ...old, text: old.text + change.append }
    } else {
      const { message } = change
      if (old && (message.id !== old.id || message.role !== old.role))
        return null
      messages[index] = message
    }
  }
  const next = {
    ...base,
    ...patch.fields,
    activeThreadId: base.activeThreadId,
    messages,
  }
  if (patch.clearActivity) delete next.activity
  return next
}
