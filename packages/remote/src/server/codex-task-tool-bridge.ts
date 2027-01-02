import type { CodexThreadIndex } from "./codex-thread-index"
import type { Options } from "./codex-types"
import { object, samePath, string } from "./codex-values"
import type { CodexAccess } from "./codex-access"
import type { CodexHistory } from "./codex-history"
import type { CodexRpc } from "./codex-rpc"
import type { ConversationState } from "./codex-state"
import { CodexTaskMcp } from "./codex-task-mcp"
import {
  executeTaskTool,
  taskToolFailure,
  taskToolNamespace,
  TaskReadQueue,
} from "./codex-task-tools"

type TaskHost = {
  rpc: CodexRpc
  index: CodexThreadIndex
  access: CodexAccess
  history: Pick<CodexHistory, "taskEligible">
  states: ReadonlyMap<string, ConversationState>
  options: Pick<Options, "sharedDaemon" | "taskTools" | "dataDir">
  refreshProjects: () => Promise<void>
}

export class CodexTaskToolBridge {
  private readonly host: TaskHost

  constructor(host: TaskHost) {
    this.host = host
  }

  private taskMcp?: CodexTaskMcp
  private readonly taskReads = new TaskReadQueue()

  get available() {
    return !!this.taskMcp
  }

  registration(config: unknown) {
    return this.taskMcp?.registration(config)
  }

  async start(version: string) {
    const [major, minor] = version.split(".").map(Number)
    const hasTaskRegistrations = this.host.index.threads.some(
      (thread) => !!thread.taskToolTokenHashes?.length,
    )
    if (this.host.options.taskTools && (major > 0 || minor >= 180)) {
      const mcp = new CodexTaskMcp({
        authorizedToken: (hash) =>
          this.host.index.threads.some(
            (thread) =>
              thread.taskToolTokenHashes?.includes(hash)
              && this.host.access.threadAllowed(thread),
          ),
        call: (hash, threadId, turnId, tool, args) =>
          this.callTaskTool(hash, threadId, turnId, tool, args),
      })
      // An unavailable private endpoint must not prevent ordinary Remote use.
      try {
        await mcp.start(this.host.options.dataDir, hasTaskRegistrations)
        this.taskMcp = mcp
      } catch {
        await mcp.close().catch(() => {})
        console.warn(
          "Codex task history tools unavailable: private endpoint could not be restored.",
        )
      }
    }
    // A loaded daemon thread may still hold the old endpoint. Do not start
    // a Remote-owned turn against a missing or occupied prior MCP port.
    if (
      this.host.options.taskTools
      && this.host.options.sharedDaemon
      && hasTaskRegistrations
      && !this.taskMcp
    )
      throw new Error(
        "Cannot restore the private Codex task-tools endpoint; check the Remote data directory and listening port.",
      )
  }

  async close() {
    const mcp = this.taskMcp
    this.taskMcp = undefined
    await mcp?.close().catch(() => {})
  }

  private async callTaskTool(
    hash: string,
    threadId: string,
    turnId: string,
    tool: unknown,
    args: unknown,
  ) {
    const state = this.host.states.get(threadId)
    const child = this.host.rpc.process
    const mcp = this.taskMcp
    const tokenEntry = () => {
      if (
        !state?.loaded
        || state.draft
        || !child
        || this.host.rpc.process !== child
        || !mcp
        || this.taskMcp !== mcp
        || this.host.states.get(threadId) !== state
        || !state.busy
      )
        throw new Error("Task is unavailable")
      const entry = this.host.access.checkSendAccess(state, null)
      if (!entry.taskToolTokenHashes?.includes(hash))
        throw new Error("Task is unavailable")
      return entry
    }
    const remoteOwns = () =>
      !this.host.options.sharedDaemon || state?.control === "remote"
    const checkCaller = () => {
      const entry = tokenEntry()
      if (state?.turnId !== turnId || !remoteOwns())
        throw new Error("Task is unavailable")
      return entry
    }
    try {
      // A model request can beat the native turn/start ACK. Never authorize a
      // shared observer; wait briefly only for a reserved Remote dispatch.
      const deadline = Date.now() + 1000
      while (
        state?.reserved
        && (state.turnId !== turnId || !remoteOwns())
        && Date.now() < deadline
      ) {
        tokenEntry()
        await Bun.sleep(10)
      }
      checkCaller()
      const value = await executeTaskTool(
        {
          queue: this.taskReads,
          checkCaller,
          refreshProjects: () => this.host.refreshProjects(),
          readOnlyCall: (method, params, resume) =>
            this.host.rpc.readOnlyCall(method, params, resume),
          eligible: (thread, project) =>
            this.host.history.taskEligible(thread, project),
        },
        taskToolNamespace,
        tool,
        args,
      )
      checkCaller()
      return value
    } catch {
      return taskToolFailure("Task is unavailable.")
    }
  }

  async config(path: string) {
    const value = await this.host.rpc
      .readOnlyCall("config/read", {
        cwd: path,
        includeLayers: false,
        excludeOrigins: true,
      })
      .catch(() => null)
    return object(value).config
  }

  async resumeRegistration(
    threadId: string,
    path: string,
    check: () => Promise<unknown>,
  ) {
    if (!this.taskMcp) return
    const child = this.host.rpc.process
    await check()
    const result = await this.host.rpc
      .readOnlyCall("thread/read", { threadId, includeTurns: false })
      .catch(() => null)
    await check()
    const thread = object(object(result).thread)
    // Resuming any already-loaded daemon thread ignores config overrides.
    // In particular, never replace a connected native TUI's MCP transport.
    if (
      !child
      || child !== this.host.rpc.process
      || thread.id !== threadId
      || object(thread.status).type !== "notLoaded"
      || !samePath(string(thread.cwd), path)
    )
      return
    const config = await this.config(path)
    await check()
    if (child !== this.host.rpc.process) return
    return this.taskMcp?.registration(config)
  }

  async rememberToken(
    threadId: string,
    hash: string,
    check: () => Promise<unknown>,
  ) {
    await this.host.index.runExclusive(async () => {
      const entry = this.host.access.saved(threadId)
      const previous = this.host.index.threads
      const next = previous.map((thread) =>
        thread.id === threadId ?
          {
            ...thread,
            taskToolTokenHashes: [
              hash,
              ...(entry.taskToolTokenHashes ?? []).filter(
                (value) => value !== hash,
              ),
            ].slice(0, 2),
          }
        : thread,
      )
      try {
        await this.host.index.save(next)
      } catch {
        // Optional tooling may be unavailable if token persistence fails.
        // Keep the original local index and preserve baseline Resume behavior.
        await check()
        return
      }
      try {
        await check()
      } catch (error) {
        await this.host.index.save(previous)
        throw error
      }
      this.host.index.threads = next
    })
  }
}
