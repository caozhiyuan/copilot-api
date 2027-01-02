import type { MessageOptions, RemoteSkill } from "../../composer"
import type { PreviewSource } from "../../file-preview"
import type {
  HistoryPage,
  HistoryView,
  ProjectDefaults,
  Snapshot,
  SubagentDetail,
  SubagentFeed,
} from "../codex/types"

export interface Controller {
  changeGoal(
    threadId: string,
    change: import("../codex/goal").GoalChange,
    requestId: string,
    details?: import("../codex/goal").GoalDetails,
  ): Promise<void>
  retainView(threadId: string): () => void
  snapshot(threadId?: string | null): Snapshot
  promotedThreadId(draftId: string): string | null
  projectDefaults(projectId: string): Promise<ProjectDefaults>
  createThread(projectId: string): Promise<string>
  selectThread(threadId: string): Promise<unknown>
  archiveThread(threadId: string): Promise<unknown>
  removeThread(threadId: string): Promise<unknown>
  pinThread(threadId: string, pinned: boolean): Promise<void>
  listProjectSkills(projectId: string): Promise<RemoteSkill[]>
  listSkills(threadId: string): Promise<RemoteSkill[]>
  readPreview(
    projectId: string,
    path: string,
    source?: PreviewSource,
  ): Promise<{ type: string; bytes: Buffer } | null>
  readDiff(
    threadId: string,
    messageId: string,
  ): Promise<{ diff: string; revision: number }>
  listHistory(projectId: string, cursor?: string): Promise<HistoryPage>
  viewHistory(projectId: string, threadId: string): Promise<HistoryView>
  resumeHistory(projectId: string, threadId: string): Promise<void>
  readSubagent(parentThreadId: string, childId: string): Promise<SubagentDetail>
  watchSubagent(
    parentThreadId: string,
    childId: string,
    notify: () => void,
  ): Promise<SubagentFeed>
  send(
    threadId: string,
    text: string,
    model: string | undefined,
    effort: string | undefined,
    requestId: string,
    options?: MessageOptions,
  ): Promise<unknown>
  steer(
    threadId: string,
    expectedTurnId: string,
    text: string,
    requestId: string,
  ): Promise<void>
  compact(threadId: string): Promise<unknown>
  takeControl(threadId: string, expectedTurnId: string): Promise<void>
  interrupt(threadId: string, expectedTurnId: string): Promise<unknown>
  approve(
    threadId: string,
    approvalId: string,
    decision: "accept" | "decline" | string[],
  ): Promise<unknown>
}

export interface Session {
  csrf: string
  expires: number
  streams: Set<() => void>
}

export type Environment = {
  Variables: { sessionId: string; session: Session }
}

export interface AppOptions {
  controller: Controller
  origin: string
  loopbackHttp?: boolean
  publicOrigin?: string
  passwordHash: string
  webDir: string
  // Injectable clock and lifetime keep expiry tests independent of wall time.
  now?: () => number
  lifetimeMs?: number
}
