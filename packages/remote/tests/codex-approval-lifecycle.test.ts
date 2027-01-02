import { expect, test } from "bun:test"
import { CodexApprovals } from "../src/server/codex/approvals"
import { ConversationState } from "../src/server/codex/state"
import type { RecordValue } from "../src/server/codex/types"

function setup(shared: boolean) {
  const state = new ConversationState("thread")
  state.loaded = true
  state.busy = true
  state.turnId = "turn"
  state.control = shared ? "manual" : "remote"
  const writes: RecordValue[] = []
  const approvals = new CodexApprovals({
    state: (id) => (id === state.id ? state : undefined),
    allowedThread: (id) => id === state.id,
    changed: () => {},
    write: (message) => writes.push(message),
    sharedDaemon: () => shared,
    canControlTurn: (thread) => thread.control !== null,
  })
  function request(id: number, itemId: string) {
    approvals.receive(id, "item/commandExecution/requestApproval", {
      threadId: state.id,
      turnId: state.turnId,
      itemId,
      command: "echo hi",
      cwd: "/project",
    })
  }
  return { state, writes, approvals, request }
}

test("native approval lifecycle deduplicates requests, rejects only matching items, and clears resolutions without replying twice", () => {
  const { state, writes, approvals, request } = setup(false)
  try {
    request(1, "first")
    request(1, "first")
    request(2, "second")
    request(3, "third")
    expect(state.approvals.size).toBe(3)
    approvals.rejectItem(state, "first")
    approvals.rejectItem(state, "first")
    expect(writes).toEqual([{ id: 1, result: { decision: "decline" } }])
    approvals.resolved(state, 2)
    approvals.resolved(state, 2)
    expect([...state.approvals.values()].map((p) => p.rpcId)).toEqual([3])
    approvals.clear(state)
    expect(state.approvals.size).toBe(0)
    expect(writes).toHaveLength(1)
  } finally {
    approvals.clear(state)
  }
})

test("shared manual approval never replies on item completion, resolution or cleanup; observers cannot enqueue native approvals", () => {
  const { state, writes, approvals, request } = setup(true)
  try {
    request(1, "first")
    request(2, "second")
    expect([...state.approvals.values()].map((p) => p.timer)).toEqual([
      undefined,
      undefined,
    ])
    approvals.rejectItem(state, "first")
    expect(state.approvals.size).toBe(1)
    approvals.resolved(state, 2)
    expect(state.approvals.size).toBe(0)
    request(3, "third")
    approvals.clear(state)
    state.control = null
    request(4, "fourth")
    expect(state.approvals.size).toBe(0)
    expect(writes).toEqual([])
  } finally {
    approvals.clear(state)
  }
})
