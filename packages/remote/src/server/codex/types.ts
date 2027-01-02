import type { Question } from "../../composer"

export type Project = { id: string; name: string; path: string }
export type Thread = { id: string; projectId: string; title: string }
export type SavedThread = Thread & {
  path: string
  pinned?: boolean
  taskToolTokenHashes?: string[]
}
export type Message = {
  id: string
  role: "user" | "assistant" | "tool" | "status"
  text: string
  imageStatus?:
    "generating" | "completed" | "failed" | "interrupted" | "unconfirmed"
  generatedImage?: string
  agentActivity?: "pending" | "terminal"
  agentId?: string
  agentIds?: string[]
  agentLabel?: string
}
export type Approval = {
  id: string
  threadId: string
  kind: string
  description: string
  questions?: Question[]
}
export type ProjectDefaults = { model: string | null; effort: string | null }
export type Model = {
  id: string
  name: string
  efforts: string[]
  fast: boolean
  images: boolean
  isDefault: boolean
}
export type SubagentStatus =
  | "unknown"
  | "pendingInit"
  | "running"
  | "interrupted"
  | "completed"
  | "errored"
  | "shutdown"
  | "closed"
  | "notFound"
export type Subagent = {
  id: string
  name: string
  status: SubagentStatus
  model: string | null
  effort: string | null
  prompt: string | null
  contextUsage?: ContextUsage
}
export type SubagentDetail = {
  parentThreadId: string
  agent: Subagent
  available: boolean
  messages: Message[]
  legacyTurnId?: string
  reason?: SubagentReadReason
}
export type SubagentLiveItem = Message & {
  turnId?: string
  partial: boolean
  complete: boolean
  revision: number
}
export type TurnActivity = "working" | "thinking" | "responding"
export type SubagentLiveUpdate = {
  parentThreadId: string
  childId: string
  revision: number
  settled: number
  activity?: TurnActivity
  items: SubagentLiveItem[]
}
export type SubagentFeed = {
  detail: SubagentDetail
  snapshot: () => SubagentLiveUpdate | null
  close: () => void
}
export type SubagentReadReason =
  | "history_unavailable"
  | "metadata_unavailable"
  | "read_timeout"
  | "history_too_large"
// Codex v0.180 has no "all" or custom sourceKinds filter. Include every
// explicitly queryable non-subagent source, not just its default interactive
// sources. Still require a verified root parent relationship on every result.
export const HISTORY_SOURCE_KINDS = [
  "cli",
  "appServer",
  "vscode",
  "exec",
  "unknown",
] as const
export type HistorySourceKind = (typeof HISTORY_SOURCE_KINDS)[number]
export type HistoryEntry = {
  id: string
  projectId: string
  title: string
  updatedAt: number
  source: HistorySourceKind
  status: "idle" | "notLoaded" | "active" | "systemError"
}

export type HistoryPage = {
  entries: HistoryEntry[]
  nextCursor: string | null
}

export type HistoryView = {
  entry: HistoryEntry
  messages: Message[]
}
export type ContextUsage = {
  usedTokens: number
  windowTokens: number | null
}
export type Snapshot = {
  sharedDaemon?: boolean
  takeoverTurnId?: string | null
  compacting?: boolean
  goal?: import("./goal").Goal | null
  projects: { id: string; name: string }[]
  threads: (Thread & {
    busy?: boolean
    approvalCount?: number
    goalActive?: boolean
    removalBlocked?: boolean
    pinned?: boolean
  })[]
  runningCount?: number
  maxActiveThreads?: number
  draft: Thread | null
  materializedDraftId?: string | null
  activeThreadId: string | null
  activeTurnId: string | null
  stopTurnId?: string | null
  activeModel: string | null
  activeEffort: string | null
  plan: boolean
  fast: boolean
  models: Model[]
  messages: Message[]
  diffMessageIds?: string[]
  diffSummaries?: import("../../turn-diff").DiffSummary[]
  contextUsage: ContextUsage | null
  subagents: Subagent[]
  approvals: Approval[]
  busy: boolean
  activity?: TurnActivity
  error: string | null
}
export type Options = {
  sharedDaemon?: boolean
  taskTools?: boolean
  codexPath: string
  // Internal executable argument prefix for cross-platform protocol fixtures.
  codexArgs?: readonly string[]
  projects: Project[]
  getProjects?: () => Promise<Project[]>
  dataDir: string
  onChange: (threadId?: string, draftId?: string | null) => void
  env?: NodeJS.ProcessEnv
}

export type RecordValue = Record<string, unknown>
export type RpcId = string | number
export type RemoteActionCode =
  | "busy"
  | "disconnected"
  | "unknown_thread"
  | "unknown_project"
  | "project_changed"
  | "thread_mismatch"
  | "thread_not_idle"
  | "thread_missing"
  | "draft_start_rejected"
  | "dispatch_unknown"
  | "stale_turn"
  | "unsupported_options"
  | "skill_unavailable"
  | "goal_unavailable"
  | "goal_changed"
  | "goal_plan_mode"
  | "history_too_large"
  | "codex_rejected"
  | "resume_rejected"
  | "read_rejected"
  | "index_failed"
  | "history_expired"

export type ReadOnlyCall = (
  method:
    "thread/read" | "thread/items/list" | "thread/turns/list" | "thread/list",
  params: RecordValue,
  resumePage?: boolean,
) => Promise<unknown>
