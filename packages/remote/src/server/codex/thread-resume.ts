import { randomUUID } from "node:crypto"
import type { CodexAccess } from "./access"
import { RemoteActionError } from "./errors"
import type { CodexEvents } from "./events"
import type { CodexGoals } from "./goals"
import type { CodexHistory } from "./history"
import {
  clip,
  MAX_MESSAGES,
  MAX_TRANSCRIPT,
  MAX_TEXT,
  turnStatusText,
} from "./messages"
import type { CodexRpc } from "./rpc"
import type { ConversationState, PendingContextResume } from "./state"
import type { CodexSubagents } from "./subagents"
import type { CodexTaskToolBridge } from "./task-tool-bridge"
import type { CodexThreadIndex } from "./thread-index"
import type { Options, Project, RecordValue } from "./types"
import {
  array,
  assertProjectPath,
  MAX_THREADS,
  object,
  preview,
  samePath,
  string,
} from "./values"

type Registration = Awaited<
  ReturnType<CodexTaskToolBridge["resumeRegistration"]>
>

type NativeResume = {
  context: PendingContextResume
  registration?: Registration
}

type ResumeHost = {
  rpc: CodexRpc
  access: CodexAccess
  history: CodexHistory
  index: CodexThreadIndex
  taskTools: CodexTaskToolBridge
  goals: Pick<CodexGoals, "refreshViewedGoal">
  events: Pick<CodexEvents, "item" | "upsert">
  subagents: Pick<CodexSubagents, "clearSubagentFeeds">
  options: Pick<Options, "sharedDaemon">
  states: ReadonlyMap<string, ConversationState>
  projects: () => readonly Project[]
  refreshProjects: () => Promise<void>
  newState: (id: string) => ConversationState
  selected: (state: ConversationState) => void
  dropState: (state: ConversationState) => void
  changed: () => void
  exclusive: <T>(state: ConversationState, fn: () => Promise<T>) => Promise<T>
}

// Retain only fields the existing subagent reducer understands; never child
// output or the raw response envelope while a subscription is being restored.
function normalizeLifecycle(
  item: RecordValue,
  parentId: string,
): RecordValue | null {
  if (item.type === "collabAgentToolCall" && item.senderThreadId === parentId) {
    const ids = array(item.receiverThreadIds)
      .filter(
        (value): value is string =>
          typeof value === "string" && !!value && value.length <= 128,
      )
      .slice(0, 50)
    const states = object(item.agentsStates)
    const statusIds = [
      ...new Set([
        ...ids,
        ...Object.keys(states)
          .filter((id) => id.length > 0 && id.length <= 128)
          .slice(0, 50),
      ]),
    ].slice(0, 50)
    const statuses = Object.fromEntries(
      statusIds.map((id) => [
        id,
        {
          status: preview(object(states[id]).status, 32),
        },
      ]),
    )
    return {
      id: item.id,
      type: item.type,
      senderThreadId: parentId,
      tool: preview(item.tool, 32),
      status: preview(item.status, 32),
      receiverThreadIds: ids,
      agentsStates: statuses,
      prompt: preview(item.prompt, 256),
      // The sidebar may retain its bounded assignment, but the timeline must
      // not mistake a clipped prefix for an independently checked full input.
      promptTruncated: string(item.prompt).trim().length > 256,
      model: preview(item.model, 128),
      reasoningEffort: preview(item.reasoningEffort, 32),
    }
  }
  if (item.type === "subAgentActivity") {
    const childId = string(item.agentThreadId)
    if (!childId || childId.length > 128 || childId === parentId) return null
    return {
      id: item.id,
      type: item.type,
      agentThreadId: childId,
      kind: preview(item.kind, 32),
      agentPath: preview(
        string(item.agentPath).split(/[\\/]/).filter(Boolean).at(-1),
        128,
      ),
      model: preview(item.model, 128),
      reasoningEffort: preview(item.reasoningEffort, 32),
    }
  }
  return null
}

// Restore bounded native history and own the pending delivery context while
// the native subscription exists but its transcript has not been published.
export class CodexThreadResume {
  private readonly pendingContextResumes = new Map<
    string,
    PendingContextResume
  >()
  private readonly sharedProviders = new WeakMap<ConversationState, string>()

  private readonly host: ResumeHost

  constructor(host: ResumeHost) {
    this.host = host
  }

  pending(id: string) {
    return this.pendingContextResumes.get(id)
  }

  prune() {
    for (const [id, pending] of this.pendingContextResumes) {
      if (!this.contextResumeAllowed(pending))
        this.pendingContextResumes.delete(id)
    }
  }

  clear() {
    this.pendingContextResumes.clear()
  }

  resetConversationMetadata(state: ConversationState, result?: RecordValue) {
    const thread = object(result?.thread)
    if (this.host.options.sharedDaemon) {
      const provider =
        string(result?.modelProvider) || string(thread.modelProvider)
      if (provider) this.sharedProviders.set(state, provider)
      else this.sharedProviders.delete(state)
    }
    state.plan = object(result?.collaborationMode).mode === "plan"
    state.fast =
      result?.serviceTier === "priority" || result?.serviceTier === "fast"
    state.activeModel = string(result?.model) || string(thread.model) || null
    state.activeEffort =
      string(
        result && "reasoningEffort" in result ?
          result.reasoningEffort
        : thread.reasoningEffort,
      ) || null
    state.subagents.clear()
    state.subagentEpoch++
    this.host.subagents.clearSubagentFeeds(state.id)
    state.contextUsage = null
    state.pendingDiff = undefined
    state.diffs.clear()
    state.pendingCompactions.clear()
    state.activity.reset()
  }

  contextResumeAllowed(pending: PendingContextResume): boolean {
    return this.host
      .projects()
      .some((p) => p.id === pending.projectId && samePath(p.path, pending.path))
  }

  private beginContextResume(
    threadId: string,
    projectId: string,
    path: string,
  ): PendingContextResume {
    const pending = {
      threadId,
      projectId,
      path,
      usage: null,
      compactions: [],
      replies: [],
      lifecycle: [],
    }
    this.pendingContextResumes.set(threadId, pending)
    return pending
  }

  private applyContextResume(
    state: ConversationState,
    pending: PendingContextResume,
    latestTurnId: string,
  ) {
    if (
      this.pendingContextResumes.get(pending.threadId) !== pending
      || !this.contextResumeAllowed(pending)
    )
      return
    state.contextUsage = pending.usage
    for (const { turnId, id, started } of pending.compactions) {
      if (turnId !== state.turnId) continue
      const item = { type: "contextCompaction", id }
      this.host.events.item(state, item, started, turnId)
    }
    for (const { turnId, live, id, text } of pending.replies) {
      if (live || turnId === latestTurnId)
        this.host.events.upsert(state, { id, role: "assistant", text })
    }
    for (const { turnId, item } of pending.lifecycle) {
      // Replaying a bounded canonical item is safe only for the restored
      // latest/live turn or a known child's matching deferred terminal event.
      if (
        turnId === latestTurnId
        || turnId === state.turnId
        || (item.type === "subAgentActivity"
          && (item.kind === "completed" || item.kind === "interrupted")
          && state.subagents.get(string(item.agentThreadId))?.parentTurnId
            === turnId)
      )
        this.host.events.item(state, item, false, turnId)
    }
  }

  private endContextResume(pending: PendingContextResume) {
    if (this.pendingContextResumes.get(pending.threadId) === pending)
      this.pendingContextResumes.delete(pending.threadId)
  }
  capture(method: string, params: RecordValue, state?: ConversationState) {
    const restoring = state && this.pendingContextResumes.get(state.id)
    // Live notifications can arrive before the history snapshot is applied.
    if (restoring && !state?.loaded) {
      const id = string(object(params.turn).id)
      if (id && method === "turn/started") restoring.liveTurnId = id
      if (
        id
        && method === "turn/completed"
        && (!restoring.liveTurnId || restoring.liveTurnId === id)
      )
        restoring.liveTurnId = null
      if (method === "item/started" || method === "item/completed") {
        const item = object(params.item)
        const turnId = string(params.turnId)
        const itemId = string(item.id)
        const validIds =
          turnId && turnId.length <= 128 && itemId && itemId.length <= 128
        if (validIds && item.type === "contextCompaction") {
          const { compactions } = restoring
          if (compactions.length >= MAX_MESSAGES) compactions.shift()
          compactions.push({
            turnId,
            id: itemId,
            started: method === "item/started",
          })
        } else if (
          validIds
          && method === "item/completed"
          && (item.type === "collabAgentToolCall"
            || item.type === "subAgentActivity")
          && this.contextResumeAllowed(restoring)
          && !state.invalidated
        ) {
          const lifecycle = normalizeLifecycle(item, restoring.threadId)
          if (
            lifecycle
            && !restoring.lifecycle.some(
              (entry) => entry.turnId === turnId && entry.item.id === itemId,
            )
          ) {
            if (restoring.lifecycle.length >= 50) restoring.lifecycle.shift()
            restoring.lifecycle.push({ turnId, item: lifecycle })
          }
        } else if (
          validIds
          && method === "item/completed"
          && (item.type === "agentMessage" || item.type === "plan")
          && typeof item.text === "string"
        ) {
          // Keep only bounded, authoritative text. A turn can finish before
          // the snapshot is published, clearing liveTurnId in the meantime.
          const { replies } = restoring
          if (replies.length >= MAX_TRANSCRIPT / MAX_TEXT) replies.shift()
          replies.push({
            turnId,
            live: restoring.liveTurnId === turnId,
            id: itemId,
            text: clip(item.text),
          })
        }
      }
    }
    return restoring
  }

  acceptSettings(
    state: ConversationState,
    settings: RecordValue,
    restoring: PendingContextResume | undefined,
  ): boolean {
    const path =
      restoring?.path
      ?? this.host.index.threads.find((t) => t.id === state.id)?.path
    const provider = this.sharedProviders.get(state)
    if (
      !path
      || (settings.cwd !== undefined && !samePath(string(settings.cwd), path))
      || (provider
        && settings.modelProvider !== undefined
        && settings.modelProvider !== provider)
    ) {
      return false
    }
    if (restoring && !provider && string(settings.modelProvider))
      this.sharedProviders.set(state, string(settings.modelProvider))
    return true
  }

  private async requestNativeResume(
    attempt: NativeResume,
    check: () => Promise<unknown>,
  ) {
    const { threadId, path } = attempt.context
    attempt.registration = await this.host.taskTools.resumeRegistration(
      threadId,
      path,
      check,
    )
    return object(
      await this.host.rpc.call("thread/resume", {
        threadId,
        excludeTurns: true,
        ...(attempt.registration && { config: attempt.registration.config }),
      }),
    )
  }

  private endNativeResume(attempt: NativeResume) {
    attempt.registration?.release()
    this.endContextResume(attempt.context)
  }

  async selectThread(threadId: string): Promise<void> {
    await this.host.refreshProjects()
    const cached = this.host.states.get(threadId)
    const entry = cached?.draft ?? this.host.access.saved(threadId)
    if (!this.host.access.threadAllowed(entry))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    await assertProjectPath(entry.path)
    await this.host.refreshProjects()
    if (!this.host.access.allowedThread(threadId))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    const existing = this.host.states.get(threadId)
    if (existing?.loaded) {
      if (!existing.busy) await this.host.access.checkSharedScope(existing)
      this.host.goals.refreshViewedGoal(existing)
      this.host.selected(existing)
      this.host.changed()
      return
    }
    if (existing) throw new RemoteActionError("busy", "Conversation is loading")
    const state = this.host.newState(threadId)
    try {
      await this.host.exclusive(state, async () => {
        await this.host.access.checkSharedScope(state, true)
        const check = async () => {
          await this.host.refreshProjects()
          const saved = this.host.access.saved(threadId)
          await assertProjectPath(entry.path)
          const current = this.host.access.saved(threadId)
          if (
            this.host.states.get(threadId) !== state
            || state.invalidated
            || current !== saved
            || saved.projectId !== entry.projectId
            || !samePath(saved.path, entry.path)
            || !this.host.access.allowedThread(threadId)
          )
            throw new RemoteActionError(
              "thread_mismatch",
              "Codex thread project mismatch",
            )
        }
        const attempt: NativeResume = {
          context: this.beginContextResume(
            threadId,
            entry.projectId,
            entry.path,
          ),
        }
        try {
          const result = await this.requestNativeResume(attempt, check)
          const { registration } = attempt
          await this.host.refreshProjects()
          this.host.access.saved(threadId)
          const thread = object(result.thread)
          if (
            thread.id !== threadId
            || !samePath(string(thread.cwd), entry.path)
          )
            throw new RemoteActionError(
              "thread_mismatch",
              "Codex thread project mismatch",
            )
          const turns = await this.host.history.readRecentTurns(threadId)
          await this.host.refreshProjects()
          this.host.access.saved(threadId)
          await assertProjectPath(entry.path)
          if (
            state.invalidated
            || this.host.states.get(threadId) !== state
            || !this.host.access.allowedThread(threadId)
          )
            throw new RemoteActionError(
              "thread_mismatch",
              "Codex thread project mismatch",
            )
          if (
            !this.host.options.sharedDaemon
            && (object(thread.status).type === "active"
              || turns.some((turn) => turn.status === "inProgress"))
          )
            throw new RemoteActionError(
              "thread_not_idle",
              "Conversation is active elsewhere",
            )
          if (registration)
            await this.host.taskTools.rememberToken(
              threadId,
              registration.hash,
              check,
            )
          this.restoreConversation(state, attempt.context, result, turns)
          this.host.selected(state)
        } finally {
          this.endNativeResume(attempt)
        }
      })
    } catch (error) {
      if (!state.loaded) {
        this.host.dropState(state)
        if (this.host.options.sharedDaemon)
          void this.host.rpc
            .call("thread/unsubscribe", { threadId })
            .catch(() => {})
      }
      throw error
    }
  }

  private checkResumeScope(state: ConversationState, result: RecordValue) {
    if (!this.host.options.sharedDaemon) return
    const observed = this.sharedProviders.get(state)
    const thread = object(result.thread)
    const provider =
      string(result.modelProvider) || string(thread.modelProvider)
    if (
      state.invalidated
      || this.host.states.get(state.id) !== state
      || (observed && observed !== provider)
    )
      throw new RemoteActionError("thread_mismatch", "Scope changed")
  }

  private restoreConversation(
    state: ConversationState,
    context: PendingContextResume,
    result: RecordValue,
    turns: RecordValue[],
  ) {
    this.checkResumeScope(state, result)
    state.draft = null
    state.loaded = true
    state.messages = []
    this.resetConversationMetadata(state, result)
    state.patches.clear()
    if (this.host.options.sharedDaemon) {
      // Native replay may include a turn that completed during the history read.
      const latest = turns.at(-1)
      const running = latest?.status === "inProgress" && string(latest.id)
      state.turnId =
        context.liveTurnId === undefined ? running || null : context.liveTurnId
      state.busy = !!state.turnId
      if (!state.busy) state.pendingRequests.length = 0
    }
    for (const turn of turns) {
      const items = array(turn.items).slice(-MAX_MESSAGES)
      for (const item of items) {
        // Native compact items have no status. Only a trailing one can
        // still be running when we attach to an active turn.
        const compact =
          item === items.at(-1) && object(item).type === "contextCompaction"
        const live =
          state.busy
          && state.turnId === turn.id
          && (compact || object(item).status === "inProgress")
        this.host.events.item(state, item, live || undefined, string(turn.id))
      }
      if (string(turn.status) === "failed") {
        this.host.events.upsert(state, {
          id: randomUUID(),
          role: "status",
          text: turnStatusText("failed", turn.error),
        })
      }
    }
    this.applyContextResume(state, context, string(turns.at(-1)?.id))
    this.host.goals.refreshViewedGoal(state)
  }

  async resumeHistory(projectId: string, threadId: string): Promise<void> {
    await this.host.refreshProjects()
    const existingState = this.host.states.get(threadId)
    const currentProject = this.host.access.project(projectId)
    this.host.history.requireCandidate(threadId, currentProject)
    if (existingState?.loaded && existingState.busy) {
      const owned = this.host.access.saved(threadId)
      if (
        owned.projectId !== projectId
        || !samePath(owned.path, currentProject.path)
      )
        throw this.host.history.historyExpired()
      await this.selectThread(threadId)
      return
    }
    const state = existingState ?? this.host.newState(threadId)
    try {
      return await this.host.exclusive(state, async () => {
        const { project, existing, check, eligible } =
          await this.host.history.prepareResume(
            projectId,
            threadId,
            true,
            !!this.host.options.sharedDaemon,
          )
        // Recheck eligibility even on an already-active conversation. A
        // duplicate browser retry needs neither another resume nor an index write.
        if (existing && state.loaded) {
          this.host.selected(state)
          return
        }
        const attempt: NativeResume = {
          context: this.beginContextResume(threadId, projectId, project.path),
        }
        try {
          const result = await this.requestNativeResume(attempt, () =>
            check(project.path),
          )
          const { registration } = attempt
          await check(project.path)
          const thread = object(result.thread)
          const history = eligible(thread)
          const turns = await this.host.history.readRecentTurns(threadId)
          await check(project.path)
          if (
            !this.host.options.sharedDaemon
            && turns.some((turn) => turn.status === "inProgress")
          )
            throw new RemoteActionError(
              "thread_not_idle",
              "Codex conversation is active",
            )

          this.checkResumeScope(state, result)
          // Adopt the same native ID only after the successful verified resume.
          // Failed import leaves the current draft/conversation and index intact.
          if (!existing) {
            await this.host.index.runExclusive(async () => {
              if (
                this.host.index.threads.length >= MAX_THREADS
                || this.host.index.threads.some((t) => t.id === threadId)
              )
                throw this.host.history.historyExpired()
              const next = [
                {
                  id: threadId,
                  projectId,
                  title: history.title,
                  path: project.path,
                  ...(registration && {
                    taskToolTokenHashes: [registration.hash],
                  }),
                },
                ...this.host.index.threads,
              ]
              await this.host.index.save(next)
              try {
                await check(project.path)
                this.checkResumeScope(state, result)
              } catch (error) {
                await this.host.index.save()
                throw error
              }
              this.host.index.threads = next
            })
          }
          if (existing && registration)
            await this.host.taskTools.rememberToken(
              threadId,
              registration.hash,
              async () => {
                await check(project.path)
                this.checkResumeScope(state, result)
              },
            )
          this.restoreConversation(state, attempt.context, result, turns)
          this.host.selected(state)
        } finally {
          this.endNativeResume(attempt)
        }
      })
    } catch (error) {
      if (!existingState && !state.loaded) {
        this.host.dropState(state)
        if (this.host.options.sharedDaemon)
          void this.host.rpc
            .call("thread/unsubscribe", { threadId })
            .catch(() => {})
      }
      throw error
    }
  }
}
