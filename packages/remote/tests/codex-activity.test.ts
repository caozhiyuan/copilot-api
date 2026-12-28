import { expect, test } from "bun:test"
import type { Snapshot } from "../src/server/codex"
import { truncationSuffix } from "../src/subagent-history"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("displays safe parent MCP and dynamic tool lifecycle in live and restored messages", async () => {
  await remote.controller.close()
  const frames: Snapshot[] = []
  await remote.startController({
    onChange: () => frames.push(structuredClone(remote.controller.snapshot())),
  })
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "mcp-activity",
    undefined,
    undefined,
    "mcp",
  )
  await until(() => !remote.controller.snapshot().busy)
  for (const text of [
    "MCP tool: inProgress\nworkspace / search_files",
    "Dynamic tool: inProgress\nrun_check",
    "Command execution: inProgress\nrg -n 'example phrase' src --glob '*.ts'",
  ]) {
    expect(
      frames.some((frame) =>
        frame.messages.some(
          (message) => message.role === "tool" && message.text === text,
        ),
      ),
    ).toBe(true)
  }
  const expected: Snapshot["messages"] = [
    {
      id: "parent-mcp",
      role: "tool",
      text: "MCP tool: completed\nworkspace / search_files\n123 ms",
    },
    {
      id: "parent-dynamic",
      role: "tool",
      text: "Dynamic tool: failed\nrun_check\n8 ms",
    },
    {
      id: "parent-command",
      role: "tool",
      text: "Command execution: completed · Exit 0 · 11 ms\nrg -n 'example phrase' src --glob '*.ts'",
    },
    {
      id: "parent-unsafe",
      role: "tool",
      text: "MCP tool: completed\nlookup",
    },
  ]
  expect(
    remote.controller
      .snapshot()
      .messages.filter((message) => message.role === "tool"),
  ).toEqual(expected)
  expect(JSON.stringify(frames)).not.toContain("PRIVATE_")
  expect(JSON.stringify(frames)).not.toContain("unowned_tool")
  await remote.controller.close()
  await remote.startController()
  await remote.controller.selectThread("remote-thread")
  expect(
    remote.controller
      .snapshot()
      .messages.filter((message) => message.role === "tool"),
  ).toEqual(expected)
  expect(JSON.stringify(remote.controller.snapshot())).not.toContain("PRIVATE_")
})

test("web search main lifecycle updates the same tool row and restores native saved timing", async () => {
  await remote.controller.close()
  const frames: Snapshot[] = []
  await remote.startController({
    onChange: () => frames.push(remote.controller.snapshot()),
  })
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "web-search-activity",
    undefined,
    undefined,
    "search",
  )
  await until(() => !remote.controller.snapshot().busy)
  const started = "Web search: inProgress\nCodex streaming\nApp Server protocol"
  const done = "Web search: completed\nCodex streaming\nApp Server protocol"
  expect(
    frames.some((frame) =>
      frame.messages.some((m) => m.id === "web-search" && m.text === started),
    ),
  ).toBe(true)
  const tools = remote.controller
    .snapshot()
    .messages.filter((m) => m.role === "tool")
  expect(tools).toEqual([
    { id: "web-search", role: "tool", text: done },
    {
      id: "web-open",
      role: "tool",
      text: "Web search: completed\nOpen page: https://example.test",
    },
    {
      id: "web-find",
      role: "tool",
      text: "Web search: completed\nFind in page: https://example.test\nstreaming",
    },
  ])
  expect(JSON.stringify(frames)).not.toContain("PRIVATE_")
  expect(JSON.stringify(frames)).not.toContain("FOREIGN_SEARCH")
  expect(JSON.stringify(tools)).not.toContain("fallback ignored")
  await remote.controller.close()
  await remote.startController()
  await remote.controller.selectThread("remote-thread")
  const restored = remote.controller
    .snapshot()
    .messages.filter((m) => m.role === "tool")
  expect(restored.slice(0, 3)).toEqual(tools)
  expect(restored.slice(3)).toEqual([
    { id: "web-old", role: "tool", text: "Web search\nLegacy search" },
    { id: "web-other", role: "tool", text: "Web search\nFallback search" },
    {
      id: "web-secret",
      role: "tool",
      text: "Web search: completed\n[Sensitive text omitted]",
    },
  ])
  expect(JSON.stringify(restored)).not.toContain("PRIVATE_")
})

test("web search child live and saved history share safe native summaries", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details-websearch",
    undefined,
    undefined,
    "child-web-search",
  )
  await until(() => !remote.controller.snapshot().busy)
  const feed = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-websearch",
    () => {},
  )
  expect(feed.detail.available).toBe(true)
  expect(feed.detail.messages.map((m) => m.text)).toEqual([
    "Web search: completed\nCodex streaming\nApp Server protocol",
    "Web search: completed\nOpen page: https://example.test",
    "Web search: completed\nFind in page: https://example.test\nstreaming",
    "Web search\nLegacy search",
    "Web search\nFallback search",
    "Web search: completed\n[Sensitive text omitted]",
  ])
  const row = {
    id: "child-search-live",
    type: "webSearch",
    query: "bun integration",
    action: {
      type: "search",
      query: null,
      queries: ["bun integration", "bun integration", "test fixtures"],
    },
    results: [{ text: "PRIVATE_LIVE_RESULT" }],
  }
  const childId = "detail-websearch"
  remote.injectChild(
    "turn/started",
    { turn: { id: "synthetic-turn" } },
    childId,
  )
  remote.injectChild(
    "item/started",
    { item: row, startedAtMs: 1760000000000 },
    childId,
  )
  expect(feed.snapshot()?.items).toMatchObject([
    {
      id: row.id,
      role: "tool",
      text: "Web search: inProgress\nbun integration\ntest fixtures",
      complete: false,
    },
  ])
  remote.injectChild(
    "item/completed",
    { item: row, completedAtMs: 1760000001000 },
    childId,
  )
  remote.injectChild(
    "item/completed",
    { item: row, completedAtMs: 1760000001000 },
    childId,
  )
  remote.injectChild(
    "item/started",
    { item: row, startedAtMs: 1760000000000 },
    childId,
  )
  remote.injectChild(
    "item/completed",
    { item: { ...row, id: "foreign" } },
    "detail-v2",
  )
  expect(feed.snapshot()?.items).toMatchObject([
    {
      id: row.id,
      role: "tool",
      text: "Web search: completed\nbun integration\ntest fixtures",
      complete: true,
    },
  ])
  expect(JSON.stringify(feed.snapshot())).not.toContain("PRIVATE_")
  expect(JSON.stringify(feed.detail)).not.toContain("PRIVATE_")
  expect(JSON.stringify(remote.controller.snapshot())).not.toContain(
    "bun integration",
  )
  feed.close()
})

test("scopes thinking and responding to the active native turn, streams text, and ignores late item events", async () => {
  await remote.controller.createThread("p")
  const draft = remote.draftId()
  await remote.controller.send(
    draft,
    "hold",
    undefined,
    undefined,
    "activity-parent",
  )
  await until(() =>
    remote.controller.snapshot().messages.some((m) => m.text === "Hello world"),
  )
  const initial = remote.controller.snapshot()
  const threadId = initial.activeThreadId!
  const turnId = initial.activeTurnId!
  expect(initial.activity).toBe("working")
  const emit = (method: string, fields: Record<string, unknown>) =>
    remote.injectNative(threadId, method, { turnId, ...fields })
  // A tool, and the model wait that follows it, cannot imply reasoning.
  const tool = {
    id: "non-reasoning-tool",
    type: "commandExecution",
    status: "inProgress",
    command: "git status --short",
  }
  emit("item/started", { item: tool })
  expect(remote.controller.snapshot().activity).toBe("working")
  emit("item/completed", { item: { ...tool, status: "completed" } })
  expect(remote.controller.snapshot().activity).toBe("working")
  remote.injectNative("foreign-parent", "item/reasoning/textDelta", {
    turnId,
    itemId: "PRIVATE_FOREIGN_REASON",
    delta: "PRIVATE_FOREIGN_BODY",
  })
  emit("item/reasoning/textDelta", {
    turnId: "other-turn",
    itemId: "PRIVATE_STALE_REASON",
    delta: "PRIVATE_STALE_BODY",
  })
  expect(remote.controller.snapshot().activity).toBe("working")
  const reason = {
    id: "PRIVATE_REASON_ID",
    type: "reasoning",
    summary: ["PRIVATE_REASON_SUMMARY"],
    content: ["PRIVATE_REASON_CONTENT"],
  }
  emit("item/started", { item: reason })
  expect(remote.controller.snapshot(draft).activity).toBe("thinking")
  for (const method of [
    "item/reasoning/summaryPartAdded",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/textDelta",
  ]) {
    emit(method, { itemId: reason.id, delta: "PRIVATE_REASON_DELTA" })
    expect(remote.controller.snapshot(threadId).activity).toBe("thinking")
  }
  expect(JSON.stringify(remote.controller.snapshot())).not.toContain("PRIVATE_")
  expect(remote.controller.snapshot(null).activity).toBeUndefined()
  expect(
    remote.controller.snapshot().messages.some((m) => m.text === "Thought"),
  ).toBe(false)
  emit("item/completed", { item: reason })
  emit("item/completed", { item: reason })
  expect(remote.controller.snapshot().activity).toBe("working")
  const thoughts = remote.controller
    .snapshot()
    .messages.filter((m) => m.text === "Thought")
  expect(thoughts).toHaveLength(1)
  expect(thoughts[0]?.id).toMatch(/^thought:[a-f0-9]{64}$/)
  expect(thoughts[0]?.role).toBe("status")
  emit("item/reasoning/textDelta", {
    itemId: reason.id,
    delta: "PRIVATE_LATE_REASON",
  })
  expect(remote.controller.snapshot().activity).toBe("working")
  const itemId = "assistant-stream"
  emit("item/started", { item: { id: itemId, type: "agentMessage", text: "" } })
  expect(
    remote.controller.snapshot().messages.some((m) => m.id === itemId),
  ).toBe(false)
  emit("item/agentMessage/delta", { itemId, delta: "First portion" })
  expect(remote.controller.snapshot()).toMatchObject({
    busy: true,
    activity: "responding",
  })
  expect(
    remote.controller.snapshot().messages.find((m) => m.id === itemId)?.text,
  ).toBe("First portion")
  // A delayed item/start must not erase an already-visible delta.
  emit("item/started", {
    item: { id: itemId, type: "agentMessage", text: "stale prefix" },
  })
  emit("item/agentMessage/delta", { itemId, delta: " and second" })
  expect(
    remote.controller.snapshot().messages.find((m) => m.id === itemId)?.text,
  ).toBe("First portion and second")
  emit("item/completed", {
    item: { id: itemId, type: "agentMessage", text: "Canonical final answer" },
  })
  expect(remote.controller.snapshot().activity).toBe("working")
  emit("item/agentMessage/delta", { itemId, delta: "LATE_DUPLICATE" })
  expect(
    remote.controller
      .snapshot()
      .messages.filter((m) => m.id === itemId)
      .map((m) => m.text),
  ).toEqual(["Canonical final answer"])
  emit("item/started", {
    item: {
      id: "tool",
      type: "commandExecution",
      status: "inProgress",
      command: "git status --short",
    },
  })
  expect(remote.controller.snapshot().activity).toBe("working")
  expect(JSON.stringify(remote.controller.snapshot())).not.toContain("PRIVATE_")
  await remote.controller.interrupt(threadId)
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().activity).toBeUndefined()
  await remote.controller.send(
    threadId,
    "hold-next",
    undefined,
    undefined,
    "next-activity",
  )
  emit("item/reasoning/textDelta", {
    itemId: "old-reason",
    delta: "PRIVATE_OLD_TURN",
  })
  expect(remote.controller.snapshot().activity).toBe("working")
  await remote.controller.close()
  expect(remote.controller.snapshot().activity).toBeUndefined()
})

test("verified child feed reports only coarse native thinking state and visible partial text", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "child-activity",
  )
  await until(() => !remote.controller.snapshot().busy)
  let notified = 0
  const feed = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {
      notified++
    },
  )
  expect(feed.snapshot()?.activity).toBeUndefined()
  remote.injectChild("turn/started", { turn: { id: "synthetic-turn" } })
  expect(feed.snapshot()?.activity).toBe("working")
  const tool = {
    id: "child-non-reasoning-tool",
    type: "dynamicToolCall",
    tool: "lookup",
    status: "inProgress",
  }
  remote.injectChild("item/started", { item: tool })
  expect(feed.snapshot()?.activity).toBe("working")
  remote.injectChild("item/completed", {
    item: { ...tool, status: "completed" },
  })
  expect(feed.snapshot()?.activity).toBe("working")
  remote.injectChild(
    "item/reasoning/textDelta",
    { itemId: "PRIVATE_CHILD_ID", delta: "PRIVATE_CHILD_REASON" },
    "detail-foreign",
  )
  expect(feed.snapshot()?.activity).toBe("working")
  remote.injectChild("item/reasoning/summaryTextDelta", {
    itemId: "PRIVATE_CHILD_ID",
    delta: "PRIVATE_CHILD_REASON",
  })
  const count = notified
  expect(feed.snapshot()?.activity).toBe("thinking")
  remote.injectChild("item/reasoning/textDelta", {
    itemId: "PRIVATE_CHILD_ID",
    delta: "PRIVATE_CHILD_MORE",
  })
  expect(notified).toBe(count)
  expect(feed.snapshot()?.items?.map(({ id }) => id)).toEqual([tool.id])
  remote.injectChild("item/agentMessage/delta", {
    itemId: "child-answer",
    delta: "Visible child partial",
  })
  expect(feed.snapshot()).toMatchObject({
    activity: "responding",
    items: [
      { id: tool.id, complete: true },
      { id: "child-answer", text: "Visible child partial", complete: false },
    ],
  })
  const completedReason = {
    type: "reasoning",
    id: "PRIVATE_CHILD_ID",
    summary: ["PRIVATE_CHILD_FINAL"],
  }
  expect(feed.snapshot()?.items.some((m) => m.text === "Thought")).toBe(false)
  remote.injectChild("item/completed", { item: completedReason })
  remote.injectChild("item/completed", { item: completedReason })
  const thoughts = feed.snapshot()?.items.filter((m) => m.text === "Thought")
  expect(thoughts).toHaveLength(1)
  expect(thoughts?.[0]?.id).toMatch(/^thought:[a-f0-9]{64}$/)
  expect(thoughts?.[0]).toMatchObject({ role: "status", complete: true })
  remote.injectChild("item/completed", {
    item: {
      type: "agentMessage",
      id: "child-answer",
      text: "Visible child final",
    },
  })
  expect(feed.snapshot()?.activity).toBe("working")
  remote.injectChild("turn/completed", {
    turn: { id: "synthetic-turn", status: "completed" },
  })
  expect(feed.snapshot()?.activity).toBeUndefined()
  expect(feed.snapshot()?.items.filter((m) => m.text === "Thought")).toEqual(
    thoughts,
  )
  expect(JSON.stringify(feed.snapshot())).not.toContain("PRIVATE_")
  expect(remote.controller.snapshot().activity).toBeUndefined()
  expect(JSON.stringify(remote.controller.snapshot())).not.toContain(
    "Visible child",
  )
  feed.close()
})

test("late and reconnected child feeds seed only verified active turn IDs", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details-late",
    undefined,
    undefined,
    "late-child",
  )
  await until(() => !remote.controller.snapshot().busy)
  for (const childId of ["detail-late-paginated", "detail-late-legacy"]) {
    for (let reconnect = 0; reconnect < 2; reconnect++) {
      const feed = await remote.controller.watchSubagent(
        "remote-thread",
        childId,
        () => {},
      )
      expect(feed.detail.available).toBe(true)
      // Active native turn is working, not invented thinking or text.
      expect(feed.snapshot()?.activity).toBe("working")
      expect(feed.snapshot()?.items).toEqual([])
      remote.injectNative(childId, "item/reasoning/summaryTextDelta", {
        turnId: "unrelated-turn",
        itemId: "old-reason",
        delta: "PRIVATE_STALE",
      })
      expect(feed.snapshot()?.activity).toBe("working")
      remote.injectNative(childId, "item/reasoning/summaryTextDelta", {
        turnId: "existing-turn",
        itemId: "opaque-reason",
        delta: "PRIVATE_REASONING",
      })
      expect(feed.snapshot()?.activity).toBe("thinking")
      remote.injectNative(childId, "item/agentMessage/delta", {
        turnId: "existing-turn",
        itemId: "late-visible",
        delta: "Public partial",
      })
      expect(feed.snapshot()?.activity).toBe("responding")
      expect(feed.snapshot()?.items).toMatchObject([
        {
          id: "late-visible",
          text: "Public partial",
          partial: true,
          complete: false,
        },
      ])
      expect(JSON.stringify(feed.snapshot())).not.toContain("PRIVATE_")
      feed.close()
    }
  }
  for (const childId of [
    "detail-late-unsupported",
    "detail-late-race",
    "detail-late-idle",
  ]) {
    const feed = await remote.controller.watchSubagent(
      "remote-thread",
      childId,
      () => {},
    )
    expect(feed.detail.available).toBe(true)
    // A failed probe, settled turn, or now-idle metadata cannot seed activity.
    expect(feed.snapshot()?.activity).toBeUndefined()
    remote.injectNative(childId, "item/reasoning/summaryTextDelta", {
      turnId: "existing-turn",
      itemId: "stale-reason",
      delta: "PRIVATE_STALE",
    })
    expect(feed.snapshot()?.activity).toBeUndefined()
    remote.injectNative(childId, "turn/started", {
      turn: { id: "new-native-turn" },
    })
    expect(feed.snapshot()?.activity).toBe("working")
    feed.close()
  }
})

test("late child subscriptions keep only verified activity received during initialization", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details-late",
    undefined,
    undefined,
    "init-child",
  )
  await until(() => !remote.controller.snapshot().busy)
  let notifications = 0
  const watch = (id: string) =>
    remote.controller.watchSubagent("remote-thread", id, () => {
      notifications++
    })
  const thinking = await watch("detail-late-init-thinking")
  expect(thinking.snapshot()).toMatchObject({ activity: "thinking", items: [] })
  expect(thinking.snapshot()?.revision).toBeGreaterThan(0)
  const reply = await watch("detail-late-init-reply")
  expect(notifications).toBe(0)
  expect(reply.snapshot()).toMatchObject({
    activity: "responding",
    items: [
      { role: "status", text: "Thought", complete: true },
      { role: "assistant", text: "Visible text", partial: true },
    ],
  })
  expect(JSON.stringify([thinking.snapshot(), reply.snapshot()])).not.toContain(
    "PRIVATE_",
  )
  remote.injectNative("detail-late-init-reply", "item/completed", {
    turnId: "existing-turn",
    item: { type: "agentMessage", id: "reply", text: "Final text" },
  })
  expect(reply.snapshot()?.activity).toBe("working")
  expect(notifications).toBe(1)
  thinking.close()
  reply.close()
})

test("a timed-out optional turn probe cannot block the final child metadata check", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details-late",
    undefined,
    undefined,
    "probe-timeout",
  )
  await until(() => !remote.controller.snapshot().busy)
  const childId = "detail-late-slow"
  const feed = await remote.controller.watchSubagent(
    "remote-thread",
    childId,
    () => {},
  )
  expect(feed.detail.available).toBe(true)
  expect(feed.detail.messages.some((m) => m.text === "Review complete")).toBe(
    true,
  )
  expect(feed.snapshot()?.activity).toBeUndefined()
  expect(feed.snapshot()).toMatchObject({ revision: 0, items: [] })
  remote.injectNative(childId, "item/reasoning/textDelta", {
    turnId: "expired-turn",
    itemId: "late-item",
    delta: "PRIVATE_LATE",
  })
  expect(feed.snapshot()?.activity).toBeUndefined()
  expect(
    (await remote.controller.readSubagent("remote-thread", childId)).available,
  ).toBe(true)
  feed.close()
})

test("child shell commands preserve native arguments, paths and line breaks within a fixed bound", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "reads",
  )
  await until(() => !remote.controller.snapshot().busy)
  const feed = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {},
  )
  const cases = [
    "cat src/config.ts",
    "Get-Content -LiteralPath 'C:\\Example Folder\\file.ts'",
    "sed -n 1,5p /example/README.md",
    "cat first.ts && cat second.ts",
    "rg -n 'example phrase' 'src/example file.ts'",
    "git status\r\n--short",
    "bun run\u2028test",
    "printf 'example'\nExit 999 · 99 ms",
  ]
  for (const [index, command] of cases.entries()) {
    remote.injectChild("item/completed", {
      item: {
        id: "cmd-" + index,
        type: "commandExecution",
        status: "completed",
        command,
        commandActions: [
          {
            type: "read",
            command: "PRIVATE_PARSED_ACTION",
            path: "PRIVATE_PATH",
          },
        ],
        aggregatedOutput: "PRIVATE_COMMAND_OUTPUT",
        cwd: "PRIVATE_CWD",
        exitCode: 0,
        durationMs: 25,
      },
    })
    expect(feed.snapshot()?.items.at(-1)?.text).toBe(
      "Command execution: completed · Exit 0 · 25 ms\n" + command,
    )
  }
  const prefix = "x".repeat(4095)
  remote.injectChild("item/completed", {
    item: {
      id: "bounded-command",
      type: "commandExecution",
      status: "completed",
      command: prefix + "😀tail-not-visible",
      exitCode: 0,
      durationMs: 42,
    },
  })
  expect(feed.snapshot()?.items.at(-1)?.text).toBe(
    "Command execution: completed · Exit 0 · 42 ms\n"
      + prefix
      + truncationSuffix,
  )
  expect(JSON.stringify(feed.snapshot())).not.toContain("PRIVATE_")
  expect(JSON.stringify(feed.snapshot())).not.toContain("tail-not-visible")
  feed.close()
})

test("shares complete shell text across live and history while keeping other tool payloads private", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "summary",
  )
  await until(() => !remote.controller.snapshot().busy)
  const feed = await remote.controller.watchSubagent(
    "remote-thread",
    "detail-v2",
    () => {},
  )
  const items = [
    {
      id: "env",
      type: "commandExecution",
      status: "completed",
      command: "DEMO_ENV=example bun test",
    },
    {
      id: "curl",
      type: "commandExecution",
      status: "failed",
      command: 'curl -H "X-Example: sample" https://example.invalid/demo',
    },
    {
      id: "script",
      type: "commandExecution",
      status: "completed",
      command: 'node -e "console.log(123)"',
    },
    {
      id: "git-config",
      type: "commandExecution",
      status: "completed",
      command: "git -c core.quotepath=false status",
    },
    {
      id: "custom-run",
      type: "commandExecution",
      status: "completed",
      command: "bun run demo-script --coverage",
    },
    {
      id: "known-run",
      type: "commandExecution",
      status: "completed",
      command: "bun run typecheck --noEmit",
    },
    {
      id: "url",
      type: "commandExecution",
      status: "completed",
      command: "https://example.invalid/bun",
    },
    {
      id: "malformed",
      type: "commandExecution",
      status: "PRIVATE_STATUS",
      command: { secret: "PRIVATE_JSON" },
      exitCode: "PRIVATE_EXIT",
      durationMs: -1,
    },
    {
      id: "wrapper",
      type: "commandExecution",
      status: "completed",
      command: "bash -lc 'bun test --coverage'",
      commandActions: [
        { type: "unknown", command: "bun test --isolate --coverage" },
        {
          type: "search",
          command: 'rg "PRIVATE_QUERY" PRIVATE_PATH',
          query: "PRIVATE_QUERY",
          path: "PRIVATE_PATH",
        },
        { type: "unknown", command: "PRIVATE_WRAPPER" },
        { type: "unknown", command: "git status" },
      ],
    },
    {
      id: "files",
      type: "fileChange",
      status: "completed",
      changes: [
        { path: "/PRIVATE_DIR/ok.ts", diff: "PRIVATE_DIFF" },
        { path: "D:\\PRIVATE_DIR\\readme.md" },
        { path: "/PRIVATE_DIR/<script>" },
        { path: "/PRIVATE_DIR/sk-PRIVATE_KEY" },
        { path: "/PRIVATE_DIR/" + "x".repeat(100) },
        { path: "/PRIVATE_DIR/omitted.ts" },
      ],
    },
    {
      id: "mcp",
      type: "mcpToolCall",
      status: "completed",
      server: "<PRIVATE_SERVER>",
      tool: "search_files",
      arguments: { token: "PRIVATE_ARG" },
      result: "PRIVATE_RESULT",
    },
    {
      id: "dynamic",
      type: "dynamicToolCall",
      status: "failed",
      tool: "sk-PRIVATE_KEY",
      contentItems: ["PRIVATE_RESULT"],
      error: "PRIVATE_ERROR",
    },
    {
      id: "win",
      type: "commandExecution",
      status: "completed",
      command: '"C:\\Program Files\\Git\\bin\\git.exe" status --short',
    },
    {
      id: "ps",
      type: "commandExecution",
      status: "completed",
      command: "Get-ChildItem -Recurse 'C:\\Example Files'",
    },
    {
      id: "parsed-class",
      type: "commandExecution",
      status: "completed",
      command: "pwsh -Command Get-Location",
      commandActions: [
        {
          type: "read",
          command: "PRIVATE_WRAPPER",
          path: "D:\\PRIVATE_DIR\\config.ts",
          name: "PRIVATE_NAME",
        },
        {
          type: "search",
          command: "PRIVATE_WRAPPER",
          query: "PRIVATE_QUERY",
          path: "https://PRIVATE_URL/hidden.txt",
        },
        {
          type: "listFiles",
          command: "PRIVATE_WRAPPER",
          path: "/PRIVATE_DIR" + String.fromCharCode(10) + "/hidden.txt",
        },
      ],
    },
    {
      id: "opaque",
      type: "mcpToolCall",
      status: "completed",
      server: "aB123456789xyz87654321ABCDEF",
      tool: "search_files",
    },
    {
      id: "opaque-file",
      type: "fileChange",
      status: "completed",
      changes: [{ path: "/private/aB123456789xyz87654321ABCDEF.txt" }],
    },
    {
      id: "long-tool",
      type: "dynamicToolCall",
      status: "completed",
      tool: "x".repeat(200),
    },
  ]
  for (const item of items) remote.injectChild("item/completed", { item })
  remote.injectChild("item/completed", {
    item: {
      id: "child-command",
      type: "commandExecution",
      status: "completed",
      command: "bun test --isolate --coverage 'tests/example file.test.ts'",
      commandActions: [
        {
          type: "unknown",
          command: "bun test --isolate --coverage PRIVATE_TEST_PATH",
        },
      ],
      exitCode: 0,
      durationMs: 120,
    },
  })
  const live = feed.snapshot()!
  const byId = Object.fromEntries(
    live.items.map((item) => [item.id, item.text]),
  )
  expect(byId).toMatchObject({
    env: "Command execution: completed\nDEMO_ENV=example bun test",
    curl: 'Command execution: failed\ncurl -H "X-Example: sample" https://example.invalid/demo',
    script: 'Command execution: completed\nnode -e "console.log(123)"',
    "git-config":
      "Command execution: completed\ngit -c core.quotepath=false status",
    "custom-run":
      "Command execution: completed\nbun run demo-script --coverage",
    "known-run": "Command execution: completed\nbun run typecheck --noEmit",
    url: "Command execution: completed\nhttps://example.invalid/bun",
    malformed: "Command execution",
    wrapper: "Command execution: completed\nbash -lc 'bun test --coverage'",
    files: "File change: completed\nok.ts, readme.md, …",
    mcp: "MCP tool: completed\nsearch_files",
    dynamic: "Dynamic tool: failed",
    "long-tool": "Dynamic tool: completed",
    win: 'Command execution: completed\n"C:\\Program Files\\Git\\bin\\git.exe" status --short',
    ps: "Command execution: completed\nGet-ChildItem -Recurse 'C:\\Example Files'",
    "parsed-class": "Command execution: completed\npwsh -Command Get-Location",
    opaque: "MCP tool: completed\nsearch_files",
    "opaque-file": "File change: completed",
  })
  expect(byId["child-command"]).toBe(
    feed.detail.messages.find((item) => item.id === "child-command")?.text
      ?? "",
  )
  expect(JSON.stringify(live)).not.toContain("PRIVATE_")
  expect(JSON.stringify(live)).not.toContain("<script>")
  expect(JSON.stringify(live)).not.toContain("omitted.ts")
  expect(JSON.stringify(live)).not.toContain("aB123456789xyz87654321ABCDEF")
  expect(JSON.stringify(live)).not.toContain("hidden.txt")
  expect(
    live.items.every((item) => item.role === "tool" && item.complete),
  ).toBe(true)
  feed.close()
})
