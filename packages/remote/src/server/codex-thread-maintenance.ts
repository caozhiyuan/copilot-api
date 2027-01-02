import { MissingThreadError, RemoteActionError } from "./codex-errors"
import { nativeGoal } from "./codex-goal"
import type { CodexGoals } from "./codex-goals"
import type { CodexThreadIndex } from "./codex-thread-index"
import type { RecordValue } from "./codex-types"
import { assertProjectPath, object, samePath, string } from "./codex-values"
import type { CodexAccess } from "./codex-access"
import type { CodexHistory } from "./codex-history"
import type { CodexRpc } from "./codex-rpc"
import type { ConversationState } from "./codex-state"

type MaintenanceHost = {
  rpc: CodexRpc
  index: CodexThreadIndex
  history: Pick<CodexHistory, "isArchived" | "prepareResume">
  goals: Pick<CodexGoals, "pendingRead">
  access: CodexAccess
  states: ReadonlyMap<string, ConversationState>
  refreshProjects: () => Promise<void>
  newState: (id: string) => ConversationState
  dropState: (state: ConversationState) => void
  exclusive: <T>(state: ConversationState, fn: () => Promise<T>) => Promise<T>
  changed: () => void
}

export class CodexThreadMaintenance {
  private readonly host: MaintenanceHost

  constructor(host: MaintenanceHost) {
    this.host = host
  }

  async pinThread(threadId: string, pinned: boolean): Promise<void> {
    await this.host.refreshProjects()
    const entry = this.host.access.saved(threadId)
    await assertProjectPath(entry.path)
    await this.host.index.runExclusive(async () => {
      await this.host.refreshProjects()
      const current = this.host.access.saved(threadId)
      if (
        !this.host.access.allowedThread(threadId)
        || !samePath(current.path, entry.path)
      )
        throw new RemoteActionError("unknown_thread", "Unknown thread")
      if (!!current.pinned === pinned) return
      const previous = this.host.index.threads
      const { pinned: _pinned, ...fields } = current
      const next = { ...fields, ...(pinned && { pinned: true }) }
      await this.host.index.save(
        previous.map((thread) => (thread === current ? next : thread)),
      )
      try {
        await this.host.refreshProjects()
        if (!this.host.access.allowedThread(threadId))
          throw new RemoteActionError("unknown_thread", "Unknown thread")
      } catch (error) {
        await this.host.index.save(previous)
        throw error
      }
      // Keep object identity for an in-flight title update on this thread.
      if (pinned) current.pinned = true
      else delete current.pinned
      this.host.changed()
    })
  }

  archiveThread(threadId: string): Promise<{ archived: boolean }> {
    return this.removeRecent(threadId, true)
  }

  async removeThread(threadId: string): Promise<void> {
    await this.removeRecent(threadId, false)
  }

  private assertRemovable(state: ConversationState) {
    if (!this.host.rpc.process)
      throw new RemoteActionError("disconnected", "Codex disconnected")
    this.host.access.checkSendAccess(state, null)
    if (state.busy || state.approvals.size || state.goal?.status === "active")
      throw new RemoteActionError("busy", "Conversation is active")
  }

  private async checkRemovalGoal(state: ConversationState) {
    // A fresh native read is needed even for an unloaded Recent entry. Only
    // a proven unsupported/disabled Goals RPC is equivalent to no active goal.
    while (this.host.goals.pendingRead(state))
      await this.host.goals.pendingRead(state)?.catch(() => null)
    this.assertRemovable(state)
    const value = await this.host.rpc
      .readOnlyCall("thread/goal/get", { threadId: state.id })
      .catch((error: unknown) => {
        if (
          error instanceof RemoteActionError
          && error.code === "goal_unavailable"
        )
          return { goal: null }
        throw error
      })
    this.assertRemovable(state)
    const result = object(value)
    const goal =
      result.goal === null ?
        null
      : nativeGoal(result.goal, state.id, state.goalIncarnation)
    if (goal === undefined)
      throw new RemoteActionError("goal_unavailable", "Goal unavailable")
    if (goal?.status === "active")
      throw new RemoteActionError("busy", "Conversation has an active goal")
  }

  private async removeRecent(
    threadId: string,
    archive: boolean,
  ): Promise<{ archived: boolean }> {
    await this.host.refreshProjects()
    this.host.access.saved(threadId)
    const existingState = this.host.states.get(threadId)
    const state = existingState ?? this.host.newState(threadId)
    try {
      return await this.host.exclusive(state, async () => {
        await this.host.refreshProjects()
        const entry = this.host.access.saved(threadId)
        await assertProjectPath(entry.path)
        await this.host.refreshProjects()
        this.host.access.saved(threadId)
        this.assertRemovable(state)
        let archived = false
        let metadata: RecordValue | undefined
        try {
          metadata = object(
            await this.host.rpc.call("thread/read", {
              threadId,
              includeTurns: false,
            }),
          )
        } catch (error) {
          // Only an explicitly missing thread from the authoritative metadata
          // read permits removing a stale Remote-owned index entry.
          if (!(error instanceof MissingThreadError)) throw error
        }
        await this.host.refreshProjects()
        this.host.access.saved(threadId)
        await assertProjectPath(entry.path)
        if (
          state.invalidated
          || !this.host.access.allowedThread(threadId)
          || this.host.states.get(threadId) !== state
        )
          throw new RemoteActionError(
            "thread_mismatch",
            "Codex thread project mismatch",
          )
        let nativeLive = false
        if (metadata) {
          const thread = object(metadata.thread)
          if (
            thread.id !== threadId
            || !samePath(string(thread.cwd), entry.path)
          )
            throw new RemoteActionError(
              "thread_mismatch",
              "Codex thread project mismatch",
            )
          if (
            !["idle", "notLoaded", "systemError"].includes(
              string(object(thread.status).type),
            )
          )
            throw new RemoteActionError(
              "thread_not_idle",
              "Conversation is not idle",
            )
          const alreadyArchived = await this.host.history.isArchived(entry)
          this.assertRemovable(state)
          nativeLive = !alreadyArchived
        }
        if (nativeLive) {
          if (archive) await this.host.access.checkSharedScope(state)
          else {
            // Removing an entry uses the native current-provider filter in
            // isolated mode as well as shared mode.
            await this.host.history.prepareResume(
              entry.projectId,
              threadId,
              false,
            )
          }
          await this.checkRemovalGoal(state)
          this.assertRemovable(state)
          if (archive) {
            await this.host.rpc.call("thread/archive", { threadId })
            archived = true
          }
        }
        // Serialize with other index mutations and recheck after persistence.
        await this.host.index.runExclusive(async () => {
          if (!archived) this.assertRemovable(state)
          const previous = this.host.index.threads
          const remaining = previous.filter((thread) => thread.id !== threadId)
          await this.host.index.save(remaining)
          try {
            await this.host.refreshProjects()
            if (!archived) this.assertRemovable(state)
          } catch (error) {
            await this.host.index.save(previous)
            throw error
          }
          this.host.index.threads = remaining
        })
        // Keep the state reserved until the local subscription is released:
        // a concurrent History Resume cannot rejoin before unsubscribe settles.
        if (!archive && metadata && state.loaded && !state.busy)
          await this.host.rpc
            .call("thread/unsubscribe", { threadId })
            .catch(() => {})
        this.host.dropState(state)
        return { archived }
      })
    } catch (error) {
      if (!existingState && !state.loaded) this.host.dropState(state)
      throw error
    }
  }
}
