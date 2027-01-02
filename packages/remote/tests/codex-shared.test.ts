import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, spyOn, test } from "bun:test"
import type { Options, RecordValue } from "../src/server/codex/types"
import type { CodexRpc } from "../src/server/codex/rpc"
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

for (const field of ["cwd", "modelProvider"]) {
  test(`shared resume rejects a ${field} change`, async () => {
    const client = sharedClient()
    const id = "history-cli"
    await remote.controller.listHistory("p")
    const read = client.rpc.readOnlyCall.bind(client.rpc)
    const rpc = spyOn(client.rpc, "readOnlyCall").mockImplementation(
      async (method, params, resume) => {
        const result = await read(method, params, resume)
        if (method === "thread/turns/list")
          remote.injectNative(id, "thread/settings/updated", {
            threadSettings: {
              [field]: field === "cwd" ? remote.root : "other",
            },
          })
        return result
      },
    )
    try {
      await expect(
        remote.controller.resumeHistory("p", id),
      ).rejects.toMatchObject({ code: "thread_mismatch" })
      remote.injectNative(id, "item/agentMessage/delta", {
        turnId: "external",
        itemId: "private",
        delta: "PRIVATE_OTHER_PROJECT",
      })
      const snapshot = remote.controller.snapshot(id)
      expect(snapshot.messages).toEqual([])
      expect(snapshot.threads.some((t) => t.id === id)).toBe(false)
    } finally {
      rpc.mockRestore()
    }
    await remote.controller.resumeHistory("p", id)
    expect(remote.scopedTexts(id)).toContain("Prior Codex reply")
  })
}

test("a phone goal keeps manual control only across its own active lifetime", async () => {
  sharedClient()
  const c = remote.controller
  const draft = await c.createThread("p")
  await c.changeGoal(draft, "create", "create", { objective: "Finish docs" })
  const id = c.promotedThreadId(draft)!
  const expectedGoalId = c.snapshot(id).goal!.identity
  for (const turn of ["first", "next"]) {
    remote.injectNative(id, "turn/started", { turn: { id: turn } })
    expect(c.snapshot(id).activeTurnId).toBe(turn)
    remote.injectNative(id, "turn/completed", {
      turn: { id: turn, status: "completed" },
    })
  }
  await c.changeGoal(id, "pause", "pause", { expectedGoalId })
  remote.injectNative(id, "turn/started", { turn: { id: "cli" } })
  expect(c.snapshot(id).activeTurnId).toBeNull()
  remote.injectNative(id, "turn/completed", {
    turn: { id: "cli", status: "completed" },
  })
  await c.changeGoal(id, "resume", "resume", { expectedGoalId })
  remote.injectNative(id, "turn/started", { turn: { id: "turn" } })
  expect(c.snapshot(id).activeTurnId).toBe("turn")
  await c.interrupt(id, "turn")
  await until(() => !c.snapshot(id).busy)
  expect(c.snapshot(id).goal?.status).toBe("paused")
})

test("active history opens read-only, takeover replays only unresolved approvals", async () => {
  const client = sharedClient()
  const c = remote.controller
  const id = "history-turn-active"
  await c.listHistory("p")
  await c.resumeHistory("p", id)
  const turn = "historical-turn"
  expect(c.snapshot(id).takeoverTurnId).toBe(turn)
  const ask = (
    rpcId: number,
    method = "item/commandExecution/requestApproval",
  ) =>
    client.receive({
      id: rpcId,
      method,
      params: {
        threadId: id,
        turnId: turn,
        itemId: "item" + rpcId,
        cwd: remote.project,
        command: "echo hello",
      },
    })
  ask(41)
  ask(42)
  remote.injectNative(id, "serverRequest/resolved", { requestId: 41 })
  expect(c.snapshot(id).approvals).toEqual([])
  await expect(c.takeControl(id, "old")).rejects.toMatchObject({
    code: "stale_turn",
  })
  await c.takeControl(id, turn)
  const controlled = c.snapshot(id)
  expect(controlled.activeTurnId).toBe(turn)
  expect(controlled.approvals).toHaveLength(1)
  const write = spyOn(client.rpc, "write")
  try {
    ask(43, "item/permissions/requestApproval")
    expect(write).not.toHaveBeenCalled()
    await c.approve(id, controlled.approvals[0].id, "accept")
    expect(write).toHaveBeenCalledWith({
      id: 42,
      result: { decision: "accept" },
    })
  } finally {
    write.mockRestore()
  }
  remote.injectNative(id, "turn/completed", {
    turn: { id: turn, status: "completed" },
  })
  remote.injectNative(id, "turn/started", { turn: { id: "next" } })
  expect(c.snapshot(id).activeTurnId).toBeNull()
  await expect(c.takeControl(id, turn)).rejects.toMatchObject({
    code: "stale_turn",
  })
})

test("shared resume merges final replies arriving after the history snapshot", async () => {
  const client = sharedClient()
  const c = remote.controller
  const id = "history-turn-active"
  const turnId = "historical-turn"
  const read = client.rpc.readOnlyCall.bind(client.rpc)
  const rpc = spyOn(client.rpc, "readOnlyCall").mockImplementation(
    async (method, params, resume) => {
      const value = await read(method, params, resume)
      if (method !== "thread/turns/list") return value
      const reply = (itemId: string, text: string, turn = turnId) =>
        remote.injectNative(id, "item/completed", {
          turnId: turn,
          item: { type: "agentMessage", id: itemId, text },
        })
      reply("historical-assistant", "Updated reply")
      reply("foreign", "Wrong turn", "unrelated")
      reply("final", "Final answer")
      reply("final", "Final answer")
      remote.injectNative(id, "turn/completed", {
        turn: { id: turnId, status: "completed" },
      })
      // A follow-up turn can also start and finish before resume is published.
      remote.injectNative(id, "turn/started", { turn: { id: "next" } })
      reply("next-answer", "Follow-up", "next")
      remote.injectNative(id, "turn/completed", {
        turn: { id: "next", status: "completed" },
      })
      return value
    },
  )
  try {
    await c.listHistory("p")
    await c.resumeHistory("p", id)
    expect(c.snapshot(id).busy).toBe(false)
    expect(remote.scopedTexts(id)).toEqual([
      "Prior user request",
      "Updated reply",
      "Final answer",
      "Follow-up",
    ])
  } finally {
    rpc.mockRestore()
  }
})

test("resuming an external compact blocks takeover until completion", async () => {
  const client = sharedClient()
  const c = remote.controller
  const id = "history-turn-active"
  const turnId = "historical-turn"
  const item = { type: "contextCompaction", id: "compact" }
  const read = client.rpc.readOnlyCall.bind(client.rpc)
  const rpc = spyOn(client.rpc, "readOnlyCall").mockImplementation(
    async (method, params, resume) => {
      const value = await read(method, params, resume)
      if (method !== "thread/turns/list") return value
      const items = [{ ...item, id: "previous" }, item]
      return { data: [{ id: turnId, status: "inProgress", items }] }
    },
  )
  try {
    await c.listHistory("p")
    await c.resumeHistory("p", id)
    expect(c.snapshot(id).compacting).toBe(true)
    expect(c.snapshot(id).takeoverTurnId).toBeNull()
    expect(remote.scopedTexts(id)).toContain("Compacting context…")
    await expect(c.takeControl(id, turnId)).rejects.toMatchObject({
      code: "stale_turn",
    })
    await expect(c.interrupt(id, turnId)).rejects.toMatchObject({
      code: "stale_turn",
    })
    remote.injectNative(id, "item/completed", { turnId, item })
    expect(c.snapshot(id).compacting).toBe(false)
    expect(c.snapshot(id).takeoverTurnId).toBe(turnId)
  } finally {
    rpc.mockRestore()
  }
})

for (const method of ["item/started", "item/completed"]) {
  test(`shared resume replays compact ${method} only for the active turn`, async () => {
    const client = sharedClient()
    const c = remote.controller
    const id = "history-turn-active"
    const turnId = "historical-turn"
    const item = { type: "contextCompaction", id: "compact" }
    const started = method === "item/started"
    const read = client.rpc.readOnlyCall.bind(client.rpc)
    const rpc = spyOn(client.rpc, "readOnlyCall").mockImplementation(
      async (name, params, resume) => {
        const value = await read(name, params, resume)
        if (name !== "thread/turns/list") return value
        const items = started ? [] : [item]
        remote.injectNative(id, method, { turnId, item })
        remote.injectNative(id, "item/started", {
          turnId: "other",
          item: { ...item, id: "foreign" },
        })
        return { data: [{ id: turnId, status: "inProgress", items }] }
      },
    )
    try {
      await c.listHistory("p")
      await c.resumeHistory("p", id)
      const snapshot = c.snapshot(id)
      expect(snapshot.compacting).toBe(started)
      expect(snapshot.takeoverTurnId).toBe(started ? null : turnId)
      expect(snapshot.messages.some((m) => m.id === "foreign")).toBe(false)
      expect(snapshot.messages.filter((m) => m.id === item.id)).toHaveLength(1)
      if (started) {
        await expect(c.takeControl(id, turnId)).rejects.toMatchObject({
          code: "stale_turn",
        })
        remote.injectNative(id, "item/completed", { turnId, item })
      }
      expect(c.snapshot(id).takeoverTurnId).toBe(turnId)
      expect(remote.scopedTexts(id)).toContain("Context compaction completed")
    } finally {
      rpc.mockRestore()
    }
  })
}

test("shared compact only shows progress and never grants control", async () => {
  sharedClient()
  const c = remote.controller
  const draft = await c.createThread("p")
  await c.send(draft, "hello", undefined, undefined, "start")
  const id = c.promotedThreadId(draft)!
  await until(() => !c.snapshot(id).busy)
  await c.compact(id)
  expect(c.snapshot(id).compacting).toBe(true)
  await writeFile(join(remote.project, id + "-compact-start"), "")
  const item = () =>
    c.snapshot(id).messages.find((m) => m.text === "Compacting context…")
  await until(() => !!item())
  const turn = item()!.id.slice(0, -"-item".length)
  expect(c.snapshot(id).takeoverTurnId).toBeNull()
  expect(c.snapshot(id).activeTurnId).toBeNull()
  await expect(c.takeControl(id, turn)).rejects.toMatchObject({
    code: "stale_turn",
  })
  await expect(c.interrupt(id, turn)).rejects.toMatchObject({
    code: "stale_turn",
  })
  await writeFile(join(remote.project, id + "-compact-finish"), "")
  await until(() => !c.snapshot(id).busy)
  expect(c.snapshot(id).compacting).toBe(false)
  expect(remote.scopedTexts(id)).toContain("Context compaction completed")
})

test("shared Remote approval timeout declines its own request", async () => {
  sharedClient()
  const c = remote.controller
  const draft = await c.createThread("p")
  const timers = spyOn(globalThis, "setTimeout")
  try {
    await c.send(draft, "approval", undefined, undefined, "send")
    await until(() => c.snapshot(draft).approvals.length === 1)
    const index = timers.mock.calls.findIndex((args) => args[1] === 300_000)
    expect(index).toBeGreaterThanOrEqual(0)
    const timer = timers.mock.results[index]
    const expire = timers.mock.calls[index][0]
    if (timer.type !== "return" || typeof expire !== "function")
      throw new Error("Missing approval timeout")
    clearTimeout(timer.value)
    Reflect.apply(expire, globalThis, [])
    await until(() => !c.snapshot(draft).busy)
    expect(c.snapshot(draft).approvals).toEqual([])
    expect(remote.scopedTexts(draft)).toContain("decline")
  } finally {
    timers.mockRestore()
  }
})

for (const prompt of ["unsupported", "extra-permissions"]) {
  test(`shared Remote resolves its own ${prompt} request`, async () => {
    sharedClient()
    const c = remote.controller
    const draft = await c.createThread("p")
    await c.send(draft, prompt, undefined, undefined, "send")
    await until(() => !c.snapshot(draft).busy)
    expect(remote.scopedTexts(draft)).toContain(
      prompt === "unsupported" ? "unsupported" : "decline",
    )
  })
}

// Delay only the native turn/start response. The controller still loads,
// authenticates and dispatches through its real RPC and timeout code.
async function timedOutTurnStart(
  client: ReturnType<typeof sharedClient>,
  beforeTimeout?: (id: string) => void,
  threadId?: string,
) {
  const controller = remote.controller
  const draft = threadId ?? (await controller.createThread("p"))
  let request: RecordValue | undefined
  const originalWrite = client.rpc.write.bind(client.rpc)
  const write = spyOn(client.rpc, "write").mockImplementation((message) => {
    if (message.method === "turn/start") {
      request = message
      beforeTimeout?.(String((message.params as RecordValue).threadId))
    } else originalWrite(message)
  })
  const originalTimeout = globalThis.setTimeout
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((
    ...args: Parameters<typeof setTimeout>
  ) => {
    if (args[1] === 60_000) args[1] = 100
    return originalTimeout(...args)
  }) as typeof setTimeout)
  try {
    const expected = expect(
      controller.send(draft, "continue", undefined, undefined, "delayed"),
    ).rejects.toMatchObject({ code: "dispatch_unknown" })
    await until(() => !!request)
    const id = controller.snapshot(draft).activeThreadId!
    await expected
    expect(request?.id).toBeNumber()
    expect(controller.snapshot(id).activeTurnId).toBeNull()
    expect(controller.snapshot(id).busy).toBe(true)
    const callback = clock.mock.calls.find((args) => args[1] === 300_000)?.[0]
    const expire = () => {
      if (typeof callback !== "function") throw new Error("Missing expiry")
      Reflect.apply(callback, globalThis, [])
    }
    return { id, requestId: request!.id, write, expire }
  } catch (error) {
    write.mockRestore()
    throw error
  } finally {
    clock.mockRestore()
  }
}

function requestApproval(
  client: ReturnType<typeof sharedClient>,
  threadId: string,
  turnId: string,
  id: string,
) {
  client.receive({
    id,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId,
      turnId,
      itemId: id,
      command: "echo fixture",
      cwd: remote.project,
    },
  })
}

for (const before of [true, false]) {
  test(`shared late start ACK recovers only its own current turn and unresolved approvals (${before ? "start before timeout" : "start after timeout"})`, async () => {
    const client = sharedClient()
    const controller = remote.controller
    const started = (id: string) => {
      remote.injectNative(id, "turn/started", { turn: { id: "owned" } })
      requestApproval(client, id, "owned", "already-resolved")
    }
    const { id, requestId, write } = await timedOutTurnStart(
      client,
      before ? started : undefined,
    )
    try {
      if (!before) started(id)
      remote.injectNative(id, "serverRequest/resolved", {
        requestId: "already-resolved",
      })
      requestApproval(client, id, "owned", "current-approval")
      requestApproval(client, id, "other-turn", "foreign-approval")
      expect(controller.snapshot(id).approvals).toEqual([])
      expect(controller.snapshot(id).activeTurnId).toBeNull()
      // A different RPC reply never establishes ownership.
      client.receive({ id: 99999, result: { turn: { id: "owned" } } })
      expect(controller.snapshot(id).activeTurnId).toBeNull()
      client.receive({ id: requestId, result: { turn: { id: "owned" } } })
      const snapshot = controller.snapshot(id)
      expect(snapshot.activeTurnId).toBe("owned")
      expect(snapshot.approvals).toHaveLength(1)
      await controller.approve(id, snapshot.approvals[0].id, "accept")
      expect(write).toHaveBeenCalledWith({
        id: "current-approval",
        result: { decision: "accept" },
      })
      expect(
        write.mock.calls.some(([message]) =>
          ["already-resolved", "foreign-approval"].includes(String(message.id)),
        ),
      ).toBe(false)
      remote.injectNative(id, "turn/completed", {
        turn: { id: "owned", status: "completed" },
      })
      expect(controller.snapshot(id).busy).toBe(false)
    } finally {
      write.mockRestore()
    }
  })
}

test("a late ACK keeps approvals manual after takeover", async () => {
  const client = sharedClient()
  const c = remote.controller
  const id = "history-cli"
  const turn = { id: "owned" }
  await c.listHistory("p")
  await c.resumeHistory("p", id)
  const { requestId, write } = await timedOutTurnStart(client, undefined, id)
  const timers = spyOn(globalThis, "setTimeout")
  try {
    remote.injectNative(id, "turn/started", { turn })
    await c.takeControl(id, turn.id)
    client.receive({ id: requestId, result: { turn } })
    requestApproval(client, id, turn.id, "pending")
    expect(c.snapshot(id).approvals).toHaveLength(1)
    expect(timers.mock.calls.some((args) => args[1] === 300_000)).toBe(false)
    await c.approve(id, c.snapshot(id).approvals[0].id, "accept")
    expect(write).toHaveBeenCalledWith({
      id: "pending",
      result: { decision: "accept" },
    })
  } finally {
    timers.mockRestore()
    write.mockRestore()
  }
})

test("shared late ACK can establish ownership before the corresponding start notification", async () => {
  const client = sharedClient()
  const { id, requestId, write } = await timedOutTurnStart(client)
  try {
    client.receive({ id: requestId, result: { turn: { id: "owned" } } })
    expect(remote.controller.snapshot(id).activeTurnId).toBe("owned")
    remote.injectNative(id, "turn/started", { turn: { id: "owned" } })
    expect(remote.controller.snapshot(id).activeTurnId).toBe("owned")
  } finally {
    write.mockRestore()
  }
})

for (const failure of [
  "different-turn",
  "rejected",
  "completed",
  "expired",
  "revoked",
  "disconnected",
]) {
  test(`shared late ACK cannot take control after ${failure}`, async () => {
    const client = sharedClient()
    const controller = remote.controller
    const { id, requestId, write, expire } = await timedOutTurnStart(client)
    try {
      if (failure === "completed") {
        remote.injectNative(id, "turn/started", { turn: { id: "owned" } })
        remote.injectNative(id, "turn/completed", {
          turn: { id: "owned", status: "completed" },
        })
      }
      const active =
        ["different-turn", "rejected", "completed"].includes(failure) ?
          "external"
        : "owned"
      remote.injectNative(id, "turn/started", { turn: { id: active } })
      requestApproval(client, id, active, "pending")
      if (failure === "expired") expire()
      if (failure === "revoked")
        remote.injectNative(id, "thread/settings/updated", {
          threadSettings: { cwd: remote.root },
        })
      if (failure === "disconnected") await controller.close()
      client.receive(
        failure === "rejected" ?
          { id: requestId, error: { code: -32600 } }
        : { id: requestId, result: { turn: { id: "owned" } } },
      )
      const snapshot = controller.snapshot(id)
      expect(snapshot.activeTurnId).toBeNull()
      expect(snapshot.approvals).toEqual([])
      if (failure !== "disconnected") expect(snapshot.busy).toBe(true)
      expect(
        write.mock.calls.some(([message]) => message.id === "pending"),
      ).toBe(false)
      await expect(controller.interrupt(id, active)).rejects.toMatchObject({
        code: "stale_turn",
      })
    } finally {
      write.mockRestore()
    }
  })
}

test("shared late definite rejection without an observed turn releases its slot", async () => {
  const client = sharedClient()
  const { id, requestId, write } = await timedOutTurnStart(client)
  try {
    client.receive({ id: requestId, error: { code: -32600 } })
    expect(remote.controller.snapshot(id).busy).toBe(false)
    expect(remote.controller.snapshot(id).activeTurnId).toBeNull()
  } finally {
    write.mockRestore()
  }
})
