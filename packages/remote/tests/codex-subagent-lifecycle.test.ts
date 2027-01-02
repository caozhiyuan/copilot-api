import { expect, spyOn, test } from "bun:test"
import { setupCodex, until } from "./fixtures/codex"
import type { CodexRpc } from "../src/server/codex/rpc"
import type { Options } from "../src/server/codex/types"
import type { CodexEvents } from "../src/server/codex/events"
import type { ConversationState } from "../src/server/codex/state"

const remote = setupCodex()

async function setup() {
  const draft = await remote.controller.createThread("p")
  await remote.controller.send(
    draft,
    "child-details-hold",
    undefined,
    undefined,
    "start",
  )
  const parent = remote.controller.promotedThreadId(draft)!
  await until(() =>
    remote.controller
      .snapshot(parent)
      .subagents.some((agent) => agent.id === "detail-v2"),
  )
  const turn = remote.controller.snapshot(parent).activeTurnId!
  const child = "child-running"
  const agent = (id = child) =>
    remote.controller.snapshot(parent).subagents.find((a) => a.id === id)
  const item = (
    method: string,
    id: string,
    tool: string,
    status: string,
    reported = "running",
    childId = child,
  ) =>
    remote.injectNative(parent, method, {
      turnId: turn,
      item: {
        type: "collabAgentToolCall",
        id,
        tool,
        status,
        senderThreadId: parent,
        receiverThreadIds: [childId],
        agentsStates: { [childId]: { status: reported } },
      },
    })
  return { parent, turn, child, agent, item }
}

test("native reported close is distinct from pre-close status; duplicate and old events cannot reopen it", async () => {
  const { parent, child, agent, item } = await setup()
  item("item/started", "close-1", "closeAgent", "inProgress")
  expect(agent()?.status).toBe("running")
  item("item/completed", "close-1", "closeAgent", "failed")
  expect(agent()?.status).toBe("running")
  item("item/completed", "close-2", "closeAgent", "completed")
  expect(agent()?.status).toBe("closed")
  item("item/completed", "late-wait", "wait", "completed")
  item("item/started", "close-2", "closeAgent", "inProgress")
  expect(agent()?.status).toBe("closed")
  item("item/completed", "resume", "resumeAgent", "failed")
  expect(agent()?.status).toBe("closed")
  item("item/completed", "resume-2", "resumeAgent", "completed")
  expect(agent()?.status).toBe("running")
  item("item/completed", "close-2", "closeAgent", "completed")
  expect(agent()?.status).toBe("running")
  item("item/completed", "close-3", "closeAgent", "completed", "shutdown")
  expect(agent()?.status).toBe("shutdown")

  remote.injectNative(child, "thread/started", {
    thread: {
      id: child,
      parentThreadId: parent,
      cwd: remote.project,
      ephemeral: false,
      agentNickname: "Verified worker",
    },
  })
  expect(agent()?.name).toBe("Verified worker")
  remote.injectNative(child, "turn/started", { turn: { id: "child-turn" } })
  expect(agent()?.status).toBe("running")
  item(
    "item/completed",
    "stale-wait-while-child-active",
    "wait",
    "completed",
    "completed",
  )
  expect(agent()?.status).toBe("running")
  remote.injectNative(child, "turn/completed", {
    turn: { id: "late-unobserved", status: "completed" },
  })
  remote.injectNative(child, "turn/started", {
    turn: { id: "late-unobserved" },
  })
  expect(agent()?.status).toBe("running")
  item("item/completed", "close-4", "closeAgent", "completed")
  remote.injectNative(child, "turn/started", { turn: { id: "child-turn" } })
  remote.injectNative(child, "turn/completed", {
    turn: { id: "child-turn", status: "completed" },
  })
  expect(agent()?.status).toBe("closed")
  remote.injectNative(child, "turn/started", { turn: { id: "fresh-turn" } })
  expect(agent()?.status).toBe("running")
  remote.injectNative(child, "turn/completed", {
    turn: { id: "child-turn", status: "failed" },
  })
  expect(agent()?.status).toBe("running")
  remote.injectNative(child, "turn/completed", {
    turn: { id: "fresh-turn", status: "completed" },
  })
  expect(agent()?.status).toBe("completed")
  remote.injectNative(parent, "item/completed", {
    turnId: remote.controller.snapshot(parent).activeTurnId!,
    item: {
      type: "subAgentActivity",
      id: "path-metadata",
      agentThreadId: child,
      kind: "interacted",
      agentPath: "/root/path-name",
    },
  })
  expect(agent()?.name).toBe("Verified worker")
  remote.injectNative(child, "thread/settings/updated", {
    threadSettings: { cwd: remote.root },
  })
  remote.injectNative(child, "turn/started", { turn: { id: "foreign-turn" } })
  expect(agent()?.status).toBe("completed")
})

test("settled parent accepts only a known child's matching terminal lifecycle", async () => {
  const { parent, turn, agent } = await setup()
  const child = "detail-v2"
  remote.injectNative(parent, "item/completed", {
    turnId: turn,
    item: {
      type: "subAgentActivity",
      id: "scoped-start",
      agentThreadId: child,
      kind: "started",
      agentPath: "/root/detail-v2",
    },
  })
  remote.injectNative(parent, "turn/completed", {
    turn: { id: turn, status: "completed" },
  })
  const lifecycle = (id: string, agentThreadId: string, eventTurnId: string) =>
    remote.injectNative(parent, "item/completed", {
      turnId: eventTurnId,
      item: {
        type: "subAgentActivity",
        id,
        agentThreadId,
        kind: "completed",
        agentPath: "/root/detail-v2",
      },
    })
  lifecycle("unknown", "unknown-child", turn)
  expect(agent("unknown-child")).toBeUndefined()
  // A wait in a newer parent turn does not change the original child lifecycle.
  remote.injectNative(parent, "turn/started", {
    turn: { id: "next-parent-turn" },
  })
  remote.injectNative(parent, "item/completed", {
    turnId: "next-parent-turn",
    item: {
      type: "collabAgentToolCall",
      id: "wait-new-parent",
      tool: "wait",
      status: "completed",
      senderThreadId: parent,
      receiverThreadIds: [child],
      agentsStates: { [child]: { status: "running" } },
    },
  })
  lifecycle("late", child, turn)
  expect(agent(child)?.status).toBe("completed")
  lifecycle("late", child, turn)
  const rows = remote.controller.snapshot(parent).messages
  expect(rows.filter((message) => message.id === "late")).toHaveLength(1)
  expect(rows.find((message) => message.id === "late")?.agentId).toBe(child)
  expect(rows.some((message) => message.id === "unknown")).toBe(false)
  // The late lifecycle path must not reduce arbitrary parent transcript items.
  remote.injectNative(parent, "item/completed", {
    turnId: turn,
    item: {
      type: "agentMessage",
      id: "late-private",
      text: "ignored late item",
    },
  })
  expect(remote.scopedTexts(parent)).not.toContain("ignored late item")
})

test("replaying persisted close and resume items reduces the same lifecycle in chronological order", async () => {
  const { parent, child } = await setup()
  const client = remote.controller as unknown as {
    events: CodexEvents
    states: Map<string, ConversationState>
  }
  const state = client.states.get(parent)!
  state.subagents.clear()
  const replay = (id: string, tool: string, status: string) =>
    client.events.item(
      state,
      {
        type: "collabAgentToolCall",
        id,
        tool,
        status: "completed",
        senderThreadId: parent,
        receiverThreadIds: [child],
        agentsStates: { [child]: { status } },
      },
      undefined,
      "history-turn",
    )
  replay("spawn-history", "spawnAgent", "running")
  replay("close-history", "closeAgent", "running")
  replay("stale-history", "wait", "running")
  expect(state.subagents.get(child)?.agent.status).toBe("closed")
  replay("resume-history", "resumeAgent", "running")
  expect(state.subagents.get(child)?.agent.status).toBe("running")
  replay("close-history", "closeAgent", "running")
  expect(state.subagents.get(child)?.agent.status).toBe("running")
})

test("shared history restore replays a scoped close that arrived after the native history snapshot", async () => {
  const client = remote.controller as unknown as {
    rpc: CodexRpc
    options: Options
  }
  client.options.sharedDaemon = true
  const parent = "history-turn-active"
  const turnId = "historical-turn"
  const child = "history-child"
  const v2 = "history-v2-child"
  const oldTurn = "historical-older-turn"
  const activity = (id: string, kind: string) => ({
    type: "subAgentActivity",
    id,
    kind,
    agentThreadId: v2,
    agentPath: "/root/reviewer",
  })
  const item = (tool: string, id: string, senderThreadId = parent) => ({
    type: "collabAgentToolCall",
    tool,
    id,
    senderThreadId,
    status: "completed",
    receiverThreadIds: [child],
    agentsStates: {
      [child]: { status: "running", message: "PRIVATE_CHILD_RESULT" },
    },
  })
  const read = client.rpc.readOnlyCall.bind(client.rpc)
  const rpc = spyOn(client.rpc, "readOnlyCall").mockImplementation(
    async (method, params, resume) => {
      const response = await read(method, params, resume)
      if (method !== "thread/turns/list") return response
      remote.injectNative(parent, "item/completed", {
        turnId,
        item: {
          ...item("sendInput", "unsafe-prompt"),
          prompt: "Check the code " + "z".repeat(280) + " secret=fixture",
        },
      })
      remote.injectNative(parent, "item/completed", {
        turnId: oldTurn,
        item: activity("completed-v2", "completed"),
      })
      remote.injectNative(parent, "item/completed", {
        turnId,
        item: item("closeAgent", "close"),
      })
      remote.injectNative(parent, "item/completed", {
        turnId,
        item: item("resumeAgent", "foreign", "foreign-parent"),
      })
      return {
        data: [
          {
            id: turnId,
            status: "inProgress",
            items: [item("spawnAgent", "spawn")],
          },
          {
            id: oldTurn,
            status: "completed",
            items: [activity("started-v2", "started")],
          },
        ],
      }
    },
  )
  try {
    await remote.controller.listHistory("p")
    await remote.controller.resumeHistory("p", parent)
    const snapshot = remote.controller.snapshot(parent)
    expect(snapshot.subagents.find((agent) => agent.id === child)?.status).toBe(
      "closed",
    )
    expect(snapshot.subagents.find((agent) => agent.id === v2)?.status).toBe(
      "completed",
    )
    expect(
      snapshot.messages.find((entry) => entry.id === "completed-v2")?.agentId,
    ).toBe(v2)
    expect(
      snapshot.messages.find((entry) => entry.id === "unsafe-prompt")?.text,
    ).toBe("Sent input")
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_CHILD_RESULT")
  } finally {
    rpc.mockRestore()
  }
})

test("contradictory child metadata invalidates an already returned final read before publication", async () => {
  const { parent } = await setup()
  const child = "detail-v2"
  const client = remote.controller as unknown as {
    rpc: CodexRpc
    states: Map<string, ConversationState>
  }
  const nativeRead = client.rpc.readOnlyCall.bind(client.rpc)
  let metadataReads = 0
  let receivedFinal = false
  let release!: () => void
  const barrier = new Promise<void>((resolve) => {
    release = resolve
  })
  const rpc = spyOn(client.rpc, "readOnlyCall").mockImplementation(
    async (method, params, resume) => {
      const response = await nativeRead(method, params, resume)
      if (
        method === "thread/read"
        && params.threadId === child
        && ++metadataReads === 2
      ) {
        receivedFinal = true
        await barrier
      }
      return response
    },
  )
  const reading = remote.controller.readSubagent(parent, child)
  try {
    await until(() => receivedFinal)
    remote.injectNative(child, "thread/settings/updated", {
      threadSettings: { cwd: remote.root },
    })
    release()
    await expect(reading).rejects.toMatchObject({ code: "thread_mismatch" })
    const entry = client.states.get(parent)?.subagents.get(child)
    expect(entry?.verified).toBe(false)
    remote.injectNative(child, "turn/started", {
      turn: { id: "foreign-after-read" },
    })
    expect(
      client.states.get(parent)?.subagents.get(child)?.childTurnId,
    ).toBeUndefined()
  } finally {
    release()
    await reading.catch(() => {})
    rpc.mockRestore()
  }
})
