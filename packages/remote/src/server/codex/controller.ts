import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import type { MessageOptions, RemoteSkill } from "../../composer"
import type {
  Project,
  ProjectDefaults,
  SavedThread,
  Model,
  SubagentDetail,
  SubagentFeed,
  HistoryPage,
  HistoryView,
  Snapshot,
  Options,
  RecordValue,
} from "./types"
import { RemoteActionError } from "./errors"
import {
  object,
  string,
  array,
  samePath,
  assertProjectPath,
  MAX_THREADS,
} from "./values"
import { turnStatusText, MAX_TEXT } from "./messages"
import { CodexDraftDispatcher } from "./draft-dispatcher"
import { ConversationState } from "./state"
import { CodexHistory } from "./history"
import { CodexAccess } from "./access"
import { CodexGoals } from "./goals"
import { CodexSubagents } from "./subagents"
import { CodexRpc, codexClientVersion } from "./rpc"
import { CodexThreadIndex } from "./thread-index"
import { CodexTaskToolBridge } from "./task-tool-bridge"
import { CodexThreadResume } from "./thread-resume"
import { CodexTurnControl } from "./turn-control"
import { CodexThreadMaintenance } from "./thread-maintenance"
import { CodexPreviewService } from "./preview-service"
import { nativeGoal, type GoalChange, type GoalDetails } from "./goal"
import { CodexEvents } from "./events"
import type { PreviewSource } from "../../file-preview"

export type {
  Project,
  SubagentStatus,
  Subagent,
  SubagentDetail,
  SubagentLiveItem,
  TurnActivity,
  SubagentLiveUpdate,
  SubagentFeed,
  HistoryEntry,
  HistoryPage,
  HistoryView,
  ContextUsage,
  Snapshot,
  RemoteActionCode,
} from "./types"
export { RemoteActionError } from "./errors"

const MAX_ACTIVE_THREADS = 4
const MAX_LOADED_THREADS = 64
const MAX_DRAFTS = 32
const MAX_DIFF_TOTAL_BYTES = 1024 * 1024
const LATE_TURN_START_TIMEOUT = 5 * 60_000

export class CodexController {
  private readonly options: Options
  private projects: Project[]
  private projectTimer: ReturnType<typeof setInterval> | undefined
  private projectRefresh: Promise<void> | undefined
  private readonly index: CodexThreadIndex
  private readonly taskTools: CodexTaskToolBridge
  private readonly preview: CodexPreviewService
  private readonly maintenance: CodexThreadMaintenance
  private readonly drafts: CodexDraftDispatcher
  private readonly resume: CodexThreadResume
  private readonly turnControl: CodexTurnControl
  private states = new Map<string, ConversationState>()
  // Compatibility selector for internal tests only. HTTP always supplies a scope.
  private selectedId: string | null = null
  private models: Model[] = []
  private requests = new Map<string, "pending" | "sent" | "unknown">()
  private error: string | null = null

  private readonly rpc = new CodexRpc({
    failed: (message) => this.failed(message),
    receive: (message) => this.receive(message),
    startTimedOut: (threadId, requestId) => {
      const state = this.states.get(threadId)
      if (!state?.busy) return
      if (!state.turnId || this.options.sharedDaemon)
        state.timedOutStartId = requestId
      if (this.options.sharedDaemon && !state.manualCompact) {
        state.startExpiry = setTimeout(() => {
          if (state.timedOutStartId === requestId) state.clearStart()
        }, LATE_TURN_START_TIMEOUT)
        state.startExpiry.unref()
      }
    },
    lateResponse: (message) => this.lateResponse(message),
  })

  private readonly access: CodexAccess = new CodexAccess({
    refreshProjects: () => this.refreshProjects(),
    projects: () => this.projects,
    threads: () => this.index.threads,
    state: (id) => this.states.get(id),
    sharedDaemon: () => !!this.options.sharedDaemon,
    prepareResume: (projectId, threadId, requireCandidate, allowActive) =>
      this.history.prepareResume(
        projectId,
        threadId,
        requireCandidate,
        allowActive,
      ),
  })

  private readonly goals = new CodexGoals({
    rpc: this.rpc,
    access: this.access,
    requests: this.requests,
    models: () => this.models,
    sharedDaemon: () => !!this.options.sharedDaemon,
    refreshProjects: () => this.refreshProjects(),
    viewState: (id) => this.viewState(id),
    alreadySent: (key) => this.drafts.alreadySent(key),
    canControlTurn: (state) => this.canControlTurn(state),
    exclusive: (state, fn, reserve, allowBusy) =>
      this.exclusive(state, fn, reserve, allowBusy),
    materializeDraft: (state, draft, prepared) =>
      this.drafts.materializeDraft(state, draft, prepared),
    restoreDraft: (state, draft) => this.drafts.restoreDraft(state, draft),
    grantControl: (state, control) => this.grantControl(state, control),
    changed: (state) => this.changed(state),
  })

  private readonly history: CodexHistory = new CodexHistory({
    child: () => this.rpc.process,
    threads: () => this.index.threads,
    refreshProjects: () => this.refreshProjects(),
    readOnlyCall: (method, params, resume) =>
      this.rpc.readOnlyCall(method, params, resume),
    projects: () => this.projects,
    project: (id) => this.access.project(id),
  })
  private readonly subagents = new CodexSubagents({
    child: () => this.rpc.process,
    threads: () => this.index.threads,
    refreshProjects: () => this.refreshProjects(),
    readOnlyCall: (method, params) => this.rpc.readOnlyCall(method, params),
    state: (id) => this.states.get(id),
    saved: (id) => this.access.saved(id),
    threadAllowed: (thread) => this.access.threadAllowed(thread),
    changed: (state) => this.changed(state),
    invalidate: (state) => {
      this.invalidateState(state)
      this.changed()
    },
  })

  private readonly events = new CodexEvents({
    state: (id) => this.states.get(id),
    allowedThread: (id) => this.access.allowedThread(id),
    changed: (state) => this.changed(state),
    clearTurn: (state, status, turnId, error) =>
      this.clearTurn(state, status, turnId, error),
    pendingResume: (id) => this.resume.pending(id),
    contextResumeAllowed: (pending) =>
      this.resume.contextResumeAllowed(pending),
    write: (message) => this.rpc.write(message),
    subagents: this.subagents,
    sharedDaemon: () => !!this.options.sharedDaemon,
    canControlTurn: (state) => this.canControlTurn(state),
  })

  constructor(options: Options) {
    this.options = options
    this.index = new CodexThreadIndex(options.dataDir)
    this.projects = [...options.projects]
    const services = {
      options,
      index: this.index,
      access: this.access,
      rpc: this.rpc,
      history: this.history,
      states: this.states,
      refreshProjects: () => this.refreshProjects(),
    }
    this.taskTools = new CodexTaskToolBridge(services)
    this.preview = new CodexPreviewService({
      ...services,
      subagents: this.subagents,
    })
    this.maintenance = new CodexThreadMaintenance({
      ...services,
      goals: this.goals,
      newState: (id) => this.newState(id),
      dropState: (state) => this.dropState(state),
      exclusive: (state, fn) => this.exclusive(state, fn),
      changed: () => this.changed(),
    })
    this.resume = new CodexThreadResume({
      ...services,
      taskTools: this.taskTools,
      goals: this.goals,
      events: this.events,
      subagents: this.subagents,
      projects: () => this.projects,
      newState: (id) => this.newState(id),
      selected: (state) => this.selected(state),
      dropState: (state) => this.dropState(state),
      changed: () => this.changed(),
      exclusive: (state, fn) => this.exclusive(state, fn),
    })
    this.turnControl = new CodexTurnControl({
      ...services,
      goals: this.goals,
      exclusive: (state, fn, reserve) => this.exclusive(state, fn, reserve),
      changed: (state) => this.changed(state),
      canControlTurn: (state) => this.canControlTurn(state),
      takeoverId: (state) => this.takeoverId(state),
      grantControl: (state, control) => this.grantControl(state, control),
    })
    this.drafts = new CodexDraftDispatcher({
      ...services,
      requests: this.requests,
      models: () => this.models,
      taskTools: this.taskTools,
      skillsForThread: (id) => this.preview.skillsForThread(id),
      exclusive: (state, fn, reserve) => this.exclusive(state, fn, reserve),
      dropState: (state) => this.dropState(state),
      changed: () => this.changed(),
      moveState: (state, id) => this.moveState(state, id),
      resetConversationMetadata: (state, result) =>
        this.resume.resetConversationMetadata(state, result),
      confirmTurn: (state, id) => this.confirmTurn(state, id),
      clearTurn: (state, status) => this.clearTurn(state, status),
    })
  }

  private viewState(id: string) {
    return (
      this.states.get(id)
      ?? [...this.states.values()].find(
        (entry) => entry.materializedDraftId === id,
      )
    )
  }

  promotedThreadId(draftId: string) {
    const state = this.viewState(draftId)
    return (
        state?.loaded
          && state.materializedDraftId === draftId
          && this.access.allowedThread(state.id)
      ) ?
        state.id
      : null
  }

  private canControlTurn(state: ConversationState) {
    return !this.options.sharedDaemon || state.control !== null
  }

  private takeoverId(state?: ConversationState) {
    if (
      !state?.loaded
      || !state.busy
      || state.changing
      || state.compacting
      || state.draft
      || state.invalidated
      || this.canControlTurn(state)
      || !this.rpc.process
    )
      return null
    return state.turnId
  }

  snapshot(threadId?: string | null): Snapshot {
    const scope = threadId === undefined ? this.selectedId : threadId
    const state = scope ? this.viewState(scope) : undefined
    const allowed =
      !!state && this.access.allowedThread(state.id) && state.loaded
    const stopping = !!state?.busy && !allowed
    const controlledId =
      (
        state?.busy
        && this.rpc.process
        && !state.draft
        && !state.compacting
        && this.canControlTurn(state)
      ) ?
        state.turnId
      : null
    const diffSummaries =
      allowed ? Array.from(state.diffs.values(), (d) => d.summary) : []
    if (allowed && state.liveDiff)
      diffSummaries.push({ ...state.liveDiff.summary, live: true })
    const metadata = structuredClone({
      diffSummaries,
      // Older browser tabs use these IDs to open completed diffs.
      diffMessageIds: allowed ? [...state.diffs.keys()] : [],
      projects: this.projects.map(({ id, name }) => ({ id, name })),
      threads: this.index.threads
        .filter((t) => this.access.threadAllowed(t))
        .sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true))
        .map(({ id, projectId, title, pinned }) => {
          const current = this.states.get(id)
          return {
            id,
            projectId,
            title,
            ...(pinned && { pinned: true }),
            ...(current?.busy || current?.reserved ? { busy: true } : {}),
            ...(current?.goal?.status === "active" ? { goalActive: true } : {}),
            ...((
              current
              && (current.changing
                || current.busy
                || current.reserved
                || current.approvals.size > 0
                || current.goal?.status === "active")
            ) ?
              { removalBlocked: true }
            : {}),
            ...(current?.approvals.size ?
              { approvalCount: current.approvals.size }
            : {}),
          }
        }),
      runningCount: this.runningCount(),
      maxActiveThreads: MAX_ACTIVE_THREADS,
      draft:
        allowed && state.draft ?
          {
            id: state.draft.id,
            projectId: state.draft.projectId,
            title: state.draft.title,
          }
        : null,
      materializedDraftId:
        allowed || (stopping && scope === state.materializedDraftId) ?
          state.materializedDraftId
        : null,
      activeThreadId: allowed || stopping ? state.id : null,
      activeTurnId: allowed ? controlledId : null,
      ...(stopping && controlledId ? { stopTurnId: controlledId } : {}),
      models: this.models,
      plan: !!allowed && state.plan,
      fast: !!allowed && state.fast,
      activeModel: allowed ? state.activeModel : null,
      activeEffort: allowed ? state.activeEffort : null,
      goal: allowed ? state.goal : null,
      compacting: !!state?.compacting,
      ...(this.options.sharedDaemon && {
        sharedDaemon: true,
        takeoverTurnId: allowed ? this.takeoverId(state) : null,
      }),
      contextUsage: allowed ? state.contextUsage : null,
      subagents:
        allowed ?
          [...state.subagents.values()].map((entry) => entry.agent)
        : [],
      approvals: (allowed ? [...state.approvals.values()] : []).map(
        ({ id, threadId, kind, description, questions }) => ({
          id,
          threadId,
          kind,
          description,
          ...(questions && { questions }),
        }),
      ),
      busy: !!state && (state.busy || state.changing),
      ...((
        allowed
        && this.rpc.process
        && (state.busy || state.reserved)
        && !state.approvals.size
        && !state.pendingCompactions.size
      ) ?
        { activity: state.activity.phase }
      : {}),
      error: this.error,
    })
    // Flat message records contain only strings. Copy the records while
    // sharing immutable text with each stream's last enqueued snapshot.
    return {
      ...metadata,
      messages:
        allowed ? state.messages.map((message) => ({ ...message })) : [],
    }
  }

  private runningCount() {
    return [...this.states.values()].filter(
      (state) =>
        state.busy || state.reserved || state.goal?.status === "active",
    ).length
  }

  // Keep the same reservation through draft promotion and rollback.
  retainView(id: string) {
    const state = this.viewState(id)
    if (!state) return () => {}
    state.viewers++
    this.goals.refreshViewedGoal(state)
    return () => {
      state.viewers--
    }
  }

  private makeRoom(forDraft: boolean) {
    const states = [...this.states.values()]
    const draftLimit =
      forDraft && states.filter((state) => state.draft).length >= MAX_DRAFTS
    if (!draftLimit && states.length < MAX_LOADED_THREADS) return

    const oldest = states.find(
      (state) =>
        (!draftLimit || state.draft)
        && state.loaded
        && state.goal?.status !== "active"
        && !state.viewers
        && !state.busy
        && !state.changing
        && !state.reserved
        && !state.readingSubagent
        && !state.approvals.size,
    )
    if (!oldest)
      throw new RemoteActionError("busy", "All conversation slots are in use")

    // Release only the in-memory view and native subscription. Keep the
    // persisted index and native history so the thread can be resumed.
    this.dropState(oldest)
    if (!oldest.draft && this.rpc.process)
      void this.rpc
        .call("thread/unsubscribe", { threadId: oldest.id })
        .catch(() => {})
  }

  private newState(
    id: string,
    draft: SavedThread | null = null,
  ): ConversationState {
    this.makeRoom(!!draft)
    const state = new ConversationState(id, draft)
    this.states.set(id, state)
    return state
  }

  private selected(state: ConversationState) {
    // Map iteration starts with the least recently selected conversation.
    this.states.delete(state.id)
    this.states.set(state.id, state)
    this.selectedId = state.id
  }

  private dropState(state: ConversationState) {
    if (this.states.get(state.id) !== state) return
    state.clearStart()
    this.events.clearApprovals(state)
    this.subagents.clearSubagentFeeds(state.id)
    this.states.delete(state.id)
    if (this.selectedId === state.id) this.selectedId = null
  }

  private invalidateState(state: ConversationState) {
    if (state.invalidated) return
    state.invalidated = true
    state.clearStart()
    state.managedGoalId = null
    state.pendingRequests.length = 0
    state.goal = null
    state.goalRevision++
    state.messages = []
    this.resume.resetConversationMetadata(state)
    state.patches.clear()
    for (const approval of state.approvals.values()) {
      state.approvals.delete(approval.id)
      clearTimeout(approval.timer)
      try {
        if (!this.options.sharedDaemon)
          this.rpc.write({
            id: approval.rpcId,
            result:
              approval.questions ? { answers: {} } : { decision: "decline" },
          })
      } catch {
        /* Codex disconnected */
      }
    }
    // An invalidated running parent remains available only for its native Stop.
    if (!state.busy && !state.changing) this.dropState(state)
  }

  private moveState(state: ConversationState, id: string) {
    const selected = this.selectedId === state.id
    this.states.delete(state.id)
    state.id = id
    this.states.set(id, state)
    if (selected) this.selectedId = id
  }

  private changed(state?: ConversationState) {
    // A draft-scoped stream remains open until its first send is acknowledged.
    this.options.onChange(state?.id, state?.materializedDraftId)
  }

  private refreshProjects(fresh = true): Promise<void> {
    if (!this.options.getProjects) return Promise.resolve()
    if (this.projectRefresh) {
      // An action arriving during a periodic read must check again, not reuse
      // a potentially stale read that started before the action.
      return fresh ?
          this.projectRefresh.then(() => this.refreshProjects(false))
        : this.projectRefresh
    }
    const getProjects = this.options.getProjects
    const refresh = async () => {
      const imported = await Promise.resolve()
        .then(getProjects)
        .catch(() => [])
      const next = [...this.options.projects]
      for (const project of imported) {
        if (
          !next.some(
            (p) => p.id === project.id || samePath(p.path, project.path),
          )
        )
          next.push(project)
      }
      const different = JSON.stringify(this.projects) !== JSON.stringify(next)
      this.projects = next
      this.resume.prune()
      this.history.pruneHistory()
      for (const state of this.states.values()) {
        // Unpublished history import states are authorized by the candidate
        // and project checks in that operation, not the ownership index yet.
        if (
          !state.loaded
          && !this.index.threads.some((entry) => entry.id === state.id)
        )
          continue
        if (!this.access.allowedThread(state.id)) this.invalidateState(state)
      }
      if (different) this.changed()
    }
    this.projectRefresh = refresh().finally(() => {
      this.projectRefresh = undefined
    })
    return this.projectRefresh
  }

  async start(): Promise<void> {
    if (this.rpc.process) throw new Error("Already started")
    await fs.mkdir(this.options.dataDir, { recursive: true, mode: 0o700 })
    await this.refreshProjects()
    await this.index.load()
    try {
      const version = await codexClientVersion(this.options)
      await this.taskTools.start(version)
      await this.rpc.start(this.options)
      await this.rpc.call("initialize", {
        // Required by turn/start.collaborationMode.
        capabilities: { experimentalApi: true },
        clientInfo: {
          name: "codex-tui",
          title: "Copilot Remote",
          version,
        },
      })
      this.rpc.write({ method: "initialized" })
      const catalog = object(await this.rpc.call("model/list", { limit: 100 }))
      this.models = array(catalog.data)
        .slice(0, 100)
        .flatMap((value) => {
          const m = object(value)
          const id = string(m.model) || string(m.id)
          return id && m.hidden !== true ?
              [
                {
                  id,
                  name: string(m.displayName) || id,
                  isDefault: m.isDefault === true,
                  fast:
                    array(m.serviceTiers).some(
                      (t) => object(t).id === "priority",
                    ) || array(m.additionalSpeedTiers).includes("fast"),
                  images:
                    !Array.isArray(m.inputModalities)
                    || m.inputModalities.includes("image"),
                  efforts: array(m.supportedReasoningEfforts)
                    .map((e) => string(object(e).reasoningEffort))
                    .filter(Boolean),
                },
              ]
            : []
        })
      if (this.options.getProjects && !this.projectTimer) {
        this.projectTimer = setInterval(() => {
          void this.refreshProjects(false)
        }, 5000)
        this.projectTimer.unref()
      }
      this.changed()
    } catch (err) {
      await this.taskTools.close()
      this.failed("Unable to initialize Codex App Server")
      throw err
    }
  }

  private failed(message: string) {
    // Remote still serves cached conversations, so keep checking project trust.
    this.rpc.disconnect(message, () => this.subagents.clearSubagentFeeds())
    this.history.clear()
    this.resume.clear()
    for (const state of this.states.values()) {
      this.events.finishPendingItems(state, "")
      this.events.clearApprovals(state)
      state.busy = false
      state.pendingDiff = undefined
      state.reserved = false
      state.turnId = null
      state.clearStart()
      state.control = null
      state.managedGoalId = null
      state.manualCompact = false
      state.pendingRequests.length = 0
      state.activity.reset()
    }
    this.error = message
    this.changed()
  }

  async close(): Promise<void> {
    clearInterval(this.projectTimer)
    this.projectTimer = undefined
    await this.taskTools.close()
    await this.rpc.close()
  }

  private receive(message: RecordValue) {
    const method = string(message.method)
    if (this.options.sharedDaemon && method) {
      const params = object(message.params)
      const state = this.states.get(string(params.threadId))
      const restoring = this.resume.capture(method, params, state)
      if (
        state
        && !state.draft
        && !state.invalidated
        && (state.busy || restoring)
      ) {
        const pending = state.pendingRequests
        // Keep unresolved requests private until a matching ACK or takeover.
        if (message.id !== undefined && !this.canControlTurn(state)) {
          if (
            pending.length < 16
            && !pending.some((p) => p.id === message.id)
            && JSON.stringify(message).length <= MAX_TEXT
          ) {
            pending.push(message)
          }
          return
        }
        if (method === "serverRequest/resolved")
          for (let i = pending.length - 1; i >= 0; i--)
            if (pending[i].id === params.requestId) pending.splice(i, 1)
        if (
          method === "item/completed"
          || method === "item/fileChange/patchUpdated"
        )
          for (let i = pending.length - 1; i >= 0; i--)
            if (
              object(pending[i].params).itemId
              === (params.itemId ?? object(params.item).id)
            )
              pending.splice(i, 1)
      }
      if (method === "thread/settings/updated" && state && !state.draft) {
        // A first import is subscribed before it has an index entry. Keep
        // checking its pending scope until the transcript is published.
        if (!state.loaded && !restoring) return
        if (
          !this.resume.acceptSettings(
            state,
            object(params.threadSettings),
            restoring,
          )
        ) {
          this.invalidateState(state)
          this.changed()
          return
        }
      }
    }
    if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      const params = object(message.params)
      const state = this.states.get(string(params.threadId))
      if (!state?.loaded || state.draft || !this.access.allowedThread(state.id))
        return
      const goal =
        method === "thread/goal/cleared" ? null : (
          nativeGoal(params.goal, state.id, state.goalIncarnation)
        )
      if (goal !== undefined) {
        if (!goal) state.goalIncarnation++
        this.goals.setGoal(state, goal)
        this.changed(state)
      }
    } else if (method) this.events.receive(method, message)
    else this.rpc.respond(message)
  }

  private grantControl(state: ConversationState, control: "manual" | "remote") {
    state.control = control
    for (const message of state.pendingRequests.splice(0))
      this.events.receive(string(message.method), message)
    this.changed(state)
  }

  private confirmTurn(state: ConversationState, id: string) {
    if (
      !id
      || !state.busy
      || state.settledTurns.has(id)
      || (state.turnId && state.turnId !== id)
      || (this.options.sharedDaemon
        && (!this.access.allowedThread(state.id)
          || this.states.get(state.id) !== state))
    )
      return
    state.turnId = id
    if (this.options.sharedDaemon) this.grantControl(state, "remote")
    else this.changed(state)
  }

  private lateResponse(message: RecordValue) {
    // In shared mode a notification alone cannot establish who sent the turn.
    const state = [...this.states.values()].find(
      (entry) => entry.timedOutStartId === message.id,
    )
    if (!state) return
    state.clearStart()
    const code = object(message.error).code
    if (code === -32600 || code === -32601 || code === -32602) {
      if (!state.turnId) {
        this.clearTurn(state, "rejected")
        this.changed()
      }
    } else if (!message.error) {
      const turnId = string(object(object(message.result).turn).id)
      this.confirmTurn(state, turnId)
    }
  }

  private clearTurn(
    state: ConversationState,
    status: string,
    turnId?: string,
    error?: unknown,
  ) {
    const diff =
      turnId && state.pendingDiff?.turnId === turnId ?
        state.pendingDiff.change
      : undefined
    state.pendingDiff = undefined
    state.pendingRequests.length = 0
    state.control = null
    state.manualCompact = false
    this.events.finishPendingItems(state, status, turnId)
    this.events.clearApprovals(state)
    state.patches.clear()
    state.busy = false
    state.turnId = null
    state.clearStart()
    state.activity.reset()
    if (state.id && !this.access.allowedThread(state.id)) {
      state.materializedDraftId = null
      this.dropState(state)
      state.messages = []
      this.resume.resetConversationMetadata(state)
    } else if (status) {
      const id = diff?.summary.messageId ?? randomUUID()
      if (diff) {
        state.diffs.set(id, diff)
        // Keep the newest diffs within the per-conversation memory budget.
        let total = 0
        for (const item of state.diffs.values())
          total += Buffer.byteLength(item.text)
        for (const [cachedId, item] of state.diffs) {
          if (total <= MAX_DIFF_TOTAL_BYTES) break
          state.diffs.delete(cachedId)
          total -= Buffer.byteLength(item.text)
        }
      }
      this.events.upsert(state, {
        id,
        role: "status",
        text:
          turnStatusText(status, error)
          + (diff === null ? " · Diff too large to display" : ""),
      })
    }
  }

  private async exclusive<T>(
    state: ConversationState,
    fn: () => Promise<T>,
    reserve = false,
    allowBusy = false,
  ): Promise<T> {
    if (
      (state.busy && (!allowBusy || !this.canControlTurn(state)))
      || state.changing
    )
      throw new RemoteActionError("busy", "A Codex operation is in progress")
    if (!this.rpc.process)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    if (
      reserve
      && state.goal?.status !== "active"
      && this.runningCount() >= MAX_ACTIVE_THREADS
    )
      throw new RemoteActionError(
        "busy",
        "Four conversations are already running",
      )
    state.changing = true
    state.reserved = reserve
    this.error = null
    this.changed()
    try {
      return await fn()
    } finally {
      state.changing = false
      state.reserved = false
      if (
        !state.busy
        && !this.access.allowedThread(state.id)
        && this.states.get(state.id) === state
      )
        this.dropState(state)
      this.changed()
    }
  }

  async projectDefaults(projectId: string): Promise<ProjectDefaults> {
    const child = this.rpc.process
    if (!child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    await this.refreshProjects()
    const project = this.access.project(projectId)
    const check = async () => {
      await assertProjectPath(project.path)
      if (!samePath(this.access.project(projectId).path, project.path))
        throw new RemoteActionError("project_changed", "Project path changed")
      if (this.rpc.process !== child)
        throw new RemoteActionError("disconnected", "Codex is disconnected")
    }
    await check()
    // Optional metadata has separate read credit from task-tool config reads.
    const value = await this.rpc
      .readOnlyCall(
        "config/read",
        {
          cwd: project.path,
          includeLayers: false,
          excludeOrigins: true,
        },
        false,
        "project-defaults",
      )
      .catch(() => null)
    await this.refreshProjects()
    await check()
    const config = object(object(value).config)
    const model = string(config.model)
    const effort = string(config.model_reasoning_effort)
    return {
      model: model && model.length <= 256 ? model : null,
      effort: effort && effort.length <= 32 ? effort : null,
    }
  }

  async createThread(projectId: string): Promise<string> {
    const child = this.rpc.process
    if (!child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    await this.refreshProjects()
    const project = this.access.project(projectId)
    if (this.index.threads.length >= MAX_THREADS)
      throw new Error("Remote thread limit reached")
    await assertProjectPath(project.path)
    await this.refreshProjects()
    if (!samePath(this.access.project(projectId).path, project.path))
      throw new RemoteActionError("project_changed", "Project path changed")
    if (this.rpc.process !== child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    const draft = {
      id: "draft-" + randomUUID(),
      projectId,
      path: project.path,
      title: "New conversation",
    }
    const state = this.newState(draft.id, draft)
    this.selected(state)
    this.changed()
    return draft.id
  }
  selectThread(threadId: string): Promise<void> {
    return this.resume.selectThread(threadId)
  }

  changeGoal(
    threadId: string,
    change: GoalChange,
    requestId: string,
    details?: GoalDetails,
  ) {
    return this.goals.changeGoal(threadId, change, requestId, details)
  }

  readPreview(projectId: string, path: string, source?: PreviewSource) {
    return this.preview.readPreview(projectId, path, source)
  }

  readDiff(threadId: string, messageId: string) {
    return this.preview.readDiff(threadId, messageId)
  }

  listProjectSkills(projectId: string): Promise<RemoteSkill[]> {
    return this.preview.listProjectSkills(projectId)
  }

  listSkills(threadId: string): Promise<RemoteSkill[]> {
    return this.preview.listSkills(threadId)
  }

  async send(
    threadId: string,
    text: string,
    model: string | undefined,
    effort: string | undefined,
    requestId: string,
    options: MessageOptions = {},
  ): Promise<void> {
    return this.drafts.send(threadId, text, model, effort, requestId, options)
  }

  listHistory(projectId: string, cursor?: string): Promise<HistoryPage> {
    return this.history.listHistory(projectId, cursor)
  }

  viewHistory(projectId: string, threadId: string): Promise<HistoryView> {
    return this.history.viewHistory(projectId, threadId)
  }

  watchSubagent(
    parentThreadId: string,
    childId: string,
    notify: () => void,
  ): Promise<SubagentFeed> {
    return this.subagents.watchSubagent(parentThreadId, childId, notify)
  }

  readSubagent(
    parentThreadId: string,
    childId: string,
  ): Promise<SubagentDetail> {
    return this.subagents.readSubagent(parentThreadId, childId)
  }

  resumeHistory(projectId: string, threadId: string): Promise<void> {
    return this.resume.resumeHistory(projectId, threadId)
  }

  pinThread(threadId: string, pinned: boolean) {
    return this.maintenance.pinThread(threadId, pinned)
  }

  archiveThread(threadId: string) {
    return this.maintenance.archiveThread(threadId)
  }

  removeThread(threadId: string) {
    return this.maintenance.removeThread(threadId)
  }

  compact(threadId: string): Promise<void> {
    return this.turnControl.compact(threadId)
  }

  steer(
    threadId: string,
    expectedTurnId: string,
    text: string,
    requestId: string,
  ): Promise<void> {
    return this.turnControl.steer(threadId, expectedTurnId, text, requestId)
  }

  takeControl(threadId: string, expectedTurnId: string): Promise<void> {
    return this.turnControl.takeControl(threadId, expectedTurnId)
  }

  interrupt(threadId: string, expectedTurnId?: string): Promise<void> {
    return this.turnControl.interrupt(threadId, expectedTurnId)
  }

  approve(
    threadId: string,
    approvalId: string,
    decision: "accept" | "decline" | string[],
  ): Promise<void> {
    return this.turnControl.approve(threadId, approvalId, decision)
  }
}
