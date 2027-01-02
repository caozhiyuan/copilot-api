import type { MessageOptions } from "../composer"
import type { CodexAccess } from "./codex-access"
import { MissingThreadError, RemoteActionError } from "./codex-errors"
import type { CodexRpc } from "./codex-rpc"
import { unavailableSkill, type NativeSkill } from "./codex-skills"
import type { ConversationState } from "./codex-state"
import type { CodexTaskMcp } from "./codex-task-mcp"
import type { CodexThreadIndex } from "./codex-thread-index"
import { prepareTurn, type PreparedTurn, type ResolvedTurn } from "./codex-turn"
import type { Model, RecordValue, SavedThread } from "./codex-types"
import {
  assertProjectPath,
  MAX_THREADS,
  object,
  samePath,
  string,
} from "./codex-values"

type DraftHost = {
  rpc: CodexRpc
  access: CodexAccess
  index: CodexThreadIndex
  states: ReadonlyMap<string, ConversationState>
  requests: Map<string, "pending" | "sent" | "unknown">
  models: () => Model[]
  taskTools: {
    readonly available: boolean
    config: (path: string) => Promise<unknown>
    registration: CodexTaskMcp["registration"]
  }
  skillsForThread: (threadId: string) => Promise<NativeSkill[]>
  refreshProjects: () => Promise<void>
  exclusive: <T>(
    state: ConversationState,
    fn: () => Promise<T>,
    reserve: boolean,
  ) => Promise<T>
  dropState: (state: ConversationState) => void
  changed: () => void
  moveState: (state: ConversationState, id: string) => void
  resetConversationMetadata: (
    state: ConversationState,
    result?: RecordValue,
  ) => void
  confirmTurn: (state: ConversationState, id: string) => void
  clearTurn: (state: ConversationState, status: string) => void
}

// Own the draft lifecycle and message delivery ledger. The controller retains
// conversation ownership, reservations, and notifications shared with Goal.
export class CodexDraftDispatcher {
  private readonly host: DraftHost

  constructor(host: DraftHost) {
    this.host = host
  }

  alreadySent(key: string): boolean {
    const state = this.host.requests.get(key)
    if (state === "pending")
      throw new RemoteActionError("busy", "Message dispatch in progress")
    if (state === "unknown")
      throw new RemoteActionError(
        "dispatch_unknown",
        "Message delivery is uncertain",
      )
    return state === "sent"
  }

  async send(
    threadId: string,
    text: string,
    model: string | undefined,
    effort: string | undefined,
    requestId: string,
    options: MessageOptions = {},
  ): Promise<void> {
    if (!requestId || requestId.length > 128)
      throw new Error("Invalid request ID")
    const key = threadId + ":" + requestId
    // A retry may still target the original draft ID after it was materialized.
    await this.host.refreshProjects()
    const alias = [...this.host.states.values()].find(
      (entry) => entry.materializedDraftId === threadId,
    )
    if (
      (this.host.access.allowedThread(threadId)
        || (alias && this.host.access.allowedThread(alias.id)))
      && this.alreadySent(key)
    )
      return
    if (!this.host.access.allowedThread(threadId))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    const state = this.host.states.get(threadId)
    if (!state?.loaded)
      throw new RemoteActionError(
        "unknown_thread",
        "Load the conversation first",
      )
    return this.host.exclusive(
      state,
      async () => {
        if (this.alreadySent(key)) return
        const draft = state.draft?.id === threadId ? state.draft : null
        const entry = this.host.access.checkSendAccess(state, draft)
        const skill =
          options.skillId ?
            (await this.host.skillsForThread(threadId)).find(
              (item) => item.id === options.skillId,
            )
          : undefined
        if (options.skillId && !skill) throw unavailableSkill()
        const prepared = prepareTurn(
          this.host.models(),
          state.activeModel,
          !!draft,
          {
            skill,
            ...options,
            text,
            model,
            effort,
          },
        )
        await assertProjectPath(entry.path)
        if (this.host.requests.size + (draft ? 2 : 1) > 10_000)
          throw new Error("Request history limit reached; restart Remote")
        await this.host.refreshProjects()
        this.host.access.checkSendAccess(state, draft)
        await assertProjectPath(entry.path)
        this.host.access.checkSendAccess(state, draft)

        if (!draft && entry.title === "New conversation") {
          await this.updateThreadTitle(entry, prepared.title)
          await this.host.refreshProjects()
          this.host.access.checkSendAccess(state, draft)
        }
        await this.host.access.checkSharedScope(state)
        const started =
          draft ? await this.materializeDraft(state, draft, prepared) : null
        const nativeThreadId = started?.nativeThreadId ?? threadId
        if (
          !this.host.access.allowedThread(nativeThreadId)
          || this.host.states.get(nativeThreadId) !== state
          || !this.host.rpc.process
        ) {
          if (draft) {
            await this.host.index.remove(nativeThreadId)
            this.host.dropState(state)
          }
          throw new RemoteActionError("unknown_thread", "Unknown thread")
        }
        const turn =
          started?.turn
          ?? prepared.resolve(state.activeModel, state.activeEffort)
        return this.dispatchTurn(state, draft, requestId, turn)
      },
      true,
    )
  }

  private updateThreadTitle(entry: SavedThread, title: string) {
    return this.host.index.runExclusive(async () => {
      const originalTitle = entry.title
      entry.title = title
      try {
        await this.host.index.save()
      } catch (error) {
        entry.title = originalTitle
        throw error
      }
    })
  }

  async materializeDraft(
    state: ConversationState,
    draft: SavedThread,
    prepared: PreparedTurn,
  ) {
    if (this.host.index.threads.length >= MAX_THREADS)
      throw new Error("Remote thread limit reached")
    const child = this.host.rpc.process
    if (!prepared.needsConfiguredModel) prepared.checkDraftModel()
    let config: unknown
    if (prepared.needsConfiguredModel || this.host.taskTools.available) {
      if (prepared.needsConfiguredModel) {
        config = object(
          await this.host.rpc
            .call("config/read", {
              cwd: draft.path,
              includeLayers: false,
              excludeOrigins: true,
            })
            .catch(() => null),
        ).config
        prepared.checkDraftModel(string(object(config).model))
      } else config = await this.host.taskTools.config(draft.path)
      await this.host.refreshProjects()
      this.host.access.checkSendAccess(state, draft)
      await assertProjectPath(draft.path)
      this.host.access.checkSendAccess(state, draft)
    }
    const registration = this.host.taskTools.registration(config)
    let result: RecordValue
    try {
      result = object(
        await this.host.rpc.call("thread/start", {
          cwd: draft.path,
          ephemeral: false,
          ...(registration && { config: registration.config }),
        }),
      )
    } catch (error) {
      registration?.release()
      throw error
    }
    const thread = object(result.thread)
    const nativeThreadId = string(thread.id)
    try {
      if (
        !nativeThreadId
        || !samePath(string(thread.cwd), draft.path)
        || this.host.index.threads.some((t) => t.id === nativeThreadId)
      )
        throw new RemoteActionError(
          "thread_mismatch",
          "Codex thread project mismatch",
        )
      const turn = prepared.resolve(
        string(result.model) || string(thread.model),
        string(result.reasoningEffort) || null,
      )
      const checkConnection = () => {
        if (!child || this.host.rpc.process !== child)
          throw new RemoteActionError("disconnected", "Codex is disconnected")
      }
      checkConnection()
      await this.host.refreshProjects()
      this.host.access.checkSendAccess(state, draft)
      await assertProjectPath(draft.path)
      checkConnection()
      const materialized = {
        ...draft,
        id: nativeThreadId,
        title: prepared.title,
        ...(registration && { taskToolTokenHashes: [registration.hash] }),
      }
      // Publish the actual native ID to disk immediately before dispatch,
      // but do not publish a fake Recent entry while setup is still pending.
      await this.host.index.runExclusive(async () => {
        if (
          this.host.index.threads.length >= MAX_THREADS
          || this.host.index.threads.some((t) => t.id === nativeThreadId)
          || this.host.states.has(nativeThreadId)
        )
          throw new RemoteActionError(
            "thread_mismatch",
            "Codex thread project mismatch",
          )
        const next = [materialized, ...this.host.index.threads]
        await this.host.index.save(next)
        try {
          await this.host.refreshProjects()
          this.host.access.checkSendAccess(state, draft)
          await assertProjectPath(draft.path)
          this.host.access.checkSendAccess(state, draft)
          checkConnection()
        } catch (error) {
          // No turn was dispatched. Roll back the known empty index entry.
          await this.host.index.save()
          throw error
        }
        this.host.index.threads = next
        state.draft = null
        state.materializedDraftId = draft.id
        this.host.moveState(state, nativeThreadId)
        state.messages = []
        this.host.resetConversationMetadata(state, result)
        state.patches.clear()
      })
      return { nativeThreadId, turn }
    } catch (error) {
      // Release only an unpublished handle from this app-server. Once
      // dispatch starts even a lost reply must retain the native thread.
      if (
        child
        && this.host.rpc.process === child
        && nativeThreadId
        && !this.host.states.has(nativeThreadId)
        && !this.host.index.threads.some((t) => t.id === nativeThreadId)
      )
        await this.host.rpc
          .call("thread/unsubscribe", { threadId: nativeThreadId })
          .catch(() => {})
      throw error
    } finally {
      registration?.release()
    }
  }

  private async dispatchTurn(
    state: ConversationState,
    draft: SavedThread | null,
    requestId: string,
    turn: ResolvedTurn,
  ) {
    const nativeThreadId = state.id
    const nativeKey = nativeThreadId + ":" + requestId
    const key = draft ? draft.id + ":" + requestId : nativeKey
    // Once dispatch can have occurred, retain both aliases and the native
    // index even for uncertain failures. Never replay the user message.
    const record = (status: "pending" | "sent" | "unknown") => {
      this.host.requests.set(key, status)
      this.host.requests.set(nativeKey, status)
    }
    const settingsRevision = state.settingsRevision
    record("pending")
    state.busy = true
    this.host.changed()
    try {
      const result = object(
        await this.host.rpc.call("turn/start", {
          threadId: nativeThreadId,
          ...turn.params,
        }),
      )
      record("sent")
      // Native settings notifications can precede the turn/start reply.
      if (
        this.host.access.allowedThread(nativeThreadId)
        && state.settingsRevision === settingsRevision
      ) {
        if (turn.model) state.activeModel = turn.model
        state.activeEffort = turn.reasoning
        if (turn.plan !== undefined) state.plan = turn.plan
        if (turn.fast !== undefined) state.fast = turn.fast
      }
      const nativeTurn = object(result.turn)
      // turn/completed may arrive before the RPC response.
      this.host.confirmTurn(state, string(nativeTurn.id))
    } catch (err) {
      record("unknown")
      if (
        err instanceof MissingThreadError
        && !state.turnId
        && state.id === nativeThreadId
      ) {
        this.host.requests.delete(key)
        this.host.requests.delete(nativeKey)
        if (!draft) {
          this.host.clearTurn(state, "failed")
          throw err
        }
        await this.restoreDraft(state, draft)
        throw new RemoteActionError(
          "draft_start_rejected",
          "Codex dropped the new conversation before its first message. Your draft is still available; try sending it again.",
        )
      }
      if (
        !state.turnId
        && !(
          err instanceof RemoteActionError && err.code === "dispatch_unknown"
        )
      )
        this.host.clearTurn(state, "delivery unconfirmed")
      throw new RemoteActionError(
        "dispatch_unknown",
        "Message delivery is uncertain",
      )
    }
  }

  async restoreDraft(state: ConversationState, draft: SavedThread) {
    // The native handle was missing before turn admission. No user
    // message ran, so restore the same local draft for an explicit retry.
    try {
      await this.host.index.remove(state.id)
    } catch (error) {
      // Preserve the indexed entry if even the rollback write failed.
      this.host.clearTurn(state, "failed")
      throw error
    }
    state.materializedDraftId = null
    state.draft = this.host.access.threadAllowed(draft) ? draft : null
    if (state.draft) this.host.moveState(state, state.draft.id)
    state.messages = []
    this.host.resetConversationMetadata(state)
    this.host.clearTurn(state, "")
  }
}
