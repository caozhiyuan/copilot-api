import { expect, test } from "bun:test"
import { agentActivityMessage } from "../src/server/codex/agent-activity-message"
import { historyMessages } from "../src/server/codex/messages"
import { setupCodex, until } from "./fixtures/codex"

const parent = "parent"
const item = {
  type: "collabAgentToolCall",
  tool: "spawnAgent",
  status: "completed",
  id: "native-id",
  senderThreadId: parent,
  receiverThreadIds: ["worker-id"],
  prompt: "PRIVATE_PROMPT",
  agentsStates: {
    "worker-id": { status: "running", message: "PRIVATE_RESULT" },
  },
}

test("projects only explicitly visible native agent activity, bounded by ID and verified parent", () => {
  for (const tool of [
    "spawnAgent",
    "sendInput",
    "resumeAgent",
    "wait",
    "closeAgent",
  ])
    for (const status of ["inProgress", "completed", "failed", "interrupted"]) {
      const message = agentActivityMessage({ ...item, tool, status }, parent)
      expect(message?.agentActivity).toBe(
        status === "inProgress" ? "pending" : "terminal",
      )
      expect(message?.agentId).toBe("worker-id")
      expect(JSON.stringify(message)).not.toContain("PRIVATE")
    }
  for (const tool of [
    "sendMessage",
    "followupTask",
    "interruptAgent",
    "listAgents",
    "unknown",
  ])
    expect(agentActivityMessage({ ...item, tool }, parent)).toBeUndefined()
  expect(agentActivityMessage(item, "foreign")).toBeUndefined()
  expect(
    agentActivityMessage({ ...item, status: "unknown" }, parent),
  ).toBeUndefined()
  expect(
    agentActivityMessage({ ...item, id: "x".repeat(129) }, parent),
  ).toBeUndefined()
  expect(
    agentActivityMessage({ ...item, receiverThreadIds: [] }, parent)?.agentId,
  ).toBeUndefined()
  expect(
    agentActivityMessage({ ...item, receiverThreadIds: [parent] }, parent)
      ?.agentId,
  ).toBeUndefined()
  expect(
    agentActivityMessage(
      { ...item, receiverThreadIds: Array(60).fill("x") },
      parent,
    )?.text,
  ).toContain("(50+ agents)")
})

test("V1 task previews are bounded and private inputs are omitted; wait identifies multiple targets", () => {
  const summary = (prompt: string) =>
    agentActivityMessage({ ...item, tool: "sendInput", prompt }, parent)?.text
  expect(summary("Review the cache\n and report status")).toBe(
    "Sent input\nReview the cache and report status",
  )
  expect(summary("好".repeat(200))).toBe(
    "Sent input\n" + "好".repeat(159) + "…",
  )
  for (const prompt of [
    "Token secret=example",
    "Please use sk-private-value",
    "Connect to https://example.test/api?token=secret",
    "Open https://example.test/docs",
    "<codex_delegation><input>hidden</input></codex_delegation>",
    "Read /home/account/private",
    "Review \u0000 control",
    "Review " + "a".repeat(17_000),
    "Use abc123456789012345678901234567",
  ])
    expect(summary(prompt)).toBe("Sent input")
  const wait = agentActivityMessage(
    {
      ...item,
      tool: "wait",
      receiverThreadIds: [
        "abcdefgh-1",
        "ijklmnop-2",
        ...Array.from({ length: 10 }, (_, i) => "agent" + i),
      ],
    },
    parent,
  )
  expect(wait?.text).toBe("Waited (12 agents)")
  expect(wait?.agentLabel).toContain("abcdefgh, ijklmnop")
  expect(wait?.agentIds).toHaveLength(8)
  expect(wait?.agentLabel).not.toContain("abcdefgh-1")
  expect(wait?.agentLabel).not.toContain("agent9")
  expect(wait?.text).not.toContain("PRIVATE")
})

test("V2 only shows authoritative lifecycle kinds and never reveals the native path or raw payload", () => {
  const native = {
    type: "subAgentActivity",
    id: "v2",
    agentThreadId: "worker-id",
    agentPath: "/root/PRIVATE/worker",
    model: "model",
    prompt: "PRIVATE",
  }
  for (const kind of ["started", "interacted", "completed", "interrupted"]) {
    const row = agentActivityMessage({ ...native, kind }, parent)
    expect(row?.agentLabel).toBe("worker")
    expect(row?.agentActivity).toBe("terminal")
    expect(JSON.stringify(row)).not.toContain("PRIVATE")
  }
  expect(
    agentActivityMessage(
      { ...native, kind: "started", agentPath: "/root/unsafe label" },
      parent,
    )?.agentLabel,
  ).toBe("worker-i")
  expect(
    agentActivityMessage(
      { ...native, kind: "started", agentThreadId: parent },
      parent,
    ),
  ).toBeUndefined()
  expect(
    agentActivityMessage({ ...native, kind: "unknown" }, parent),
  ).toBeUndefined()
  expect(
    agentActivityMessage({ ...native, kind: "started" }, parent, true),
  ).toBeUndefined()
})

test("history projection keeps stable row order and rejects late start and foreign parent", () => {
  expect(historyMessages([item])).toEqual([])
  const rows = historyMessages(
    [
      { ...item, status: "inProgress" },
      { type: "agentMessage", id: "answer", text: "Finished" },
      item,
      { ...item, status: "inProgress" },
      { ...item, id: "foreign", senderThreadId: "other" },
    ],
    { ownerThreadId: parent },
  )
  expect(rows.map((row) => row.id)).toEqual(["native-id", "answer"])
  expect(rows[0].agentActivity).toBe("terminal")
})

const remote = setupCodex()
test("live parent timeline and resumed history use the same safe projection without duplicate child metadata", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "subagents",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !remote.controller.snapshot().busy)
  const live = remote.controller.snapshot()
  const activities = live.messages.filter((m) => m.agentActivity)
  expect(activities.some((m) => m.id === "spawn-v1")).toBe(true)
  expect(activities.some((m) => m.id === "v2-mailbox")).toBe(true)
  expect(
    activities.some(
      (m) => m.id === "nested" || m.id === "self" || m.id === "foreign",
    ),
  ).toBe(false)
  expect(JSON.stringify(activities)).not.toContain("PRIVATE_CHILD_RESULT")
  remote.injectNative("remote-thread", "item/started", {
    item: {
      ...item,
      id: "spawn-v1",
      senderThreadId: "remote-thread",
      status: "inProgress",
    },
  })
  expect(
    remote.controller
      .snapshot("remote-thread")
      .messages.filter((m) => m.id === "spawn-v1"),
  ).toHaveLength(1)
  expect(
    remote.controller
      .snapshot("remote-thread")
      .messages.find((m) => m.id === "spawn-v1")?.agentActivity,
  ).toBe("terminal")
  await remote.controller.close()
  await remote.startController()
  await remote.controller.selectThread("remote-thread")
  expect(
    remote.controller.snapshot().messages.find((m) => m.id === "spawn-v1")
      ?.agentActivity,
  ).toBe("terminal")
})
