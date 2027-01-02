import type {
  SavedThread,
  Message,
  Approval,
  Subagent,
  ContextUsage,
  RpcId,
  RecordValue,
} from "./types"
import { TurnActivityTracker } from "./activity"
import type { DiffSummary } from "../../turn-diff"

type TurnDiff = { text: string; summary: DiffSummary }

export type PendingContextResume = {
  threadId: string
  projectId: string
  path: string
  usage: ContextUsage | null
  liveTurnId?: string | null
  replies: { turnId: string; live: boolean; id: string; text: string }[]
  compactions: { turnId: string; id: string; started: boolean }[]
  lifecycle: { turnId: string; item: RecordValue }[]
}
export type PendingApproval = Approval & {
  rpcId: RpcId
  turnId: string
  itemId: string
  timer: ReturnType<typeof setTimeout> | undefined
}
export class ConversationState {
  id: string
  draft: SavedThread | null
  loaded: boolean
  invalidated = false
  materializedDraftId: string | null = null
  goal: import("./goal").Goal | null = null
  goalRevision = 0
  goalIncarnation = 0
  settingsRevision = 0
  activeModel: string | null = null
  activeEffort: string | null = null
  plan = false
  fast = false
  turnId: string | null = null
  timedOutStartId: number | null = null
  startExpiry?: ReturnType<typeof setTimeout>
  clearStart() {
    clearTimeout(this.startExpiry)
    this.timedOutStartId = null
  }
  // Only a correlated turn/start reply grants automatic approval handling.
  control: "remote" | "manual" | null = null
  pendingRequests: RecordValue[] = []
  managedGoalId: string | null = null
  manualCompact = false
  get compacting() {
    return this.manualCompact || this.pendingCompactions.size > 0
  }
  settledTurns = new Set<string>()
  activity = new TurnActivityTracker()
  messages: Message[] = []
  // Native diff updates replace the whole turn. null means too large to show.
  pendingDiff?: { turnId: string; change: TurnDiff | null }
  diffs = new Map<string, TurnDiff>()
  get liveDiff() {
    if (this.busy && this.pendingDiff?.turnId === this.turnId)
      return this.pendingDiff?.change
  }
  findDiff(messageId: string) {
    const live = this.liveDiff
    return live?.summary.messageId === messageId ?
        live
      : this.diffs.get(messageId)
  }
  contextUsage: ContextUsage | null = null
  pendingCompactions = new Map<string, string | null>()
  subagents = new Map<
    string,
    {
      agent: Subagent
      resolvedModel: boolean
      resolvedEffort: boolean
      metadataRevision: symbol
      verified?: boolean
      verifiedName?: boolean
      parentTurnId?: string
      completedItems?: Set<string>
      childTurnId?: string
      settledChildTurns?: Set<string>
    }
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
