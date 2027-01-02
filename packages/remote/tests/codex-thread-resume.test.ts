import { expect, spyOn, test } from "bun:test"
import type { CodexRpc } from "../src/server/codex/rpc"
import type { CodexTaskToolBridge } from "../src/server/codex/task-tool-bridge"
import type { CodexThreadResume } from "../src/server/codex/thread-resume"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

function trackRegistration() {
  const client = remote.controller as unknown as {
    rpc: CodexRpc
    resume: CodexThreadResume
    taskTools: CodexTaskToolBridge
  }
  const released: string[] = []
  const registration = spyOn(
    client.taskTools,
    "resumeRegistration",
  ).mockImplementation(async (threadId, _path, check) => {
    await check()
    expect(client.resume.pending(threadId)).toBeDefined()
    return {
      hash: "a".repeat(64),
      config: {},
      release: () => {
        expect(client.resume.pending(threadId)).toBeDefined()
        released.push(threadId)
      },
    }
  })
  const call = client.rpc.call.bind(client.rpc)
  const rpc = spyOn(client.rpc, "call").mockImplementation((method, params) => {
    if (method !== "thread/resume") return call(method, params)
    const { config: _config, ...nativeParams } = params
    return call(method, nativeParams)
  })
  return {
    released,
    pending: (id: string) => client.resume.pending(id),
    restore: () => {
      registration.mockRestore()
      rpc.mockRestore()
    },
  }
}

test("history import releases each registration and pending context exactly once on success and native rejection", async () => {
  const tracker = trackRegistration()
  try {
    await remote.controller.listHistory("p")
    await expect(
      remote.controller.resumeHistory("p", "history-resume-fail"),
    ).rejects.toThrow()
    expect(tracker.released).toEqual(["history-resume-fail"])
    expect(tracker.pending("history-resume-fail")).toBeUndefined()
    await remote.controller.resumeHistory("p", "history-cli")
    expect(tracker.released).toEqual(["history-resume-fail", "history-cli"])
    expect(tracker.pending("history-cli")).toBeUndefined()
    expect(remote.controller.snapshot("history-cli").activeThreadId).toBe(
      "history-cli",
    )
  } finally {
    tracker.restore()
  }
})

test("owned cold selection releases its registration after restoring native context, but warm selection does not register again", async () => {
  const c = remote.controller
  await c.createThread("p")
  await c.send(remote.draftId(), "context", undefined, undefined, "ctx")
  await until(() => !c.snapshot().busy)
  await c.close()
  await remote.startController()
  const tracker = trackRegistration()
  const id = "remote-thread"
  try {
    await remote.controller.selectThread(id)
    expect(tracker.released).toEqual([id])
    expect(tracker.pending(id)).toBeUndefined()
    expect(remote.controller.snapshot(id).contextUsage).toEqual({
      usedTokens: 35000,
      windowTokens: 400000,
    })
    await remote.controller.selectThread(id)
    expect(tracker.released).toEqual([id])
  } finally {
    tracker.restore()
  }
})
