import { expect, spyOn, test } from "bun:test"
import { mkdir, writeFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import { RemoteActionError } from "../src/server/codex"
import type { CodexThreadIndex } from "../src/server/codex/thread-index"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("lists models, whitelists projects, persists only the created thread, streams text", async () => {
  expect(
    await Bun.file(join(remote.project, "fixture-client-info.json")).json(),
  ).toEqual({
    name: "codex-tui",
    title: "Copilot Remote",
    version: "0.180.0",
  })
  expect(remote.controller.snapshot().models).toEqual([
    {
      id: "m",
      name: "Model",
      efforts: ["high", "xhigh", "max"],
      isDefault: true,
      fast: true,
      images: true,
    },
    {
      id: "basic",
      name: "basic",
      efforts: [],
      isDefault: false,
      fast: false,
      images: false,
    },
  ])
  await expect(remote.controller.createThread("not-allowed")).rejects.toThrow(
    "Unknown project",
  )
  await remote.controller.createThread("p")
  const originalDraft = remote.draftId()
  expect(remote.controller.snapshot().threads).toEqual([])
  expect(remote.controller.snapshot().activeThreadId).toBe(originalDraft)
  const before = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(before).not.toContain("thread/start")
  try {
    await remote.controller.selectThread("unknown")
    throw new Error("Expected rejection")
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteActionError)
    expect((error as RemoteActionError).code).toBe("unknown_thread")
  }
  await expect(
    remote.controller.send(remote.draftId(), "Hi", "other", undefined, "bad"),
  ).rejects.toThrow("Unsupported model")
  await remote.controller.send(remote.draftId(), "Hi", "m", "high", "first")
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "Hello world",
  )
  expect(remote.controller.snapshot().threads[0]?.title).toBe("Hi")
  expect(remote.controller.snapshot().activeThreadId).toBe("remote-thread")
  expect(remote.controller.snapshot().draft).toBeNull()
  expect(remote.controller.snapshot().materializedDraftId).toBe(originalDraft)
  expect(remote.controller.promotedThreadId(originalDraft)).toBe(
    "remote-thread",
  )
  expect(remote.controller.promotedThreadId("remote-thread")).toBeNull()
  await remote.controller.send(
    originalDraft,
    "Repeated draft",
    undefined,
    undefined,
    "first",
  )
  expect(
    remote.controller.snapshot().messages.map((m) => m.text),
  ).not.toContain("Repeated draft")
  expect(
    (
      JSON.parse(await readFile(join(remote.data, "threads.json"), "utf8")) as {
        id: string
      }[]
    )[0].id,
  ).toBe("remote-thread")
  await remote.controller.send(
    "remote-thread",
    "Repeated",
    undefined,
    undefined,
    "first",
  )
  expect(
    remote.controller.snapshot().messages.map((m) => m.text),
  ).not.toContain("Repeated")
})

test("restarts and restores only Remote-owned threads", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "persist",
    undefined,
    undefined,
    "1",
  )
  await until(() => !remote.controller.snapshot().busy)
  await remote.controller.close()
  await remote.startController()
  await remote.controller.selectThread("remote-thread")
  expect(remote.controller.snapshot().messages[0]?.text).toBe("Saved reply")
  await expect(remote.controller.selectThread("foreign-id")).rejects.toThrow()
})

test("new drafts never appear in Recent; switching views never materializes another draft", async () => {
  await remote.controller.createThread("p")
  const firstDraft = remote.draftId()
  expect(remote.controller.snapshot().threads).toEqual([])
  await remote.controller.send(firstDraft, "First A", undefined, undefined, "1")
  await until(() => !remote.controller.snapshot().busy)
  await remote.controller.createThread("p")
  const b = remote.draftId()
  expect(b).not.toBe(firstDraft)
  expect(remote.controller.snapshot().threads.map((t) => t.id)).toEqual([
    "remote-thread",
  ])
  await remote.controller.selectThread("remote-thread")
  expect(remote.controller.snapshot().draft).toBeNull()
  expect(remote.controller.snapshot().activeThreadId).toBe("remote-thread")
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "First A",
  )
  // Another browser still holding the draft ID can use it, but it remains
  // absent from Recent and from the native index until that browser sends.
  expect(remote.controller.snapshot(b).draft?.id).toBe(b)
  expect(remote.controller.snapshot(null).threads.some((t) => t.id === b)).toBe(
    false,
  )
  await remote.controller.createThread("p")
  expect(remote.draftId()).not.toBe(b)
  await remote.controller.send(
    remote.draftId(),
    "First B",
    undefined,
    undefined,
    "2",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "Hello world",
  )
  expect(remote.controller.snapshot().threads).toHaveLength(2)
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "thread/start")).toHaveLength(2)
  expect(trace).not.toContain("thread/read")
})

test("does not resurrect empty drafts after Remote's app-server restarts", async () => {
  await remote.controller.createThread("p")
  await remote.controller.close()
  await remote.startController()
  expect(remote.controller.snapshot().threads).toEqual([])
  expect(remote.controller.snapshot().draft).toBeNull()
})

test("archives completed threads using native archive, preserving Codex history", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "Persist A",
    undefined,
    undefined,
    "1",
  )
  await until(() => !remote.controller.snapshot().busy)
  await remote.controller.createThread("p")
  await expect(
    remote.controller.archiveThread(remote.draftId()),
  ).rejects.toThrow("Unknown thread")
  await remote.controller.send(
    remote.draftId(),
    "Persist B",
    undefined,
    undefined,
    "2",
  )
  await until(() => !remote.controller.snapshot().busy)
  const b = remote.controller.snapshot().activeThreadId!
  expect(await remote.controller.archiveThread(b)).toEqual({ archived: true })
  expect(remote.controller.snapshot().activeThreadId).toBeNull()
  expect(remote.controller.snapshot().threads.map((t) => t.id)).toEqual([
    "remote-thread",
  ])
  await remote.controller.selectThread("remote-thread")
  expect(await remote.controller.archiveThread("remote-thread")).toEqual({
    archived: true,
  })
  expect(remote.controller.snapshot().threads).toEqual([])
  expect(remote.controller.snapshot().messages).toEqual([])
  expect(remote.controller.snapshot().activeThreadId).toBeNull()
  const actualHistory = JSON.parse(
    await readFile(join(remote.project, "fixture-history.json"), "utf8"),
  ) as Record<string, { archived: boolean }>
  expect(actualHistory[b].archived).toBe(true)
  expect(actualHistory["remote-thread"].archived).toBe(true)
  await remote.controller.close()
  await remote.startController()
  expect(remote.controller.snapshot().threads).toEqual([])
  await expect(
    remote.controller.archiveThread("remote-thread"),
  ).rejects.toThrow("Unknown thread")
})

test("removes only an explicitly missing stale index entry and retains ambiguous failures", async () => {
  await remote.controller.close()
  await writeFile(
    join(remote.data, "threads.json"),
    JSON.stringify(
      ["stale", "broken-read"].map((id) => ({
        id,
        projectId: "p",
        path: remote.project,
        title: "New conversation",
      })),
    ),
  )
  await remote.startController()
  try {
    await remote.controller.archiveThread("broken-read")
    throw new Error("Expected rejection")
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteActionError)
    expect((error as RemoteActionError).code).toBe("read_rejected")
  }
  expect(remote.controller.snapshot().threads.map((t) => t.id)).toEqual([
    "stale",
    "broken-read",
  ])
  await remote.controller.createThread("p")
  const stillDraft = remote.draftId()
  await expect(remote.controller.selectThread("stale")).rejects.toThrow(
    "Codex conversation not found",
  )
  expect(remote.controller.snapshot().draft?.id).toBe(stillDraft)
  expect(await remote.controller.archiveThread("stale")).toEqual({
    archived: false,
  })
  expect(remote.controller.snapshot().draft?.id).toBe(stillDraft)
  expect(remote.controller.snapshot().threads.map((t) => t.id)).toEqual([
    "broken-read",
  ])
  const saved = JSON.parse(
    await readFile(join(remote.data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(saved.map((t) => t.id)).toEqual(["broken-read"])
})

test("does not remove local index when Codex archive itself rejects the request", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "archive-fail",
    undefined,
    undefined,
    "1",
  )
  await until(() => !remote.controller.snapshot().busy)
  await expect(
    remote.controller.archiveThread("remote-thread"),
  ).rejects.toThrow("Codex rejected")
  expect(remote.controller.snapshot().threads).toHaveLength(1)
  const saved = JSON.parse(
    await readFile(join(remote.data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(saved[0].id).toBe("remote-thread")
})

test("a revoked project after draft index write but before dispatch does not persist an unsent draft", async () => {
  await remote.controller.close()
  await remote.startController({
    projects: [],
    getProjects: async () => {
      const indexExists = await readFile(
        join(remote.data, "threads.json"),
        "utf8",
      ).then(
        () => true,
        () => false,
      )
      return indexExists ?
          []
        : [{ id: "p", name: "Project", path: remote.project }]
    },
  })
  await remote.controller.createThread("p")
  await expect(
    remote.controller.send(
      remote.draftId(),
      "Never sent",
      undefined,
      undefined,
      "1",
    ),
  ).rejects.toThrow("Unknown thread")
  expect(
    JSON.parse(await readFile(join(remote.data, "threads.json"), "utf8")),
  ).toEqual([])
  await expect(
    readFile(join(remote.project, "fixture-history.json"), "utf8"),
  ).rejects.toThrow()
})

test("native thread/start failure retains the same local draft and creates no recent history", async () => {
  await remote.controller.close()
  await remote.startController({
    env: {
      FIXTURE_FAIL_START: "1",
    },
  })
  await remote.controller.createThread("p")
  const id = remote.draftId()
  await expect(
    remote.controller.send(id, "Failed first send", undefined, undefined, "1"),
  ).rejects.toThrow("Codex rejected")
  expect(remote.controller.snapshot().draft?.id).toBe(id)
  expect(remote.controller.snapshot().activeThreadId).toBe(id)
  expect(remote.controller.snapshot().threads).toEqual([])
  await expect(
    readFile(join(remote.data, "threads.json"), "utf8"),
  ).rejects.toThrow()
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("turn/start")
})

test("uncertain dispatch retains materialized native index and deduplicates draft/native retries", async () => {
  await remote.controller.createThread("p")
  const id = remote.draftId()
  await expect(
    remote.controller.send(id, "turn-uncertain", undefined, undefined, "1"),
  ).rejects.toMatchObject({ code: "dispatch_unknown" })
  expect(remote.controller.snapshot().draft).toBeNull()
  expect(remote.controller.snapshot().materializedDraftId).toBe(id)
  expect(remote.controller.snapshot().activeThreadId).toBe("remote-thread")
  expect(remote.controller.snapshot().threads[0]?.id).toBe("remote-thread")
  for (const alias of [id, "remote-thread"]) {
    await expect(
      remote.controller.send(
        alias,
        "turn-uncertain",
        undefined,
        undefined,
        "1",
      ),
    ).rejects.toMatchObject({ code: "dispatch_unknown" })
  }
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "turn/start")).toHaveLength(1)
  const stored = JSON.parse(
    await readFile(join(remote.data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(stored[0].id).toBe("remote-thread")
  await remote.controller.send(
    "remote-thread",
    "confirmed resend",
    undefined,
    undefined,
    "2",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "confirmed resend",
  )
})

test("definite missing native handle rolls back pre-dispatch history and preserves the local draft for retry", async () => {
  await remote.controller.createThread("p")
  const id = remote.draftId()
  await expect(
    remote.controller.send(id, "missing-turn", undefined, undefined, "1"),
  ).rejects.toThrow("Codex dropped the new conversation")
  expect(remote.controller.snapshot().threads).toEqual([])
  expect(remote.controller.snapshot().draft?.id).toBe(id)
  expect(remote.controller.snapshot().activeThreadId).toBe(id)
  expect(
    JSON.parse(await readFile(join(remote.data, "threads.json"), "utf8")),
  ).toEqual([])
  await remote.controller.send(id, "actual send", undefined, undefined, "1")
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().draft).toBeNull()
  expect(remote.controller.snapshot().threads).toHaveLength(1)
  expect(remote.controller.snapshot().threads[0].title).toBe("actual send")
})

test("a missing handle on an existing thread keeps its history and permits an explicit retry", async () => {
  const draft = await remote.controller.createThread("p")
  await remote.controller.send(
    draft,
    "First message",
    undefined,
    undefined,
    "1",
  )
  await until(() => !remote.controller.snapshot().busy)
  const id = "remote-thread"
  await expect(
    remote.controller.send(id, "missing-turn", undefined, undefined, "2"),
  ).rejects.toMatchObject({ code: "thread_missing" })
  expect(remote.controller.snapshot()).toMatchObject({
    activeThreadId: id,
    busy: false,
    draft: null,
    threads: [{ id, title: "First message" }],
  })
  await remote.controller.send(id, "Retry", undefined, undefined, "2")
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.scopedTexts(id)).toContain("Retry")
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace.match(/thread\/start/g)).toHaveLength(1)
})

test("a saved placeholder title is normalized without altering the native text and image input", async () => {
  const draft = await remote.controller.createThread("p")
  await remote.controller.send(
    draft,
    "New conversation",
    undefined,
    undefined,
    "1",
  )
  await until(() => !remote.controller.snapshot().busy)
  const text = "  Review\n this image  "
  const url = "data:image/png;base64,iVBORw0KGgo="
  await remote.controller.send("remote-thread", text, "m", "max", "2", {
    images: [url],
  })
  await until(() => !remote.controller.snapshot().busy)
  const turn = JSON.parse(
    await readFile(join(remote.project, "last-turn.json"), "utf8"),
  ) as unknown
  expect(turn).toEqual({
    threadId: "remote-thread",
    model: "m",
    effort: "max",
    input: [
      { type: "text", text, text_elements: [] },
      { type: "image", url },
    ],
  })
  const stored = JSON.parse(
    await readFile(join(remote.data, "threads.json"), "utf8"),
  ) as unknown
  expect(stored).toMatchObject([
    { id: "remote-thread", title: "Review this image" },
  ])
})

test("invalid first input and index persistence failure keep only a local draft", async () => {
  await remote.controller.createThread("p")
  const id = remote.draftId()
  await expect(
    remote.controller.send(id, "   ", undefined, undefined, "1"),
  ).rejects.toThrow("Invalid message")
  const before = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(before).not.toContain("thread/start")
  // Force the atomic index rename to fail without touching any real files.
  await mkdir(join(remote.data, "threads.json"))
  await expect(
    remote.controller.send(id, "Hello", undefined, undefined, "2"),
  ).rejects.toThrow("Cannot save")
  expect(remote.controller.snapshot().draft?.id).toBe(id)
  expect(remote.controller.snapshot().threads).toEqual([])
  const after = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(after).not.toContain("turn/start")
  expect(after).toContain("thread/unsubscribe")
})

test("unsubscribes an unpublished native thread when thread/start returns a mismatched project", async () => {
  await remote.controller.close()
  await remote.startController({
    env: { FIXTURE_WRONG_START_CWD: "1" },
  })
  await remote.controller.createThread("p")
  const draft = remote.draftId()
  await expect(
    remote.controller.send(draft, "Hello", undefined, undefined, "mismatch"),
  ).rejects.toMatchObject({ code: "thread_mismatch" })
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).toContain("thread/unsubscribe")
  expect(trace).not.toContain("turn/start")
  expect(remote.controller.snapshot().draft?.id).toBe(draft)
  expect(remote.controller.snapshot().threads).toEqual([])
})

test("Plan and Fast use native thread settings, persist across resume and explicitly switch off", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "Plan work",
    undefined,
    undefined,
    "1",
    {
      plan: true,
      fast: true,
    },
  )
  await until(() => !remote.controller.snapshot().busy)
  const last = async () =>
    JSON.parse(
      await readFile(join(remote.project, "last-turn.json"), "utf8"),
    ) as Record<string, unknown>
  expect(await last()).toMatchObject({
    collaborationMode: {
      mode: "plan",
      settings: {
        model: "m",
        reasoning_effort: "high",
        developer_instructions: null,
      },
    },
    serviceTier: "priority",
  })
  expect(remote.controller.snapshot()).toMatchObject({
    plan: true,
    fast: true,
  })
  await remote.controller.createThread("p")
  expect(remote.controller.snapshot()).toMatchObject({
    plan: false,
    fast: false,
  })
  await remote.controller.selectThread("remote-thread")
  expect(remote.controller.snapshot()).toMatchObject({
    plan: true,
    fast: true,
  })
  await remote.controller.send("remote-thread", "Implement", "m", "high", "2", {
    plan: false,
    fast: false,
  })
  await until(() => !remote.controller.snapshot().busy)
  expect(await last()).toMatchObject({
    collaborationMode: {
      mode: "default",
      settings: { model: "m", reasoning_effort: "high" },
    },
    serviceTier: null,
  })
  expect(remote.controller.snapshot()).toMatchObject({
    plan: false,
    fast: false,
  })
})

test("rejects unsupported modes before publishing a draft and handles image-only input without echoing data", async () => {
  await remote.controller.createThread("p")
  const id = remote.draftId()
  const images = ["data:image/png;base64,iVBORw0KGgo="]
  for (const options of [{ fast: true }, { images }]) {
    await expect(
      remote.controller.send(id, "msg", "basic", undefined, "one", options),
    ).rejects.toMatchObject({ code: "unsupported_options" })
    expect(remote.controller.snapshot().threads).toEqual([])
  }
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("thread/start")
  await remote.controller.send(id, "", "m", undefined, "one", { images })
  await until(() => !remote.controller.snapshot().busy)
  const last = JSON.parse(
    await readFile(join(remote.project, "last-turn.json"), "utf8"),
  ) as { input: unknown[] }
  expect(last.input).toEqual([{ type: "image", url: images[0] }])
  expect(remote.controller.snapshot().messages[0]?.text).toBe("[Image]")
  expect(JSON.stringify(remote.controller.snapshot())).not.toContain("base64")
  expect(
    await readFile(join(remote.data, "threads.json"), "utf8"),
  ).not.toContain("base64")
})

test("unsupported configured defaults never open a native thread on draft retries", async () => {
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_MODEL: "basic" } })
  const id = await remote.controller.createThread("p")
  for (let i = 0; i < 3; i++) {
    await expect(
      remote.controller.send(id, "Hello", undefined, "max", "retry"),
    ).rejects.toMatchObject({ code: "unsupported_options" })
  }
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("thread/start")
  expect(remote.controller.snapshot().draft?.id).toBe(id)
  await remote.controller.send(id, "Hello", "m", "max", "retry")
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().threads).toHaveLength(1)
})

for (const effort of ["max", "xhigh"]) {
  test(`Plan preserves compatible ${effort} when switching models together or separately`, async () => {
    await remote.controller.close()
    await remote.startController({
      env: { FIXTURE_MODEL: "configured", FIXTURE_EFFORT: effort },
    })
    for (const together of [false, true]) {
      const draft = await remote.controller.createThread("p")
      await remote.controller.send(
        draft,
        "switch",
        "m",
        undefined,
        "switch",
        together ? { plan: true } : {},
      )
      await until(() => !remote.controller.snapshot().busy)
      const state = remote.controller.snapshot()
      expect(state.activeEffort).toBe(effort)
      if (!together) {
        await remote.controller.send(
          state.activeThreadId!,
          "plan",
          undefined,
          undefined,
          "plan",
          { plan: true },
        )
        await until(() => !remote.controller.snapshot().busy)
      }
      const last = JSON.parse(
        await readFile(join(remote.project, "last-turn.json"), "utf8"),
      ) as unknown
      expect(last).toMatchObject({
        collaborationMode: {
          settings: { model: "m", reasoning_effort: effort },
        },
      })
    }
  })
}

test("native settings win before and after turn acknowledgement and incompatible effort is cleared", async () => {
  const id = await remote.controller.createThread("p")
  await remote.controller.send(id, "native-settings", "m", "max", "first", {
    plan: true,
    fast: true,
  })
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot()).toMatchObject({
    activeEffort: "xhigh",
    plan: false,
    fast: false,
  })
  remote.injectNative("remote-thread", "thread/settings/updated", {
    threadSettings: {
      model: "m",
      effort: "max",
      serviceTier: "priority",
      collaborationMode: { mode: "plan" },
    },
  })
  expect(remote.controller.snapshot()).toMatchObject({
    activeEffort: "max",
    plan: true,
    fast: true,
  })
  await remote.controller.send(
    "remote-thread",
    "switch",
    "basic",
    undefined,
    "second",
    { plan: false },
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().activeEffort).toBeNull()
  const last = JSON.parse(
    await readFile(join(remote.project, "last-turn.json"), "utf8"),
  ) as unknown
  expect(last).toMatchObject({
    collaborationMode: { settings: { model: "basic", reasoning_effort: null } },
  })
})

test("a changed model after preflight releases the empty handle and keeps the draft", async () => {
  await remote.controller.close()
  await remote.startController({
    env: { FIXTURE_CONFIG_MODEL: "m", FIXTURE_MODEL: "basic" },
  })
  const id = await remote.controller.createThread("p")
  await expect(
    remote.controller.send(id, "Hello", undefined, "max", "retry"),
  ).rejects.toMatchObject({ code: "unsupported_options" })
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).toContain("config/read\nthread/start\nthread/unsubscribe")
  expect(trace).not.toContain("turn/start")
  expect(remote.controller.snapshot().draft?.id).toBe(id)
  expect(remote.controller.snapshot().threads).toEqual([])
})

test("remove drops only a Recent entry, releases its idle subscription and resumes the same native ID", async () => {
  const c = remote.controller
  const draft = await c.createThread("p")
  await c.send(
    draft,
    "Keep my native history",
    undefined,
    undefined,
    "recent-send",
  )
  await until(() => !c.snapshot(draft).busy)
  const id = c.promotedThreadId(draft)!
  const oldHistory = await readFile(
    join(remote.project, "fixture-history.json"),
    "utf8",
  )
  remote.changes.length = 0
  await c.removeThread(id)
  expect(remote.changes.some(([scope]) => scope === undefined)).toBe(true)
  expect(c.snapshot().threads).toEqual([])
  expect(c.snapshot(id).activeThreadId).toBeNull()
  expect(c.snapshot(id).messages).toEqual([])
  expect(await readFile(join(remote.data, "threads.json"), "utf8")).toBe("[]")
  expect(
    await readFile(join(remote.project, "fixture-history.json"), "utf8"),
  ).toBe(oldHistory)
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("thread/archive")
  expect(trace).toContain("thread/unsubscribe")
  expect(
    (await c.listHistory("p")).entries.some((entry) => entry.id === id),
  ).toBe(true)
  await c.resumeHistory("p", id)
  expect(c.snapshot(id).activeThreadId).toBe(id)
  expect(c.snapshot().threads.map((entry) => entry.id)).toEqual([id])
})

test("Recent actions fail closed while running or while a native active goal exists", async () => {
  const c = remote.controller
  const draft = await c.createThread("p")
  await c.send(draft, "approval", undefined, undefined, "recent-approval")
  const id = c.promotedThreadId(draft)!
  await until(() => c.snapshot(id).approvals.length === 1)
  expect(c.snapshot().threads[0].removalBlocked).toBe(true)
  await expect(c.removeThread(id)).rejects.toMatchObject({ code: "busy" })
  await expect(c.archiveThread(id)).rejects.toMatchObject({ code: "busy" })
  await c.approve(id, c.snapshot(id).approvals[0].id, "decline")
  await until(() => !c.snapshot(id).busy)
  await c.changeGoal(id, "create", "recent-goal", { objective: "Finish work" })
  expect(c.snapshot().threads[0].goalActive).toBe(true)
  await expect(c.removeThread(id)).rejects.toMatchObject({ code: "busy" })
  await expect(c.archiveThread(id)).rejects.toMatchObject({ code: "busy" })
  // An unloaded Recent card must also inspect the persisted native goal.
  await c.close()
  await remote.startController()
  await expect(remote.controller.removeThread(id)).rejects.toMatchObject({
    code: "busy",
  })
  await expect(remote.controller.archiveThread(id)).rejects.toMatchObject({
    code: "busy",
  })
  expect(
    remote.controller.snapshot().threads.map((entry) => entry.id),
  ).toContain(id)
})

test("pin is local metadata, works during approval, survives restart and keeps original Recent ordering", async () => {
  const c = remote.controller
  const first = await c.createThread("p")
  await c.send(first, "First", undefined, undefined, "pin-first")
  await until(() => !c.snapshot(first).busy)
  const a = c.promotedThreadId(first)!
  const second = await c.createThread("p")
  await c.send(second, "approval", undefined, undefined, "pin-second")
  const b = c.promotedThreadId(second)!
  await until(() => c.snapshot(b).approvals.length === 1)
  expect(c.snapshot().threads.map((entry) => entry.id)).toEqual([b, a])
  const before = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  remote.changes.length = 0
  await c.pinThread(a, true)
  expect(remote.changes.some(([scope]) => scope === undefined)).toBe(true)
  expect(c.snapshot().threads.map((entry) => entry.id)).toEqual([a, b])
  await c.pinThread(b, true)
  expect(c.snapshot().threads.map((entry) => entry.id)).toEqual([b, a])
  expect(c.snapshot(b).approvals).toHaveLength(1)
  expect(await readFile(join(remote.project, "fixture-rpc.log"), "utf8")).toBe(
    before,
  )
  await c.pinThread(b, false)
  expect(c.snapshot().threads.map((entry) => entry.id)).toEqual([a, b])
  await c.approve(b, c.snapshot(b).approvals[0].id, "decline")
  await until(() => !c.snapshot(b).busy)
  await c.close()
  await remote.startController()
  expect(
    remote.controller
      .snapshot()
      .threads.map((entry) => [entry.id, !!entry.pinned]),
  ).toEqual([
    [a, true],
    [b, false],
  ])
  await remote.controller.pinThread(a, false)
  expect(remote.controller.snapshot().threads.map((entry) => entry.id)).toEqual(
    [b, a],
  )
  await remote.controller.pinThread(a, true)
  await remote.controller.removeThread(a)
  await remote.controller.listHistory("p")
  await remote.controller.resumeHistory("p", a)
  expect(
    remote.controller.snapshot().threads.find((entry) => entry.id === a)
      ?.pinned,
  ).toBeUndefined()
})

test("Recent removal rolls back index persistence when a native turn starts before commit", async () => {
  const c = remote.controller
  const draft = await c.createThread("p")
  await c.send(draft, "Keep my history", undefined, undefined, "recent-race")
  await until(() => !c.snapshot(draft).busy)
  const id = c.promotedThreadId(draft)!
  const index = (c as unknown as { index: CodexThreadIndex }).index
  const save = index.save.bind(index)
  const old = await readFile(join(remote.data, "threads.json"), "utf8")
  const mock = spyOn(index, "save").mockImplementation(async (threads) => {
    await save(threads)
    if (threads && !threads.some((thread) => thread.id === id))
      remote.injectNative(id, "turn/started", { turn: { id: "external-race" } })
  })
  try {
    await expect(c.removeThread(id)).rejects.toMatchObject({ code: "busy" })
    expect(c.snapshot(id).busy).toBe(true)
    expect(c.snapshot().threads.map((entry) => entry.id)).toContain(id)
    expect(await readFile(join(remote.data, "threads.json"), "utf8")).toBe(old)
    expect(
      await readFile(join(remote.project, "fixture-rpc.log"), "utf8"),
    ).not.toContain("thread/unsubscribe")
  } finally {
    mock.mockRestore()
  }
})
