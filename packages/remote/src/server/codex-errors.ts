import type { SubagentReadReason, RemoteActionCode } from "./codex-types"

export class SubagentReadError extends Error {
  readonly reason: SubagentReadReason
  constructor(reason: SubagentReadReason) {
    super("Subagent history read unavailable")
    this.reason = reason
  }
}
export class RemoteActionError extends Error {
  readonly code: RemoteActionCode

  constructor(code: RemoteActionCode, message: string) {
    super(message)
    this.code = code
  }
}

export class MissingThreadError extends RemoteActionError {
  constructor() {
    super("thread_missing", "Codex conversation not found")
  }
}
