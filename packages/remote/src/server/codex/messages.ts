import { createHash } from "node:crypto"
import { maxDetailMessages } from "../../conversation-limits"
import { parseFileReference } from "../../file-preview"
import type { Question } from "../../composer"
import { truncationSuffix } from "../../subagent-history"
import type { Message, RecordValue } from "./types"
import { agentActivityMessage } from "./agent-activity-message"
import { object, string, array } from "./values"

export const MAX_TEXT = 64 * 1024
const MAX_COMMAND_TEXT = 4096
export const MAX_MESSAGES = 200
export { maxDetailMessages as MAX_SUBAGENT_MESSAGES } from "../../conversation-limits"
const MAX_SUBAGENT_MESSAGE_TEXT = 16 * 1024
export const MAX_SUBAGENT_TRANSCRIPT = 128 * 1024
export const MAX_TRANSCRIPT = 2 * 1024 * 1024

export const USAGE_LIMIT_MESSAGE =
  "Usage limit reached. Check your plan, credits, or spending limits, or try again after the limit resets."

const USAGE_LIMIT_CODES = new Set([
  "sessionBudgetExceeded",
  "usageLimitExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "gatewaySpendLimitExceeded",
])

const POLICY_ERROR_MESSAGE = "The request was blocked by the provider's policy."
const CONNECTION_ERROR_MESSAGE =
  "The Codex connection was interrupted. Check the host connection and try again."

const TURN_ERROR_MESSAGES: Record<string, string> = {
  rateLimitExceeded: "Rate limit reached. Wait a moment and try again.",
  contextWindowExceeded:
    "This conversation is too long for the selected model. Compact it or start a new conversation.",
  flexUnavailable:
    "Flex processing is temporarily unavailable. Try again or choose another service tier.",
  serverOverloaded: "The model service is busy. Try again shortly.",
  policyCapacityUnavailable:
    "The model is temporarily unavailable under the current policy. Try again later.",
  modelNotFound:
    "The selected model is unavailable. Choose another model and try again.",
  cyberPolicy: POLICY_ERROR_MESSAGE,
  bioPolicy: POLICY_ERROR_MESSAGE,
  misalignmentPolicyViolation: POLICY_ERROR_MESSAGE,
  inferenceHookDenied: "The workspace denied this request.",
  tooManyDenials: "The turn stopped after too many denied approvals.",
  unauthorized:
    "Codex authorization failed. Check sign-in or provider credentials on the host.",
  badRequest:
    "Codex could not process this request. Check the selected model and settings.",
  sandboxError:
    "The sandbox could not run this turn. Check the sandbox configuration and try again.",
  internalServerError: "Codex encountered an internal error. Try again.",
  threadRollbackFailed:
    "Codex could not roll back the failed turn. Start a new conversation and try again.",
  httpConnectionFailed: CONNECTION_ERROR_MESSAGE,
  responseStreamConnectionFailed: CONNECTION_ERROR_MESSAGE,
  responseStreamDisconnected: CONNECTION_ERROR_MESSAGE,
  responseTooManyFailedAttempts: CONNECTION_ERROR_MESSAGE,
  activeTurnNotSteerable:
    "The active turn changed before the message could be delivered.",
}

function codexErrorCode(error: unknown): string {
  const info = object(error).codexErrorInfo
  if (typeof info === "string") return info
  const variant = object(info)
  const keys = Object.keys(variant)
  if (keys.length !== 1) return ""
  const key = keys[0]
  const status = object(variant[key]).httpStatusCode
  if (status === 429) return "rateLimitExceeded"
  if (status === 401) return "unauthorized"
  return key
}

// Project structured Codex error codes into fixed user-facing text. Raw native
// messages can contain private paths, request details or credentials.
export function turnFailureMessage(error: unknown): string | null {
  const code = codexErrorCode(error)
  if (!code) return null
  if (USAGE_LIMIT_CODES.has(code)) return USAGE_LIMIT_MESSAGE
  return TURN_ERROR_MESSAGES[code] ?? null
}

export function turnStatusText(status: string, error?: unknown) {
  const failure = status === "failed" ? turnFailureMessage(error) : null
  return failure ? "Turn failed · " + failure : "Turn " + status
}

type ImageStatus = NonNullable<Message["imageStatus"]>
const imageLabels: Record<ImageStatus, string> = {
  generating: "Generating image…",
  completed: "Image generated",
  failed: "Image generation failed",
  interrupted: "Image generation interrupted",
  unconfirmed: "Image generation ended without confirmation",
}

export function finishImageGeneration(message: Message, status: string) {
  if (message.role !== "status" || message.imageStatus !== "generating")
    return false
  message.imageStatus =
    status === "interrupted" || status === "failed" ? status : "unconfirmed"
  message.text = imageLabels[message.imageStatus]
  return true
}

// Only completed native items can supply a saved image. Never include raw
// results, inputs, or prompts in the public transcript.
export function imageGenerationMessage(
  item: RecordValue,
  started?: boolean,
): Message | undefined {
  const id = string(item.id)
  if (!id || id.length > 128) return
  const quota = object(item.failure).type === "usageLimitExceeded"
  let imageStatus: ImageStatus
  if (quota || item.status === "failed") imageStatus = "failed"
  else if (
    started
    || item.status === "in_progress"
    || (started === undefined && item.status === "")
  )
    imageStatus = "generating"
  else if (item.status === "completed") imageStatus = "completed"
  else return
  const message: Message = {
    id,
    role: "status",
    imageStatus,
    text: imageLabels[imageStatus] + (quota ? " · " + USAGE_LIMIT_MESSAGE : ""),
  }
  if (imageStatus === "completed") {
    const file = parseFileReference(string(item.savedPath), "generated")
    if (file) message.generatedImage = file.path
  }
  return message
}

export function messageLength(message: Message) {
  return (
    message.text.length
    + (message.generatedImage?.length ?? 0)
    + (message.agentId?.length ?? 0)
    + (message.agentIds?.reduce((size, id) => size + id.length, 0) ?? 0)
    + (message.agentLabel?.length ?? 0)
  )
}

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

// Web search actions are public tool inputs, not result payloads. Keep the
// summary bounded and plain text. URLs are reduced to their origin so URLs
// containing userinfo, private paths or access tokens do not get reproduced.
function safeSearchOrigin(value: unknown): string {
  const url = string(value)
  if (!url || url.length > MAX_COMMAND_TEXT) return ""
  try {
    const parsed = new URL(url)
    if (
      !["http:", "https:"].includes(parsed.protocol)
      || credentialLikeLabel(parsed.hostname)
    )
      return ""
    return clip(parsed.origin, 512)
  } catch {
    return ""
  }
}

function searchText(value: unknown): string {
  const text = clip(string(value), 512)
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .replace(
      /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi,
      (url) => safeSearchOrigin(url) || "[URL omitted]",
    )
  // Do not echo recognizable credentials. Search inputs are otherwise shown
  // to the authorized viewer, as with the native shell command summary.
  if (
    /\b(?:bearer\s+\S+|(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|secret|password|authorization)\s*[:=]\s*\S+)/i.test(
      text,
    )
    || text.split(/[^A-Za-z0-9_.-]+/).some(credentialLikeLabel)
  )
    return "[Sensitive text omitted]"
  return text
}

function webSearchSummary(item: RecordValue, started?: boolean): string {
  // Unlike command/MCP items, the native WebSearchItem has no status. Live
  // lifecycle events establish it; saved items need a recorded completion.
  const completed =
    started === false
    || (started === undefined
      && typeof item.completedAtMs === "number"
      && Number.isSafeInteger(item.completedAtMs)
      && item.completedAtMs > 0)
  const lines = [
    "Web search"
      + (started === true ? ": inProgress"
      : completed ? ": completed"
      : ""),
  ]
  const action = object(item.action)
  if (action.type === "openPage" || action.type === "findInPage") {
    const url = safeSearchOrigin(action.url)
    const label = action.type === "openPage" ? "Open page" : "Find in page"
    lines.push(label + (url ? ": " + url : ""))
    if (action.type === "findInPage") {
      const pattern = searchText(action.pattern)
      if (pattern) lines.push(pattern)
    }
  } else {
    const queries =
      action.type === "search" ?
        [
          ...new Set(
            [action.query, ...array(action.queries).slice(0, 5)]
              .map(searchText)
              .filter(Boolean),
          ),
        ].slice(0, 5)
      : []
    const fallback = !queries.length && searchText(item.query)
    if (queries.length) lines.push(...queries)
    else if (fallback) lines.push(fallback)
  }
  return lines.join("\n")
}

export function toolSummary(item: RecordValue, started?: boolean): string {
  if (item.type === "webSearch") return webSearchSummary(item, started)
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
  {
    delegationParentId,
    ownerThreadId,
    started,
    active = true,
  }: {
    delegationParentId?: string
    ownerThreadId?: string
    started?: boolean
    active?: boolean
  } = {},
): Message[] {
  const messages: Message[] = []
  let size = 0
  function trim() {
    while (
      messages.length > maxDetailMessages
      || size > MAX_SUBAGENT_TRANSCRIPT
    ) {
      size -= messageLength(messages.shift()!)
    }
  }
  function append(message: Message) {
    messages.push(message)
    size += messageLength(message)
    trim()
  }
  for (const value of items) {
    const item = object(value)
    const thought = completedThought(item)
    const id = thought?.id ?? string(item.id)
    if (!id || id.length > 128) continue
    let role: Message["role"]
    let text: string
    switch (item.type) {
      case "collabAgentToolCall":
      case "subAgentActivity": {
        if (!ownerThreadId) continue
        const message = agentActivityMessage(item, ownerThreadId, started)
        if (!message) continue
        const previous = messages.findIndex((entry) => entry.id === message.id)
        if (previous < 0) append(message)
        else if (!(
          message.agentActivity === "pending"
          && messages[previous].agentActivity === "terminal"
        )) {
          const old = messages[previous]
          messages[previous] = message
          size += messageLength(message) - messageLength(old)
          trim()
        }
        continue
      }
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
      case "imageGeneration": {
        const generation = imageGenerationMessage(item, started)
        if (!generation) continue
        if (!active) finishImageGeneration(generation, "")
        append(generation)
        continue
      }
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
      case "dynamicToolCall":
      case "webSearch": {
        // Display bounded native shell/search inputs and safe labels only;
        // never echo raw tool results, diffs, output, or arbitrary payloads.
        role = "tool"
        text = toolSummary(item, started)
        break
      }
      default:
        continue
    }
    if (!text) continue
    append({ id, role, text: clip(text, MAX_SUBAGENT_MESSAGE_TEXT) })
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
