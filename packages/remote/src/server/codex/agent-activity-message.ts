import type { Message, RecordValue } from "./types"
import { array, string } from "./values"

const validId = (value: unknown) =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

const actions = {
  spawnAgent: "Spawn agent",
  sendInput: "Send input",
  resumeAgent: "Resume agent",
  wait: "Wait",
  closeAgent: "Close agent",
} as const

const completedActions = {
  spawnAgent: "Spawned agent",
  sendInput: "Sent input",
  resumeAgent: "Resumed agent",
  wait: "Waited",
  closeAgent: "Closed agent",
} as const

// Parent-issued inputs are distinct from child results. Be deliberately
// conservative: never show suspicious inputs, URLs or native envelopes.
function taskPreview(value: unknown): string {
  const text = string(value)
  if (
    !text
    || text.length > 16_384
    || /[<>]|\b[a-z][a-z0-9+.-]*:\/\//i.test(text)
    || /\b(?:bearer|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|secret|password|authorization|private[-_])\b/i.test(
      text,
    )
    || /(?:private[-_]|(?:^|[^A-Za-z0-9])(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[A-Za-z0-9]|AKIA[A-Z0-9]))/i.test(
      text,
    )
    || /(?:^|\s)(?:[a-z]:\\|\/(?:home|root|Users|tmp|etc)\/)/i.test(text)
    || (text.match(/[A-Za-z0-9]{24,}/g) ?? []).some(
      (part) => /[0-9]/.test(part) && /[A-Za-z]/.test(part),
    )
    || /[\p{Cc}\p{Cf}]/u.test(text.replace(/[\n\r\t]/g, " "))
  )
    return ""
  const chars = Array.from(text.replace(/\s+/g, " ").trim())
  return chars.length > 160 ?
      chars.slice(0, 159).join("") + "…"
    : chars.join("")
}

const statuses = {
  inProgress: "In progress",
  completed: "Completed",
  failed: "Failed",
  interrupted: "Interrupted",
} as const

const lifecycle = {
  started: "Started agent",
  interacted: "Interacted with agent",
  interrupted: "Interrupted agent",
  completed: "Completed agent",
} as const

// The native TUI omits analytics-only V2 collab calls. V2 activity records
// do not distinguish sendMessage/followupTask or stop/interrupt.
export function agentActivityMessage(
  item: RecordValue,
  ownerThreadId: string,
  started?: boolean,
): Message | undefined {
  const id = string(item.id)
  if (!id || id.length > 128) return
  if (item.type === "collabAgentToolCall") {
    if (!ownerThreadId || item.senderThreadId !== ownerThreadId) return
    const action = string(item.tool)
    const status = string(item.status)
    if (!Object.hasOwn(actions, action) || !Object.hasOwn(statuses, status))
      return
    const receivers = array(item.receiverThreadIds)
    const agentId =
      (
        receivers.length === 1
        && validId(receivers[0])
        && receivers[0] !== ownerThreadId
      ) ?
        string(receivers[0])
      : undefined
    const target =
      receivers.length > 1 ?
        ` (${Math.min(receivers.length, 50)}${receivers.length > 50 ? "+" : ""} agents)`
      : ""
    // Retain only a bounded target list. The current authorized parent snapshot
    // can resolve these IDs to names and links, otherwise show short IDs.
    const waitIds =
      action === "wait" && receivers.length > 1 ?
        [
          ...new Set(
            receivers
              .slice(0, 50)
              .filter(
                (receiver) => validId(receiver) && receiver !== ownerThreadId,
              )
              .map(string),
          ),
        ].slice(0, 8)
      : []
    const summary =
      (
        (action === "spawnAgent" || action === "sendInput")
        && item.promptTruncated !== true
      ) ?
        taskPreview(item.prompt)
      : ""
    const label =
      status === "completed" ?
        completedActions[action as keyof typeof completedActions]
      : actions[action as keyof typeof actions]
        + " · "
        + statuses[status as keyof typeof statuses]
    return {
      id,
      role: "tool",
      text: label + target + (summary ? "\n" + summary : ""),
      agentActivity: status === "inProgress" ? "pending" : "terminal",
      ...(agentId && { agentId, agentLabel: agentId.slice(0, 8) }),
      ...(waitIds.length && {
        agentIds: waitIds,
        agentLabel: waitIds.map((id) => id.slice(0, 8)).join(", "),
      }),
    }
  }
  if (item.type === "subAgentActivity") {
    const kind = string(item.kind)
    const agentId = string(item.agentThreadId)
    if (
      started
      || !ownerThreadId
      || !validId(agentId)
      || agentId === ownerThreadId
      || !Object.hasOwn(lifecycle, kind)
    )
      return
    const name = string(item.agentPath).split("/").filter(Boolean).at(-1)
    // Never include a full native path or any payload field.
    const agentLabel =
      name && /^[a-zA-Z0-9_.-]{1,128}$/.test(name) ? name : agentId.slice(0, 8)
    return {
      id,
      role: "tool",
      text: lifecycle[kind as keyof typeof lifecycle],
      agentActivity: "terminal",
      agentId,
      agentLabel,
    }
  }
}
