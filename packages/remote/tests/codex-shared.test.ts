import { expect, spyOn, test } from "bun:test"
import type { Options, RecordValue } from "../src/server/codex-types"
import type { CodexRpc } from "../src/server/codex-rpc"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

// Use the ordinary transport fixture to exercise the shared-client policy
// independently of the private socket/daemon transport tests.
function sharedClient() {
  const client = remote.controller as unknown as {
    options: Options
    rpc: CodexRpc
    receive: (message: RecordValue) => void
  }
  client.options.sharedDaemon = true
  return client
}

test("shared observer never auto-resolves requests for another client's turn", async () => {
  const client = sharedClient()
  await remote.controller.listHistory("p")
  await remote.controller.resumeHistory("p", "history-cli")
  const id = "history-cli"
  const write = spyOn(client.rpc, "write")
  try {
    remote.injectNative(id, "turn/started", { turn: { id: "external" } })
    remote.injectNative(id, "item/agentMessage/delta", {
      turnId: "external",
      itemId: "reply",
      delta: "CLI is working",
    })
    const before = remote.controller.snapshot(id)
    expect(before.busy).toBe(true)
    expect(before.activeTurnId).toBeNull()
    expect(before.messages.some((m) => m.text === "CLI is working")).toBe(true)

    for (const threadId of [id, "another-project"]) {
      for (const method of [
        "item/commandExecution/requestApproval",
        "item/permissions/requestApproval",
        "item/tool/requestUserInput",
      ]) {
        client.receive({
          id: 91,
          method,
          params: {
            threadId,
            turnId: "external",
            command: "echo private",
            cwd: remote.project,
            itemId: "pending",
          },
        })
      }
    }
    expect(remote.controller.snapshot(id).approvals).toEqual([])
    expect(write).not.toHaveBeenCalled()
    await expect(
      remote.controller.interrupt(id, "external"),
    ).rejects.toMatchObject({ code: "stale_turn" })
    await expect(
      remote.controller.steer(id, "external", "change task", "steer"),
    ).rejects.toMatchObject({ code: "stale_turn" })
    await expect(
      remote.controller.send(id, "new task", undefined, undefined, "send"),
    ).rejects.toMatchObject({ code: "busy" })
    await expect(remote.controller.compact(id)).rejects.toMatchObject({
      code: "busy",
    })
    remote.injectNative(id, "turn/completed", {
      turn: { id: "external", status: "completed" },
    })
    expect(remote.controller.snapshot(id).busy).toBe(false)
    await remote.controller.send(id, "continue", undefined, undefined, "send")
    await until(() => !remote.controller.snapshot(id).busy)
    expect(remote.scopedTexts(id)).toContain("Hello world")
  } finally {
    write.mockRestore()
  }
})

test("shared Remote-owned turn can still explicitly answer its native approval", async () => {
  sharedClient()
  const draft = await remote.controller.createThread("p")
  await remote.controller.send(draft, "approval", undefined, undefined, "send")
  await until(() => remote.controller.snapshot(draft).approvals.length === 1)
  const snapshot = remote.controller.snapshot(draft)
  expect(snapshot.activeTurnId).not.toBeNull()
  const approval = snapshot.approvals[0]
  await remote.controller.approve(approval.threadId, approval.id, "accept")
  await until(() => !remote.controller.snapshot(draft).busy)
  expect(remote.scopedTexts(approval.threadId)).toContain("accept")
})

test("shared mode rechecks native history before sending to a formerly idle thread", async () => {
  const client = sharedClient()
  await remote.controller.listHistory("p")
  await remote.controller.resumeHistory("p", "history-cli")
  const id = "history-cli"
  const read = client.rpc.readOnlyCall.bind(client.rpc)
  const rpc = spyOn(client.rpc, "readOnlyCall").mockImplementation(
    async (method, params, resume) => {
      const value = await read(method, params, resume)
      if (method !== "thread/list" || params.includedThreadIds === undefined)
        return value
      const response = value as { data: RecordValue[] }
      return {
        ...response,
        data: response.data.map((thread) => ({
          ...thread,
          status: { type: "active" },
        })),
      }
    },
  )
  try {
    const write = spyOn(client.rpc, "write")
    try {
      await expect(
        remote.controller.send(
          id,
          "must not steer",
          undefined,
          undefined,
          "send",
        ),
      ).rejects.toMatchObject({ code: "thread_not_idle" })
      expect(
        write.mock.calls.some(([message]) => message.method === "turn/start"),
      ).toBe(false)
    } finally {
      write.mockRestore()
    }
  } finally {
    rpc.mockRestore()
  }
})

test("shared native workspace change revokes the visible transcript and approvals", async () => {
  sharedClient()
  await remote.controller.listHistory("p")
  await remote.controller.resumeHistory("p", "history-cli")
  const id = "history-cli"
  expect(remote.controller.snapshot(id).messages.length).toBeGreaterThan(0)
  remote.injectNative(id, "thread/settings/updated", {
    threadSettings: {
      cwd: remote.root,
      modelProvider: "another",
      model: "m",
      effort: "high",
    },
  })
  remote.injectNative(id, "item/agentMessage/delta", {
    turnId: "external",
    itemId: "private",
    delta: "PRIVATE_OTHER_PROJECT",
  })
  expect(remote.controller.snapshot(id).messages).toEqual([])
  await expect(
    remote.controller.send(id, "must not send", undefined, undefined, "send"),
  ).rejects.toMatchObject({ code: "unknown_thread" })
})
