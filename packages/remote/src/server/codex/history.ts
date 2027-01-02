import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  type Project,
  type SavedThread,
  HISTORY_SOURCE_KINDS,
  type HistorySourceKind,
  type HistoryEntry,
  type HistoryPage,
  type HistoryView,
  type RecordValue,
  type ReadOnlyCall,
} from "./types"
import { SubagentReadError, RemoteActionError } from "./errors"
import {
  object,
  string,
  array,
  preview,
  samePath,
  assertProjectPath,
  spawnedParentId,
  MAX_THREADS,
} from "./values"
import { MAX_SUBAGENT_MESSAGES, historyMessages } from "./messages"

function isHistorySourceKind(value: unknown): value is HistorySourceKind {
  return HISTORY_SOURCE_KINDS.some((kind) => kind === value)
}
type HistoryCandidate = { projectId: string; path: string; expiresAt: number }
type HistoryCursor = HistoryCandidate & { native: string }
const HISTORY_PAGE_SIZE = 20
const HISTORY_TTL = 2 * 60_000
const MAX_HISTORY_CANDIDATES = 200
const MAX_HISTORY_CURSORS = 40
const MAX_NATIVE_CURSOR = 4096

type HistoryHost = {
  child: () => ChildProcessWithoutNullStreams | null
  threads: () => readonly SavedThread[]
  refreshProjects: () => Promise<void>
  readOnlyCall: ReadOnlyCall
  projects: () => readonly Project[]
  project: (id: string) => Project
}

export class CodexHistory {
  private historyCandidates = new Map<string, HistoryCandidate>()
  private historyCursors = new Map<string, HistoryCursor>()

  private readonly host: HistoryHost

  constructor(host: HistoryHost) {
    this.host = host
  }

  clear() {
    this.historyCandidates.clear()
    this.historyCursors.clear()
  }

  requireCandidate(threadId: string, project: Project) {
    this.pruneHistory()
    const candidate = this.historyCandidates.get(threadId)
    if (
      !candidate
      || candidate.projectId !== project.id
      || !samePath(candidate.path, project.path)
    )
      throw this.historyExpired()
  }

  async prepareResume(
    projectId: string,
    threadId: string,
    requireCandidate = true,
    allowActive = false,
  ) {
    const child = this.host.child()
    const check = (path?: string) =>
      this.checkHistoryProject(projectId, child, path)
    const project = await check()
    if (requireCandidate) this.requireCandidate(threadId, project)
    // History may include Remote-owned conversations. Keep their existing
    // ownership and title, and use the same native resume checks.
    const existing = this.host.threads().find((t) => t.id === threadId)
    if (
      existing
      && (existing.projectId !== projectId
        || !samePath(existing.path, project.path))
    )
      throw this.historyExpired()
    if (!existing && !requireCandidate) throw this.historyExpired()
    if (!existing && this.host.threads().length >= MAX_THREADS)
      throw new Error("Remote thread limit reached")

    const eligible = (value: unknown) => {
      const thread = object(value)
      const entry = this.historyEntry(thread, project, allowActive)
      if (thread.id !== threadId || !entry)
        throw new RemoteActionError(
          object(thread.status).type === "active" ?
            "thread_not_idle"
          : "thread_mismatch",
          "Codex history is no longer eligible",
        )
      return entry
    }

    // The indexed list filter is authoritative for archived=false (Thread
    // has no archived field). Revalidate all other metadata independently.
    await check(project.path)
    const listed = object(
      await this.historyRead("thread/list", {
        ...this.historyFilter(project),
        includedThreadIds: [threadId],
        limit: 1,
      }),
    )
    await check(project.path)
    const listedEntries = array(listed.data)
    if (listedEntries.length !== 1) throw this.historyExpired()
    eligible(listedEntries[0])
    const metadata = object(
      await this.historyRead("thread/read", {
        threadId,
        includeTurns: false,
      }),
    )
    await check(project.path)
    eligible(metadata.thread)
    return { project, existing, check, eligible }
  }

  async isArchived(thread: SavedThread): Promise<boolean> {
    const child = this.host.child()
    const check = () =>
      this.checkHistoryProject(thread.projectId, child, thread.path)
    const project = await check()
    // thread/read also returns archived metadata. Confirm archival explicitly
    // with the native current-provider/project filter before local-only removal.
    const page = object(
      await this.historyRead("thread/list", {
        ...this.historyFilter(project),
        archived: true,
        includedThreadIds: [thread.id],
        limit: 1,
      }),
    )
    await check()
    if (!Array.isArray(page.data) || page.nextCursor)
      throw new RemoteActionError(
        "read_rejected",
        "Codex history read unavailable",
      )
    if (!page.data.length) return false
    const entry = this.historyEntry(page.data[0], project, false, true)
    if (page.data.length !== 1 || entry?.id !== thread.id)
      throw new RemoteActionError(
        "thread_mismatch",
        "Codex history project mismatch",
      )
    return true
  }

  private async readRecentHistoryPage(
    method: "thread/turns/list" | "thread/items/list",
    threadId: string,
    limit: number,
    check?: () => Promise<void>,
  ): Promise<unknown[]> {
    const turns = method === "thread/turns/list"
    // Both native page types can include very large images. Retain the same
    // transport bounds, requesting fewer recent records instead of all history.
    for (;;) {
      await check?.()
      try {
        const page = object(
          await this.host.readOnlyCall(
            method,
            {
              threadId,
              sortDirection: "desc",
              limit,
              deferImages: true,
              ...(turns ? { itemsView: "full" } : {}),
            },
            turns,
          ),
        )
        await check?.()
        if (!Array.isArray(page.data))
          throw new RemoteActionError(
            "read_rejected",
            "Missing conversation history",
          )
        return array(page.data).slice(0, limit).reverse()
      } catch (error) {
        if (!(error instanceof SubagentReadError)) throw error
        if (error.reason !== "history_too_large")
          throw new RemoteActionError(
            "read_rejected",
            "History read unavailable",
          )
        if (limit === 1)
          throw new RemoteActionError(
            "history_too_large",
            turns ? "Latest turn too large" : "Latest item too large",
          )
        limit = Math.floor(limit / 2)
      }
    }
  }

  async readRecentTurns(threadId: string, check?: () => Promise<void>) {
    return (
      await this.readRecentHistoryPage(
        "thread/turns/list",
        threadId,
        HISTORY_PAGE_SIZE,
        check,
      )
    ).map(object)
  }
  pruneHistory() {
    const now = Date.now()
    const valid = (entry: HistoryCandidate) =>
      entry.expiresAt > now
      && this.host
        .projects()
        .some((p) => p.id === entry.projectId && samePath(p.path, entry.path))
    for (const [id, entry] of this.historyCandidates) {
      if (!valid(entry)) this.historyCandidates.delete(id)
    }
    for (const [id, entry] of this.historyCursors) {
      if (!valid(entry)) this.historyCursors.delete(id)
    }
  }

  private historyFilter(project: Project): RecordValue {
    return {
      cwd: project.path,
      sourceKinds: [...HISTORY_SOURCE_KINDS],
      archived: false,
      sortKey: "updated_at",
      sortDirection: "desc",
      limit: HISTORY_PAGE_SIZE,
      useStateDbOnly: true,
    }
  }

  private historyMetadata(
    thread: RecordValue,
    project: Pick<Project, "id" | "path">,
    allowActive: boolean,
    archived: boolean,
  ): Pick<HistoryEntry, "id" | "status" | "updatedAt"> | null {
    const id = string(thread.id)
    const status = object(thread.status).type
    const updatedAt = thread.updatedAt
    if (
      !id
      || id.length > 128
      || thread.ephemeral !== false
      || (archived ? thread.archived === false : thread.archived === true)
      || !samePath(string(thread.cwd), project.path)
      || (status !== "idle"
        && status !== "notLoaded"
        && status !== "systemError"
        && (!allowActive || status !== "active"))
      || typeof updatedAt !== "number"
      || !Number.isFinite(updatedAt)
      || updatedAt < 0
    )
      return null
    return { id, status, updatedAt }
  }

  private historyEntry(
    value: unknown,
    project: Pick<Project, "id" | "path">,
    allowActive = false,
    archived = false,
  ): HistoryEntry | null {
    const thread = object(value)
    const source = thread.source
    const metadata = this.historyMetadata(
      thread,
      project,
      allowActive,
      archived,
    )
    if (
      !metadata
      || thread.parentThreadId !== null
      || !isHistorySourceKind(source)
    )
      return null
    const title =
      preview(
        (string(thread.name).trim() || string(thread.preview)).replace(
          /\s+/g,
          " ",
        ),
        120,
      ) || "Conversation"
    return {
      ...metadata,
      projectId: project.id,
      title,
      source,
    }
  }

  taskEligible(
    thread: RecordValue,
    project: Pick<Project, "id" | "path">,
    parentThreadId?: string,
  ) {
    if (parentThreadId === undefined) {
      if (!this.historyEntry(thread, project, true)) return false
    } else {
      // Native SessionSource identifies an actual spawned agent, not a review,
      // compaction, or attached/forked task. Verify both parent fields.
      if (
        !this.historyMetadata(thread, project, true, false)
        || thread.parentThreadId !== parentThreadId
        || spawnedParentId(thread) !== parentThreadId
      )
        return false
    }
    const owned = this.host.threads().find((record) => record.id === thread.id)
    return (
      !owned
      || (owned.projectId === project.id && samePath(owned.path, project.path))
    )
  }

  private rememberCandidate(threadId: string, project: Project) {
    this.rememberHistory(
      this.historyCandidates,
      threadId,
      {
        projectId: project.id,
        path: project.path,
        expiresAt: Date.now() + HISTORY_TTL,
      },
      MAX_HISTORY_CANDIDATES,
    )
  }

  private rememberHistory<T>(
    cache: Map<string, T>,
    key: string,
    value: T,
    max: number,
  ) {
    cache.delete(key)
    cache.set(key, value)
    if (cache.size > max) {
      const oldest = cache.keys().next().value
      if (oldest) cache.delete(oldest)
    }
  }

  historyExpired(): RemoteActionError {
    return new RemoteActionError("history_expired", "History listing expired")
  }

  private async historyRead(
    method: "thread/list" | "thread/read",
    params: RecordValue,
  ): Promise<unknown> {
    try {
      return await this.host.readOnlyCall(method, params)
    } catch (error) {
      if (error instanceof SubagentReadError)
        throw new RemoteActionError(
          "read_rejected",
          "Codex history read unavailable",
        )
      throw error
    }
  }

  private async checkHistoryProject(
    projectId: string,
    child: ChildProcessWithoutNullStreams | null,
    path?: string,
  ): Promise<Project> {
    await this.host.refreshProjects()
    if (!child || this.host.child() !== child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    const project = this.host.project(projectId)
    if (path && !samePath(project.path, path))
      throw new RemoteActionError("project_changed", "Project path changed")
    await assertProjectPath(project.path)
    if (!child || this.host.child() !== child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    const current = this.host.project(projectId)
    if (!samePath(current.path, project.path))
      throw new RemoteActionError("project_changed", "Project path changed")
    return current
  }

  async listHistory(projectId: string, cursor?: string): Promise<HistoryPage> {
    const child = this.host.child()
    const check = (path?: string) =>
      this.checkHistoryProject(projectId, child, path)
    const project = await check()
    this.pruneHistory()
    let nativeCursor: string | undefined
    if (cursor !== undefined) {
      const cached = this.historyCursors.get(cursor)
      if (
        !cached
        || cached.projectId !== projectId
        || !samePath(cached.path, project.path)
      )
        throw this.historyExpired()
      nativeCursor = cached.native
    }
    const result = object(
      await this.historyRead("thread/list", {
        ...this.historyFilter(project),
        ...(nativeCursor ? { cursor: nativeCursor } : {}),
      }),
    )
    await check(project.path)
    if (!Array.isArray(result.data))
      throw new RemoteActionError(
        "read_rejected",
        "Codex history read unavailable",
      )
    const entries: HistoryEntry[] = []
    const seen = new Set<string>()
    for (const value of array(result.data).slice(0, HISTORY_PAGE_SIZE)) {
      const entry = this.historyEntry(value, project, true)
      if (!entry || seen.has(entry.id)) continue
      const owned = this.host.threads().find((t) => t.id === entry.id)
      if (
        owned
        && (owned.projectId !== projectId
          || !samePath(owned.path, project.path))
      )
        continue
      seen.add(entry.id)
      entries.push(entry)
      this.rememberCandidate(entry.id, project)
    }
    let nextCursor: string | null = null
    const next = string(result.nextCursor)
    if (next && next.length <= MAX_NATIVE_CURSOR && next !== nativeCursor) {
      nextCursor = randomUUID()
      this.rememberHistory(
        this.historyCursors,
        nextCursor,
        {
          projectId,
          path: project.path,
          native: next,
          expiresAt: Date.now() + HISTORY_TTL,
        },
        MAX_HISTORY_CURSORS,
      )
    }
    return { entries, nextCursor }
  }

  async viewHistory(projectId: string, threadId: string): Promise<HistoryView> {
    const child = this.host.child()
    const project = await this.checkHistoryProject(projectId, child)
    const check = async () => {
      await this.checkHistoryProject(projectId, child, project.path)
      const owned = this.host.threads().find((thread) => thread.id === threadId)
      if (
        owned
        && (owned.projectId !== projectId
          || !samePath(owned.path, project.path))
      )
        throw new RemoteActionError(
          "thread_mismatch",
          "Codex history project mismatch",
        )
    }
    const eligible = (value: unknown): HistoryEntry => {
      const entry = this.historyEntry(value, project, true)
      if (!entry || entry.id !== threadId)
        throw new RemoteActionError(
          "thread_mismatch",
          "Codex history is no longer eligible",
        )
      return entry
    }
    const listed = async () => {
      await check()
      // The current provider and non-archived constraint are enforced by the
      // exact native list filter. Native thread/read itself can read archived
      // threads. Reapply the filter on every refresh, including after reading.
      const page = object(
        await this.historyRead("thread/list", {
          ...this.historyFilter(project),
          includedThreadIds: [threadId],
          limit: 1,
        }),
      )
      await check()
      const entries = array(page.data)
      if (entries.length !== 1) throw this.historyExpired()
      return eligible(entries[0])
    }
    const readMetadata = async () => {
      await check()
      const response = object(
        await this.historyRead("thread/read", {
          threadId,
          includeTurns: false,
        }),
      )
      await check()
      eligible(response.thread)
      return object(response.thread)
    }

    // Unlike Resume, this never loads a thread in the local app server. An
    // exact authorized list recheck lets a visible preview refresh even after
    // the original list cursor/candidate expires. Do not infer the external
    // client's activity from this app server's local status.
    await listed()
    const metadata = await readMetadata()
    let items: unknown[]
    if (metadata.historyMode === "paginated") {
      items = (
        await this.readRecentHistoryPage(
          "thread/items/list",
          threadId,
          MAX_SUBAGENT_MESSAGES,
          check,
        )
      ).map((entry) => object(entry).item)
    } else {
      // Legacy rollouts do not implement item pagination. Reuse the bounded
      // newest-turn read with oversized-page fallback; never request all turns.
      const turns = await this.readRecentTurns(threadId, check)
      items = turns.flatMap((turn) =>
        array(turn.items).slice(-MAX_SUBAGENT_MESSAGES),
      )
    }
    await readMetadata()
    const entry = await listed()
    const messages = historyMessages(items, {
      ownerThreadId: threadId,
      active: entry.status === "active",
    })
    // Renew only this fully revalidated preview, never its page cursor.
    this.rememberCandidate(threadId, project)
    return { entry, messages }
  }
}
