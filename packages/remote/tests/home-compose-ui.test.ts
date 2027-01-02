import { expect, test } from "bun:test"
import { Window, type HTMLButtonElement, type HTMLElement } from "happy-dom"
import { act } from "react"
import type { Snapshot } from "../src/server/codex"

test("homepage sends directly to the selected authorized project without creating a draft early", async () => {
  const win = new Window({ url: "https://remote.example.test" })
  const doc = win.document
  doc.body.innerHTML = '<div id="root"></div>'
  const lobby: Snapshot = {
    projects: [
      { id: "a", name: "First" },
      { id: "b", name: "Second" },
    ],
    threads: [],
    activeThreadId: null,
    activeTurnId: null,
    activeModel: null,
    activeEffort: null,
    plan: false,
    fast: false,
    models: [
      {
        id: "one",
        name: "One",
        efforts: ["low"],
        images: true,
        fast: false,
        isDefault: true,
      },
      {
        id: "two",
        name: "Two",
        efforts: ["low", "high"],
        images: true,
        fast: true,
        isDefault: false,
      },
    ],
    messages: [],
    approvals: [],
    contextUsage: null,
    subagents: [],
    busy: false,
    draft: null,
    error: null,
  }
  const draft: Snapshot = {
    ...lobby,
    activeThreadId: "draft-home",
    draft: { id: "draft-home", projectId: "b", title: "New conversation" },
  }
  const streams: Stream[] = []
  class Stream extends EventTarget {
    readonly url: string
    constructor(url: string) {
      super()
      this.url = url
      streams.push(this)
    }
    readyState = 1
    emit(state: Snapshot) {
      return act(async () =>
        this.dispatchEvent(
          new MessageEvent("state", { data: JSON.stringify(state) }),
        ),
      )
    }
    close() {}
  }
  let finish!: (reply: Response) => void
  let fail!: (error: Error) => void
  const requests: Array<{ path: string; body: Record<string, unknown> }> = []
  const globals = {
    window: win,
    document: doc,
    Node: win.Node,
    FileReader: win.FileReader,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    EventSource: Stream,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch(path: string, init: RequestInit) {
      if (path === "/api/projects/defaults")
        return Response.json({ model: null, effort: null })
      if (path === "/api/session")
        return Response.json({ authenticated: true, csrf: "test" })
      requests.push({
        path,
        body: JSON.parse(init.body as string) as Record<string, unknown>,
      })
      expect(new Headers(init.headers).get("X-CSRF-Token")).toBe("test")
      return new Promise<Response>((resolve, reject) => {
        finish = resolve
        fail = reject
      })
    },
  }
  const original = Object.getOwnPropertyDescriptors(globalThis)
  const click = (selector: string) =>
    act(async () => doc.querySelector<HTMLButtonElement>(selector)!.click())
  const input = () => doc.querySelector("textarea")!
  const type = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(
        win.HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(input(), text)
      input().dispatchEvent(new win.Event("input", { bubbles: true }))
    })
  const send = () => click('[aria-label="Send"]')
  const project = () => doc.querySelector(".home-project .select-trigger")
  const chooseProject = async (index: number) => {
    await click(".home-project .select-trigger")
    await click(".home-project [role=option]:nth-child(" + index + ")")
  }
  const messages = () =>
    [...doc.querySelectorAll(".conversation article.user")].map(
      (node) => node.textContent,
    )

  try {
    for (const [name, value] of Object.entries(globals))
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value,
        writable: true,
      })
    await act(async () => {
      await import("../web/src/main")
    })
    const home = streams.at(-1)!
    await home.emit({ ...lobby, projects: [] })
    expect(input().disabled).toBe(true)
    await send()
    expect(requests).toEqual([])
    await home.emit(lobby)
    expect(project()?.textContent).toBe("First")
    expect(doc.querySelector(".home-project .new-thread")).toBeNull()
    expect(input().disabled).toBe(false)
    expect(requests).toEqual([])
    // Mock the homepage scrollport geometry. The actual Chromium regression
    // additionally checks that clipped options receive pointer events.
    let bottom = 690
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.matches(".conversation"))
        return new win.DOMRect(0, 58, 390, bottom - 58)
      if (this.matches(".home-project .select-trigger"))
        return new win.DOMRect(85, 290, 220, 44)
      if (this.matches(".home-project .select-menu"))
        return new win.DOMRect(85, 341, 220, 288)
      return new win.DOMRect()
    }
    const menu = () =>
      doc.querySelector<HTMLElement>(".home-project .select-menu")!
    await click(".home-project .select-trigger")
    expect(menu().style.top).toBe("")
    expect(menu().style.maxHeight).toBe("288px")
    bottom = 416
    await act(async () => win.dispatchEvent(new win.Event("resize")))
    expect(menu().style.top).toBe("auto")
    expect(menu().style.bottom).toBe("calc(100% + 7px)")
    expect(menu().style.maxHeight).toBe("225px")
    bottom = 590
    await act(async () => win.dispatchEvent(new win.Event("resize")))
    expect(menu().style.top).toBe("")
    expect(menu().style.bottom).toBe("")
    expect(menu().style.maxHeight).toBe("249px")
    await click(".home-project [role=option]:last-child")
    expect(project()?.textContent).toBe("Second")
    expect(
      doc.querySelector(".sidebar .project .select-trigger")?.textContent,
    ).toBe("Second")
    await click(".menu-toggle")
    await click(".sidebar .project .select-trigger")
    await click(".sidebar .project [role=option]:first-child")
    expect(project()?.textContent).toBe("First")
    await click(".menu-toggle")
    await chooseProject(2)
    await type("/goal Test")
    await send()
    expect(requests).toEqual([])
    expect(doc.querySelector(".compose [role=alert]")?.textContent).toContain(
      "Create or choose a conversation",
    )
    await type("/skills")
    await send()
    expect(requests).toEqual([])
    await type("Direct input")
    await click('[aria-label="Model"]')
    await click(".model [role=option]:last-child")
    await click('[aria-label="Reasoning"]')
    await click(".reasoning [role=option]:last-child")
    await click(".composer-tools summary")
    const plan = [
      ...doc.querySelectorAll<HTMLButtonElement>(".composer-tools button"),
    ].find((b) => b.textContent?.includes("Plan mode"))!
    await act(async () => plan.click())
    await click(".composer-tools summary")
    const fast = [
      ...doc.querySelectorAll<HTMLButtonElement>(".composer-tools button"),
    ].find((b) => b.textContent?.includes("Fast mode"))!
    await act(async () => fast.click())
    const fileInput = doc.querySelector('input[type="file"]')!
    Object.defineProperty(fileInput, "files", {
      value: [new win.File(["fixture"], "fixture.png", { type: "image/png" })],
      configurable: true,
    })
    await act(async () =>
      fileInput.dispatchEvent(new win.Event("change", { bubbles: true })),
    )
    for (
      let attempt = 0;
      attempt < 50 && !doc.querySelector(".attachments img");
      attempt++
    )
      await act(async () => Bun.sleep(10))
    const attachment = doc
      .querySelector(".attachments img")
      ?.getAttribute("src")
    expect(attachment).toStartWith("data:image/png;base64,")
    expect(requests).toEqual([])
    await send()
    await send()
    expect(requests).toEqual([
      { path: "/api/threads", body: { projectId: "b" } },
    ])
    expect(messages()).toEqual(["Direct input\n[Image]"])
    expect(input().value).toBe("")
    expect(doc.querySelector(".conversation .empty")).toBeNull()
    expect(doc.querySelector(".turn-activity")?.textContent).toBe(
      "Starting conversation…",
    )
    await home.emit(lobby)
    expect(messages()).toEqual(["Direct input\n[Image]"])
    // Creation failure has not dispatched a user message and restores all input.
    await act(async () =>
      finish(Response.json({ error: "Project check failed" }, { status: 403 })),
    )
    expect(messages()).toEqual([])
    expect(input().value).toBe("Direct input")
    expect(doc.querySelector(".attachments img")?.getAttribute("src")).toBe(
      attachment,
    )
    expect(doc.querySelector(".compose [role=alert]")?.textContent).toContain(
      "Project check failed",
    )
    await send()
    expect(requests).toHaveLength(2)
    // Another client can revoke workspace access before the creation ACK arrives.
    await home.emit({ ...lobby, projects: [lobby.projects[0]] })
    expect(messages()).toEqual([])
    await act(async () => finish(Response.json(draft)))
    expect(requests).toHaveLength(2) // no /messages from the stale authorized response
    expect(input().value).toBe("Direct input")
    expect(doc.querySelector(".compose [role=alert]")?.textContent).toContain(
      "no longer available",
    )
    await home.emit(lobby)
    await chooseProject(2)
    await send()
    expect(requests.at(-1)).toEqual({
      path: "/api/threads",
      body: { projectId: "b" },
    })
    await act(async () => finish(Response.json(draft)))
    const nativeDraftStream = streams.at(-1)!
    expect(nativeDraftStream.url).toContain("threadId=draft-home")
    const firstRequest = requests.at(-1)!
    expect(firstRequest).toMatchObject({
      path: "/api/messages",
      body: {
        threadId: "draft-home",
        text: "Direct input",
        images: [attachment],
        model: "two",
        effort: "high",
        plan: true,
        fast: true,
      },
    })
    expect(firstRequest.body.requestId).toBeString()
    expect(messages()).toEqual(["Direct input\n[Image]"])
    await home.emit(lobby)
    expect(messages()).toEqual(["Direct input\n[Image]"])
    await nativeDraftStream.emit(draft)
    await act(async () => fail(new TypeError("Transport lost after create")))
    expect(input().value).toBe("Direct input")
    expect(doc.querySelector(".attachments img")?.getAttribute("src")).toBe(
      attachment,
    )
    expect(messages()).toEqual([])
    const count = requests.length
    await send()
    expect(requests).toHaveLength(count + 1)
    expect(requests.at(-1)).toEqual(firstRequest)
    const native: Snapshot = {
      ...lobby,
      threads: [{ id: "native", projectId: "b", title: "Direct input" }],
      activeThreadId: "native",
      materializedDraftId: draft.activeThreadId,
      activeTurnId: "turn",
      busy: true,
      activity: "responding",
      messages: [
        { id: "actual-user", role: "user", text: "Direct input\n[Image]" },
      ],
    }
    await nativeDraftStream.emit(native)
    expect(messages()).toEqual(["Direct input\n[Image]"])
    await act(async () =>
      finish(
        Response.json({
          activeThreadId: "native",
          materializedDraftId: "draft-home",
        }),
      ),
    )
    await streams.at(-1)!.emit(native)
    expect(messages()).toEqual(["Direct input\n[Image]"])
    expect(input().value).toBe("")
    expect(doc.querySelector(".turn-activity")?.textContent).toBe("Responding…")
  } finally {
    await win.happyDOM.abort()
    for (const name of Object.keys(globals)) {
      const descriptor = original[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
