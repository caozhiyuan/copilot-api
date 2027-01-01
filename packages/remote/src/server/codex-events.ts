import { randomUUID } from "node:crypto"
import { parseDiff } from "../turn-diff"
import type { Message, ContextUsage, RecordValue, RpcId } from "./codex-types"
import { object, string, array, rpcId } from "./codex-values"
import {
  MAX_TEXT,
  MAX_MESSAGES,
  MAX_TRANSCRIPT,
  clip,
  toolSummary,
  userMessageText,
  completedThought,
  finishImageGeneration,
  imageGenerationMessage,
  messageLength,
  parseQuestions,
} from "./codex-messages"
import { reasoningEvent, activityItemId } from "./codex-activity"
import type { PendingContextResume, ConversationState } from "./codex-state"
import type { CodexSubagents } from "./codex-subagents"

const APPROVAL_TIMEOUT = 5 * 60_000
const MAX_DIFF_BYTES = 256 * 1024
const MAX_DIFF_LINES = 5000

function parseContextUsage(value: unknown): ContextUsage | null {
  const tokenUsage = object(value)
  // Codex last.totalTokens is the latest context use. Accumulated total is
  // lifetime billing/activity and is not the context window occupancy.
  const usedTokens = object(tokenUsage.last).totalTokens
  const window = tokenUsage.modelContextWindow
  if (
    typeof usedTokens !== "number"
    || !Number.isSafeInteger(usedTokens)
    || usedTokens < 0
  )
    return null
  if (
    window !== null
    && window !== undefined
    && (typeof window !== "number"
      || !Number.isSafeInteger(window)
      || window <= 0)
  )
    return null
  return {
    usedTokens,
    windowTokens: typeof window === "number" ? window : null,
  }
}

type EventHost = {
  state: (id: string) => ConversationState | undefined
  allowedThread: (id: string) => boolean
  changed: (state?: ConversationState) => void
  clearTurn: (
    state: ConversationState,
    status: string,
    turnId?: string,
    error?: unknown,
  ) => void
  pendingResume: (id: string) => PendingContextResume | undefined
  contextResumeAllowed: (pending: PendingContextResume) => boolean
  write: (message: RecordValue) => void
  subagents: CodexSubagents
  sharedDaemon: () => boolean
  canControlTurn: (state: ConversationState) => boolean
}

export class CodexEvents {
  private readonly host: EventHost

  constructor(host: EventHost) {
    this.host = host
  }

  upsert(state: ConversationState, message: Message) {
    const previous = state.messages.findIndex((m) => m.id === message.id)
    if (previous >= 0) state.messages[previous] = message
    else {
      state.messages.push(message)
    }
    let size = state.messages.reduce(
      (total, item) => total + messageLength(item),
      0,
    )
    while (state.messages.length > MAX_MESSAGES || size > MAX_TRANSCRIPT) {
      const removed = state.messages.shift()!
      state.diffs.delete(removed.id)
      size -= messageLength(removed)
    }
  }
  private contextCompaction(
    state: ConversationState,
    id: string,
    started: boolean,
    turnId?: string,
  ) {
    if (id.length > 128) return
    if (started) {
      // Ignore replayed start notifications for an already completed item.
      if (
        state.messages.some(
          (m) => m.id === id && m.text === "Context compaction completed",
        )
      )
        return
      state.pendingCompactions.set(id, turnId || null)
      if (state.pendingCompactions.size > MAX_MESSAGES)
        state.pendingCompactions.delete(
          state.pendingCompactions.keys().next().value!,
        )
      this.upsert(state, { id, role: "status", text: "Compacting context…" })
    } else {
      state.pendingCompactions.delete(id)
      // Completion is the protocol item's lifecycle, not proof of a particular
      // amount of compression (remote compaction may complete as a no-op).
      this.upsert(state, {
        id,
        role: "status",
        text: "Context compaction completed",
      })
    }
  }

  finishPendingItems(
    state: ConversationState,
    turnStatus: string,
    turnId?: string,
  ) {
    // A stopped turn can end without an item/completed notification.
    for (const message of state.messages)
      finishImageGeneration(message, turnStatus)
    for (const [id, itemTurnId] of state.pendingCompactions) {
      this.upsert(state, {
        id,
        role: "status",
        text:
          turnStatus === "interrupted" && turnId && itemTurnId === turnId ?
            "Context compaction interrupted"
          : "Context compaction ended without confirmation",
      })
    }
    state.pendingCompactions.clear()
  }
  item(
    state: ConversationState,
    value: unknown,
    started?: boolean,
    turnId?: string,
  ) {
    const item = object(value)
    const id = string(item.id)
    if (!id) return
    switch (item.type) {
      case "contextCompaction":
        this.contextCompaction(state, id, started === true, turnId)
        break
      case "reasoning": {
        // This path restores saved items; live reasoning is handled separately.
        const thought = completedThought(item)
        if (thought) this.upsert(state, thought)
        break
      }
      case "collabAgentToolCall":
      case "subAgentActivity":
        this.host.subagents.subagentItem(state, item)
        break
      case "userMessage":
        this.upsert(state, {
          id,
          role: "user",
          text: clip(userMessageText(item.content)),
        })
        break
      case "agentMessage":
      case "plan": {
        const text = string(item.text)
        if (!started || (text && !state.messages.some((m) => m.id === id))) {
          this.upsert(state, { id, role: "assistant", text: clip(text) })
        }
        break
      }
      case "imageGeneration": {
        if (started === true && state.messages.some((m) => m.id === id)) break
        const generation = imageGenerationMessage(item, started)
        if (!generation) break
        if (started === undefined && (!state.busy || state.turnId !== turnId))
          finishImageGeneration(generation, "")
        this.upsert(state, generation)
        break
      }
      case "mcpToolCall":
      case "dynamicToolCall":
      case "commandExecution":
      case "webSearch":
        this.upsert(state, {
          id,
          role: "tool",
          text: toolSummary(item, started),
        })
        break
      case "fileChange": {
        const files = array(item.changes)
        const details = files.map((v) => {
          const change = object(v)
          const kind = object(change.kind)
          const action = string(kind.type)
          if (
            !string(change.path)
            || typeof change.diff !== "string"
            || !["add", "delete", "update"].includes(action)
            || (action === "update"
              && kind.move_path !== null
              && typeof kind.move_path !== "string")
          )
            return null
          const destination =
            action === "update" && typeof kind.move_path === "string" ?
              " → " + kind.move_path
            : ""
          return (
            action.toUpperCase()
            + ": "
            + string(change.path)
            + destination
            + "\n"
            + change.diff
          )
        })
        const patch = details.join("\n\n")
        if (
          started
          && details.length
          && details.every((v) => v !== null)
          && patch.length <= MAX_TEXT
        ) {
          state.patches.set(id, patch)
          if (state.patches.size > MAX_MESSAGES)
            state.patches.delete(state.patches.keys().next().value!)
        }
        this.upsert(state, {
          id,
          role: "tool",
          text: clip(
            "File changes: "
              + files.map((v) => string(object(v).path)).join(", ")
              + "\n"
              + string(item.status),
            4096,
          ),
        })
        break
      }
    }
  }

  private rejectItemApprovals(state: ConversationState, itemId: string) {
    for (const approval of state.approvals.values()) {
      if (approval.itemId !== itemId) continue
      state.approvals.delete(approval.id)
      clearTimeout(approval.timer)
      // Shared clients may still be waiting for the same native request.
      if (!this.host.sharedDaemon())
        this.host.write({
          id: approval.rpcId,
          result:
            approval.questions ? { answers: {} } : { decision: "decline" },
        })
    }
  }

  clearApprovals(state: ConversationState) {
    for (const p of state.approvals.values()) clearTimeout(p.timer)
    state.approvals.clear()
  }

  receive(method: string, message: RecordValue) {
    const params = object(message.params)
    if (rpcId(message.id)) {
      this.serverRequest(message.id, method, params)
      return
    }
    if (method === "thread/started" || method === "thread/settings/updated")
      this.host.subagents.validateLiveFeedMetadata(method, params)
    const state = this.host.state(string(params.threadId))
    if (method === "thread/tokenUsage/updated") {
      const usage = parseContextUsage(params.tokenUsage)
      if (!usage) return
      const restoring = this.host.pendingResume(string(params.threadId))
      if (
        restoring
        && params.threadId === restoring.threadId
        && this.host.contextResumeAllowed(restoring)
      ) {
        restoring.usage = usage
        return
      }
      if (
        state
        && state.loaded
        && params.threadId === state.id
        && this.host.allowedThread(state.id)
        && (!string(params.turnId)
          || !state.turnId
          || params.turnId === state.turnId)
      ) {
        state.contextUsage = usage
        this.host.changed(state)
      }
      return
    }
    // The deprecated contextCompacted notification is intentionally ignored;
    // the canonical ContextCompaction item carries its own stable ID.
    if (!state || state.draft || !state.loaded) {
      this.host.subagents.receiveSubagentEvent(method, params)
      return
    }
    if (
      state.id
      && !this.host.allowedThread(state.id)
      && method !== "turn/started"
      && method !== "turn/completed"
    )
      return
    if (method === "thread/settings/updated") {
      const settings = object(params.threadSettings)
      const model = string(settings.model)
      const mode = object(settings.collaborationMode).mode
      if (!model || (settings.effort !== null && !string(settings.effort)))
        return
      state.settingsRevision++
      state.activeModel = model
      state.activeEffort = string(settings.effort) || null
      if (mode === "plan" || mode === "default") state.plan = mode === "plan"
      if ("serviceTier" in settings)
        state.fast =
          settings.serviceTier === "priority" || settings.serviceTier === "fast"
      this.host.changed(state)
      return
    }
    const eventTurn = string(params.turnId)
    if (
      eventTurn
      && (state.settledTurns.has(eventTurn)
        || (state.turnId && state.turnId !== eventTurn))
    )
      return
    const trackActivity =
      !!state.busy && !!state.turnId && eventTurn === state.turnId
    if (method === "turn/diff/updated") {
      if (!trackActivity || typeof params.diff !== "string") return
      const text = params.diff
      const previous = state.liveDiff
      if (previous?.text === text) return
      const tooLarge =
        Buffer.byteLength(text) > MAX_DIFF_BYTES
        || text.replace(/\n$/, "").split("\n", MAX_DIFF_LINES + 1).length
          > MAX_DIFF_LINES
      if (tooLarge) {
        state.pendingDiff = { turnId: eventTurn, change: null }
      } else if (!text.trim()) {
        state.pendingDiff = undefined
      } else {
        const files = parseDiff(text)
        const summary = {
          messageId: previous?.summary.messageId ?? randomUUID(),
          revision: (previous?.summary.revision ?? 0) + 1,
          files: files.length,
          added: files.reduce((n, f) => n + f.added, 0),
          removed: files.reduce((n, f) => n + f.removed, 0),
        }
        state.pendingDiff = { turnId: eventTurn, change: { text, summary } }
      }
      this.host.changed(state)
      return
    }
    if (reasoningEvent(method, params)) {
      if (trackActivity) {
        const phaseChanged = state.activity.observe(method, params)
        const thought =
          method === "item/completed" ?
            completedThought(object(params.item), true)
          : undefined
        if (thought && !state.messages.some((m) => m.id === thought.id)) {
          this.upsert(state, thought)
          this.host.changed(state)
        } else if (phaseChanged) this.host.changed(state)
      }
      return
    }
    if (trackActivity) {
      if (
        (method === "item/started"
          || method === "item/agentMessage/delta"
          || method === "item/plan/delta")
        && state.activity.hasSettled(activityItemId(method, params))
      )
        return
      state.activity.observe(method, params)
    }
    const approvalCount = state.approvals.size
    switch (method) {
      case "turn/started": {
        const id = string(object(params.turn).id)
        if (!id || (state.turnId && state.turnId !== id)) return
        // During explicit dispatch, the native start is authoritative.
        // Otherwise ignore replays of an already settled turn.
        if (state.settledTurns.has(id) && !state.reserved) return
        state.settledTurns.delete(id)
        if (state.turnId !== id) state.activity.reset()
        state.turnId = id
        if (
          this.host.sharedDaemon()
          && state.managedGoalId
          && !state.control
          && !state.manualCompact
        )
          state.control = "manual"
        if (!this.host.sharedDaemon()) state.timedOutStartId = null
        state.busy = true
        break
      }
      case "turn/completed": {
        const turn = object(params.turn)
        const id = string(turn.id)
        if (
          !id
          || state.settledTurns.has(id)
          || !state.busy
          || (state.turnId && state.turnId !== id)
        )
          return
        state.settledTurns.add(id)
        if (state.settledTurns.size > MAX_MESSAGES)
          state.settledTurns.delete(state.settledTurns.values().next().value!)
        this.host.clearTurn(state, string(turn.status), id, turn.error)
        break
      }
      case "item/started":
        this.item(state, params.item, true, string(params.turnId))
        break
      case "item/completed":
        this.item(state, params.item, false, string(params.turnId))
        this.rejectItemApprovals(state, string(object(params.item).id))
        state.patches.delete(string(object(params.item).id))
        break
      case "item/agentMessage/delta":
      case "item/plan/delta": {
        const id = string(params.itemId)
        if (!id) return
        const existing = state.messages.find((m) => m.id === id)?.text ?? ""
        if (existing.length < MAX_TEXT)
          this.upsert(state, {
            id,
            role: "assistant",
            text: clip(existing + string(params.delta)),
          })
        break
      }
      case "item/fileChange/patchUpdated":
        // An updated patch must be reviewed anew; don't reuse old details.
        this.rejectItemApprovals(state, string(params.itemId))
        state.patches.delete(string(params.itemId))
        break
      case "serverRequest/resolved":
        for (const p of state.approvals.values()) {
          if (p.rpcId === params.requestId) {
            clearTimeout(p.timer)
            state.approvals.delete(p.id)
          }
        }
        break
      default:
        return
    }
    // Turn transitions and approval counts also affect the shared sidebar.
    const local =
      method.startsWith("item/") && approvalCount === state.approvals.size
    this.host.changed(local ? state : undefined)
  }

  private serverRequest(id: RpcId, method: string, params: RecordValue) {
    const shared = this.host.sharedDaemon()
    const threadId = string(params.threadId)
    const state = this.host.state(threadId)
    const turnId = string(params.turnId)
    // Native sends server requests to multiple subscribed connections. An
    // observer must never settle another client's request automatically.
    if (
      shared
      && (!state?.loaded
        || state.draft
        || !this.host.allowedThread(threadId)
        || !turnId
        || state.turnId !== turnId
        || !this.host.canControlTurn(state))
    )
      return
    const manual = state?.control === "manual"
    const input = method === "item/tool/requestUserInput"
    const questions = input ? parseQuestions(params.questions) : null
    const command = method === "item/commandExecution/requestApproval"
    const file = method === "item/fileChange/requestApproval"
    if (!command && !file && !questions) {
      // Never grant permissions, credentials, dynamic tools or legacy approvals.
      if (manual) return
      this.host.write({
        id,
        error: {
          code: -32601,
          message: "Remote does not support this request",
        },
      })
      return
    }
    const decline = () => {
      if (manual) return
      this.host.write({
        id,
        result: questions ? { answers: {} } : { decision: "decline" },
      })
    }
    if (!state || state.draft || !state.loaded) {
      decline()
      return
    }
    const reason = string(params.reason)
    const description = (
      questions ? ""
      : command ?
        [
          string(params.command),
          "Working directory: " + string(params.cwd),
          reason,
        ].join("\n")
      : [state.patches.get(string(params.itemId)) || "", reason].join("\n"))
      .split("")
      .map((c) => {
        const n = c.charCodeAt(0)
        const hidden =
          (n < 32 && n !== 9 && n !== 10)
          || (n >= 127 && n <= 159)
          || (n >= 0x200b && n <= 0x200f)
          || (n >= 0x202a && n <= 0x202e)
          || (n >= 0x2060 && n <= 0x206f)
          || n === 0xfeff
        return hidden ? "\\u" + n.toString(16).padStart(4, "0") : c
      })
      .join("")
    if (
      !state.busy
      || threadId !== state.id
      || !this.host.allowedThread(threadId)
      || !turnId
      || turnId !== state.turnId
      || (command
        && ((params.kind !== undefined && params.kind !== "command")
          || !string(params.command)
          || !string(params.cwd)
          || params.additionalPermissions != null
          || (params.availableDecisions != null
            && !array(params.availableDecisions).includes("accept"))
          || params.networkApprovalContext != null))
      || (file
        && (!state.patches.has(string(params.itemId))
          || params.grantRoot != null))
      || description.length > MAX_TEXT
      || state.approvals.size >= 16
    ) {
      decline()
      return
    }
    if ([...state.approvals.values()].some((p) => p.rpcId === id)) return
    const approvalId = randomUUID()
    const expire = () => {
      if (state.approvals.delete(approvalId)) {
        try {
          decline()
        } catch {
          /* Codex has already disconnected. */
        }
        this.host.changed()
      }
    }
    state.approvals.set(approvalId, {
      id: approvalId,
      threadId,
      turnId,
      itemId: string(params.itemId),
      rpcId: id,
      kind:
        questions ? "questions"
        : command ? "command"
        : "fileChange",
      ...(questions && { questions }),
      description,
      timer: manual ? undefined : setTimeout(expire, APPROVAL_TIMEOUT),
    })
    this.host.changed()
  }
}
