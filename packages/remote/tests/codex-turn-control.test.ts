import { expect, spyOn, test } from "bun:test"
import type { CodexRpc } from "../src/server/codex/rpc"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("concurrent browser approval replies settle one native request only", async () => {
  const controller = remote.controller
  const draft = await controller.createThread("p")
  await controller.send(draft, "approval", undefined, undefined, "send")
  const threadId = controller.promotedThreadId(draft)!
  await until(() => controller.snapshot(threadId).approvals.length === 1)
  const approval = controller.snapshot(threadId).approvals[0]
  const client = controller as unknown as { rpc: CodexRpc }
  const write = spyOn(client.rpc, "write")
  try {
    const results = await Promise.allSettled([
      controller.approve(threadId, approval.id, "accept"),
      controller.approve(threadId, approval.id, "decline"),
    ])
    expect(results.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ])
    const replies = write.mock.calls.filter(
      ([message]) => message.id === "approval",
    )
    expect(replies).toHaveLength(1)
    await until(() => !controller.snapshot(threadId).busy)
    expect(controller.snapshot(threadId).approvals).toEqual([])
  } finally {
    write.mockRestore()
  }
})

test("Stop never interrupts a replacement turn that starts while a managed Goal is being paused", async () => {
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_AUTOMATIC_GOAL_TURNS: "1" } })
  const controller = remote.controller
  const draft = await controller.createThread("p")
  await controller.changeGoal(draft, "create", "create-goal", {
    objective: "Finish fixture",
  })
  const threadId = controller.promotedThreadId(draft)!
  await until(() => !!controller.snapshot(threadId).activeTurnId)
  const turnId = controller.snapshot(threadId).activeTurnId!
  const client = controller as unknown as { rpc: CodexRpc }
  const nativeCall = client.rpc.call.bind(client.rpc)
  const call = spyOn(client.rpc, "call").mockImplementation(
    async (method, params) => {
      const result = await nativeCall(method, params)
      if (method === "thread/goal/set" && params.status === "paused") {
        remote.injectNative(threadId, "turn/completed", {
          turn: { id: turnId, status: "completed" },
        })
        remote.injectNative(threadId, "turn/started", {
          turn: { id: "successor" },
        })
      }
      return result
    },
  )
  try {
    await expect(controller.interrupt(threadId, turnId)).rejects.toMatchObject({
      code: "stale_turn",
    })
    expect(controller.snapshot(threadId).activeTurnId).toBe("successor")
    expect(controller.snapshot(threadId).goal?.status).toBe("paused")
    expect(
      call.mock.calls.some(([method]) => method === "turn/interrupt"),
    ).toBe(false)
  } finally {
    call.mockRestore()
  }
})
