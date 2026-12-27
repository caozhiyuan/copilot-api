import { createHash } from "node:crypto"
import type { Question } from "../composer"
import { truncationSuffix } from "../subagent-history"
import type { Message, RecordValue } from "./codex-types"
import { object, string, array } from "./codex-values"

export const MAX_TEXT = 64 * 1024
const MAX_COMMAND_TEXT = 4096
export const MAX_MESSAGES = 200
export const MAX_SUBAGENT_MESSAGES = 50
export const MAX_SUBAGENT_MESSAGE_TEXT = 16 * 1024
export const MAX_SUBAGENT_TRANSCRIPT = 128 * 1024
export const MAX_TRANSCRIPT = 2 * 1024 * 1024
export function clip(value: string, limit = MAX_TEXT): string {
  if (value.length <= limit) return value
  const last = value.charCodeAt(limit - 1)
  const end = last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit
  return value.slice(0, end) + truncationSuffix
}

export function clipLiveText(value: string): string {
  if (Buffer.byteLength(value) <= MAX_SUBAGENT_MESSAGE_TEXT) return value
  const bytes = Buffer.from(value)
  let end = MAX_SUBAGENT_MESSAGE_TEXT - Buffer.byteLength(truncationSuffix)
  // Exclude the entire last code point when the byte budget splits it.
  while ((bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString("utf8", 0, end) + truncationSuffix
}
// Labels are not arbitrary arguments: reject control characters, markup,
// URLs, assignments and common credential shapes; never echo rejected input.
function credentialLikeLabel(name: string): boolean {
  if (
    /(?:^|[._-])(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[A-Za-z0-9]|AKIA[A-Z0-9])/i.test(
      name,
    )
  )
    return true
  // Reject long, uninterrupted mixed alphanumeric values as potential keys.
  return (name.match(/[A-Za-z0-9]{24,}/g) ?? []).some(
    (part) => /[0-9]/.test(part) && /[A-Za-z]/.test(part),
  )
}

function safeToolIdentifier(value: unknown): string | null {
  const name = string(value)
  return (
      /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/.test(name) && !credentialLikeLabel(name)
    ) ?
      name
    : null
}

function safeFileBasename(value: unknown): string | null {
  const path = string(value)
  if (
    path.includes("://")
    || [...path].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    return null
  const name = path.split(/[\\/]/).pop() ?? ""
  if (
    !/^[A-Za-z0-9_.-]{1,64}$/.test(name)
    || name === "."
    || name === ".."
    || credentialLikeLabel(name)
  )
    return null
  return name
}

export function toolSummary(item: RecordValue): string {
  const status = string(item.status)
  const knownStatus = [
    "inProgress",
    "completed",
    "failed",
    "declined",
  ].includes(status)
  const label =
    item.type === "commandExecution" ? "Command execution"
    : item.type === "fileChange" ? "File change"
    : item.type === "mcpToolCall" ? "MCP tool"
    : "Dynamic tool"
  const lines = [label + (knownStatus ? ": " + status : "")]
  if (item.type === "commandExecution") {
    // Match the parent conversation: show exactly the reported command text,
    // including arguments, without substituting parsed actions or raw output.
    const command = string(item.command)
    if (command) lines.push(clip(command, MAX_COMMAND_TEXT))
  } else if (item.type === "fileChange") {
    const changes = array(item.changes)
    const names: string[] = []
    let omitted = changes.length > 5
    for (const change of changes.slice(0, 5)) {
      const name = safeFileBasename(object(change).path)
      if (name) {
        if (!names.includes(name)) names.push(name)
      } else omitted = true
    }
    if (names.length) lines.push(names.join(", ") + (omitted ? ", …" : ""))
  } else {
    const server =
      item.type === "mcpToolCall" ? safeToolIdentifier(item.server) : null
    const tool = safeToolIdentifier(item.tool)
    if (server || tool) lines.push([server, tool].filter(Boolean).join(" / "))
  }
  const metrics: string[] = []
  if (
    item.type === "commandExecution"
    && typeof item.exitCode === "number"
    && Number.isSafeInteger(item.exitCode)
    && Math.abs(item.exitCode) <= 0x7fffffff
  )
    metrics.push("Exit " + item.exitCode)
  if (
    typeof item.durationMs === "number"
    && Number.isSafeInteger(item.durationMs)
    && item.durationMs >= 0
  )
    metrics.push(item.durationMs + " ms")
  if (metrics.length) {
    // Keep command metrics on the trusted heading, not a trailing line that
    // could be indistinguishable from part of an arbitrary multiline command.
    if (item.type === "commandExecution")
      lines[0] += " · " + metrics.join(" · ")
    else lines.push(metrics.join(" · "))
  }
  return lines.join("\n")
}

export function userMessageText(value: unknown): string {
  return array(value)
    .flatMap((part) => {
      const content = object(part)
      if (["image", "localImage", "imageRef"].includes(string(content.type)))
        return ["[Image]"]
      return content.type === "text" ? [string(content.text)] : []
    })
    .join("\n")
}

// Project only the existence of a completed native reasoning item. The
// original ID, summaries and contents never leave the server. Saved history
// must explicitly report a completion timestamp; a reasoning item alone does
// not prove that it finished.
export function completedThought(
  item: RecordValue,
  observed = false,
): Message | undefined {
  const id = string(item.id)
  if (
    item.type !== "reasoning"
    || !id
    || id.length > 128
    || (!observed
      && !(
        typeof item.completedAtMs === "number"
        && Number.isSafeInteger(item.completedAtMs)
        && item.completedAtMs > 0
      ))
  )
    return undefined
  return {
    id: "thought:" + createHash("sha256").update(id).digest("hex"),
    role: "status",
    text: "Thought",
  }
}

export function historyMessages(
  items: unknown[],
  delegationParentId?: string,
): Message[] {
  const messages: Message[] = []
  let size = 0
  for (const value of items) {
    const item = object(value)
    const thought = completedThought(item)
    const id = thought?.id ?? string(item.id)
    if (!id || id.length > 128) continue
    let role: Message["role"]
    let text: string
    switch (item.type) {
      case "reasoning":
        if (!thought) continue
        role = thought.role
        text = thought.text
        break
      case "userMessage":
        role = "user"
        text = userMessageText(item.content)
        break
      case "agentMessage":
        role = "assistant"
        text = string(item.text)
        break
      case "plan":
        role = "status"
        if (!string(item.text)) continue
        text = "Plan: " + string(item.text)
        break
      case "functionCallOutput": {
        // Explicit native V2 delegation may carry the parent-issued task in
        // an envelope. Show only its input, never source metadata or tool results.
        if (
          !delegationParentId
          || item.kind !== "delegation"
          || item.isSteer === true
          || typeof item.output !== "string"
        )
          continue
        const match =
          /^<codex_delegation>\s*<source_thread_id>([^<]+)<\/source_thread_id>\s*<input>([\s\S]*)<\/input>\s*<\/codex_delegation>$/.exec(
            item.output.trim(),
          )
        if (!match || match[1] !== delegationParentId) continue
        role = "user"
        text = match[2].trim()
        break
      }
      case "commandExecution":
      case "fileChange":
      case "mcpToolCall":
      case "dynamicToolCall": {
        // Display bounded shell command text and safe labels only; never
        // echo raw tool results, diffs, output, or non-shell tool payloads.
        role = "tool"
        text = toolSummary(item)
        break
      }
      default:
        continue
    }
    if (!text) continue
    const message = { id, role, text: clip(text, MAX_SUBAGENT_MESSAGE_TEXT) }
    messages.push(message)
    size += message.text.length
    while (
      messages.length > MAX_SUBAGENT_MESSAGES
      || size > MAX_SUBAGENT_TRANSCRIPT
    ) {
      size -= messages.shift()?.text.length ?? 0
    }
  }
  return messages
}

export function parseQuestions(value: unknown): Question[] | null {
  const items = array(value)
  if (
    !items.length
    || items.length > 8
    || JSON.stringify(items).length > MAX_TEXT
  )
    return null
  const questions: Question[] = []
  for (const item of items) {
    const q = object(item)
    const id = string(q.id)
    const question = string(q.question)
    if (
      !id
      || !question
      || q.isSecret !== false
      || questions.some((entry) => entry.id === id)
      || (q.options != null && !Array.isArray(q.options))
    )
      return null
    const options = array(q.options).map((value) => ({
      label: string(object(value).label),
      description: string(object(value).description),
    }))
    if (options.length > 16 || options.some((o) => !o.label)) return null
    questions.push({ id, question, options, isOther: q.isOther === true })
  }
  return questions
}
