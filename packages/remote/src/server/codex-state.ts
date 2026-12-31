import type {
  SavedThread,
  Message,
  Approval,
  Subagent,
  ContextUsage,
  RpcId,
} from "./codex-types"
import { TurnActivityTracker } from "./codex-activity"

export type PendingContextResume = {
  threadId: string
  projectId: string
  path: string
  usage: ContextUsage | null
}
export type PendingApproval = Approval & {
  rpcId: RpcId
  turnId: string
  itemId: string
  timer: ReturnType<typeof setTimeout>
}
export class ConversationState {
  id: string
  draft: SavedThread | null
  loaded: boolean
  invalidated = false
  materializedDraftId: string | null = null
  goal: import("./codex-goal").Goal | null = null
  goalRevision = 0
  goalIncarnation = 0
  settingsRevision = 0
  activeModel: string | null = null
  activeEffort: string | null = null
  plan = false
  fast = false
  turnId: string | null = null
  timedOutStartId: number | null = null
  settledTurns = new Set<string>()
  activity = new TurnActivityTracker()
  messages: Message[] = []
  contextUsage: ContextUsage | null = null
  pendingCompactions = new Map<string, string | null>()
  subagents = new Map<
    string,
    { agent: Subagent; resolvedModel: boolean; resolvedEffort: boolean }
  >()
  subagentEpoch = 0
  approvals = new Map<string, PendingApproval>()
  patches = new Map<string, string>()
  busy = false
  changing = false
  reserved = false
  readingSubagent = false
  viewers = 0
  constructor(id: string, draft: SavedThread | null = null) {
    this.id = id
    this.draft = draft
    this.loaded = draft !== null
  }
}
