import { expect, test } from "bun:test"
import { resolveObjectURL } from "node:buffer"
import {
  Window,
  type HTMLButtonElement,
  type HTMLElement,
  type HTMLTextAreaElement,
} from "happy-dom"
import { act } from "react"

test("history, child activity and archive stay scoped to the selected conversation", async () => {
  const win = new Window({ url: "https://remote.example.test" })
  const doc = win.document
  let now = Date.now()
  const realNow = Date.now
  let hidden = false
  let nextTimer = 0
  const timers = new Map<number, { due: number; run: () => void }>()
  Object.defineProperty(doc, "hidden", { get: () => hidden })
  Object.assign(win, {
    setTimeout: (run: () => void, delay: number) => {
      const id = ++nextTimer
      timers.set(id, { due: now + delay, run })
      return id
    },
    clearTimeout: (id: number) => timers.delete(id),
  })
  const visibility = (value: boolean) =>
    act(async () => {
      hidden = value
      doc.dispatchEvent(new win.Event("visibilitychange"))
    })
  const advanceTime = (ms: number) =>
    act(async () => {
      now += ms
      for (const [id, timer] of [...timers])
        if (timer.due <= now && timers.delete(id)) timer.run()
    })
  doc.body.innerHTML = '<div id="root"></div>'
  const streams: Stream[] = []
  class Stream extends EventTarget {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2

    readonly url: string
    closed = false

    constructor(url: string) {
      super()
      this.url = url
      streams.push(this)
    }

    get readyState() {
      return this.closed ? Stream.CLOSED : Stream.OPEN
    }

    emit(data: object, type = "state") {
      return act(async () => {
        this.dispatchEvent(
          new MessageEvent(type, { data: JSON.stringify(data) }),
        )
      })
    }

    close() {
      this.closed = true
    }
  }

  const entry = {
    id: "saved",
    projectId: "p",
    title: "Saved thread",
    status: "systemError",
    updatedAt: 100,
    source: "cli",
  }
  const agent = {
    id: "child",
    name: "Reviewer",
    status: "running",
    model: "test",
    effort: "low",
    prompt: "Check output",
  }
  const messages = [
    { id: "1", role: "user", text: "Run check" },
    { id: "2", role: "status", text: "Thought" },
    { id: "3", role: "tool", text: "Check" },

    {
      id: "4",
      role: "assistant",
      text: "**Done** with `check`\n```ts\nlet x = 1\n```\n![Chart](chart.png) [code](src/index.ts#L2) :codex-file-citation{path=missing.md} plain.md",
    },
    {
      id: "native-image",
      role: "status",
      text: "Generated artwork",
      imageStatus: "completed",
      generatedImage: "/tmp/generated.png",
    },
  ]
  const initial = {
    projects: [
      { id: "p", name: "Project" },
      { id: "second", name: "Second workspace" },
    ],
    threads: [],
    activeThreadId: null,
    models: [
      {
        id: "model",
        name: "Model",
        efforts: ["low", "high"],
        fast: true,
        images: true,
      },
    ],
    messages: [],
    approvals: [],
    busy: false,
    draft: null,
  }
  const selected = {
    ...initial,
    threads: [entry],
    activeThreadId: entry.id,
    activeModel: "configured",
    activeEffort: "high",
    messages,
    contextUsage: { usedTokens: 1234, windowTokens: 10000 },
    subagents: [
      agent,
      { ...agent, id: "other", name: "Other", status: "completed" },
    ],
  }
  const calls: string[] = []
  let wrongPreview = false
  let diffFailed = false
  let revision = 1
  let acknowledge!: (response: Response) => void
  const archiveReply = new Promise<Response>((resolve) => {
    acknowledge = resolve
  })
  const sends: { requestId: string; threadId: string; text: string }[] = []
  let failSend!: (reason: Error) => void
  const pendingSend = new Promise<Response>((_, reject) => {
    failSend = reject
  })
  const globals = {
    window: win,
    document: doc,
    Node: win.Node,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    EventSource: Stream,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (path: string, init: RequestInit) => {
      if (path === "/api/projects/defaults")
        return Response.json({ model: null, effort: null })
      calls.push(path)
      switch (path) {
        case "/api/session":
          return Response.json({ authenticated: true, csrf: "test" })
        case "/api/preview": {
          if (typeof init.body !== "string") throw new Error("Missing path")
          const body = JSON.parse(init.body) as {
            projectId: string
            path: string
          }
          expect(body.projectId).toBe("p")
          expect(body).toMatchObject({
            threadId: "saved",
            messageId:
              body.path === "/tmp/generated.png" ? "native-image" : "4",
          })
          if (body.path === "src/index.ts")
            expect(body).toMatchObject({ history: true })
          if (body.path === "missing.md")
            expect(body).toMatchObject({ childId: "child" })
          expect(init.method).toBe("POST")
          expect(new Headers(init.headers).get("X-CSRF-Token")).toBe("test")
          if (body.path === "chart.png" || body.path === "/tmp/generated.png")
            return new Response(new Uint8Array([137, 80, 78, 71]), {
              headers: { "Content-Type": "image/png" },
            })
          if (body.path === "src/index.ts")
            return new Response("first\n<b>second</b>\nthird")
          return new Response(null, { status: 404 })
        }
        case "/api/diff":
          if (typeof init.body !== "string") throw new Error("Missing body")
          expect(JSON.parse(init.body)).toEqual({
            threadId: "saved",
            messageId: "complete",
          })
          return diffFailed ?
              Response.json({}, { status: 409 })
            : Response.json({
                revision,
                diff:
                  revision === 1 ?
                    "--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-before\n+<img onerror=bad>"
                  : "@@ -0,0 +1 @@\n+updated",
              })
        case "/api/history/list":
          return Response.json({
            entries: [entry],
            nextCursor:
              typeof init.body === "string" && init.body.includes("cursor") ?
                null
              : "next",
          })
        case "/api/history/view":
          return Response.json({
            entry: wrongPreview ? { ...entry, projectId: "wrong" } : entry,
            messages,
          })
        case "/api/takeover":
          if (typeof init.body !== "string") throw new Error("Missing body")
          expect(JSON.parse(init.body)).toEqual({
            threadId: entry.id,
            expectedTurnId: "external",
          })
          return new Response(null, { status: 204 })
        case "/api/messages":
          sends.push(JSON.parse(init.body as string) as (typeof sends)[number])
          return sends.length === 1 ?
              pendingSend
            : new Response(null, { status: 204 })
        case "/api/answers":
          return Response.json(selected)
        case "/api/history/resume":
          return Response.json(selected)
        case "/api/threads/pin":
          return Response.json(initial)
        case "/api/threads/remove":
          return Response.json({ ...initial, threads: [entry] })
        case "/api/threads/archive":
          return archiveReply
        default:
          return Response.json({}, { status: 404 })
      }
    },
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const click = (selector: string) =>
    act(async () => {
      const node = doc.querySelector<HTMLElement>(selector)
      if (!node) throw new Error("Missing control " + selector)
      node.click()
    })
  try {
    Date.now = () => now
    for (const [name, value] of Object.entries(globals))
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value,
        writable: true,
      })
    await act(async () => {
      await import("../web/src/main")
    })
    const lobby = streams.at(-1)!
    await lobby.emit(initial)
    await click(".project .select-trigger")
    await click(".project [role=option]:last-child")
    expect(
      doc.querySelector(".project .select-trigger")?.textContent,
    ).toContain("Second workspace")
    await click(".project .select-trigger")
    await click(".project [role=option]:first-child")
    expect(doc.querySelector(".project .select-trigger")?.textContent).toBe(
      "Project",
    )
    await click(".history-entry-button")
    await click(".history-more")
    expect(doc.querySelectorAll(".history-row")).toHaveLength(1)
    expect(doc.querySelector(".history-reported-error")?.textContent).toContain(
      "Previous error",
    )
    await click(".history-view")
    expect(doc.querySelector(".history-preview code")?.textContent).toBe(
      "check",
    )
    expect(calls).not.toContain("/api/history/resume")
    expect(calls).not.toContain("/api/preview")
    await click('.history-preview [title="src/index.ts#L2"]')
    expect(doc.querySelector(".file-text mark")?.textContent).toBe(
      "<b>second</b>",
    )
    expect(doc.querySelector(".file-text b")).toBeNull()
    expect(doc.querySelector(".file-text span")?.textContent).toBe("1\n2\n3")
    await act(async () => {
      doc.querySelector(".file-dialog")!.dispatchEvent(new win.Event("cancel"))
    })
    expect(doc.querySelector(".file-dialog")).toBeNull()
    expect(doc.querySelector(".history-preview")).not.toBeNull()
    await click('.history-preview [title="/tmp/generated.png"]')
    expect(
      doc.querySelector(".file-view img")?.getAttribute("src"),
    ).toStartWith("blob:")
    await click('[aria-label="Close preview"]')
    wrongPreview = true
    await click(".history-preview-actions button:last-child")
    expect(doc.querySelector(".history-preview code")).toBeNull()
    expect(doc.querySelector(".history-preview [role=alert]")).not.toBeNull()
    await click(".history-preview-actions button:first-child")
    await click(".history-resume")
    await click(".history-confirmation .dialog-cancel")
    await click(".history-resume")
    await click(".history-confirmation .primary")
    let parent = streams.at(-1)!
    await parent.emit(selected)
    const input = doc.querySelector("textarea")!
    const setInput = Object.getOwnPropertyDescriptor(
      win.HTMLTextAreaElement.prototype,
      "value",
    )?.set?.bind(input)
    expect(setInput).toBeDefined()
    // Keep edits made inside the dialog, not just the initial /goal command.
    await act(async () => {
      setInput!("/goal Initial")
      input.dispatchEvent(new win.Event("input", { bubbles: true }))
    })
    await click('[aria-label="Send"]')
    const objective = doc.querySelector<HTMLTextAreaElement>(
      ".goal-dialog textarea",
    )!
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        win.HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(objective, "Edited objective")
      objective.dispatchEvent(new win.Event("input", { bubbles: true }))
    })
    const startGoal = doc.querySelector<HTMLButtonElement>(
      ".goal-dialog .primary",
    )!
    expect(startGoal.disabled).toBe(false)
    await visibility(true)
    await advanceTime(60_000)
    await visibility(false)
    expect(objective.isConnected).toBe(true)
    expect(startGoal.disabled).toBe(true)
    await act(async () => {
      startGoal.form!.dispatchEvent(
        new win.Event("submit", { bubbles: true, cancelable: true }),
      )
    })
    expect(calls).not.toContain("/api/goal")
    await parent.emit({}, "heartbeat")
    expect(objective.value).toBe("Edited objective")
    expect(startGoal.disabled).toBe(false)
    await click(".goal-dialog > button")
    await act(async () => {
      setInput!("Continue the existing task")
      input.dispatchEvent(new win.Event("input", { bubbles: true }))
    })
    await click('[aria-label="Send"]')
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({
      threadId: "saved",
      text: "Continue the existing task",
    })
    expect(sends[0].requestId).toBeString()
    expect(input.disabled).toBe(true)
    // The network can change while native EventSource still reports OPEN.
    // Reconnect the same view without cancelling or replaying a pending send.
    const disconnected = parent
    expect(disconnected.readyState).toBe(Stream.OPEN)
    await act(async () => win.dispatchEvent(new win.Event("online")))
    expect(disconnected.closed).toBe(true)
    parent = streams.at(-1)!
    expect(parent).not.toBe(disconnected)
    expect(parent.url).toBe(disconnected.url)
    // A stale full snapshot on the previous transport must never clear the
    // active selection, pending request ID or the user's composer draft.
    await disconnected.emit(initial)
    expect(doc.querySelector(".header-title h1")?.textContent).toBe(
      "Saved thread",
    )
    expect(input.value).toBe("Continue the existing task")
    await parent.emit({
      ...selected,
      messages: [
        ...messages,
        { id: "new", role: "assistant", text: "Fresh snapshot" },
      ],
    })
    expect(doc.querySelector(".conversation")?.textContent).toContain(
      "Fresh snapshot",
    )
    expect(doc.querySelector(".header-title h1")?.textContent).toBe(
      "Saved thread",
    )
    expect(input.value).toBe("Continue the existing task")
    expect(input.disabled).toBe(true)
    expect(sends).toHaveLength(1)
    await act(async () => failSend(new TypeError("Transport lost")))
    expect(input.disabled).toBe(false)
    expect(input.value).toBe("Continue the existing task")
    expect(sends).toHaveLength(1)
    // An explicit user retry must retain the same deduplication request ID.
    await click('[aria-label="Send"]')
    expect(sends).toHaveLength(2)
    expect(sends[1]).toEqual(sends[0])
    expect(input.value).toBe("")

    // The old turn has ended. A brief trip to the background does not make
    // the native stream report CLOSED. The next POST can succeed before its
    // silent SSE connection is detected; only a fresh stream can show progress.
    await parent.emit(selected)
    await visibility(true)
    await advanceTime(10_000)
    await visibility(false)
    expect(input.disabled).toBe(false)
    await act(async () => {
      setInput!("Run the command after resuming")
      input.dispatchEvent(new win.Event("input", { bubbles: true }))
    })
    await click('[aria-label="Send"]')
    expect(sends).toHaveLength(3)
    expect(input.value).toBe("")
    expect(parent.readyState).toBe(Stream.OPEN)
    const silent = parent
    await advanceTime(35_000)
    expect(silent.closed).toBe(true)
    parent = streams.at(-1)!
    expect(parent).not.toBe(silent)
    expect(parent.url).toBe(silent.url)
    const tool = {
      id: "next-tool",
      role: "tool",
      text: "Command execution: in progress",
    }
    await parent.emit({
      ...selected,
      busy: true,
      activeTurnId: "next-turn",
      messages: [...messages, tool],
    })
    expect(
      doc.querySelector(".conversation .message.tool:last-child")?.textContent,
    ).toContain(tool.text)
    await parent.emit(
      {
        threadId: entry.id,
        sequence: 1,
        messages: [
          {
            index: messages.length,
            message: { ...tool, text: "Command execution: completed" },
          },
        ],
      },
      "patch",
    )
    expect(doc.querySelector(".conversation")?.textContent).toContain(
      "Command execution: completed",
    )
    expect(doc.querySelector(".header-title h1")?.textContent).toBe(
      "Saved thread",
    )
    expect(sends).toHaveLength(3)
    const withDiff = {
      ...selected,
      messages: [
        ...messages,
        { id: "complete", role: "status", text: "Turn completed" },
      ],
      diffMessageIds: ["complete"],
    }
    const summary = {
      messageId: "complete",
      files: 1,
      added: 1,
      removed: 1,
      revision,
    }
    await parent.emit({ ...selected, busy: true, activity: "thinking" })
    expect(
      doc.querySelector(".conversation")?.lastElementChild?.textContent,
    ).toBe("Thinking…")
    await parent.emit({
      ...selected,
      busy: true,
      activity: "thinking",
      diffSummaries: [{ ...summary, live: true }],
    })
    const liveDiffRow = doc.querySelector(".diff-trigger")?.closest("article")
    expect(liveDiffRow?.previousElementSibling?.textContent).toBe("Thinking…")
    await parent.emit({
      ...selected,
      busy: true,
      activity: "responding",
      diffSummaries: [{ ...summary, live: true }],
    })
    expect(doc.querySelector(".diff-trigger")?.closest("article")).toBe(
      liveDiffRow,
    )
    expect(liveDiffRow?.previousElementSibling?.textContent).toBe("Responding…")
    await parent.emit({
      ...selected,
      busy: true,
      messages: [
        ...messages,
        { id: "finished-thought", role: "status", text: "Thought" },
      ],
      diffSummaries: [{ ...summary, live: true }],
    })
    expect(doc.querySelector(".diff-trigger")?.closest("article")).toBe(
      liveDiffRow,
    )
    expect(liveDiffRow?.previousElementSibling?.textContent).toBe("Thought")
    expect(doc.querySelector(".turn-activity")).toBeNull()
    await parent.emit({
      ...selected,
      busy: true,
      activity: "thinking",
      diffSummaries: [{ ...summary, live: true }],
      approvals: [
        {
          id: "pending",
          threadId: entry.id,
          kind: "command",
          description: "Run check",
        },
      ],
    })
    expect(doc.querySelector(".turn-activity")).toBeNull()
    expect(liveDiffRow?.nextElementSibling?.className).toBe("approval")
    expect(doc.querySelector(".diff-trigger")?.textContent).toContain(
      "1 file changed",
    )
    expect(calls).not.toContain("/api/diff")
    await parent.emit({
      ...selected,
      busy: true,
      diffSummaries: [{ ...summary, live: true }],
    })
    await click('.conversation [title="chart.png"]')
    const url = doc.querySelector(".file-view img")?.getAttribute("src")
    expect(url).toStartWith("blob:")
    await click(".file-dialog header button")
    expect(doc.querySelector(".file-view img.original")).not.toBeNull()
    await click('[aria-label="Close preview"]')
    expect(doc.querySelector(".file-dialog")).toBeNull()
    expect(resolveObjectURL(url!)).toBeUndefined()
    await click('.conversation [title="/tmp/generated.png"]')
    const generatedUrl = doc
      .querySelector(".file-view img")
      ?.getAttribute("src")
    expect(generatedUrl).toStartWith("blob:")
    const running = {
      ...selected,
      busy: true,
      diffSummaries: [{ ...summary, live: true }],
    }
    await parent.emit({
      ...running,
      messages: messages.map((message) =>
        message.id === "native-image" ?
          { ...message, imageStatus: "failed" }
        : message,
      ),
    })
    expect(doc.querySelector(".file-dialog")).toBeNull()
    expect(resolveObjectURL(generatedUrl!)).toBeUndefined()
    expect(
      doc.querySelector('.conversation [title="/tmp/generated.png"]'),
    ).toBeNull()
    await parent.emit(running)
    expect(doc.querySelector(".file-dialog")).toBeNull()
    await click(".diff-trigger")
    expect(doc.querySelector(".diff-file summary")?.textContent).toContain(
      "app.ts",
    )
    expect(doc.querySelector(".diff-file pre .added")?.textContent).toContain(
      "<img onerror=bad>",
    )
    expect(doc.querySelector(".diff-file img")).toBeNull()
    expect(doc.querySelector(".diff-file pre .removed")?.textContent).toContain(
      "-before",
    )
    const dialog = doc.querySelector(".diff-dialog")
    // StrictMode repeats mount effects. New revisions must not trigger reads.
    const diffReads = () => calls.filter((path) => path === "/api/diff").length
    const initialReads = diffReads()
    revision++
    const updated = { ...summary, files: 2, added: 3, revision }
    await parent.emit({
      ...selected,
      busy: true,
      diffSummaries: [{ ...updated, live: true }],
    })
    expect(doc.querySelector(".diff-trigger")?.textContent).toContain(
      "2 files changed",
    )
    expect(doc.querySelector(".diff-trigger .added")?.textContent).toBe("+3")
    expect(doc.querySelector(".diff-refresh")).not.toBeNull()
    expect(doc.querySelector(".diff-file pre")?.textContent).toContain(
      "-before",
    )
    expect(diffReads()).toBe(initialReads)
    await parent.emit({ ...withDiff, diffSummaries: [updated] })
    expect(doc.querySelector(".diff-trigger")?.closest("article")).toBe(
      liveDiffRow,
    )
    expect(doc.querySelector(".diff-dialog")).toBe(dialog)
    expect(doc.querySelectorAll(".diff-trigger")).toHaveLength(1)
    await click(".diff-refresh")
    expect(diffReads()).toBe(initialReads + 1)
    expect(doc.querySelector(".diff-file pre")?.textContent).toContain(
      "+updated",
    )
    expect(doc.querySelector(".diff-refresh")).toBeNull()
    await click('[aria-label="Close changes"]')
    expect(doc.querySelector(".diff-dialog")).toBeNull()
    diffFailed = true
    await click(".diff-trigger")
    expect(doc.querySelector(".diff-dialog [role=alert]")).not.toBeNull()
    await parent.emit(selected)
    expect(doc.querySelector(".diff-dialog")).toBeNull()
    expect(parent.url).toBe("/api/events?threadId=saved&patch=1")
    expect(lobby.closed).toBe(true)
    const observing = {
      ...selected,
      busy: true,
      sharedDaemon: true,
      takeoverTurnId: "external",
    }
    await parent.emit(observing)
    expect(doc.querySelector(".stop-action")).toBeNull()
    await click(".takeover")
    expect(calls.at(-1)).toBe("/api/takeover")
    await parent.emit({ ...selected, busy: true, activeTurnId: "external" })
    expect(doc.querySelector(".takeover")).toBeNull()
    expect(doc.querySelector(".stop-action")).not.toBeNull()
    await parent.emit({ ...observing, compacting: true })
    expect(doc.querySelector(".takeover")).toBeNull()
    expect(doc.querySelector(".stop-action")).toBeNull()
    await parent.emit(selected)
    await lobby.emit(initial)
    expect(doc.querySelector(".conversation pre code")?.textContent).toBe(
      "let x = 1",
    )
    expect(doc.querySelector(".context-usage")?.textContent).toContain("1,234")
    await click(".model .select-trigger")
    await click(".model [role=option]:last-child")
    expect(
      doc.querySelector(".reasoning .select-trigger")?.textContent,
    ).toContain("high")
    await click(".reasoning .select-trigger")
    await click(".reasoning [role=option]:last-child")
    await click(".composer-tools button:nth-child(2)")
    await click(".composer-tools button:nth-child(3)")
    await click('[aria-label="Turn off Plan mode"]')
    await click('[aria-label="Turn off Fast mode"]')

    await parent.emit({
      ...selected,
      approvals: [
        {
          id: "ask",
          threadId: entry.id,
          questions: [
            {
              id: "q",
              question: "Continue?",
              options: [{ label: "Yes", description: "Run the check" }],
            },
          ],
        },
        {
          id: "foreign",
          threadId: "another",
          description: "Unrelated request",
        },
      ],
    })
    expect(doc.body.textContent).not.toContain("Unrelated request")
    await click(".questions input")
    await click(".questions button")
    expect(calls).toContain("/api/answers")
    await parent.emit(selected)
    expect(doc.querySelector(".subagent-row .context-usage")).toBeNull()
    const contextAgent = {
      ...agent,
      contextUsage: { usedTokens: 35000, windowTokens: 400000 },
    }
    const contextState = {
      ...selected,
      subagents: [contextAgent, selected.subagents[1]],
    }
    const beforeContext = streams.length
    await parent.emit(contextState)
    const childContext = doc.querySelector(".subagent-row .context-usage")
    expect(childContext?.textContent).toContain("Context 35K / 400K")
    expect(childContext?.getAttribute("title")).toContain("35,000 of 400,000")
    expect(doc.querySelectorAll(".subagent-row .context-usage")).toHaveLength(1)
    expect(streams).toHaveLength(beforeContext)

    await parent.emit({
      ...contextState,
      messages: [
        ...messages,
        {
          id: "agent-row",
          role: "tool",
          text: "Started agent",
          agentActivity: "terminal",
          agentId: "child",
          agentLabel: "old-name",
        },
        {
          id: "unknown-agent-row",
          role: "tool",
          text: "Completed agent",
          agentActivity: "terminal",
          agentId: "unknown-child",
          agentLabel: "Unknown child",
        },
        {
          id: "multi-agent-wait",
          role: "tool",
          text: "Waited (3 agents)",
          agentActivity: "terminal",
          agentIds: ["child", "other", "unknown-child"],
          agentLabel: "child, other, unknown-",
        },
      ],
    })
    expect(
      doc.querySelector('[aria-label="Read Reviewer activity details"]')
        ?.textContent,
    ).toBe("Reviewer")
    expect(doc.querySelector(".conversation")?.textContent).not.toContain(
      "old-name",
    )
    expect(doc.querySelector(".conversation")?.textContent).toContain(
      "Unknown child",
    )
    expect(
      doc.querySelector('[aria-label="Read Unknown child activity details"]'),
    ).toBeNull()
    expect(
      doc.querySelector('[aria-label="Read Other activity details"]')
        ?.textContent,
    ).toBe("Other")
    expect(
      doc.querySelectorAll('[aria-label="Read Reviewer activity details"]'),
    ).toHaveLength(2)
    await click('[aria-label="Read Reviewer activity details"]')
    const child = streams.at(-1)!
    expect(child.url).toContain("parentThreadId=saved&childId=child&patch=1")
    await child.emit(
      { parentThreadId: entry.id, agent, available: true, messages },
      "detail",
    )
    const activity = {
      parentThreadId: entry.id,
      childId: agent.id,
      revision: 1,
      settled: 0,
      activity: "responding",
      items: [
        {
          id: "5",
          role: "assistant",
          text: "Child response",
          revision: 1,
          partial: true,
          complete: false,
        },
      ],
    }
    await child.emit(activity, "activity")
    expect(
      doc.querySelector(".subagent-detail-meta .context-usage")?.textContent,
    ).toContain("Context 35K / 400K")
    const beforeUsageUpdate = streams.length
    await parent.emit({
      ...contextState,
      subagents: [
        {
          ...contextAgent,
          contextUsage: { usedTokens: 12000, windowTokens: null },
        },
        selected.subagents[1],
      ],
    })
    const liveContext = doc.querySelector(
      ".subagent-detail-meta .context-usage",
    )
    expect(liveContext?.textContent).toContain("Context 12K")
    expect(liveContext?.getAttribute("title")).toContain(
      "Context window not reported",
    )
    expect(streams).toHaveLength(beforeUsageUpdate)
    expect(doc.querySelector(".subagent-detail-dialog")?.textContent).toContain(
      "Child response",
    )
    await click('.subagent-detail-dialog [title="/tmp/generated.png"]')
    expect(
      doc.querySelector(".file-view img")?.getAttribute("src"),
    ).toStartWith("blob:")
    await click('[aria-label="Close preview"]')
    await click('.subagent-detail-dialog [title="missing.md"]')
    expect(doc.querySelector(".file-view [role=alert]")?.textContent).toContain(
      "Preview unavailable",
    )
    await click('[aria-label="Close preview"]')
    expect(doc.querySelector(".subagent-detail-dialog")?.textContent).toContain(
      "Child response",
    )
    expect(doc.querySelector(".conversation")?.textContent).not.toContain(
      "Child response",
    )
    await child.emit(
      {
        ...activity,
        baseRevision: 1,
        revision: 3,
        items: [
          {
            id: "5",
            role: "assistant",
            partial: true,
            complete: false,
            revision: 3,
            offset: 14,
            append: " streamed",
          },
        ],
      },
      "patch",
    )
    expect(doc.querySelector(".subagent-detail-dialog")?.textContent).toContain(
      "Child response streamed",
    )
    await child.emit(
      { ...activity, parentThreadId: "wrong", revision: 2 },
      "activity",
    )
    expect(child.closed).toBe(true)
    expect(doc.querySelector(".subagent-detail-dialog")).toBeNull()
    const activeGoal = {
      ...entry,
      busy: true,
      goalActive: true,
      removalBlocked: true,
    }
    await parent.emit({ ...selected, threads: [activeGoal] })
    await click(".thread-more")
    expect(
      doc
        .querySelector<HTMLElement>(".recent-remove")
        ?.hasAttribute("disabled"),
    ).toBe(true)
    expect(
      doc
        .querySelector<HTMLElement>(".recent-archive")
        ?.hasAttribute("disabled"),
    ).toBe(true)
    await click(".recent-pin")
    expect(calls.at(-1)).toBe("/api/threads/pin")
    await parent.emit({
      ...selected,
      threads: [{ ...activeGoal, pinned: true }],
    })
    expect(doc.querySelector(".thread-pin")).not.toBeNull()
    await click(".thread-more")
    expect(doc.querySelector(".recent-pin")?.textContent).toContain(
      "Unpin conversation",
    )
    await click(".recent-pin")
    expect(calls.at(-1)).toBe("/api/threads/pin")
    await parent.emit(selected)
    const other = { ...entry, id: "other-recent", title: "Other recent" }
    await parent.emit({ ...selected, threads: [entry, other] })
    await click('[aria-label="Conversation actions for Other recent"]')
    expect(doc.querySelector(".recent-actions")).not.toBeNull()
    await click(".recent-remove")
    expect(calls.at(-1)).toBe("/api/threads/remove")
    expect(doc.querySelector(".archive-dialog")).toBeNull()
    await parent.emit(selected)
    expect(doc.querySelector(".recent-notice")?.textContent).toContain(
      "Removed from recents",
    )
    expect(doc.querySelector(".conversation")?.textContent).toContain("Done")
    await click(".thread-more")
    await click(".recent-archive")
    await click(".archive-dialog .dialog-cancel")
    expect(calls).not.toContain("/api/threads/archive")
    await click(".thread-more")
    await click(".recent-archive")
    await click(".archive-dialog .primary")
    // SSE can remove the archived thread before the HTTP response arrives.
    await parent.emit(initial)
    await streams.at(-1)!.emit(initial)
    await act(async () => acknowledge(Response.json(initial)))
    expect(doc.querySelector(".archive-dialog")).toBeNull()
    expect(parent.closed).toBe(true)
    await parent.emit(selected)
    await child.emit(activity, "activity")
    await streams.at(-1)!.emit(selected)
    expect(doc.querySelector("textarea")?.disabled).toBe(true)
    expect(doc.body.textContent).not.toContain("Child response")
    expect(doc.body.textContent).not.toContain("Saved thread")
    expect(
      calls.filter((path) => path === "/api/threads/archive"),
    ).toHaveLength(1)
  } finally {
    Date.now = realNow
    await win.happyDOM.abort()
    for (const name of Object.keys(globals)) {
      const descriptor = previous[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
