import { randomUUID } from "node:crypto"
import type { RecordValue, RpcId } from "./codex-types"
import { string, array } from "./codex-values"
import { MAX_TEXT, parseQuestions } from "./codex-messages"
import type { ConversationState } from "./codex-state"

const APPROVAL_TIMEOUT = 5 * 60_000

type ApprovalHost = {
  state: (id: string) => ConversationState | undefined
  allowedThread: (id: string) => boolean
  changed: (state?: ConversationState) => void
  write: (message: RecordValue) => void
  sharedDaemon: () => boolean
  canControlTurn: (state: ConversationState) => boolean
}

// Native requests and their pending approval lifecycle belong together.
export class CodexApprovals {
  private readonly host: ApprovalHost

  constructor(host: ApprovalHost) {
    this.host = host
  }

  rejectItem(state: ConversationState, itemId: string) {
    for (const approval of state.approvals.values()) {
      if (approval.itemId !== itemId) continue
      state.approvals.delete(approval.id)
      clearTimeout(approval.timer)
      // Shared clients may still be waiting for the same native request.
      if (!this.host.sharedDaemon())
        this.host.write({
          id: approval.rpcId,
          result:
            approval.questions ? { answers: {} } : { decision: "decline" },
        })
    }
  }

  clear(state: ConversationState) {
    for (const p of state.approvals.values()) clearTimeout(p.timer)
    state.approvals.clear()
  }

  resolved(state: ConversationState, requestId: unknown) {
    for (const p of state.approvals.values()) {
      if (p.rpcId === requestId) {
        clearTimeout(p.timer)
        state.approvals.delete(p.id)
      }
    }
  }

  receive(id: RpcId, method: string, params: RecordValue) {
    const shared = this.host.sharedDaemon()
    const threadId = string(params.threadId)
    const state = this.host.state(threadId)
    const turnId = string(params.turnId)
    // Native sends server requests to multiple subscribed connections. An
    // observer must never settle another client's request automatically.
    if (
      shared
      && (!state?.loaded
        || state.draft
        || !this.host.allowedThread(threadId)
        || !turnId
        || state.turnId !== turnId
        || !this.host.canControlTurn(state))
    )
      return
    const manual = state?.control === "manual"
    const input = method === "item/tool/requestUserInput"
    const questions = input ? parseQuestions(params.questions) : null
    const command = method === "item/commandExecution/requestApproval"
    const file = method === "item/fileChange/requestApproval"
    if (!command && !file && !questions) {
      // Never grant permissions, credentials, dynamic tools or legacy approvals.
      if (manual) return
      this.host.write({
        id,
        error: {
          code: -32601,
          message: "Remote does not support this request",
        },
      })
      return
    }
    const decline = () => {
      if (manual) return
      this.host.write({
        id,
        result: questions ? { answers: {} } : { decision: "decline" },
      })
    }
    if (!state || state.draft || !state.loaded) {
      decline()
      return
    }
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
      || !this.host.allowedThread(threadId)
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
      decline()
      return
    }
    if ([...state.approvals.values()].some((p) => p.rpcId === id)) return
    const approvalId = randomUUID()
    const expire = () => {
      if (state.approvals.delete(approvalId)) {
        try {
          decline()
        } catch {
          /* Codex has already disconnected. */
        }
        this.host.changed()
      }
    }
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
      timer: manual ? undefined : setTimeout(expire, APPROVAL_TIMEOUT),
    })
    this.host.changed()
  }
}
