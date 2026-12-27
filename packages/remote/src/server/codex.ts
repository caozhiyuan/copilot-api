import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import { join } from "node:path"
import type { MessageOptions } from "../composer"
import type {
  Project,
  SavedThread,
  Message,
  Model,
  SubagentDetail,
  SubagentFeed,
  HistoryPage,
  HistoryView,
  ContextUsage,
  Snapshot,
  Options,
  RecordValue,
  RpcId,
} from "./codex-types"
import {
  SubagentReadError,
  RemoteActionError,
  MissingThreadError,
} from "./codex-errors"
import {
  object,
  string,
  array,
  rpcId,
  samePath,
  assertProjectPath,
  MAX_THREADS,
} from "./codex-values"
import {
  MAX_TEXT,
  MAX_MESSAGES,
  MAX_TRANSCRIPT,
  clip,
  toolSummary,
  userMessageText,
  completedThought,
  parseQuestions,
} from "./codex-messages"
import { reasoningEvent, activityItemId } from "./codex-activity"
import { type PendingContextResume, ConversationState } from "./codex-state"
import { CodexHistory } from "./codex-history"
import { CodexSubagents } from "./codex-subagents"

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

type Pending = {
  method: string
  threadId: string
  expectedTurnId?: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}
const MAX_LINE = 16 * 1024 * 1024
const MAX_SUBAGENT_READ_LINE = 2 * 1024 * 1024
const MAX_READ_ONLY_CALLS = 8
const SUBAGENT_READ_TIMEOUT = 6000
const TURN_PROBE_TIMEOUT = 1000
const REQUEST_TIMEOUT = 60_000
const APPROVAL_TIMEOUT = 5 * 60_000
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
const MAX_ACTIVE_THREADS = 4
const MAX_LOADED_THREADS = 64
const MAX_DRAFTS = 32
export class CodexController {
  private readonly options: Options
  private child: ChildProcessWithoutNullStreams | null = null
  private projects: Project[]
  private projectTimer: ReturnType<typeof setInterval> | undefined
  private projectRefresh: Promise<void> | undefined
  private pending = new Map<number, Pending>()
  // Retain per-request limits until late responses have drained, even after timeout.
  private readOnlyIds = new Map<number, number>()
  private nextId = 0
  private threads: SavedThread[] = []
  private states = new Map<string, ConversationState>()
  // Compatibility selector for internal tests only. HTTP always supplies a scope.
  private selectedId: string | null = null
  private indexQueue: Promise<void> = Promise.resolve()
  private pendingContextResumes = new Map<string, PendingContextResume>()
  private models: Model[] = []
  private readOnlyResources = new Map<number, string>()
  private requests = new Map<string, "pending" | "sent" | "unknown">()
  private steerRequests = new Map<
    string,
    {
      turnId: string
      status: "pending" | "sent" | "unknown"
    }
  >()
  private error: string | null = null

  private readonly history = new CodexHistory({
    child: () => this.child,
    threads: () => this.threads,
    refreshProjects: () => this.refreshProjects(),
    readOnlyCall: (method, params, resume) =>
      this.readOnlyCall(method, params, resume),
    projects: () => this.projects,
    project: (id) => this.project(id),
  })
  private readonly subagents = new CodexSubagents({
    child: () => this.child,
    threads: () => this.threads,
    refreshProjects: () => this.refreshProjects(),
    readOnlyCall: (method, params) => this.readOnlyCall(method, params),
    state: (id) => this.states.get(id),
    saved: (id) => this.saved(id),
    threadAllowed: (thread) => this.threadAllowed(thread),
    invalidate: (state) => {
      this.invalidateState(state)
      this.changed()
    },
  })
  constructor(options: Options) {
    this.options = options
    this.projects = [...options.projects]
  }

  snapshot(threadId?: string | null): Snapshot {
    const scope = threadId === undefined ? this.selectedId : threadId
    const state =
      scope ?
        (this.states.get(scope)
        ?? [...this.states.values()].find(
          (entry) => entry.materializedDraftId === scope,
        ))
      : undefined
    const allowed = !!state && this.allowedThread(state.id) && state.loaded
    const stopping = !!state?.busy && !allowed
    const metadata = structuredClone({
      projects: this.projects.map(({ id, name }) => ({ id, name })),
      threads: this.threads
        .filter((t) => this.threadAllowed(t))
        .map(({ id, projectId, title }) => {
          const current = this.states.get(id)
          return {
            id,
            projectId,
            title,
            ...(current?.busy || current?.reserved ? { busy: true } : {}),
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
      activeTurnId:
        allowed && this.child && state.busy && !state.draft ?
          state.turnId || null
        : null,
      ...(stopping && this.child && state.turnId ?
        { stopTurnId: state.turnId }
      : {}),
      models: this.models,
      plan: !!allowed && state.plan,
      fast: !!allowed && state.fast,
      activeModel: allowed ? state.activeModel : null,
      activeEffort: allowed ? state.activeEffort : null,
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
        && this.child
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
      (state) => state.busy || state.reserved,
    ).length
  }

  private newState(
    id: string,
    draft: SavedThread | null = null,
  ): ConversationState {
    if (this.states.size >= MAX_LOADED_THREADS)
      throw new RemoteActionError(
        "busy",
        "Loaded conversation limit reached; restart Remote",
      )
    const state = new ConversationState(id, draft)
    this.states.set(id, state)
    return state
  }

  private selected(state: ConversationState) {
    this.selectedId = state.id
  }

  private dropState(state: ConversationState) {
    if (this.states.get(state.id) !== state) return
    this.clearApprovals(state)
    this.subagents.clearSubagentFeeds(state.id)
    this.states.delete(state.id)
    if (this.selectedId === state.id) this.selectedId = null
  }

  private invalidateState(state: ConversationState) {
    if (state.invalidated) return
    state.invalidated = true
    state.messages = []
    this.resetConversationMetadata(state)
    state.patches.clear()
    for (const approval of state.approvals.values()) {
      state.approvals.delete(approval.id)
      clearTimeout(approval.timer)
      try {
        this.write({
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

  // Only index mutation/read-modify-write is serialized, never a model turn.
  private async withIndex<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.indexQueue
    let release!: () => void
    this.indexQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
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
    const thread = state?.draft ?? this.threads.find((t) => t.id === id)
    return !state?.invalidated && !!thread && this.threadAllowed(thread)
  }

  private saved(id: string): SavedThread {
    const thread = this.threads.find((t) => t.id === id)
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
          && !this.threads.some((entry) => entry.id === state.id)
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

  private get indexPath() {
    return join(this.options.dataDir, "threads.json")
  }

  private async loadIndex() {
    this.threads = []
    try {
      const stat = await fs.stat(this.indexPath)
      if (stat.size > 1024 * 1024) throw new Error("Thread index too large")
      const parsed: unknown = JSON.parse(
        await fs.readFile(this.indexPath, "utf8"),
      )
      if (!Array.isArray(parsed)) throw new Error("Invalid thread index")
      this.threads = parsed.slice(0, MAX_THREADS).flatMap((entry: unknown) => {
        const t = object(entry)
        const projectId = string(t.projectId)
        const id = string(t.id)
        const path = string(t.path)
        // Preserve opaque entries even when project access has been revoked.
        return projectId && id && path ?
            [
              {
                id,
                path,
                projectId,
                title: clip(string(t.title), 120),
              },
            ]
          : []
      })
    } catch (err) {
      if (object(err).code !== "ENOENT")
        throw new Error("Cannot read Remote thread index")
    }
  }

  private async saveIndex(threads = this.threads) {
    const temp = this.indexPath + "." + randomUUID() + ".tmp"
    try {
      await fs.writeFile(temp, JSON.stringify(threads), {
        flag: "wx",
        mode: 0o600,
      })
      await fs.rename(temp, this.indexPath)
    } catch {
      await fs.unlink(temp).catch(() => {})
      throw new RemoteActionError(
        "index_failed",
        "Cannot save Remote thread index",
      )
    }
  }

  async start(): Promise<void> {
    if (this.child) throw new Error("Already started")
    await fs.mkdir(this.options.dataDir, { recursive: true, mode: 0o700 })
    await this.refreshProjects()
    await this.loadIndex()
    // Do not use a shell: the operator chooses a real native Codex executable.
    const child = spawn(
      this.options.codexPath,
      [...(this.options.codexArgs ?? []), "app-server", "--listen", "stdio://"],
      {
        shell: false,
        env: this.options.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        cwd: this.options.dataDir,
      },
    )
    this.child = child
    // Drain stderr without forwarding potentially sensitive local diagnostic output.
    child.stderr.resume()
    child.on("error", () => this.failed("Cannot start Codex App Server"))
    child.stdin.on("error", () => this.failed("Codex connection closed"))
    child.on("close", () => this.failed("Codex connection closed"))
    child.stdout.setEncoding("utf8")
    let partial = ""
    let discardingReadId: number | null = null
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return
      if (discardingReadId !== null) {
        const boundary = chunk.indexOf("\n")
        if (boundary < 0) return
        this.rejectOversizedRead(discardingReadId)
        this.readOnlyIds.delete(discardingReadId)
        this.readOnlyResources.delete(discardingReadId)
        discardingReadId = null
        chunk = chunk.slice(boundary + 1)
      }
      partial += chunk
      for (;;) {
        const newline = partial.indexOf("\n")
        const length = newline < 0 ? partial.length : newline
        const readId = this.readOnlyResultId(partial)
        const limit =
          readId === null ? MAX_LINE : (
            (this.readOnlyIds.get(readId) ?? MAX_LINE)
          )
        if (length > limit) {
          if (readId === null) {
            this.failed("Codex protocol response exceeds size limit")
            return
          }
          // Discard only our allocated RPC responses, never arbitrary notifications.
          if (newline < 0) {
            partial = ""
            discardingReadId = readId
            return
          }
          this.rejectOversizedRead(readId)
          this.readOnlyIds.delete(readId)
          this.readOnlyResources.delete(readId)
          partial = partial.slice(newline + 1)
          continue
        }
        if (newline < 0) return
        const line = partial.slice(0, newline).trim()
        partial = partial.slice(newline + 1)
        if (line) {
          try {
            this.receive(object(JSON.parse(line)))
          } catch {
            this.failed("Invalid Codex protocol response")
            return
          }
        }
      }
    })
    try {
      await this.call("initialize", {
        // Required by turn/start.collaborationMode.
        capabilities: { experimentalApi: true },
        clientInfo: {
          name: "copilot-remote",
          title: "Copilot Remote",
          version: "0.1.0",
        },
      })
      this.write({ method: "initialized" })
      const catalog = object(await this.call("model/list", { limit: 100 }))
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
      if (this.options.getProjects) {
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
    clearInterval(this.projectTimer)
    this.projectTimer = undefined
    const child = this.child
    this.child = null
    this.subagents.clearSubagentFeeds()
    child?.kill()
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new RemoteActionError("disconnected", message))
    }
    this.pending.clear()
    this.readOnlyIds.clear()
    this.readOnlyResources.clear()
    this.history.clear()
    this.pendingContextResumes.clear()
    for (const state of this.states.values()) {
      this.finishCompactions(state, "")
      this.clearApprovals(state)
      state.busy = false
      state.reserved = false
      state.turnId = null
      state.timedOutStartId = null
      state.activity.reset()
    }
    this.error = message
    this.changed()
  }

  async close(): Promise<void> {
    const child = this.child
    const finished =
      child && child.exitCode === null && child.signalCode === null ?
        new Promise<void>((resolve) => child.once("close", () => resolve()))
      : Promise.resolve()
    this.failed("Codex App Server stopped")
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        finished,
        new Promise<void>((resolve) => {
          timeout = setTimeout(() => {
            child?.kill("SIGKILL")
            resolve()
          }, 3000)
        }),
      ])
    } finally {
      clearTimeout(timeout)
    }
  }

  private write(message: RecordValue) {
    if (!this.child || !this.child.stdin.writable)
      throw new Error("Codex connection closed")
    this.child.stdin.write(JSON.stringify(message) + "\n")
  }

  private readOnlyResultId(frame: string): number | null {
    // rust-v0.180.0 JSONRPCResponse is {id,result} in this order. Never
    // search nested JSON or discard a notification/unknown response.
    const match = /^\s*\{\s*"id"\s*:\s*(\d+)\s*,\s*"result"\s*:/.exec(
      frame.slice(0, 160),
    )
    if (!match) return null
    const id = Number(match[1])
    // IDs are monotonic and never reused. A late response to any previously
    // allocated ID is safe to drain, even after its individual timeout.
    return Number.isSafeInteger(id) && id > 0 && id <= this.nextId ? id : null
  }

  private rejectOversizedRead(id: number) {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    pending.reject(
      pending.method === "thread/resume" ?
        new RemoteActionError("history_too_large", "Resume response too large")
      : this.readOnlyIds.has(id) ? new SubagentReadError("history_too_large")
      : new RemoteActionError("dispatch_unknown", "Codex response too large"),
    )
  }

  private readOnlyCall(
    method:
      "thread/read" | "thread/items/list" | "thread/turns/list" | "thread/list",
    params: RecordValue,
    resumePage = false,
  ): Promise<unknown> {
    // A previous conversation's child read may still be draining after a switch.
    // A slow optional probe must not occupy the child's mandatory metadata
    // slot. Keep its ID and size bound until the late reply is drained.
    const probe =
      method === "thread/turns/list" && params.itemsView === "notLoaded"
    const resource =
      probe ?
        "probe:" + string(params.threadId)
      : string(params.threadId) || "list:" + string(params.cwd)
    const count = [...this.readOnlyResources.values()].filter(
      (value) => value === resource,
    ).length
    // Leave capacity for the final scope check even if the probe times out.
    const limit = probe ? MAX_READ_ONLY_CALLS - 1 : MAX_READ_ONLY_CALLS
    if (this.readOnlyIds.size >= limit || count >= (resumePage ? 2 : 1))
      return Promise.reject(new SubagentReadError("read_timeout"))
    const timeout = probe ? TURN_PROBE_TIMEOUT : SUBAGENT_READ_TIMEOUT
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      this.readOnlyIds.set(id, resumePage ? MAX_LINE : MAX_SUBAGENT_READ_LINE)
      this.readOnlyResources.set(id, resource)
      const timer = setTimeout(() => {
        // Keep the ID until the late response arrives, but never interrupt a
        // parent turn just because a read-only detail request timed out.
        this.pending.delete(id)
        reject(new SubagentReadError("read_timeout"))
      }, timeout)
      this.pending.set(id, {
        method,
        threadId: string(params.threadId),
        resolve,
        reject,
        timer,
      })
      try {
        this.write({ id, method, params })
      } catch {
        this.readOnlyIds.delete(id)
        this.readOnlyResources.delete(id)
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new RemoteActionError("disconnected", "Codex is disconnected"))
      }
    })
  }

  private call(method: string, params: RecordValue): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => {
        this.pending.delete(id)
        // Keep only the RPC ID while waiting for a native turn or a late
        // rejection. Never replay a mutation or assume a timeout means idle.
        if (method === "turn/start" || method === "thread/compact/start") {
          const state = this.states.get(string(params.threadId))
          if (state?.busy && !state.turnId) state.timedOutStartId = id
        }
        const code =
          method === "thread/read" || method === "thread/list" ? "read_rejected"
          : method === "thread/resume" ? "resume_rejected"
          : "dispatch_unknown"
        reject(new RemoteActionError(code, "Codex request timed out"))
      }, REQUEST_TIMEOUT)
      this.pending.set(id, {
        method,
        threadId: string(params.threadId),
        ...(method === "turn/steer" && {
          expectedTurnId: string(params.expectedTurnId),
        }),
        resolve,
        reject,
        timer,
      })
      try {
        this.write({ id, method, params })
      } catch {
        this.failed("Codex connection closed")
      }
    })
  }

  private upsert(state: ConversationState, message: Message) {
    const previous = state.messages.findIndex((m) => m.id === message.id)
    if (previous >= 0) state.messages[previous] = message
    else {
      state.messages.push(message)
    }
    let size = state.messages.reduce(
      (total, item) => total + item.text.length,
      0,
    )
    while (state.messages.length > MAX_MESSAGES || size > MAX_TRANSCRIPT) {
      size -= state.messages.shift()?.text.length ?? 0
    }
  }

  private resetConversationMetadata(
    state: ConversationState,
    result?: RecordValue,
  ) {
    const thread = object(result?.thread)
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
    const pending = { threadId, projectId, path, usage: null }
    this.pendingContextResumes.set(threadId, pending)
    return pending
  }

  private applyContextResume(
    state: ConversationState,
    pending: PendingContextResume,
  ) {
    if (
      this.pendingContextResumes.get(pending.threadId) === pending
      && this.contextResumeAllowed(pending)
    )
      state.contextUsage = pending.usage
  }

  private endContextResume(pending: PendingContextResume) {
    if (this.pendingContextResumes.get(pending.threadId) === pending)
      this.pendingContextResumes.delete(pending.threadId)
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

  private finishCompactions(
    state: ConversationState,
    turnStatus: string,
    turnId?: string,
  ) {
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

  private item(
    state: ConversationState,
    value: unknown,
    started = false,
    turnId?: string,
  ) {
    const item = object(value)
    const id = string(item.id)
    if (!id) return
    switch (item.type) {
      case "contextCompaction":
        this.contextCompaction(state, id, started, turnId)
        break
      case "reasoning": {
        // This path restores saved items; live reasoning is handled separately.
        const thought = completedThought(item)
        if (thought) this.upsert(state, thought)
        break
      }
      case "collabAgentToolCall":
      case "subAgentActivity":
        this.subagents.subagentItem(state, item)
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
      case "mcpToolCall":
      case "dynamicToolCall":
      case "commandExecution":
        this.upsert(state, { id, role: "tool", text: toolSummary(item) })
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
      this.write({
        id: approval.rpcId,
        result: approval.questions ? { answers: {} } : { decision: "decline" },
      })
    }
  }

  private clearApprovals(state: ConversationState) {
    for (const p of state.approvals.values()) clearTimeout(p.timer)
    state.approvals.clear()
  }

  private clearTurn(state: ConversationState, status: string, turnId?: string) {
    this.finishCompactions(state, status, turnId)
    this.clearApprovals(state)
    state.patches.clear()
    state.busy = false
    state.turnId = null
    state.timedOutStartId = null
    state.activity.reset()
    if (state.id && !this.allowedThread(state.id)) {
      state.materializedDraftId = null
      this.dropState(state)
      state.messages = []
      this.resetConversationMetadata(state)
    } else if (status) {
      this.upsert(state, {
        id: randomUUID(),
        role: "status",
        text: "Turn " + status,
      })
    }
  }

  private steerError(error: RecordValue, pending: Pending): RemoteActionError {
    const message = string(error.message)
    // The official v0.180 handler emits these exact pre-submission failures.
    // Never expose arbitrary native errors, and treat unknown/internal errors
    // as uncertain rather than letting a client replay accepted input.
    if (error.code === -32600) {
      const mismatch =
        "expected active turn id `" + pending.expectedTurnId + "` but found `"
      if (
        message === "no active turn to steer"
        || message === "thread not found: " + pending.threadId
        || (message.startsWith(mismatch) && message.endsWith("`"))
      )
        return new RemoteActionError(
          "stale_turn",
          "The active turn has changed",
        )
      if (
        [
          "cannot steer a review turn",
          "cannot steer a compact turn",
          "input must not be empty",
          "active turn uses a different output schema",
          "expectedTurnId must not be empty",
          "Server is draining; retry after reconnecting",
        ].includes(message)
      )
        return new RemoteActionError(
          "codex_rejected",
          "Codex rejected the message",
        )
    }
    if (error.code === -32601 || error.code === -32602)
      return new RemoteActionError(
        "codex_rejected",
        "Codex rejected the message",
      )
    return new RemoteActionError(
      "dispatch_unknown",
      "Message delivery is uncertain",
    )
  }

  private receive(message: RecordValue) {
    const method = string(message.method)
    if (!method) {
      if (typeof message.id !== "number") return
      this.readOnlyIds.delete(message.id)
      this.readOnlyResources.delete(message.id)
      const pending = this.pending.get(message.id)
      if (!pending) {
        // A start notification or completion already clears this correlation,
        // so an old response cannot affect a later turn on the same thread.
        const state = [...this.states.values()].find(
          (entry) => entry.timedOutStartId === message.id,
        )
        if (!state) return
        state.timedOutStartId = null
        const code = object(message.error).code
        if (code === -32600 || code === -32601 || code === -32602) {
          this.clearTurn(state, "rejected")
          this.changed()
        } else if (!message.error) {
          const turnId = string(object(object(message.result).turn).id)
          if (turnId && !state.settledTurns.has(turnId)) {
            state.turnId = turnId
            this.changed(state)
          }
        }
        return
      }
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) {
        const error = object(message.error)
        if (pending.method === "turn/steer") {
          pending.reject(this.steerError(error, pending))
          return
        }
        const missing =
          pending.threadId
          && error.code === -32600
          && (((pending.method === "thread/read"
            || pending.method === "thread/resume")
            && (error.message === "thread not loaded: " + pending.threadId
              || error.message
                === "no rollout found for thread id " + pending.threadId))
            // v0.180 turn_start_inner loads the native thread before admitting
            // any input; only this exact missing-thread error proves no dispatch.
            || (pending.method === "turn/start"
              && error.message === "thread not found: " + pending.threadId))
        const code =
          pending.method === "thread/resume" ? "resume_rejected"
          : (
            pending.method === "thread/read" || pending.method === "thread/list"
          ) ?
            "read_rejected"
          : "codex_rejected"
        pending.reject(
          missing ?
            new MissingThreadError()
          : new RemoteActionError(code, "Codex rejected the request"),
        )
      } else pending.resolve(message.result)
      return
    }
    const params = object(message.params)
    if (rpcId(message.id)) {
      this.serverRequest(message.id, method, params)
      return
    }
    if (method === "thread/started" || method === "thread/settings/updated")
      this.subagents.validateLiveFeedMetadata(method, params)
    const state = this.states.get(string(params.threadId))
    if (method === "thread/tokenUsage/updated") {
      const usage = parseContextUsage(params.tokenUsage)
      if (!usage) return
      const restoring = this.pendingContextResumes.get(string(params.threadId))
      if (
        restoring
        && params.threadId === restoring.threadId
        && this.contextResumeAllowed(restoring)
      ) {
        restoring.usage = usage
        return
      }
      if (
        state
        && state.loaded
        && params.threadId === state.id
        && this.allowedThread(state.id)
        && (!string(params.turnId)
          || !state.turnId
          || params.turnId === state.turnId)
      ) {
        state.contextUsage = usage
        this.changed(state)
      }
      return
    }
    // The deprecated contextCompacted notification is intentionally ignored;
    // the canonical ContextCompaction item carries its own stable ID.
    if (!state || state.draft || !state.loaded) {
      this.subagents.receiveSubagentEvent(method, params)
      return
    }
    if (
      state.id
      && !this.allowedThread(state.id)
      && method !== "turn/started"
      && method !== "turn/completed"
    )
      return
    const eventTurn = string(params.turnId)
    if (
      eventTurn
      && (state.settledTurns.has(eventTurn)
        || (state.turnId && state.turnId !== eventTurn))
    )
      return
    const trackActivity =
      !!state.busy && !!state.turnId && eventTurn === state.turnId
    if (reasoningEvent(method, params)) {
      if (trackActivity) {
        const phaseChanged = state.activity.observe(method, params)
        const thought =
          method === "item/completed" ?
            completedThought(object(params.item), true)
          : undefined
        if (thought && !state.messages.some((m) => m.id === thought.id)) {
          this.upsert(state, thought)
          this.changed(state)
        } else if (phaseChanged) this.changed(state)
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
        state.timedOutStartId = null
        state.busy = true
        break
      }
      case "turn/completed": {
        const id = string(object(params.turn).id)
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
        this.clearTurn(state, string(object(params.turn).status), id)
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
    this.changed(local ? state : undefined)
  }

  private serverRequest(id: RpcId, method: string, params: RecordValue) {
    const input = method === "item/tool/requestUserInput"
    const questions = input ? parseQuestions(params.questions) : null
    const command = method === "item/commandExecution/requestApproval"
    const file = method === "item/fileChange/requestApproval"
    if (!command && !file && !questions) {
      // Never grant permissions, credentials, dynamic tools or legacy approvals.
      this.write({
        id,
        error: {
          code: -32601,
          message: "Remote does not support this request",
        },
      })
      return
    }
    const threadId = string(params.threadId)
    const state = this.states.get(threadId)
    if (!state || state.draft || !state.loaded) {
      this.write({
        id,
        result: questions ? { answers: {} } : { decision: "decline" },
      })
      return
    }
    const turnId = string(params.turnId)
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
      || !this.allowedThread(threadId)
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
      this.write({
        id,
        result: questions ? { answers: {} } : { decision: "decline" },
      })
      return
    }
    if ([...state.approvals.values()].some((p) => p.rpcId === id)) return
    const approvalId = randomUUID()
    const timer = setTimeout(() => {
      if (state.approvals.delete(approvalId)) {
        try {
          this.write({
            id,
            result: questions ? { answers: {} } : { decision: "decline" },
          })
        } catch {
          /* Codex has already disconnected. */
        }
        this.changed()
      }
    }, APPROVAL_TIMEOUT)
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
      timer,
    })
    this.changed()
  }

  private async exclusive<T>(
    state: ConversationState,
    fn: () => Promise<T>,
    reserve = false,
  ): Promise<T> {
    if (state.busy || state.changing)
      throw new RemoteActionError("busy", "A Codex operation is in progress")
    if (!this.child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    if (reserve && this.runningCount() >= MAX_ACTIVE_THREADS)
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
    const child = this.child
    if (!child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    await this.refreshProjects()
    const project = this.project(projectId)
    if (this.threads.length >= MAX_THREADS)
      throw new Error("Remote thread limit reached")
    await assertProjectPath(project.path)
    await this.refreshProjects()
    if (!samePath(this.project(projectId).path, project.path))
      throw new RemoteActionError("project_changed", "Project path changed")
    if (this.child !== child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    const drafts = [...this.states.values()].filter((state) => state.draft)
    if (drafts.length >= MAX_DRAFTS || this.states.size >= MAX_LOADED_THREADS) {
      const old = drafts.find(
        (state) => !state.busy && !state.changing && !state.reserved,
      )
      if (old) this.dropState(old)
      else if (drafts.length >= MAX_DRAFTS)
        throw new RemoteActionError("busy", "Draft limit reached")
    }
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
      this.selected(existing)
      this.changed()
      return
    }
    if (existing) throw new RemoteActionError("busy", "Conversation is loading")
    const state = this.newState(threadId)
    try {
      await this.exclusive(state, async () => {
        const contextRestore = this.beginContextResume(
          threadId,
          entry.projectId,
          entry.path,
        )
        try {
          const result = object(
            await this.call("thread/resume", { threadId, excludeTurns: true }),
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
            object(thread.status).type === "active"
            || turns.some((turn) => turn.status === "inProgress")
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
      if (!state.loaded) this.dropState(state)
      throw error
    }
  }

  private restoreConversation(
    state: ConversationState,
    context: PendingContextResume,
    result: RecordValue,
    turns: RecordValue[],
  ) {
    state.draft = null
    state.loaded = true
    state.messages = []
    this.resetConversationMetadata(state, result)
    state.patches.clear()
    for (const turn of turns)
      for (const item of array(turn.items).slice(-MAX_MESSAGES))
        this.item(state, item)
    this.applyContextResume(state, context)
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
        const entry = draft ?? this.saved(threadId)
        const checkAccess = () => {
          if (draft) {
            if (state.draft !== draft || !this.threadAllowed(draft))
              throw new RemoteActionError("unknown_thread", "Unknown thread")
          } else {
            this.saved(threadId)
          }
          if (this.states.get(state.id) !== state || state.invalidated)
            throw new RemoteActionError("unknown_thread", "Unknown thread")
        }
        checkAccess()
        const images = options.images ?? []
        if ((!text.trim() && !images.length) || text.length > MAX_TEXT)
          throw new Error("Invalid message")
        const selected =
          this.models.find((m) => m.id === (model || state.activeModel))
          ?? (!model && draft ?
            this.models.find((m) => m.isDefault)
          : undefined)
        if (
          (model && !selected)
          || (effort && !selected?.efforts.includes(effort))
        )
          throw new Error("Unsupported model or effort")
        await assertProjectPath(entry.path)
        if (this.requests.size + (draft ? 2 : 1) > 10_000)
          throw new Error("Request history limit reached; restart Remote")
        await this.refreshProjects()
        checkAccess()
        await assertProjectPath(entry.path)
        checkAccess()
        let nativeThreadId = threadId
        const title = clip(text.replace(/\s+/g, " ").trim(), 100) || "Image"
        const turnSettings = (
          current: string,
          currentEffort: string | null,
        ) => {
          const id = model || current || selected?.id
          const target = this.models.find((m) => m.id === id)
          if (
            (options.fast && !target?.fast)
            || (images.length && target?.images === false)
            || (options.plan !== undefined && !id)
            || (effort && !target?.efforts.includes(effort))
          )
            throw new RemoteActionError(
              "unsupported_options",
              "Unsupported model settings",
            )
          const reasoning = effort ?? (id === current ? currentEffort : null)
          return {
            ...(options.plan !== undefined ?
              {
                collaborationMode: {
                  mode: options.plan ? "plan" : "default",
                  settings: {
                    model: id,
                    reasoning_effort: reasoning,
                    developer_instructions: null,
                  },
                },
              }
            : {
                ...(model && { model }),
                ...(effort && { effort }),
              }),
            ...(options.fast !== undefined && {
              serviceTier: options.fast ? "priority" : null,
            }),
          }
        }
        let settings
        if (draft) {
          if (this.threads.length >= MAX_THREADS)
            throw new Error("Remote thread limit reached")
          const child = this.child
          const result = object(
            await this.call("thread/start", {
              cwd: draft.path,
              ephemeral: false,
            }),
          )
          const thread = object(result.thread)
          nativeThreadId = string(thread.id)
          if (
            !nativeThreadId
            || !samePath(string(thread.cwd), draft.path)
            || this.threads.some((t) => t.id === nativeThreadId)
          )
            throw new RemoteActionError(
              "thread_mismatch",
              "Codex thread project mismatch",
            )
          settings = turnSettings(
            string(result.model) || string(thread.model),
            string(result.reasoningEffort) || null,
          )
          const checkConnection = () => {
            if (!child || this.child !== child)
              throw new RemoteActionError(
                "disconnected",
                "Codex is disconnected",
              )
          }
          checkConnection()
          await this.refreshProjects()
          checkAccess()
          await assertProjectPath(draft.path)
          checkConnection()
          const materialized = { ...draft, id: nativeThreadId, title }
          // Publish the actual native ID to disk immediately before dispatch,
          // but do not publish a fake Recent entry while setup is still pending.
          await this.withIndex(async () => {
            if (
              this.threads.length >= MAX_THREADS
              || this.threads.some((t) => t.id === nativeThreadId)
              || this.states.has(nativeThreadId)
            )
              throw new RemoteActionError(
                "thread_mismatch",
                "Codex thread project mismatch",
              )
            const next = [materialized, ...this.threads]
            await this.saveIndex(next)
            try {
              await this.refreshProjects()
              checkAccess()
              await assertProjectPath(draft.path)
              checkAccess()
              checkConnection()
            } catch (error) {
              // No turn was dispatched. Roll back the known empty index entry.
              await this.saveIndex()
              throw error
            }
            this.threads = next
            state.draft = null
            state.materializedDraftId = draft.id
            this.moveState(state, nativeThreadId)
            state.messages = []
            this.resetConversationMetadata(state, result)
            state.patches.clear()
          })
        } else if (entry.title === "New conversation") {
          await this.withIndex(async () => {
            const originalTitle = entry.title
            entry.title = title
            try {
              await this.saveIndex()
            } catch (error) {
              entry.title = originalTitle
              throw error
            }
          })
          await this.refreshProjects()
          checkAccess()
        }
        if (
          !this.allowedThread(nativeThreadId)
          || this.states.get(nativeThreadId) !== state
          || !this.child
        ) {
          if (draft) {
            await this.withIndex(async () => {
              const remaining = this.threads.filter(
                (entry) => entry.id !== nativeThreadId,
              )
              await this.saveIndex(remaining)
              this.threads = remaining
            })
            this.dropState(state)
          }
          throw new RemoteActionError("unknown_thread", "Unknown thread")
        }
        settings ??= turnSettings(state.activeModel ?? "", state.activeEffort)
        // Once dispatch can have occurred, retain both aliases and the native
        // index even for uncertain failures. Never replay the user message.
        const record = (status: "pending" | "sent" | "unknown") => {
          this.requests.set(key, status)
          this.requests.set(nativeThreadId + ":" + requestId, status)
        }
        record("pending")
        state.busy = true
        this.changed()
        try {
          const result = object(
            await this.call("turn/start", {
              threadId: nativeThreadId,
              input: [
                ...(text.trim() ?
                  [{ type: "text", text, text_elements: [] }]
                : []),
                ...images.map((url) => ({ type: "image", url })),
              ],
              ...settings,
            }),
          )
          record("sent")
          if (this.allowedThread(nativeThreadId)) {
            if (model && model !== state.activeModel) {
              state.activeModel = model
              state.activeEffort = null
            }
            if (effort) state.activeEffort = effort
            if (options.plan !== undefined) state.plan = options.plan
            if (options.fast !== undefined) state.fast = options.fast
          }
          const turn = object(result.turn)
          // turn/completed may arrive before the RPC response.
          if (state.busy) state.turnId = string(turn.id) || state.turnId
        } catch (err) {
          record("unknown")
          if (
            err instanceof MissingThreadError
            && !state.turnId
            && state.id === nativeThreadId
          ) {
            this.requests.delete(key)
            this.requests.delete(nativeThreadId + ":" + requestId)
            if (!draft) {
              this.clearTurn(state, "failed")
              throw err
            }
            // The native handle was missing before turn admission. No user
            // message ran, so restore the same local draft for an explicit retry.
            try {
              await this.withIndex(async () => {
                const remaining = this.threads.filter(
                  (thread) => thread.id !== nativeThreadId,
                )
                await this.saveIndex(remaining)
                this.threads = remaining
              })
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
            throw new RemoteActionError(
              "draft_start_rejected",
              "Codex dropped the new conversation before its first message. Your draft is still available; try sending it again.",
            )
          }
          if (
            !state.turnId
            && !(
              err instanceof RemoteActionError
              && err.code === "dispatch_unknown"
            )
          )
            this.clearTurn(state, "delivery unconfirmed")
          throw new RemoteActionError(
            "dispatch_unknown",
            "Message delivery is uncertain",
          )
        }
      },
      true,
    )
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
            await this.history.prepareResume(projectId, threadId)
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
            await this.call("thread/resume", { threadId, excludeTurns: true }),
          )
          await check(project.path)
          const thread = object(result.thread)
          const history = eligible(thread)
          const turns = await this.history.readRecentTurns(threadId)
          await check(project.path)
          if (turns.some((turn) => turn.status === "inProgress"))
            throw new RemoteActionError(
              "thread_not_idle",
              "Codex conversation is active",
            )

          // Adopt the same native ID only after the successful verified resume.
          // Failed import leaves the current draft/conversation and index intact.
          if (!existing) {
            await this.withIndex(async () => {
              if (
                this.threads.length >= MAX_THREADS
                || this.threads.some((t) => t.id === threadId)
              )
                throw this.history.historyExpired()
              const next = [
                {
                  id: threadId,
                  projectId,
                  title: history.title,
                  path: project.path,
                },
                ...this.threads,
              ]
              await this.saveIndex(next)
              try {
                await check(project.path)
              } catch (error) {
                await this.saveIndex()
                throw error
              }
              this.threads = next
            })
          }
          this.restoreConversation(state, contextRestore, result, turns)
          this.selected(state)
        } finally {
          if (contextRestore) this.endContextResume(contextRestore)
        }
      })
    } catch (error) {
      if (!existingState && !state.loaded) this.dropState(state)
      throw error
    }
  }

  async archiveThread(threadId: string): Promise<{ archived: boolean }> {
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
        let archived = false
        let metadata: RecordValue | undefined
        try {
          metadata = object(
            await this.call("thread/read", { threadId, includeTurns: false }),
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
          await this.call("thread/archive", { threadId })
          archived = true
        }
        await this.withIndex(async () => {
          const remaining = this.threads.filter((t) => t.id !== threadId)
          await this.saveIndex(remaining)
          this.threads = remaining
        })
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
        // The empty RPC response only acknowledges dispatch. Use the normal
        // turn and contextCompaction notifications to report the outcome.
        state.busy = true
        try {
          await this.call("thread/compact/start", { threadId })
        } catch (error) {
          if (
            !state.turnId
            && !(
              error instanceof RemoteActionError
              && error.code === "dispatch_unknown"
            )
          )
            state.busy = false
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
    const process = this.child
    const key = JSON.stringify([threadId, requestId])
    const stale = () =>
      new RemoteActionError("stale_turn", "The active turn has changed")
    const checkAccess = (path?: string) => {
      if (!process || this.child !== process)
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
    if (!state?.busy || state.turnId !== expectedTurnId) throw stale()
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
        await this.call("turn/steer", {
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

  async interrupt(threadId: string, expectedTurnId?: string): Promise<void> {
    const state = this.states.get(threadId)
    const turnId = state?.busy ? state.turnId : null
    if (expectedTurnId !== undefined && (!turnId || expectedTurnId !== turnId))
      throw new RemoteActionError("stale_turn", "The active turn has changed")
    if (!turnId) throw new Error("No active turn")
    // Forward the exact native turn, never whatever another browser started.
    await this.call("turn/interrupt", { threadId, turnId })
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
    if (!state?.loaded || !state.busy || !this.allowedThread(threadId))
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
    this.write({ id: approval.rpcId, result })
    this.changed()
    return Promise.resolve()
  }
}
