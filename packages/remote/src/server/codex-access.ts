import type { ConversationState } from "./codex-state"
import type { Project, SavedThread } from "./codex-types"
import { RemoteActionError } from "./codex-errors"
import { assertProjectPath, samePath } from "./codex-values"

type AccessHost = {
  refreshProjects: () => Promise<void>
  projects: () => readonly Project[]
  threads: () => readonly SavedThread[]
  state: (id: string) => ConversationState | undefined
  sharedDaemon: () => boolean
  prepareResume: (
    projectId: string,
    threadId: string,
    requireCandidate: boolean,
    allowActive: boolean,
  ) => Promise<unknown>
}

// Checks read current state instead of caching authorization across awaits.
// The controller owns the refresh implementation, reservations and native handles.
export class CodexAccess {
  private readonly host: AccessHost

  constructor(host: AccessHost) {
    this.host = host
  }

  project(id: string): Project {
    const project = this.host.projects().find((p) => p.id === id)
    if (!project)
      throw new RemoteActionError("unknown_project", "Unknown project")
    return project
  }

  threadAllowed(thread: SavedThread): boolean {
    return this.host
      .projects()
      .some((p) => p.id === thread.projectId && samePath(p.path, thread.path))
  }

  allowedThread(id: string): boolean {
    const state = this.host.state(id)
    const thread = state?.draft ?? this.host.threads().find((t) => t.id === id)
    return !state?.invalidated && !!thread && this.threadAllowed(thread)
  }

  saved(id: string): SavedThread {
    const thread = this.host.threads().find((t) => t.id === id)
    if (!thread || !this.threadAllowed(thread))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    return thread
  }

  async recheckSavedPath(threadId: string): Promise<void> {
    await this.host.refreshProjects()
    const entry = this.saved(threadId)
    await assertProjectPath(entry.path)
    await this.host.refreshProjects()
    this.saved(threadId)
    await assertProjectPath(entry.path)
  }

  // Keep the final synchronous checkSendAccess at each caller, immediately
  // after awaiting this helper, so there is no gap before publication.
  async recheckSendPath(
    state: ConversationState,
    draft: SavedThread | null,
    expectedPath: string,
  ): Promise<void> {
    await this.host.refreshProjects()
    this.checkSendAccess(state, draft)
    await assertProjectPath(expectedPath)
  }

  async checkSharedScope(state: ConversationState, allowActive = false) {
    if (!this.host.sharedDaemon() || state.draft) return
    const entry = this.saved(state.id)
    // Reapply the native current-provider/non-archived and project filters.
    // The daemon can be mutated by another client between browser requests.
    await this.host.prepareResume(entry.projectId, state.id, false, allowActive)
    this.checkSendAccess(state, null)
    if (state.busy && !allowActive)
      throw new RemoteActionError(
        "thread_not_idle",
        "Conversation is active elsewhere",
      )
  }

  checkSendAccess(state: ConversationState, draft: SavedThread | null) {
    if (
      this.host.state(state.id) !== state
      || state.invalidated
      || (draft && (state.draft !== draft || !this.threadAllowed(draft)))
    )
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    return draft ?? this.saved(state.id)
  }
}
