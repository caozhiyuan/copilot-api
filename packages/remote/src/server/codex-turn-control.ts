import { randomUUID } from "node:crypto"
import type { CodexAccess } from "./codex-access"
import { RemoteActionError } from "./codex-errors"
import type { CodexGoals } from "./codex-goals"
import { MAX_TEXT } from "./codex-messages"
import type { CodexRpc } from "./codex-rpc"
import type { ConversationState } from "./codex-state"
import type { RecordValue } from "./codex-types"
import { assertProjectPath, object, samePath } from "./codex-values"

type TurnControlHost = {
  rpc: CodexRpc
  access: CodexAccess
  goals: CodexGoals
  states: ReadonlyMap<string, ConversationState>
  refreshProjects: () => Promise<void>
  exclusive: <T>(
    state: ConversationState,
    fn: () => Promise<T>,
    reserve: boolean,
  ) => Promise<T>
  changed: (state?: ConversationState) => void
  canControlTurn: (state: ConversationState) => boolean
  takeoverId: (state: ConversationState) => string | null
  grantControl: (state: ConversationState, control: "manual" | "remote") => void
}

// Dispatch explicit turn-control actions; the controller retains native
// event handling, ownership transitions and conversation reservations.
export class CodexTurnControl {
  private readonly host: TurnControlHost
  private readonly steerRequests = new Map<
    string,
    {
      turnId: string
      status: "pending" | "sent" | "unknown"
    }
  >()

  constructor(host: TurnControlHost) {
    this.host = host
  }

  async compact(threadId: string): Promise<void> {
    const state = this.host.states.get(threadId)
    if (!state?.loaded || state.draft || state.invalidated)
      throw new RemoteActionError(
        "unknown_thread",
        "Load the conversation first",
      )
    return this.host.exclusive(
      state,
      async () => {
        await this.host.access.recheckSavedPath(threadId)
        if (
          this.host.states.get(threadId) !== state
          || state.busy
          || !this.host.access.allowedThread(threadId)
        )
          throw new RemoteActionError(
            "unknown_thread",
            "Select an idle conversation",
          )
        await this.host.access.checkSharedScope(state)
        // The empty RPC response only acknowledges dispatch. Use the normal
        // turn and contextCompaction notifications to report the outcome.
        state.busy = true
        state.manualCompact = true
        this.host.changed(state)
        try {
          await this.host.rpc.call("thread/compact/start", { threadId })
        } catch (error) {
          if (
            !state.turnId
            && !(
              error instanceof RemoteActionError
              && error.code === "dispatch_unknown"
            )
          ) {
            state.busy = false
            state.manualCompact = false
          }
          throw error
        }
      },
      true,
    )
  }

  async steer(
    threadId: string,
    expectedTurnId: string,
    text: string,
    requestId: string,
  ): Promise<void> {
    if (!expectedTurnId || expectedTurnId.length > 128)
      throw new RemoteActionError("stale_turn", "The active turn has changed")
    if (
      !requestId
      || requestId.length > 128
      || !text.trim()
      || text.length > MAX_TEXT
    )
      throw new Error("Invalid message or request ID")

    const state = this.host.states.get(threadId)
    const process = this.host.rpc.process
    const key = JSON.stringify([threadId, requestId])
    const stale = () =>
      new RemoteActionError("stale_turn", "The active turn has changed")
    const checkAccess = (path?: string) => {
      if (!process || this.host.rpc.process !== process)
        throw new RemoteActionError("disconnected", "Codex is disconnected")
      const entry = this.host.access.saved(threadId)
      if (path && !samePath(entry.path, path))
        throw new RemoteActionError("project_changed", "Project path changed")
      if (
        !state?.loaded
        || state.invalidated
        || this.host.states.get(threadId) !== state
      )
        throw stale()
      return entry
    }
    const checkRequest = () => {
      const previous = this.steerRequests.get(key)
      if (!previous) return false
      if (previous.turnId !== expectedTurnId) throw stale()
      if (previous.status === "pending")
        throw new RemoteActionError("busy", "Message dispatch in progress")
      if (previous.status === "unknown")
        throw new RemoteActionError(
          "dispatch_unknown",
          "Message delivery is uncertain",
        )
      return true
    }
    await this.host.refreshProjects()
    const entry = checkAccess()
    await assertProjectPath(entry.path)
    await this.host.refreshProjects()
    checkAccess(entry.path)
    await assertProjectPath(entry.path)
    checkAccess(entry.path)
    // Acknowledged retries remain idempotent even if that turn completed
    // naturally. New messages must match the currently running native ID.
    if (checkRequest()) return
    if (
      !state?.busy
      || state.turnId !== expectedTurnId
      || state.compacting
      || !this.host.canControlTurn(state)
    )
      throw stale()
    if (this.steerRequests.size >= 10_000)
      throw new Error("Request history limit reached; restart Remote")
    const record = {
      turnId: expectedTurnId,
      status: "pending" as "pending" | "sent" | "unknown",
    }
    // Do not use exclusive(): a steer adds input while the turn is running.
    // Reserve this request synchronously before writing, so duplicate or
    // concurrent retries cannot dispatch twice. No optimistic transcript item.
    this.steerRequests.set(key, record)
    try {
      const result = object(
        await this.host.rpc.call("turn/steer", {
          threadId,
          expectedTurnId,
          input: [{ type: "text", text, text_elements: [] }],
          clientUserMessageId: requestId,
        }),
      )
      if (result.turnId !== expectedTurnId)
        throw new RemoteActionError(
          "dispatch_unknown",
          "Message delivery is uncertain",
        )
      record.status = "sent"
    } catch (error) {
      if (
        error instanceof RemoteActionError
        && (error.code === "stale_turn" || error.code === "codex_rejected")
      ) {
        // Proven native rejection: the client may retain the text and retry
        // explicitly, but Remote never falls back to starting/stopping a turn.
        this.steerRequests.delete(key)
        throw error
      }
      record.status = "unknown"
      throw new RemoteActionError(
        "dispatch_unknown",
        "Message delivery is uncertain",
      )
    }
  }

  async takeControl(threadId: string, expectedTurnId: string) {
    const state = this.host.states.get(threadId)
    if (
      !state
      || !expectedTurnId
      || this.host.takeoverId(state) !== expectedTurnId
    )
      throw new RemoteActionError("stale_turn", "The active turn has changed")
    await this.host.access.checkSharedScope(state, true)
    if (this.host.takeoverId(state) !== expectedTurnId)
      throw new RemoteActionError("stale_turn", "The active turn has changed")
    // A late turn/start ACK must not re-enable automatic approval replies.
    state.clearStart()
    this.host.grantControl(state, "manual")
  }

  async interrupt(threadId: string, expectedTurnId?: string): Promise<void> {
    const state = this.host.states.get(threadId)
    const turnId =
      state?.busy && !state.compacting && this.host.canControlTurn(state) ?
        state.turnId
      : null
    if (expectedTurnId !== undefined && (!turnId || expectedTurnId !== turnId))
      throw new RemoteActionError("stale_turn", "The active turn has changed")
    if (!turnId) throw new Error("No active turn")
    // Stop automatic continuation before interrupting a Remote-managed goal.
    if (state?.managedGoalId && !state.invalidated) {
      await this.host.goals.changeGoal(threadId, "pause", randomUUID(), {
        expectedGoalId: state.managedGoalId,
      })
      if (!state.busy) return
      if (
        state.turnId !== turnId
        || state.compacting
        || !this.host.canControlTurn(state)
      )
        throw new RemoteActionError("stale_turn", "The active turn has changed")
    }
    // Forward the exact native turn, never whatever another browser started.
    await this.host.rpc.call("turn/interrupt", { threadId, turnId })
  }

  async approve(
    threadId: string,
    approvalId: string,
    decision: "accept" | "decline" | string[],
  ): Promise<void> {
    await this.host.access.recheckSavedPath(threadId)
    const state = this.host.states.get(threadId)
    if (
      !state?.loaded
      || !state.busy
      || !this.host.access.allowedThread(threadId)
      || !this.host.canControlTurn(state)
    )
      throw new Error("Approval is no longer pending")
    const approval = state.approvals.get(approvalId)
    if (
      !approval
      || approval.threadId !== threadId
      || approval.turnId !== state.turnId
      || !!approval.questions !== Array.isArray(decision)
    ) {
      throw new Error("Approval is no longer pending")
    }
    let result: RecordValue
    if (Array.isArray(decision)) {
      const questions = approval.questions!
      if (questions.length !== decision.length)
        throw new Error("Invalid answer count")
      const answers = questions.map((question, index) => {
        const value = decision[index]
        if (
          !value.trim()
          || value.length > 4096
          || (!question.isOther
            && question.options.length
            && !question.options.some((o) => o.label === value))
        )
          throw new Error("Invalid answer")
        return [question.id, { answers: [value] }]
      })
      result = { answers: Object.fromEntries(answers) }
    } else {
      if (decision !== "accept" && decision !== "decline")
        throw new Error("Invalid approval")
      result = { decision }
    }
    // Remove synchronously before writing so concurrent clients cannot resolve twice.
    state.approvals.delete(approvalId)
    clearTimeout(approval.timer)
    this.host.rpc.write({ id: approval.rpcId, result })
    this.host.changed()
    return Promise.resolve()
  }
}
