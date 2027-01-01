import { expect, spyOn, test } from "bun:test"
import { mkdir, writeFile, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { deflateSync } from "node:zlib"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("lists scoped resumable native histories, uses an opaque page cursor and resumes the same existing ID", async () => {
  await remote.controller.createThread("p")
  const localDraft = remote.draftId()
  const first = await remote.controller.listHistory("p")
  expect(first.entries.slice(0, 2)).toEqual([
    {
      id: "history-cli",
      projectId: "p",
      title: "CLI conversation",
      updatedAt: 1760000000,
      source: "cli",
      status: "notLoaded",
    },
    {
      id: "history-desktop",
      projectId: "p",
      title: "Desktop conversation",
      updatedAt: 1760000000,
      source: "vscode",
      status: "idle",
    },
  ])
  expect(first.entries).toHaveLength(12)
  expect(
    first.entries.find((entry) => entry.id === "history-error")?.status,
  ).toBe("systemError")
  expect(
    first.entries.find((entry) => entry.id === "history-active")?.status,
  ).toBe("active")
  expect(first.nextCursor).toMatch(/^[0-9a-f-]{36}$/)
  expect(JSON.stringify(first)).not.toContain("PRIVATE_NATIVE_CURSOR")
  expect(JSON.stringify(first)).not.toContain(remote.project)
  expect(remote.controller.snapshot().draft?.id).toBe(localDraft)
  await expect(
    remote.controller.resumeHistory("p", "history-page2"),
  ).rejects.toThrow("History listing expired")
  await expect(
    remote.controller.listHistory("p", "PRIVATE_NATIVE_CURSOR"),
  ).rejects.toThrow("History listing expired")
  const second = await remote.controller.listHistory("p", first.nextCursor!)
  expect(second.entries.map((e) => [e.id, e.source])).toEqual([
    ["history-page2", "appServer"],
    ["history-exec", "exec"],
    ["history-unknown", "unknown"],
  ])
  expect(second.nextCursor).toBeNull()

  await remote.controller.resumeHistory("p", "history-desktop")
  const resumed = remote.controller.snapshot()
  expect(resumed.draft).toBeNull()
  expect(resumed.activeThreadId).toBe("history-desktop")
  expect(resumed.activeModel).toBe("m")
  expect(resumed.activeEffort).toBe("high")
  expect(resumed.threads.map((t) => t.id)).toEqual(["history-desktop"])
  expect(resumed.messages.map((m) => m.text)).toEqual([
    "Prior user request",
    "Prior Codex reply",
  ])
  const stored = JSON.parse(
    await readFile(join(remote.data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(stored.map((t) => t.id)).toEqual(["history-desktop"])

  await remote.controller.resumeHistory("p", "history-desktop")
  expect(remote.controller.snapshot().threads).toHaveLength(1)
  const refreshed = await remote.controller.listHistory("p")
  expect(refreshed.entries.some((e) => e.id === "history-desktop")).toBe(true)
  await remote.controller.send(
    "history-desktop",
    "Continue original",
    undefined,
    undefined,
    "continue",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "Hello world",
  )
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "thread/resume")).toHaveLength(1)
  expect(trace).not.toContain("thread/start")
})

function externalFixture(
  overrides: Record<string, unknown> = {},
  items: unknown[] = [],
) {
  return {
    thread: {
      id: "history-external",
      cwd: remote.project,
      name: "Independent CLI task",
      source: "cli",
      parentThreadId: null,
      ephemeral: false,
      status: { type: "notLoaded" },
      updatedAt: 1760000000,
      historyMode: "paginated",
      ...overrides,
    },
    provider: "current",
    items,
    pause: false,
    supportsDeferImages: false,
  }
}

async function writeExternalHistory(value: ReturnType<typeof externalFixture>) {
  // Separate executable/process writes the synthetic durable history while
  // the original Remote fixture stays running, with no thread/resume RPC.
  const writer = Bun.spawn(
    [
      process.execPath,
      "-e",
      "const fs=require('node:fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0));",
      join(remote.project, "external-history.json"),
    ],
    {
      stdin: Buffer.from(JSON.stringify(value)),
      stdout: "ignore",
      stderr: "pipe",
    },
  )
  expect(await writer.exited).toBe(0)
}

test("project and temporary previews recheck saved assistant references against current history", async () => {
  const path = join(remote.root, "output.log")
  const projectPath = "saved.png"
  const bytes = Buffer.from("89504e470d0a1a0a", "hex")
  await writeFile(join(remote.project, projectPath), bytes)
  await writeFile(path, "saved output")
  const item = {
    id: "saved",
    type: "agentMessage",
    text: `[log](<${path}>)\n![saved](${projectPath})`,
  }
  await writeExternalHistory(externalFixture({}, [item]))
  await remote.controller.listHistory("p")
  const source = {
    history: true,
    threadId: "history-external",
    messageId: item.id,
  }
  expect(
    (await remote.controller.readPreview("p", path, source))?.bytes.toString(),
  ).toBe("saved output")
  expect(
    (await remote.controller.readPreview("p", projectPath, source))?.bytes,
  ).toEqual(bytes)
  expect(
    await remote.controller.readPreview("p", projectPath, {
      ...source,
      childId: "not-a-history-source",
    }),
  ).toBeNull()
  await writeExternalHistory(
    externalFixture({}, [
      { ...item, text: "\n`output.log`\n`" + projectPath + "`" },
    ]),
  )
  expect(await remote.controller.readPreview("p", path, source)).toBeNull()
  expect(
    await remote.controller.readPreview("p", projectPath, source),
  ).toBeNull()
  await writeExternalHistory(externalFixture({ historyMode: "legacy" }, [item]))
  await remote.controller.resumeHistory("p", source.threadId)
  expect(
    (
      await remote.controller.readPreview("p", projectPath, {
        ...source,
        history: false,
      })
    )?.bytes,
  ).toEqual(bytes)
})

test("views fresh independently persisted history without resuming or disturbing a running Remote thread", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "hold",
    undefined,
    undefined,
    "local-turn",
  )
  await until(() =>
    remote.controller.snapshot().messages.some((m) => m.text === "Hello world"),
  )
  const initial = structuredClone(remote.controller.snapshot())
  expect(initial.busy).toBe(true)
  const index = await readFile(join(remote.data, "threads.json"), "utf8")
  const items = [
    {
      id: "user",
      type: "userMessage",
      content: [{ type: "text", text: "Check build" }],
    },
    { id: "saved", type: "agentMessage", text: "First saved progress" },
    {
      id: "tool",
      type: "mcpToolCall",
      server: "workspace",
      tool: "search_files",
      status: "inProgress",
      arguments: { token: "PRIVATE_TOOL_ARG" },
    },
    { id: "hidden", type: "reasoning", summary: ["PRIVATE_REASONING"] },
  ]
  await writeExternalHistory(externalFixture({}, items))
  const list = await remote.controller.listHistory("p")
  expect(
    list.entries.find((entry) => entry.id === "history-external")?.status,
  ).toBe("notLoaded")
  const first = await remote.controller.viewHistory("p", "history-external")
  expect(first.messages.map((message) => message.text)).toEqual([
    "Check build",
    "First saved progress",
    "MCP tool: inProgress\nworkspace / search_files",
  ])
  expect(JSON.stringify(first)).not.toContain("PRIVATE_")
  await writeExternalHistory(
    externalFixture({ status: { type: "active" }, updatedAt: 1760000001 }, [
      ...items.slice(0, 2),
      {
        ...items[2],
        status: "completed",
        durationMs: 20,
        result: "PRIVATE_TOOL_RESULT",
      },
      { ...items[3], completedAtMs: 1760000001000 },
      { id: "new", type: "agentMessage", text: "Second saved progress" },
    ]),
  )
  // Manual Refresh works independently of the original short-lived list entry.
  const now = Date.now
  const clock = spyOn(Date, "now").mockImplementation(() => now() + 180_000)
  try {
    const next = await remote.controller.viewHistory("p", "history-external")
    expect(next.entry).toMatchObject({
      id: "history-external",
      status: "active",
      updatedAt: 1760000001,
    })
    expect(next.messages.map((message) => message.text)).toEqual([
      "Check build",
      "First saved progress",
      "MCP tool: completed\nworkspace / search_files\n20 ms",
      "Thought",
      "Second saved progress",
    ])
    expect(JSON.stringify(next)).not.toContain("PRIVATE_")
  } finally {
    clock.mockRestore()
  }
  expect(remote.controller.snapshot()).toEqual(initial)
  expect(await readFile(join(remote.data, "threads.json"), "utf8")).toBe(index)
  const calls = (
    await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  ).split("\n")
  expect(calls.filter((method) => method === "thread/items/list")).toHaveLength(
    2,
  )
  expect(calls.filter((method) => method === "thread/start")).toHaveLength(1)
  expect(calls.filter((method) => method === "turn/start")).toHaveLength(1)
  expect(calls).not.toContain("thread/resume")
  expect(calls).not.toContain("thread/archive")
  await remote.controller.interrupt(initial.activeThreadId!)
})

test("History View preserves image-only, mixed content and complete shell commands without raw image or tool payloads", async () => {
  const items = [
    {
      id: "image-only",
      type: "userMessage",
      content: [{ type: "image", url: "data:image/png;base64,PRIVATE_IMAGE" }],
    },
    {
      id: "mixed",
      type: "userMessage",
      content: [
        { type: "text", text: "Before" },
        { type: "localImage", path: "PRIVATE_LOCAL_PATH" },
        { type: "text", text: "After" },
        { type: "image", url: "https://example.invalid/PRIVATE_URL" },
        { type: "image", imageRef: { url: "PRIVATE_DEFERRED_REF" } },
        { type: "imageRef", imageRef: "PRIVATE_STANDALONE_REF" },
      ],
    },
    {
      id: "shell",
      type: "commandExecution",
      status: "completed",
      command: "rg -n 'example phrase' src --glob '*.ts'",
      exitCode: 0,
      durationMs: 11,
      aggregatedOutput: "PRIVATE_OUTPUT",
    },
  ]
  await writeExternalHistory(externalFixture({}, items))
  const view = await remote.controller.viewHistory("p", "history-external")
  expect(view.messages.map((message) => message.text)).toEqual([
    "[Image]",
    "Before\n[Image]\nAfter\n[Image]\n[Image]\n[Image]",
    "Command execution: completed · Exit 0 · 11 ms\nrg -n 'example phrase' src --glob '*.ts'",
  ])
  expect(JSON.stringify(view)).not.toContain("PRIVATE_")
  expect(JSON.stringify(view)).not.toContain("base64")
  expect(remote.controller.snapshot().threads).toEqual([])
})

test("History View preserves bounded web search actions, omits sensitive text and result contents", async () => {
  const items = [
    {
      id: "search",
      type: "webSearch",
      query: "ignored",
      action: {
        type: "search",
        query: "first",
        queries: ["first", "second", "third", "fourth", "fifth", "sixth"],
      },
      results: [{ text: "PRIVATE_RESULT" }],
      completedAtMs: 1760000001000,
    },
    {
      id: "open",
      type: "webSearch",
      query: "",
      action: {
        type: "openPage",
        url: "https://user:PRIVATE_USERINFO@example.test:8443/PRIVATE_PATH?a=PRIVATE_QUERY#PRIVATE_HASH",
      },
      results: null,
    },
    {
      id: "find",
      type: "webSearch",
      query: "",
      action: {
        type: "findInPage",
        url: "https://example.test/PRIVATE_PATH",
        pattern: "match",
      },
      results: null,
      completedAtMs: -1,
    },
    {
      id: "unknown",
      type: "webSearch",
      query: "Find docs https://example.test/PRIVATE_PATH?key=PRIVATE_TOKEN",
      action: { type: "other" },
      results: null,
      completedAtMs: 0,
    },
    {
      id: "safe-fallback",
      type: "webSearch",
      query: "Legacy query",
      action: { type: "malformed" },
      results: null,
    },
    {
      id: "bounded",
      type: "webSearch",
      query: "long query " + "x ".repeat(4000),
      action: null,
      results: null,
    },
    {
      id: "credential",
      type: "webSearch",
      query: "sk-PRIVATE_API_KEY_abcdefghijklmnopqrstuvwxyz123456789",
      action: null,
      results: null,
    },
  ]
  await writeExternalHistory(externalFixture({}, items))
  const view = await remote.controller.viewHistory("p", "history-external")
  const byId = Object.fromEntries(view.messages.map((m) => [m.id, m.text]))
  expect(byId).toMatchObject({
    search: "Web search: completed\nfirst\nsecond\nthird\nfourth\nfifth",
    open: "Web search\nOpen page: https://example.test:8443",
    find: "Web search\nFind in page: https://example.test\nmatch",
    unknown: "Web search\nFind docs https://example.test",
    "safe-fallback": "Web search\nLegacy query",
    credential: "Web search\n[Sensitive text omitted]",
  })
  expect(byId.bounded.length).toBeLessThan(4096)
  expect(JSON.stringify(view)).not.toContain("PRIVATE_")
  expect(JSON.stringify(view)).not.toContain("sixth")
  expect(remote.controller.snapshot().threads).toEqual([])
})

function largeSyntheticPngDataUrl(): string {
  // Valid synthetic 1024x1024 RGB PNG. Uncompressed IDAT exceeds 3 MiB,
  // with no user files, credentials, or image generation service involved.
  const chunk = (type: string, bytes: Buffer) => {
    const payload = Buffer.concat([Buffer.from(type), bytes])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(bytes.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE(Bun.hash.crc32(payload) >>> 0)
    return Buffer.concat([size, payload, checksum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1024, 0)
  header.writeUInt32BE(1024, 4)
  header[8] = 8
  header[9] = 2
  const png = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk(
      "IDAT",
      deflateSync(Buffer.alloc((1024 * 3 + 1) * 1024), { level: 0 }),
    ),
    chunk("IEND", Buffer.alloc(0)),
  ])
  expect(png.length).toBeGreaterThan(3 * 1024 * 1024)
  return "data:image/png;base64," + png.toString("base64")
}

test("History View shrinks oversized native item pages and rejects an oversized newest item without interrupting a parent", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "hold",
    undefined,
    undefined,
    "oversized-view-parent",
  )
  await until(() =>
    remote.controller.snapshot().messages.some((m) => m.text === "Hello world"),
  )
  const initial = structuredClone(remote.controller.snapshot())
  const image = {
    id: "large-image",
    type: "userMessage",
    content: [{ type: "image", url: largeSyntheticPngDataUrl() }],
  }
  const latest = {
    id: "latest",
    type: "agentMessage",
    text: "Latest saved answer",
  }
  const limits = join(remote.project, "external-limits.log")
  // A native server honoring image deferral returns the latest large image as
  // a tiny imageRef. Even the newest image-only item can be shown safely.
  await writeExternalHistory({
    ...externalFixture({}, [latest, image]),
    supportsDeferImages: true,
  })
  const deferred = await remote.controller.viewHistory("p", "history-external")
  expect(deferred.messages).toEqual([
    { id: "latest", role: "assistant", text: "Latest saved answer" },
    { id: "large-image", role: "user", text: "[Image]" },
  ])
  expect(JSON.stringify(deferred)).not.toContain("PRIVATE_IMAGE_REF")
  expect(JSON.stringify(deferred)).not.toContain("base64")
  expect((await readFile(limits, "utf8")).trim()).toBe("50")
  // Older/other servers may ignore deferral; retain the shrinking fallback.
  await writeFile(limits, "")
  await writeExternalHistory(externalFixture({}, [image, latest]))
  expect(
    (await remote.controller.viewHistory("p", "history-external")).messages,
  ).toEqual([{ id: "latest", role: "assistant", text: "Latest saved answer" }])
  expect((await readFile(limits, "utf8")).trim().split("\n")).toEqual([
    "50",
    "25",
    "12",
    "6",
    "3",
    "1",
  ])
  await writeFile(limits, "")
  await writeExternalHistory(externalFixture({}, [latest, image]))
  await expect(
    remote.controller.viewHistory("p", "history-external"),
  ).rejects.toMatchObject({ code: "history_too_large" })
  expect((await readFile(limits, "utf8")).trim().split("\n")).toEqual([
    "50",
    "25",
    "12",
    "6",
    "3",
    "1",
  ])
  expect(remote.controller.snapshot()).toEqual(initial)
  await remote.controller.interrupt(initial.activeThreadId!)
}, 15000)

test("views bounded legacy history, rejects unauthorized exact metadata and never resumes active external history", async () => {
  const items = Array.from({ length: 70 }, (_, i) => ({
    id: "item-" + i,
    type: "agentMessage",
    text: "Saved " + i,
  }))
  await writeExternalHistory(externalFixture({ historyMode: "legacy" }, items))
  const legacy = await remote.controller.viewHistory("p", "history-external")
  expect(legacy.messages).toHaveLength(50)
  expect(legacy.messages[0]?.text).toBe("Saved 20")
  expect(legacy.messages.at(-1)?.text).toBe("Saved 69")
  expect(remote.controller.snapshot().threads).toEqual([])
  for (const overrides of [
    { archived: true },
    { ephemeral: true },
    { parentThreadId: "other" },
    { cwd: remote.root },
    { source: { subAgent: "review" } },
    { status: { type: "unknownStatus" } },
  ]) {
    await writeExternalHistory(externalFixture(overrides, items))
    await expect(
      remote.controller.viewHistory("p", "history-external"),
    ).rejects.toThrow()
  }
  await writeExternalHistory({
    ...externalFixture({}, items),
    provider: "different",
  })
  await expect(
    remote.controller.viewHistory("p", "history-external"),
  ).rejects.toThrow()
  await writeExternalHistory(
    externalFixture({ status: { type: "active" } }, items),
  )
  await remote.controller.listHistory("p")
  await expect(
    remote.controller.resumeHistory("p", "history-external"),
  ).rejects.toMatchObject({ code: "thread_not_idle" })
  await expect(
    remote.controller.viewHistory("missing", "history-external"),
  ).rejects.toThrow()
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("thread/resume")
  expect(trace).not.toContain("thread/start")
  await expect(
    readFile(join(remote.data, "threads.json"), "utf8"),
  ).rejects.toThrow()
})

test("opens and resumes a systemError history with its structured turn failure", async () => {
  const items = [
    {
      id: "quota-user",
      type: "userMessage",
      content: [{ type: "text", text: "Generate an image" }],
    },
  ]
  await writeExternalHistory(
    externalFixture(
      { status: { type: "systemError" }, historyMode: "legacy" },
      items,
    ),
  )
  const list = await remote.controller.listHistory("p")
  expect(
    list.entries.find((entry) => entry.id === "history-external")?.status,
  ).toBe("systemError")
  const preview = await remote.controller.viewHistory("p", "history-external")
  expect(preview.entry.status).toBe("systemError")
  await remote.controller.resumeHistory("p", "history-external")
  const resumed = remote.controller.snapshot()
  expect(resumed.activeThreadId).toBe("history-external")
  expect(resumed.busy).toBe(false)
  expect(resumed.messages.map((message) => message.text)).toContain(
    "Turn failed · Usage limit reached. Check your plan, credits, or spending limits, or try again after the limit resets.",
  )
  expect(JSON.stringify(resumed)).not.toContain("PRIVATE_USAGE_LIMIT_DETAIL")
})

test("discards view results if external history is archived or imported project trust is revoked during native read", async () => {
  const items = [
    { id: "saved", type: "agentMessage", text: "PRIVATE_IN_FLIGHT_CONTENT" },
  ]
  const fixture = { ...externalFixture({}, items), pause: true }
  const ready = join(remote.project, "external-read-started")
  const release = join(remote.project, "external-read-release")
  const waitForRead = async () => {
    const deadline = Date.now() + 1000
    while (Date.now() < deadline) {
      try {
        await readFile(ready)
        await rm(ready)
        return
      } catch {
        await Bun.sleep(10)
      }
    }
    throw new Error("External fixture read did not start")
  }
  await writeExternalHistory(fixture)
  const archived = remote.controller.viewHistory("p", "history-external")
  const archiveCheck = expect(archived).rejects.toThrow()
  await waitForRead()
  await writeExternalHistory(externalFixture({ archived: true }, items))
  await writeFile(release, "")
  await archiveCheck
  await remote.controller.close()
  let trusted = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      trusted ? [{ id: "p", name: "Project", path: remote.project }] : [],
  })
  await writeExternalHistory(fixture)
  const revoked = remote.controller.viewHistory("p", "history-external")
  const trustCheck = expect(revoked).rejects.toThrow()
  await waitForRead()
  trusted = false
  await writeFile(release, "")
  await trustCheck
  expect(remote.controller.snapshot().projects).toEqual([])
  expect(remote.controller.snapshot().threads).toEqual([])
})

test("lists and resumes both exec and unknown top-level histories without including protected sources", async () => {
  const first = await remote.controller.listHistory("p")
  expect(first.entries.some((e) => e.id === "history-other-project")).toBe(
    false,
  )
  expect(first.entries.some((e) => e.id === "history-child")).toBe(false)
  expect(first.entries.some((e) => e.id === "history-unknown-parent")).toBe(
    false,
  )
  expect(first.entries.some((e) => e.id === "history-archived")).toBe(false)
  expect(first.entries.some((e) => e.id === "history-source")).toBe(false)
  const second = await remote.controller.listHistory("p", first.nextCursor!)
  expect(second.entries.map((e) => [e.id, e.source])).toEqual([
    ["history-page2", "appServer"],
    ["history-exec", "exec"],
    ["history-unknown", "unknown"],
  ])
  for (const id of [
    "history-subagent-null",
    "history-nonenumerated-source",
    "history-unknown-ephemeral",
  ]) {
    await expect(remote.controller.resumeHistory("p", id)).rejects.toThrow(
      "History listing expired",
    )
  }
  for (const id of ["history-exec", "history-unknown"]) {
    await remote.controller.resumeHistory("p", id)
    expect(remote.controller.snapshot().activeThreadId).toBe(id)
    expect(remote.controller.snapshot().messages.map((m) => m.text)).toEqual([
      "Prior user request",
      "Prior Codex reply",
    ])
  }
  await remote.controller.resumeHistory("p", "history-unknown")
  expect(remote.controller.snapshot().threads.map((t) => t.id)).toEqual([
    "history-unknown",
    "history-exec",
  ])
  const stored = JSON.parse(
    await readFile(join(remote.data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(stored.map((t) => t.id)).toEqual(["history-unknown", "history-exec"])
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "thread/resume")).toHaveLength(2)
  expect(trace).not.toContain("thread/start")
})

test("lists Remote-created native history and resumes its existing ownership without duplicating or renaming it", async () => {
  await remote.controller.createThread("p")
  const blank = remote.draftId()
  const empty = await remote.controller.listHistory("p")
  expect(empty.entries.some((e) => e.id === blank)).toBe(false)
  await remote.controller.send(
    blank,
    "Original title",
    undefined,
    undefined,
    "owned",
  )
  await until(() => !remote.controller.snapshot().busy)
  const [original] = remote.controller.snapshot().threads
  expect(original?.id).toBe("remote-thread")
  const indexBefore = await readFile(join(remote.data, "threads.json"), "utf8")
  const page = await remote.controller.listHistory("p")
  const owned = page.entries.filter((e) => e.id === original.id)
  expect(owned).toHaveLength(1)
  expect(owned[0]?.source).toBe("vscode")
  expect(owned[0]?.projectId).toBe("p")
  expect(page.entries.some((e) => e.id === "history-other-project")).toBe(false)

  await remote.controller.createThread("p")
  expect(remote.controller.snapshot().draft).not.toBeNull()
  await remote.controller.resumeHistory("p", original.id)
  expect(remote.controller.snapshot().activeThreadId).toBe(original.id)
  expect(remote.controller.snapshot().draft).toBeNull()
  expect(remote.controller.snapshot().threads).toEqual([original])
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "Original title",
  )
  expect(await readFile(join(remote.data, "threads.json"), "utf8")).toBe(
    indexBefore,
  )
  await remote.controller.resumeHistory("p", original.id)
  expect(remote.controller.snapshot().threads).toEqual([original])
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(
    trace.split("\n").filter((method) => method === "thread/resume"),
  ).toHaveLength(0)
  expect(
    trace.split("\n").filter((method) => method === "thread/start"),
  ).toHaveLength(1)
  await remote.controller.archiveThread(original.id)
  expect(
    (await remote.controller.listHistory("p")).entries.some(
      (e) => e.id === original.id,
    ),
  ).toBe(false)
  await expect(
    remote.controller.resumeHistory("p", original.id),
  ).rejects.toThrow("History listing expired")
  expect(remote.controller.snapshot().threads).toEqual([])
})

test("ignores a native history ID already owned by another project", async () => {
  await remote.controller.close()
  const other = join(remote.root, "other-project")
  await mkdir(other)
  await writeFile(
    join(remote.data, "threads.json"),
    JSON.stringify([
      {
        id: "history-desktop",
        projectId: "q",
        title: "Other project owner",
        path: other,
      },
    ]),
  )
  await remote.startController({
    projects: [
      { id: "p", name: "Project", path: remote.project },
      { id: "q", name: "Other project", path: other },
    ],
  })
  expect(
    (await remote.controller.listHistory("p")).entries.some(
      (entry) => entry.id === "history-desktop",
    ),
  ).toBe(false)
  await expect(
    remote.controller.resumeHistory("p", "history-desktop"),
  ).rejects.toThrow("History listing expired")
  expect(remote.controller.snapshot().threads).toEqual([
    { id: "history-desktop", projectId: "q", title: "Other project owner" },
  ])
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("thread/resume")
})

test("fresh list and metadata rechecks reject archived, active, wrong-project, child and failed resumes without discarding draft", async () => {
  await remote.controller.createThread("p")
  const original = remote.draftId()
  await remote.controller.listHistory("p")
  for (const id of [
    "history-archived-now",
    "history-active-now",
    "history-moved",
    "history-child-now",
    "history-source-change",
    "history-resume-fail",
    "history-resume-active",
    "history-turn-active",
  ]) {
    await expect(remote.controller.resumeHistory("p", id)).rejects.toThrow()
    const snapshot = remote.controller.snapshot()
    expect(snapshot.draft?.id).toBe(original)
    expect(snapshot.activeThreadId).toBe(original)
    expect(snapshot.threads).toEqual([])
    expect(snapshot.messages).toEqual([])
  }
  await expect(
    readFile(join(remote.data, "threads.json"), "utf8"),
  ).rejects.toThrow()
})

test("history candidates and opaque cursors expire and are bound to the registered project", async () => {
  await remote.controller.close()
  const other = join(remote.root, "other-project")
  await mkdir(other)
  await remote.startController({
    projects: [
      { id: "p", name: "Project", path: remote.project },
      { id: "q", name: "Other", path: other },
    ],
  })
  const page = await remote.controller.listHistory("p")
  await expect(
    remote.controller.listHistory("q", page.nextCursor!),
  ).rejects.toThrow("History listing expired")
  await expect(
    remote.controller.resumeHistory("q", "history-cli"),
  ).rejects.toThrow("History listing expired")
  const expired = Date.now() + 121000
  const clock = spyOn(Date, "now").mockImplementation(() => expired)
  try {
    await expect(
      remote.controller.listHistory("p", page.nextCursor!),
    ).rejects.toThrow("History listing expired")
    await expect(
      remote.controller.resumeHistory("p", "history-cli"),
    ).rejects.toThrow("History listing expired")
  } finally {
    clock.mockRestore()
  }
})

test("revoked history project invalidates cached candidate and requires a fresh list on retrust", async () => {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
  })
  const page = await remote.controller.listHistory("p")
  allow = false
  await expect(
    remote.controller.resumeHistory("p", "history-cli"),
  ).rejects.toThrow("Unknown project")
  expect(remote.controller.snapshot().threads).toEqual([])
  allow = true
  await expect(
    remote.controller.listHistory("p", page.nextCursor!),
  ).rejects.toThrow("History listing expired")
  await expect(
    remote.controller.resumeHistory("p", "history-cli"),
  ).rejects.toThrow("History listing expired")
  await remote.controller.listHistory("p")
  await remote.controller.resumeHistory("p", "history-cli")
  expect(remote.controller.snapshot().activeThreadId).toBe("history-cli")
})

test("history list and idle history adoption remain available during a different running parent", async () => {
  await remote.controller.listHistory("p")
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "hold",
    undefined,
    undefined,
    "1",
  )
  const page = await remote.controller.listHistory("p")
  expect(page.entries.find((e) => e.id === "remote-thread")?.status).toBe(
    "active",
  )
  expect(page.entries.some((e) => e.id === "history-cli")).toBe(true)
  await remote.controller.resumeHistory("p", "history-cli")
  expect(remote.controller.snapshot("history-cli").activeThreadId).toBe(
    "history-cli",
  )
  expect(remote.controller.snapshot("history-cli").busy).toBe(false)
  expect(remote.controller.snapshot("remote-thread").busy).toBe(true)
  await remote.controller.interrupt("remote-thread")
  await until(() => !remote.controller.snapshot("remote-thread").busy)
})

test("a verified preview renews only its own expired resume candidate", async () => {
  const c = remote.controller
  const page = await c.listHistory("p")
  await c.resumeHistory("p", "history-desktop")
  const expired = Date.now() + 121000
  const clock = spyOn(Date, "now").mockReturnValue(expired)
  try {
    await expect(c.resumeHistory("p", "history-desktop")).rejects.toMatchObject(
      {
        code: "history_expired",
      },
    )
    await c.viewHistory("p", "history-desktop")
    await c.resumeHistory("p", "history-desktop")
    expect(c.snapshot().activeThreadId).toBe("history-desktop")
    await expect(c.resumeHistory("p", "history-cli")).rejects.toMatchObject({
      code: "history_expired",
    })
    await expect(c.listHistory("p", page.nextCursor!)).rejects.toMatchObject({
      code: "history_expired",
    })
  } finally {
    clock.mockRestore()
  }
})

test("history image generation previews are tied to the exact persisted item", async () => {
  const path = join(remote.project, "generated.png")
  const other = join(remote.project, "other.png")
  const bytes = Buffer.from("89504e470d0a1a0a", "hex")
  for (const file of [path, other]) await writeFile(file, bytes)
  const item = {
    id: "image-item",
    type: "imageGeneration",
    status: "completed",
    savedPath: path,
    result: "PRIVATE_IMAGE",
    inputImages: [{ path: other }],
  }
  await writeExternalHistory(externalFixture({}, [item]))
  await remote.controller.listHistory("p")
  const source = {
    history: true,
    threadId: "history-external",
    messageId: item.id,
  }
  const view = await remote.controller.viewHistory("p", source.threadId)
  expect(view.messages).toContainEqual({
    id: item.id,
    role: "status",
    text: "Image generated",
    imageStatus: "completed",
    generatedImage: path,
  })
  expect(JSON.stringify(view)).not.toContain("PRIVATE_IMAGE")
  expect(
    (await remote.controller.readPreview("p", path, source))?.bytes,
  ).toEqual(bytes)
  expect(await remote.controller.readPreview("p", other, source)).toBeNull()
  await writeExternalHistory(
    externalFixture({}, [{ ...item, savedPath: other }]),
  )
  expect(await remote.controller.readPreview("p", path, source)).toBeNull()
  expect(
    (await remote.controller.readPreview("p", other, source))?.bytes,
  ).toEqual(bytes)
})
