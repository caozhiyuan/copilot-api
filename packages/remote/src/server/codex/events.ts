import { randomUUID } from "node:crypto"
import { parseDiff } from "../../turn-diff"
import type { Message, ContextUsage, RecordValue } from "./types"
import { object, string, rpcId } from "./values"
import { MAX_TEXT, MAX_MESSAGES, clip, completedThought } from "./messages"
import { reasoningEvent, activityItemId } from "./activity"
import type { PendingContextResume, ConversationState } from "./state"
import type { CodexSubagents } from "./subagents"
import { CodexEventItems } from "./event-items"
import { agentActivityMessage } from "./agent-activity-message"
import { CodexApprovals } from "./approvals"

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
  private readonly items: CodexEventItems
  private readonly approvals: CodexApprovals

  constructor(host: EventHost) {
    this.host = host
    this.items = new CodexEventItems(host.subagents)
    this.approvals = new CodexApprovals(host)
  }

  upsert(state: ConversationState, message: Message) {
    this.items.upsert(state, message)
  }

  finishPendingItems(
    state: ConversationState,
    turnStatus: string,
    turnId?: string,
  ) {
    this.items.finishPendingItems(state, turnStatus, turnId)
  }

  item(
    state: ConversationState,
    value: unknown,
    started?: boolean,
    turnId?: string,
  ) {
    this.items.item(state, value, started, turnId)
  }

  clearApprovals(state: ConversationState) {
    this.approvals.clear(state)
  }

  receive(method: string, message: RecordValue) {
    const params = object(message.params)
    if (rpcId(message.id)) {
      this.approvals.receive(message.id, method, params)
      return
    }
    if (method === "thread/started" || method === "thread/settings/updated")
      this.host.subagents.validateLiveFeedMetadata(method, params)
    const state = this.host.state(string(params.threadId))
    if (method === "thread/tokenUsage/updated") {
      this.updateContextUsage(state, params)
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
    ) {
      // Lifecycle completion can arrive after the parent turn settles.
      // Do not bypass the ordinary transcript/approval turn guard.
      if (
        method === "item/completed"
        && state.settledTurns.has(eventTurn)
        && this.host.subagents.lateLifecycle(
          state,
          object(params.item),
          eventTurn,
        )
      ) {
        const row = agentActivityMessage(object(params.item), state.id, false)
        if (row) this.upsert(state, row)
        this.host.changed(state)
      }
      return
    }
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
    this.reduceTurnEvent(state, method, params)
  }

  private reduceTurnEvent(
    state: ConversationState,
    method: string,
    params: RecordValue,
  ) {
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
        this.approvals.rejectItem(state, string(object(params.item).id))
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
        this.approvals.rejectItem(state, string(params.itemId))
        state.patches.delete(string(params.itemId))
        break
      case "serverRequest/resolved":
        this.approvals.resolved(state, params.requestId)
        break
      default:
        return
    }
    // Turn transitions and approval counts also affect the shared sidebar.
    const local =
      method.startsWith("item/") && approvalCount === state.approvals.size
    this.host.changed(local ? state : undefined)
  }

  private updateContextUsage(
    state: ConversationState | undefined,
    params: RecordValue,
  ) {
    const usage = parseContextUsage(params.tokenUsage)
    if (!usage) return
    this.host.subagents.observeChildContextUsage(params, usage)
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
  }
}
