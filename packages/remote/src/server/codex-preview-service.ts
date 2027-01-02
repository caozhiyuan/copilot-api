import type { RemoteSkill } from "../composer"
import type { PreviewSource } from "../file-preview"
import { RemoteActionError } from "./codex-errors"
import { normalizeSkills, unavailableSkill } from "./codex-skills"
import type { CodexSubagents } from "./codex-subagents"
import type { Options } from "./codex-types"
import { assertProjectPath, samePath } from "./codex-values"
import { mentionsFile, readProjectFile } from "./project-file"
import type { CodexAccess } from "./codex-access"
import type { CodexHistory } from "./codex-history"
import type { CodexRpc } from "./codex-rpc"
import type { ConversationState } from "./codex-state"

type PreviewHost = {
  access: CodexAccess
  history: Pick<CodexHistory, "viewHistory">
  subagents: Pick<CodexSubagents, "liveMessage" | "readSubagent">
  rpc: CodexRpc
  states: ReadonlyMap<string, ConversationState>
  options: Pick<Options, "dataDir" | "env">
  refreshProjects: () => Promise<void>
}

export class CodexPreviewService {
  private readonly host: PreviewHost

  constructor(host: PreviewHost) {
    this.host = host
  }

  private async resolvePreviewMessage(
    projectId: string,
    source: PreviewSource,
  ) {
    const { threadId, messageId, history, childId } = source
    const matches = (message: { id: string }) => message.id === messageId
    if (history) {
      if (childId) return
      const view = await this.host.history.viewHistory(projectId, threadId)
      if (view.entry.projectId !== projectId || view.entry.id !== threadId)
        return
      return view.messages.find(matches)
    }
    const state = this.host.states.get(threadId)
    if (
      !state?.loaded
      || state.draft
      || !this.host.access.allowedThread(threadId)
      || this.host.access.saved(threadId).projectId !== projectId
    )
      return
    await this.host.access.checkSharedScope(state, true)
    if (!childId) return state.messages.find(matches)
    const live = this.host.subagents.liveMessage(threadId, childId, messageId)
    if (live) return live
    const detail = await this.host.subagents.readSubagent(threadId, childId)
    if (detail.available) return detail.messages.find(matches)
  }

  async readPreview(projectId: string, path: string, source?: PreviewSource) {
    if (!source) return null
    await this.host.refreshProjects()
    const project = this.host.access.project(projectId)
    const file = await readProjectFile(
      project.path,
      path,
      this.host.options,
      async () =>
        mentionsFile(await this.resolvePreviewMessage(projectId, source), path),
    )
    await this.host.refreshProjects()
    if (!source.history && !this.host.access.allowedThread(source.threadId))
      return null
    return samePath(this.host.access.project(projectId).path, project.path) ?
        file
      : null
  }

  async readDiff(threadId: string, messageId: string) {
    await this.host.refreshProjects()
    const state = this.host.states.get(threadId)
    if (!state?.loaded || state.draft || !state.findDiff(messageId))
      throw new RemoteActionError("unknown_thread", "No matching diff")
    await assertProjectPath(this.host.access.saved(threadId).path)
    await this.host.access.checkSharedScope(state, true)
    await this.host.refreshProjects()
    this.host.access.checkSendAccess(state, null)
    const diff = state.findDiff(messageId)
    if (!diff) throw new RemoteActionError("unknown_thread", "Diff expired")
    return { diff: diff.text, revision: diff.summary.revision }
  }

  async skillsForThread(threadId: string) {
    await this.host.refreshProjects()
    const child = this.host.rpc.process
    const state = this.host.states.get(threadId)
    if (!child)
      throw new RemoteActionError("disconnected", "Codex is disconnected")
    if (!state?.loaded || !this.host.access.allowedThread(threadId))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    const draft = state.draft
    const entry = this.host.access.checkSendAccess(state, draft)
    await assertProjectPath(entry.path)
    let result: unknown
    try {
      result = await this.host.rpc.readOnlyCall("skills/list", {
        cwds: [entry.path],
        forceReload: true,
      })
    } catch {
      throw unavailableSkill()
    }
    await this.host.refreshProjects()
    const current = this.host.access.checkSendAccess(state, draft)
    await assertProjectPath(current.path)
    if (
      child !== this.host.rpc.process
      || current.projectId !== entry.projectId
      || !samePath(current.path, entry.path)
      || this.host.states.get(threadId) !== state
      || !this.host.access.allowedThread(threadId)
    )
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    return normalizeSkills(result, current.path)
  }

  async listSkills(threadId: string): Promise<RemoteSkill[]> {
    return (await this.skillsForThread(threadId)).map(
      ({ id, name, description }) => ({ id, name, description }),
    )
  }
}
