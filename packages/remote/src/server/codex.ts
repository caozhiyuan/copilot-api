import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import {
  goalPlanHint,
  maxGoalChars,
  type MessageOptions,
  type RemoteSkill,
} from "../composer"
import { normalizeSkills, unavailableSkill } from "./codex-skills"
import type {
  Project,
  SavedThread,
  Model,
  SubagentDetail,
  SubagentFeed,
  HistoryPage,
  HistoryView,
  Snapshot,
  Options,
  RecordValue,
} from "./codex-types"
import { RemoteActionError, MissingThreadError } from "./codex-errors"
import {
  object,
  string,
  array,
  samePath,
  assertProjectPath,
  MAX_THREADS,
} from "./codex-values"
import {
  clip,
  turnStatusText,
  MAX_TEXT,
  MAX_MESSAGES,
  MAX_TRANSCRIPT,
} from "./codex-messages"
import { prepareTurn, type PreparedTurn, type ResolvedTurn } from "./codex-turn"
import { type PendingContextResume, ConversationState } from "./codex-state"
import { CodexHistory } from "./codex-history"
import { CodexSubagents } from "./codex-subagents"
import { CodexRpc, codexClientVersion } from "./codex-rpc"
import { CodexThreadIndex } from "./codex-thread-index"
import {
  canChangeGoal,
  nativeGoal,
  type GoalChange,
  type GoalDetails,
  type Goal,
} from "./codex-goal"
import { CodexEvents } from "./codex-events"
import { mentionsFile, readProjectFile } from "./project-file"
import type { PreviewSource } from "../file-preview"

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
} from "./codex-types"
export { RemoteActionError } from "./codex-errors"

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
  private states = new Map<string, ConversationState>()
  // Compatibility selector for internal tests only. HTTP always supplies a scope.
  private selectedId: string | null = null
  private pendingContextResumes = new Map<string, PendingContextResume>()
  private models: Model[] = []
  private requests = new Map<string, "pending" | "sent" | "unknown">()
  private steerRequests = new Map<
    string,
    {
      turnId: string
      status: "pending" | "sent" | "unknown"
    }
  >()
  private error: string | null = null
  private readonly sharedProviders = new WeakMap<ConversationState, string>()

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

  private readonly history = new CodexHistory({
    child: () => this.rpc.process,
    threads: () => this.index.threads,
    refreshProjects: () => this.refreshProjects(),
    readOnlyCall: (method, params, resume) =>
      this.rpc.readOnlyCall(method, params, resume),
    projects: () => this.projects,
    project: (id) => this.project(id),
  })
  private readonly subagents = new CodexSubagents({
    child: () => this.rpc.process,
    threads: () => this.index.threads,
    refreshProjects: () => this.refreshProjects(),
    readOnlyCall: (method, params) => this.rpc.readOnlyCall(method, params),
    state: (id) => this.states.get(id),
    saved: (id) => this.saved(id),
    threadAllowed: (thread) => this.threadAllowed(thread),
    invalidate: (state) => {
      this.invalidateState(state)
      this.changed()
    },
  })

  private readonly events = new CodexEvents({
    state: (id) => this.states.get(id),
    allowedThread: (id) => this.allowedThread(id),
    changed: (state) => this.changed(state),
    clearTurn: (state, status, turnId, error) =>
      this.clearTurn(state, status, turnId, error),
    pendingResume: (id) => this.pendingContextResumes.get(id),
    contextResumeAllowed: (pending) => this.contextResumeAllowed(pending),
    write: (message) => this.rpc.write(message),
    subagents: this.subagents,
    sharedDaemon: () => !!this.options.sharedDaemon,
    canControlTurn: (state) => this.canControlTurn(state),
  })

  constructor(options: Options) {
    this.options = options
    this.index = new CodexThreadIndex(options.dataDir)
    this.projects = [...options.projects]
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
          && this.allowedThread(state.id)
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
    const allowed = !!state && this.allowedThread(state.id) && state.loaded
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
        .filter((t) => this.threadAllowed(t))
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
    this.refreshViewedGoal(state)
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
    this.resetConversationMetadata(state)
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

  private project(id: string): Project {
    const project = this.projects.find((p) => p.id === id)
    if (!project)
      throw new RemoteActionError("unknown_project", "Unknown project")
    return project
  }

  private threadAllowed(thread: SavedThread): boolean {
    return this.projects.some(
      (p) => p.id === thread.projectId && samePath(p.path, thread.path),
    )
  }

  private allowedThread(id: string): boolean {
    const state = this.states.get(id)
    const thread = state?.draft ?? this.index.threads.find((t) => t.id === id)
    return !state?.invalidated && !!thread && this.threadAllowed(thread)
  }

  private saved(id: string): SavedThread {
    const thread = this.index.threads.find((t) => t.id === id)
    if (!thread || !this.threadAllowed(thread))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    return thread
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
      for (const [id, pending] of this.pendingContextResumes) {
        if (!this.contextResumeAllowed(pending))
          this.pendingContextResumes.delete(id)
      }
      this.history.pruneHistory()
      for (const state of this.states.values()) {
        // Unpublished history import states are authorized by the candidate
        // and project checks in that operation, not the ownership index yet.
        if (
          !state.loaded
          && !this.index.threads.some((entry) => entry.id === state.id)
        )
          continue
        if (!this.allowedThread(state.id)) this.invalidateState(state)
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
      this.failed("Unable to initialize Codex App Server")
      throw err
    }
  }

  private failed(message: string) {
    // Remote still serves cached conversations, so keep checking project trust.
    this.rpc.disconnect(message, () => this.subagents.clearSubagentFeeds())
    this.history.clear()
    this.pendingContextResumes.clear()
    for (const state of this.states.values()) {
      this.events.finishCompactions(state, "")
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

  close(): Promise<void> {
    clearInterval(this.projectTimer)
    this.projectTimer = undefined
    return this.rpc.close()
  }

  private receive(message: RecordValue) {
    const method = string(message.method)
    if (this.options.sharedDaemon && method) {
      const params = object(message.params)
      const state = this.states.get(string(params.threadId))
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
        const settings = object(params.threadSettings)
        const path =
          restoring?.path
          ?? this.index.threads.find((t) => t.id === state.id)?.path
        const provider = this.sharedProviders.get(state)
        if (
          !path
          || (settings.cwd !== undefined
            && !samePath(string(settings.cwd), path))
          || (provider
            && settings.modelProvider !== undefined
            && settings.modelProvider !== provider)
        ) {
          this.invalidateState(state)
          this.changed()
          return
        }
        if (restoring && !provider && string(settings.modelProvider))
          this.sharedProviders.set(state, string(settings.modelProvider))
      }
    }
    if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      const params = object(message.params)
      const state = this.states.get(string(params.threadId))
      if (!state?.loaded || state.draft || !this.allowedThread(state.id)) return
      const goal =
        method === "thread/goal/cleared" ? null : (
          nativeGoal(params.goal, state.id, state.goalIncarnation)
        )
      if (goal !== undefined) {
        if (!goal) state.goalIncarnation++
        this.setGoal(state, goal)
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

  private setGoal(state: ConversationState, goal: Goal | null) {
    if (goal?.status !== "active" || goal.identity !== state.managedGoalId)
      state.managedGoalId = null
    state.goal = goal
    state.goalRevision++
  }

  private confirmTurn(state: ConversationState, id: string) {
    if (
      !id
      || !state.busy
      || state.settledTurns.has(id)
      || (state.turnId && state.turnId !== id)
      || (this.options.sharedDaemon
        && (!this.allowedThread(state.id)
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

  private resetConversationMetadata(
    state: ConversationState,
    result?: RecordValue,
  ) {
    const thread = object(result?.thread)
    if (this.options.sharedDaemon) {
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
    this.subagents.clearSubagentFeeds(state.id)
    state.contextUsage = null
    state.pendingDiff = undefined
    state.diffs.clear()
    state.pendingCompactions.clear()
    state.activity.reset()
  }

  private contextResumeAllowed(pending: PendingContextResume): boolean {
    return this.projects.some(
      (p) => p.id === pending.projectId && samePath(p.path, pending.path),
    )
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
      this.events.item(state, item, started, turnId)
    }
    for (const { turnId, live, id, text } of pending.replies) {
      if (live || turnId === latestTurnId)
        this.events.upsert(state, { id, role: "assistant", text })
    }
  }

  private endContextResume(pending: PendingContextResume) {
    if (this.pendingContextResumes.get(pending.threadId) === pending)
      this.pendingContextResumes.delete(pending.threadId)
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
    this.events.finishCompactions(state, status, turnId)
    this.events.clearApprovals(state)
    state.patches.clear()
    state.busy = false
    state.turnId = null
    state.clearStart()
    state.activity.reset()
    if (state.id && !this.allowedThread(state.id)) {
      state.materializedDraftId = null
      this.dropState(state)
      state.messages = []
      this.resetConversationMetadata(state)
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
  private async checkSharedScope(
    state: ConversationState,
    allowActive = false,
  ) {
    if (!this.options.sharedDaemon || state.draft) return
    const entry = this.saved(state.id)
    // Reapply the native current-provider/non-archived and project filters.
    // The daemon can be mutated by another client between browser requests.
    await this.history.prepareResume(
      entry.projectId,
      state.id,
      false,
      allowActive,
    )
    this.checkSendAccess(state, null)
    if (state.busy && !allowActive)
      throw new RemoteActionError(
        "thread_not_idle",
        "Conversation is active elsewhere",
      )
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
        && !this.allowedThread(state.id)
        && this.states.get(state.id) === state
      )
        this.dropState(state)
      this.changed()
    }
  }

  async createThread(projectId: string): Promise<string> {
    const child = this.rpc.process
    if (!child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    await this.refreshProjects()
    const project = this.project(projectId)
    if (this.index.threads.length >= MAX_THREADS)
      throw new Error("Remote thread limit reached")
    await assertProjectPath(project.path)
    await this.refreshProjects()
    if (!samePath(this.project(projectId).path, project.path))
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
  async selectThread(threadId: string): Promise<void> {
    await this.refreshProjects()
    const cached = this.states.get(threadId)
    const entry = cached?.draft ?? this.saved(threadId)
    if (!this.threadAllowed(entry))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    await assertProjectPath(entry.path)
    await this.refreshProjects()
    if (!this.allowedThread(threadId))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    const existing = this.states.get(threadId)
    if (existing?.loaded) {
      if (!existing.busy) await this.checkSharedScope(existing)
      this.refreshViewedGoal(existing)
      this.selected(existing)
      this.changed()
      return
    }
    if (existing) throw new RemoteActionError("busy", "Conversation is loading")
    const state = this.newState(threadId)
    try {
      await this.exclusive(state, async () => {
        await this.checkSharedScope(state, true)
        const contextRestore = this.beginContextResume(
          threadId,
          entry.projectId,
          entry.path,
        )
        try {
          const result = object(
            await this.rpc.call("thread/resume", {
              threadId,
              excludeTurns: true,
            }),
          )
          await this.refreshProjects()
          this.saved(threadId)
          const thread = object(result.thread)
          if (
            thread.id !== threadId
            || !samePath(string(thread.cwd), entry.path)
          )
            throw new RemoteActionError(
              "thread_mismatch",
              "Codex thread project mismatch",
            )
          const turns = await this.history.readRecentTurns(threadId)
          await this.refreshProjects()
          this.saved(threadId)
          await assertProjectPath(entry.path)
          if (
            state.invalidated
            || this.states.get(threadId) !== state
            || !this.allowedThread(threadId)
          )
            throw new RemoteActionError(
              "thread_mismatch",
              "Codex thread project mismatch",
            )
          if (
            !this.options.sharedDaemon
            && (object(thread.status).type === "active"
              || turns.some((turn) => turn.status === "inProgress"))
          )
            throw new RemoteActionError(
              "thread_not_idle",
              "Conversation is active elsewhere",
            )
          this.restoreConversation(state, contextRestore, result, turns)
          this.selected(state)
        } finally {
          this.endContextResume(contextRestore)
        }
      })
    } catch (error) {
      if (!state.loaded) {
        this.dropState(state)
        if (this.options.sharedDaemon)
          void this.rpc.call("thread/unsubscribe", { threadId }).catch(() => {})
      }
      throw error
    }
  }

  private checkResumeScope(state: ConversationState, result: RecordValue) {
    if (!this.options.sharedDaemon) return
    const observed = this.sharedProviders.get(state)
    const thread = object(result.thread)
    const provider =
      string(result.modelProvider) || string(thread.modelProvider)
    if (
      state.invalidated
      || this.states.get(state.id) !== state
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
    if (this.options.sharedDaemon) {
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
        this.events.item(state, item, live || undefined, string(turn.id))
      }
      if (string(turn.status) === "failed") {
        this.events.upsert(state, {
          id: randomUUID(),
          role: "status",
          text: turnStatusText("failed", turn.error),
        })
      }
    }
    this.applyContextResume(state, context, string(turns.at(-1)?.id))
    this.refreshViewedGoal(state)
  }

  private refreshViewedGoal(state: ConversationState) {
    if (state.loaded && !state.draft && this.allowedThread(state.id)) {
      // This optional read must never block reconnecting to an ordinary chat.
      void this.readGoal(state).catch(() => {})
    }
  }

  private readonly goalReads = new WeakMap<
    ConversationState,
    Promise<ConversationState["goal"]>
  >()
  private readGoal(state: ConversationState) {
    const pending = this.goalReads.get(state)
    if (pending) return pending
    const read = this.fetchGoal(state).finally(() =>
      this.goalReads.delete(state),
    )
    this.goalReads.set(state, read)
    return read
  }
  private async fetchGoal(state: ConversationState) {
    const id = state.id
    const revision = state.goalRevision
    const child = this.rpc.process
    const result = object(
      await this.rpc.readOnlyCall("thread/goal/get", { threadId: id }),
    )
    this.checkSendAccess(state, null)
    if (!child || child !== this.rpc.process || state.id !== id)
      throw new RemoteActionError("disconnected", "Codex disconnected")
    if (state.goalRevision !== revision) return state.goal
    const goal =
      result.goal === null ?
        null
      : nativeGoal(result.goal, id, state.goalIncarnation)
    if (goal === undefined)
      throw new RemoteActionError("goal_unavailable", "Goal unavailable")
    if (!goal && state.goal) state.goalIncarnation++
    this.setGoal(state, goal)
    this.changed(state)
    return goal
  }

  private async freshGoal(state: ConversationState) {
    // A read issued before the user confirmed the action is not sufficient.
    while (this.goalReads.has(state))
      await this.goalReads.get(state)?.catch(() => null)
    return this.readGoal(state)
  }

  async changeGoal(
    threadId: string,
    change: GoalChange,
    requestId: string,
    { objective, expectedGoalId, ...settings }: GoalDetails = {},
  ) {
    await this.refreshProjects()
    const state = this.viewState(threadId)
    if (!state?.loaded || !this.allowedThread(state.id))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    const key = (id: string) => "goal:" + id + ":" + requestId
    if (this.alreadySent(key(threadId))) return
    if (state.id !== threadId)
      throw new RemoteActionError("unknown_thread", "Unknown draft")
    if (
      !requestId
      || requestId.length > 128
      || (change === "create"
        && (!objective?.trim() || objective.length > maxGoalChars))
      || (change !== "create" && !expectedGoalId)
    )
      throw new Error("Invalid goal")
    const activating = change === "create" || change === "resume"
    const checkScope = () =>
      this.checkSharedScope(state, !activating && this.canControlTurn(state))
    const checkPlan = (plan: boolean) => {
      if (activating && plan)
        throw new RemoteActionError("goal_plan_mode", goalPlanHint)
    }
    checkPlan(settings.plan ?? state.plan)
    return this.exclusive(
      state,
      async () => {
        const draft = state.draft
        const entry = this.checkSendAccess(state, draft)
        await assertProjectPath(entry.path)
        await checkScope()
        await this.refreshProjects()
        this.checkSendAccess(state, draft)
        if (this.requests.size + (draft ? 2 : 1) > 10_000)
          throw new Error("Request history limit reached; restart Remote")
        let started:
          Awaited<ReturnType<typeof this.materializeDraft>> | undefined
        if (draft) {
          if (change !== "create" || !objective)
            throw new RemoteActionError("goal_changed", "No goal")
          // Create a saved native thread but do not submit an ordinary user turn.
          started = await this.materializeDraft(
            state,
            draft,
            prepareTurn(this.models, null, true, {
              ...settings,
              text: objective,
            }),
          )
        }
        let dispatched = false
        const nativeId = state.id
        try {
          if (activating) {
            // A resumed thread may have different feature overrides from the server.
            // Never enable goals on the user's behalf. Pause/clear must stay available.
            const features = object(
              await this.rpc
                .readOnlyCall("experimentalFeature/list", {
                  threadId: nativeId,
                  names: ["goals"],
                  limit: 1,
                })
                .catch(() => null),
            )
            if (
              !Array.isArray(features.data)
              || features.nextCursor
              || features.data.some(
                (entry: unknown) =>
                  object(entry).name === "goals"
                  && object(entry).enabled !== true,
              )
            ) {
              throw new RemoteActionError(
                "goal_unavailable",
                "Native goal tools are unavailable",
              )
            }
          }
          await this.refreshProjects()
          this.checkSendAccess(state, null)
          await assertProjectPath(entry.path)
          this.checkSendAccess(state, null)
          const verifyGoal = (current: Goal | null) => {
            this.checkSendAccess(state, null)
            if (!canChangeGoal(change, current, expectedGoalId))
              throw new RemoteActionError("goal_changed", "Goal changed")
            return current
          }
          const current = verifyGoal(await this.freshGoal(state))
          if (
            activating
            && Object.values(settings).some((value) => value !== undefined)
          ) {
            const turn =
              started?.turn
              ?? prepareTurn(this.models, state.activeModel, false, {
                ...settings,
                text: objective ?? current!.objective,
              }).resolve(state.activeModel, state.activeEffort)
            // Apply the same explicit settings as ordinary sends, without
            // creating a paid turn. Native goals may start work immediately.
            const { input: _input, ...overrides } = turn.params
            if (Object.keys(overrides).length) {
              if (!draft) await checkScope()
              const settingsRevision = state.settingsRevision
              await this.rpc.call("thread/settings/update", {
                threadId: nativeId,
                ...overrides,
              })
              this.checkSendAccess(state, null)
              if (settingsRevision === state.settingsRevision) {
                if (turn.model) state.activeModel = turn.model
                state.activeEffort = turn.reasoning
                if (turn.plan !== undefined) state.plan = turn.plan
                if (turn.fast !== undefined) state.fast = turn.fast
              }
              await this.refreshProjects()
              await assertProjectPath(entry.path)
              this.checkSendAccess(state, null)
              verifyGoal(await this.freshGoal(state))
            }
          }
          // The native protocol accepts threadId only, not a compare-and-set
          // token. Recheck as late as possible; independent App Servers may
          // still replace the goal between this check and the native write.
          if (!draft) await checkScope()
          if (state.busy && (activating || !this.canControlTurn(state)))
            throw new RemoteActionError("busy", "Conversation is active")
          verifyGoal(state.goal)
          checkPlan(state.plan)
          const revision = state.goalRevision
          const incarnation = state.goalIncarnation
          const record = (status: "sent" | "pending" | "unknown") => {
            this.requests.set(key(threadId), status)
            this.requests.set(key(nativeId), status)
          }
          record("pending")
          dispatched = true
          const result = object(
            await this.rpc.call(
              change === "clear" ? "thread/goal/clear" : "thread/goal/set",
              {
                threadId: nativeId,
                origin: "user",
                ...(change !== "clear" && {
                  status: change === "pause" ? "paused" : "active",
                }),
                ...(change === "create" && { objective: objective?.trim() }),
              },
            ),
          )
          record("sent")
          await this.refreshProjects()
          this.checkSendAccess(state, null)
          // Notifications can precede the acknowledgement, including a newer state.
          const goal =
            change === "clear" ? null : (
              nativeGoal(result.goal, nativeId, incarnation)
            )
          if (state.goalRevision === revision) {
            if (goal === undefined)
              throw new RemoteActionError(
                "dispatch_unknown",
                "Goal response invalid",
              )
            if (!goal && state.goal) state.goalIncarnation++
            this.setGoal(state, goal)
          }
          // Bind only the exact acknowledged goal, including a notification
          // that beat the response. A replacement cannot inherit this grant.
          if (
            activating
            && goal?.status === "active"
            && state.goal?.status === "active"
            && state.goal.identity === goal.identity
            && state.goalIncarnation === incarnation
          ) {
            state.managedGoalId = goal.identity
            if (this.options.sharedDaemon && state.turnId && !state.control)
              this.grantControl(state, "manual")
          }
        } catch (err) {
          const rejected =
            err instanceof RemoteActionError
            && (err.code === "codex_rejected"
              || err.code === "goal_unavailable")
          if (dispatched && !rejected) {
            this.requests.set(key(threadId), "unknown")
            this.requests.set(key(nativeId), "unknown")
            this.refreshViewedGoal(state)
          } else {
            this.requests.delete(key(threadId))
            this.requests.delete(key(nativeId))
            if (draft && !state.goal && !state.busy) {
              await this.restoreDraft(state, draft)
              void this.rpc
                .call("thread/unsubscribe", { threadId: nativeId })
                .catch(() => {})
            }
          }
          throw err
        }
      },
      activating,
      !activating,
    )
  }

  private alreadySent(key: string): boolean {
    const state = this.requests.get(key)
    if (state === "pending")
      throw new RemoteActionError("busy", "Message dispatch in progress")
    if (state === "unknown")
      throw new RemoteActionError(
        "dispatch_unknown",
        "Message delivery is uncertain",
      )
    return state === "sent"
  }

  private async previewReference(
    projectId: string,
    path: string,
    source: PreviewSource,
  ) {
    const { threadId, messageId, history, childId } = source
    if (history) {
      if (childId) return false
      const view = await this.viewHistory(projectId, threadId)
      return (
        view.entry.projectId === projectId
        && view.entry.id === threadId
        && mentionsFile(
          view.messages.find((m) => m.id === messageId),
          path,
        )
      )
    }
    const state = this.states.get(threadId)
    if (
      !state?.loaded
      || state.draft
      || !this.allowedThread(threadId)
      || this.saved(threadId).projectId !== projectId
    )
      return false
    await this.checkSharedScope(state, true)
    if (childId) {
      const live = this.subagents.liveMessage(threadId, childId, messageId)
      if (live) return mentionsFile(live, path)
      const detail = await this.readSubagent(threadId, childId)
      return (
        detail.available
        && mentionsFile(
          detail.messages.find((m) => m.id === messageId),
          path,
        )
      )
    }
    return mentionsFile(
      state.messages.find((m) => m.id === messageId),
      path,
    )
  }

  async readPreview(projectId: string, path: string, source?: PreviewSource) {
    if (!source) return null
    await this.refreshProjects()
    const project = this.project(projectId)
    const file = await readProjectFile(project.path, path, this.options, () =>
      this.previewReference(projectId, path, source),
    )
    await this.refreshProjects()
    if (!source.history && !this.allowedThread(source.threadId)) return null
    return samePath(this.project(projectId).path, project.path) ? file : null
  }

  async readDiff(threadId: string, messageId: string) {
    await this.refreshProjects()
    const state = this.states.get(threadId)
    if (!state?.loaded || state.draft || !state.findDiff(messageId))
      throw new RemoteActionError("unknown_thread", "No matching diff")
    await assertProjectPath(this.saved(threadId).path)
    await this.checkSharedScope(state, true)
    await this.refreshProjects()
    this.checkSendAccess(state, null)
    const diff = state.findDiff(messageId)
    if (!diff) throw new RemoteActionError("unknown_thread", "Diff expired")
    return { diff: diff.text, revision: diff.summary.revision }
  }

  private async skillsForThread(threadId: string) {
    await this.refreshProjects()
    const child = this.rpc.process
    const state = this.states.get(threadId)
    if (!child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    if (!state?.loaded || !this.allowedThread(threadId))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    const draft = state.draft
    const entry = this.checkSendAccess(state, draft)
    await assertProjectPath(entry.path)
    let result: unknown
    try {
      result = await this.rpc.readOnlyCall("skills/list", {
        cwds: [entry.path],
        forceReload: true,
      })
    } catch {
      throw unavailableSkill()
    }
    await this.refreshProjects()
    const current = this.checkSendAccess(state, draft)
    await assertProjectPath(current.path)
    if (
      child !== this.rpc.process
      || current.projectId !== entry.projectId
      || !samePath(current.path, entry.path)
      || this.states.get(threadId) !== state
      || !this.allowedThread(threadId)
    )
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    return normalizeSkills(result, current.path)
  }

  async listSkills(threadId: string): Promise<RemoteSkill[]> {
    return (await this.skillsForThread(threadId)).map(
      ({ id, name, description }) => ({ id, name, description }),
    )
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
    await this.refreshProjects()
    const alias = [...this.states.values()].find(
      (entry) => entry.materializedDraftId === threadId,
    )
    if (
      (this.allowedThread(threadId) || (alias && this.allowedThread(alias.id)))
      && this.alreadySent(key)
    )
      return
    if (!this.allowedThread(threadId))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    const state = this.states.get(threadId)
    if (!state?.loaded)
      throw new RemoteActionError(
        "unknown_thread",
        "Load the conversation first",
      )
    return this.exclusive(
      state,
      async () => {
        if (this.alreadySent(key)) return
        const draft = state.draft?.id === threadId ? state.draft : null
        const entry = this.checkSendAccess(state, draft)
        const skill =
          options.skillId ?
            (await this.skillsForThread(threadId)).find(
              (item) => item.id === options.skillId,
            )
          : undefined
        if (options.skillId && !skill) throw unavailableSkill()
        const prepared = prepareTurn(this.models, state.activeModel, !!draft, {
          skill,
          ...options,
          text,
          model,
          effort,
        })
        await assertProjectPath(entry.path)
        if (this.requests.size + (draft ? 2 : 1) > 10_000)
          throw new Error("Request history limit reached; restart Remote")
        await this.refreshProjects()
        this.checkSendAccess(state, draft)
        await assertProjectPath(entry.path)
        this.checkSendAccess(state, draft)

        if (!draft && entry.title === "New conversation") {
          await this.updateThreadTitle(entry, prepared.title)
          await this.refreshProjects()
          this.checkSendAccess(state, draft)
        }
        await this.checkSharedScope(state)
        const started =
          draft ? await this.materializeDraft(state, draft, prepared) : null
        const nativeThreadId = started?.nativeThreadId ?? threadId
        if (
          !this.allowedThread(nativeThreadId)
          || this.states.get(nativeThreadId) !== state
          || !this.rpc.process
        ) {
          if (draft) {
            await this.index.remove(nativeThreadId)
            this.dropState(state)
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

  private checkSendAccess(state: ConversationState, draft: SavedThread | null) {
    if (
      this.states.get(state.id) !== state
      || state.invalidated
      || (draft && (state.draft !== draft || !this.threadAllowed(draft)))
    )
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    return draft ?? this.saved(state.id)
  }

  private updateThreadTitle(entry: SavedThread, title: string) {
    return this.index.runExclusive(async () => {
      const originalTitle = entry.title
      entry.title = title
      try {
        await this.index.save()
      } catch (error) {
        entry.title = originalTitle
        throw error
      }
    })
  }

  private async materializeDraft(
    state: ConversationState,
    draft: SavedThread,
    prepared: PreparedTurn,
  ) {
    if (this.index.threads.length >= MAX_THREADS)
      throw new Error("Remote thread limit reached")
    const child = this.rpc.process
    if (prepared.needsConfiguredModel) {
      // The project configuration can override the catalog default.
      // Only inspect the model, and recheck the actual thread below.
      const config = object(
        await this.rpc
          .call("config/read", {
            cwd: draft.path,
            includeLayers: false,
            excludeOrigins: true,
          })
          .catch(() => null),
      )
      prepared.checkDraftModel(string(object(config.config).model))
      await this.refreshProjects()
      this.checkSendAccess(state, draft)
      await assertProjectPath(draft.path)
      this.checkSendAccess(state, draft)
    } else prepared.checkDraftModel()
    const result = object(
      await this.rpc.call("thread/start", {
        cwd: draft.path,
        ephemeral: false,
      }),
    )
    const thread = object(result.thread)
    const nativeThreadId = string(thread.id)
    if (
      !nativeThreadId
      || !samePath(string(thread.cwd), draft.path)
      || this.index.threads.some((t) => t.id === nativeThreadId)
    )
      throw new RemoteActionError(
        "thread_mismatch",
        "Codex thread project mismatch",
      )
    try {
      const turn = prepared.resolve(
        string(result.model) || string(thread.model),
        string(result.reasoningEffort) || null,
      )
      const checkConnection = () => {
        if (!child || this.rpc.process !== child)
          throw new RemoteActionError("disconnected", "Codex is disconnected")
      }
      checkConnection()
      await this.refreshProjects()
      this.checkSendAccess(state, draft)
      await assertProjectPath(draft.path)
      checkConnection()
      const materialized = {
        ...draft,
        id: nativeThreadId,
        title: prepared.title,
      }
      // Publish the actual native ID to disk immediately before dispatch,
      // but do not publish a fake Recent entry while setup is still pending.
      await this.index.runExclusive(async () => {
        if (
          this.index.threads.length >= MAX_THREADS
          || this.index.threads.some((t) => t.id === nativeThreadId)
          || this.states.has(nativeThreadId)
        )
          throw new RemoteActionError(
            "thread_mismatch",
            "Codex thread project mismatch",
          )
        const next = [materialized, ...this.index.threads]
        await this.index.save(next)
        try {
          await this.refreshProjects()
          this.checkSendAccess(state, draft)
          await assertProjectPath(draft.path)
          this.checkSendAccess(state, draft)
          checkConnection()
        } catch (error) {
          // No turn was dispatched. Roll back the known empty index entry.
          await this.index.save()
          throw error
        }
        this.index.threads = next
        state.draft = null
        state.materializedDraftId = draft.id
        this.moveState(state, nativeThreadId)
        state.messages = []
        this.resetConversationMetadata(state, result)
        state.patches.clear()
      })
      return { nativeThreadId, turn }
    } catch (error) {
      // Release only an unpublished handle from this app-server. Once
      // dispatch starts even a lost reply must retain the native thread.
      if (
        child
        && this.rpc.process === child
        && !this.states.has(nativeThreadId)
        && !this.index.threads.some((t) => t.id === nativeThreadId)
      )
        await this.rpc
          .call("thread/unsubscribe", { threadId: nativeThreadId })
          .catch(() => {})
      throw error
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
      this.requests.set(key, status)
      this.requests.set(nativeKey, status)
    }
    const settingsRevision = state.settingsRevision
    record("pending")
    state.busy = true
    this.changed()
    try {
      const result = object(
        await this.rpc.call("turn/start", {
          threadId: nativeThreadId,
          ...turn.params,
        }),
      )
      record("sent")
      // Native settings notifications can precede the turn/start reply.
      if (
        this.allowedThread(nativeThreadId)
        && state.settingsRevision === settingsRevision
      ) {
        if (turn.model) state.activeModel = turn.model
        state.activeEffort = turn.reasoning
        if (turn.plan !== undefined) state.plan = turn.plan
        if (turn.fast !== undefined) state.fast = turn.fast
      }
      const nativeTurn = object(result.turn)
      // turn/completed may arrive before the RPC response.
      this.confirmTurn(state, string(nativeTurn.id))
    } catch (err) {
      record("unknown")
      if (
        err instanceof MissingThreadError
        && !state.turnId
        && state.id === nativeThreadId
      ) {
        this.requests.delete(key)
        this.requests.delete(nativeKey)
        if (!draft) {
          this.clearTurn(state, "failed")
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
        this.clearTurn(state, "delivery unconfirmed")
      throw new RemoteActionError(
        "dispatch_unknown",
        "Message delivery is uncertain",
      )
    }
  }

  private async restoreDraft(state: ConversationState, draft: SavedThread) {
    // The native handle was missing before turn admission. No user
    // message ran, so restore the same local draft for an explicit retry.
    try {
      await this.index.remove(state.id)
    } catch (error) {
      // Preserve the indexed entry if even the rollback write failed.
      this.clearTurn(state, "failed")
      throw error
    }
    state.materializedDraftId = null
    state.draft = this.threadAllowed(draft) ? draft : null
    if (state.draft) this.moveState(state, state.draft.id)
    state.messages = []
    this.resetConversationMetadata(state)
    this.clearTurn(state, "")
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

  async resumeHistory(projectId: string, threadId: string): Promise<void> {
    await this.refreshProjects()
    const existingState = this.states.get(threadId)
    const currentProject = this.project(projectId)
    this.history.requireCandidate(threadId, currentProject)
    if (existingState?.loaded && existingState.busy) {
      const owned = this.saved(threadId)
      if (
        owned.projectId !== projectId
        || !samePath(owned.path, currentProject.path)
      )
        throw this.history.historyExpired()
      await this.selectThread(threadId)
      return
    }
    const state = existingState ?? this.newState(threadId)
    try {
      return await this.exclusive(state, async () => {
        let contextRestore: PendingContextResume | null = null
        try {
          const { project, existing, check, eligible } =
            await this.history.prepareResume(
              projectId,
              threadId,
              true,
              !!this.options.sharedDaemon,
            )
          // Recheck eligibility even on an already-active conversation. A
          // duplicate browser retry needs neither another resume nor an index write.
          if (existing && state.loaded) {
            this.selected(state)
            return
          }
          contextRestore = this.beginContextResume(
            threadId,
            projectId,
            project.path,
          )
          const result = object(
            await this.rpc.call("thread/resume", {
              threadId,
              excludeTurns: true,
            }),
          )
          await check(project.path)
          const thread = object(result.thread)
          const history = eligible(thread)
          const turns = await this.history.readRecentTurns(threadId)
          await check(project.path)
          if (
            !this.options.sharedDaemon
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
            await this.index.runExclusive(async () => {
              if (
                this.index.threads.length >= MAX_THREADS
                || this.index.threads.some((t) => t.id === threadId)
              )
                throw this.history.historyExpired()
              const next = [
                {
                  id: threadId,
                  projectId,
                  title: history.title,
                  path: project.path,
                },
                ...this.index.threads,
              ]
              await this.index.save(next)
              try {
                await check(project.path)
                this.checkResumeScope(state, result)
              } catch (error) {
                await this.index.save()
                throw error
              }
              this.index.threads = next
            })
          }
          this.restoreConversation(state, contextRestore, result, turns)
          this.selected(state)
        } finally {
          if (contextRestore) this.endContextResume(contextRestore)
        }
      })
    } catch (error) {
      if (!existingState && !state.loaded) {
        this.dropState(state)
        if (this.options.sharedDaemon)
          void this.rpc.call("thread/unsubscribe", { threadId }).catch(() => {})
      }
      throw error
    }
  }

  async pinThread(threadId: string, pinned: boolean): Promise<void> {
    await this.refreshProjects()
    const entry = this.saved(threadId)
    await assertProjectPath(entry.path)
    await this.index.runExclusive(async () => {
      await this.refreshProjects()
      const current = this.saved(threadId)
      if (!this.allowedThread(threadId) || !samePath(current.path, entry.path))
        throw new RemoteActionError("unknown_thread", "Unknown thread")
      if (!!current.pinned === pinned) return
      const previous = this.index.threads
      const { pinned: _pinned, ...fields } = current
      const next = { ...fields, ...(pinned && { pinned: true }) }
      await this.index.save(
        previous.map((thread) => (thread === current ? next : thread)),
      )
      try {
        await this.refreshProjects()
        if (!this.allowedThread(threadId))
          throw new RemoteActionError("unknown_thread", "Unknown thread")
      } catch (error) {
        await this.index.save(previous)
        throw error
      }
      // Keep object identity for an in-flight title update on this thread.
      if (pinned) current.pinned = true
      else delete current.pinned
      this.changed()
    })
  }

  archiveThread(threadId: string): Promise<{ archived: boolean }> {
    return this.removeRecent(threadId, true)
  }

  async removeThread(threadId: string): Promise<void> {
    await this.removeRecent(threadId, false)
  }

  private assertRemovable(state: ConversationState) {
    if (!this.rpc.process)
      throw new RemoteActionError("disconnected", "Codex disconnected")
    this.checkSendAccess(state, null)
    if (state.busy || state.approvals.size || state.goal?.status === "active")
      throw new RemoteActionError("busy", "Conversation is active")
  }

  private async checkRemovalGoal(state: ConversationState) {
    // A fresh native read is needed even for an unloaded Recent entry. Only
    // a proven unsupported/disabled Goals RPC is equivalent to no active goal.
    while (this.goalReads.has(state))
      await this.goalReads.get(state)?.catch(() => null)
    this.assertRemovable(state)
    const value = await this.rpc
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
    await this.refreshProjects()
    this.saved(threadId)
    const existingState = this.states.get(threadId)
    const state = existingState ?? this.newState(threadId)
    try {
      return await this.exclusive(state, async () => {
        await this.refreshProjects()
        const entry = this.saved(threadId)
        await assertProjectPath(entry.path)
        await this.refreshProjects()
        this.saved(threadId)
        this.assertRemovable(state)
        let archived = false
        let metadata: RecordValue | undefined
        try {
          metadata = object(
            await this.rpc.call("thread/read", {
              threadId,
              includeTurns: false,
            }),
          )
        } catch (error) {
          // Only an explicitly missing thread from the authoritative metadata
          // read permits removing a stale Remote-owned index entry.
          if (!(error instanceof MissingThreadError)) throw error
        }
        await this.refreshProjects()
        this.saved(threadId)
        await assertProjectPath(entry.path)
        if (
          state.invalidated
          || !this.allowedThread(threadId)
          || this.states.get(threadId) !== state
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
          const alreadyArchived = await this.history.isArchived(entry)
          this.assertRemovable(state)
          nativeLive = !alreadyArchived
        }
        if (nativeLive) {
          if (archive) await this.checkSharedScope(state)
          else {
            // Removing an entry uses the native current-provider filter in
            // isolated mode as well as shared mode.
            await this.history.prepareResume(entry.projectId, threadId, false)
          }
          await this.checkRemovalGoal(state)
          this.assertRemovable(state)
          if (archive) {
            await this.rpc.call("thread/archive", { threadId })
            archived = true
          }
        }
        // Serialize with other index mutations and recheck after persistence.
        await this.index.runExclusive(async () => {
          if (!archived) this.assertRemovable(state)
          const previous = this.index.threads
          const remaining = previous.filter((thread) => thread.id !== threadId)
          await this.index.save(remaining)
          try {
            await this.refreshProjects()
            if (!archived) this.assertRemovable(state)
          } catch (error) {
            await this.index.save(previous)
            throw error
          }
          this.index.threads = remaining
        })
        // Keep the state reserved until the local subscription is released:
        // a concurrent History Resume cannot rejoin before unsubscribe settles.
        if (!archive && metadata && state.loaded && !state.busy)
          await this.rpc
            .call("thread/unsubscribe", { threadId })
            .catch(() => {})
        this.dropState(state)
        return { archived }
      })
    } catch (error) {
      if (!existingState && !state.loaded) this.dropState(state)
      throw error
    }
  }

  async compact(threadId: string): Promise<void> {
    const state = this.states.get(threadId)
    if (!state?.loaded || state.draft || state.invalidated)
      throw new RemoteActionError(
        "unknown_thread",
        "Load the conversation first",
      )
    return this.exclusive(
      state,
      async () => {
        await this.refreshProjects()
        const entry = this.saved(threadId)
        await assertProjectPath(entry.path)
        await this.refreshProjects()
        this.saved(threadId)
        await assertProjectPath(entry.path)
        if (
          this.states.get(threadId) !== state
          || state.busy
          || !this.allowedThread(threadId)
        )
          throw new RemoteActionError(
            "unknown_thread",
            "Select an idle conversation",
          )
        await this.checkSharedScope(state)
        // The empty RPC response only acknowledges dispatch. Use the normal
        // turn and contextCompaction notifications to report the outcome.
        state.busy = true
        state.manualCompact = true
        this.changed(state)
        try {
          await this.rpc.call("thread/compact/start", { threadId })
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

    const state = this.states.get(threadId)
    const process = this.rpc.process
    const key = JSON.stringify([threadId, requestId])
    const stale = () =>
      new RemoteActionError("stale_turn", "The active turn has changed")
    const checkAccess = (path?: string) => {
      if (!process || this.rpc.process !== process)
        throw new RemoteActionError("disconnected", "Codex is disconnected")
      const entry = this.saved(threadId)
      if (path && !samePath(entry.path, path))
        throw new RemoteActionError("project_changed", "Project path changed")
      if (
        !state?.loaded
        || state.invalidated
        || this.states.get(threadId) !== state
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
    await this.refreshProjects()
    const entry = checkAccess()
    await assertProjectPath(entry.path)
    await this.refreshProjects()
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
      || !this.canControlTurn(state)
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
        await this.rpc.call("turn/steer", {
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
    const state = this.states.get(threadId)
    if (!state || !expectedTurnId || this.takeoverId(state) !== expectedTurnId)
      throw new RemoteActionError("stale_turn", "The active turn has changed")
    await this.checkSharedScope(state, true)
    if (this.takeoverId(state) !== expectedTurnId)
      throw new RemoteActionError("stale_turn", "The active turn has changed")
    // A late turn/start ACK must not re-enable automatic approval replies.
    state.clearStart()
    this.grantControl(state, "manual")
  }

  async interrupt(threadId: string, expectedTurnId?: string): Promise<void> {
    const state = this.states.get(threadId)
    const turnId =
      state?.busy && !state.compacting && this.canControlTurn(state) ?
        state.turnId
      : null
    if (expectedTurnId !== undefined && (!turnId || expectedTurnId !== turnId))
      throw new RemoteActionError("stale_turn", "The active turn has changed")
    if (!turnId) throw new Error("No active turn")
    // Stop automatic continuation before interrupting a Remote-managed goal.
    if (state?.managedGoalId && !state.invalidated) {
      await this.changeGoal(threadId, "pause", randomUUID(), {
        expectedGoalId: state.managedGoalId,
      })
      if (!state.busy) return
      if (
        state.turnId !== turnId
        || state.compacting
        || !this.canControlTurn(state)
      )
        throw new RemoteActionError("stale_turn", "The active turn has changed")
    }
    // Forward the exact native turn, never whatever another browser started.
    await this.rpc.call("turn/interrupt", { threadId, turnId })
  }

  async approve(
    threadId: string,
    approvalId: string,
    decision: "accept" | "decline" | string[],
  ): Promise<void> {
    await this.refreshProjects()
    const entry = this.saved(threadId)
    await assertProjectPath(entry.path)
    await this.refreshProjects()
    this.saved(threadId)
    await assertProjectPath(entry.path)
    const state = this.states.get(threadId)
    if (
      !state?.loaded
      || !state.busy
      || !this.allowedThread(threadId)
      || !this.canControlTurn(state)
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
    this.rpc.write({ id: approval.rpcId, result })
    this.changed()
    return Promise.resolve()
  }
}
