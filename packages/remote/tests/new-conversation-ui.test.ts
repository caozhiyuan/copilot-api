import { expect, test } from "bun:test"
import { Window, type HTMLButtonElement } from "happy-dom"
import { act } from "react"

test("New opens a blank workspace before the draft is authorized", async () => {
  const win = new Window({ url: "https://remote.example.test" })
  const doc = win.document
  doc.body.innerHTML = '<div id="root"></div>'
  const existing = { id: "old", title: "Old title", projectId: "a" }
  const initial = {
    projects: [
      { id: "b", name: "Workspace B" },
      { id: "a", name: "A" },
    ],
    threads: [existing],
    activeThreadId: null,
    models: [],
    messages: [],
    approvals: [],
    busy: false,
    draft: null,
  }
  const old = {
    ...initial,
    activeThreadId: "old",
    messages: [{ id: "old-msg", role: "assistant", text: "Old content" }],
  }
  const draft = { id: "draft-real", title: "New conversation", projectId: "b" }
  const fresh = { ...initial, activeThreadId: draft.id, draft }
  const streams: Stream[] = []
  class Stream extends EventTarget {
    readonly url: string
    constructor(url: string) {
      super()
      this.url = url
      streams.push(this)
    }

    emit(state: object) {
      return act(async () => {
        this.dispatchEvent(
          new MessageEvent("state", { data: JSON.stringify(state) }),
        )
      })
    }

    close() {}
  }
  let permission = false
  Object.assign(win, { confirm: () => permission })
  let finish!: (reply: Response) => void
  let fail!: (reason: Error) => void
  const posts: string[] = []
  const globals = {
    window: win,
    document: doc,
    Node: win.Node,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    EventSource: Stream,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch(path: string, init: RequestInit) {
      if (path === "/api/projects/defaults")
        return Response.json({ model: null, effort: null })
      if (path === "/api/session")
        return Response.json({ authenticated: true, csrf: "test" })
      posts.push(path)
      if (path === "/api/threads/select") return Response.json(old)
      if (path === "/api/threads") {
        expect(JSON.parse(init.body as string)).toEqual({ projectId: "b" })
        expect(init.signal).toBeInstanceOf(AbortSignal)
        return new Promise<Response>((resolve, reject) => {
          finish = resolve
          fail = reject
        })
      }
      throw Error("Unexpected action: " + path)
    },
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const click = (selector: string) =>
    act(async () => doc.querySelector<HTMLButtonElement>(selector)!.click())
  const newPage = () => doc.querySelector(".workspace")?.textContent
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
    await streams.at(-1)!.emit(initial)
    await click(".thread")
    const prior = streams.at(-1)!
    await prior.emit(old)
    const input = doc.querySelector("textarea")!
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        win.HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(input, "Unsent input")
      input.dispatchEvent(new win.Event("input", { bubbles: true }))
    })
    await click(".menu-toggle")
    await click(".new-thread")
    expect(posts).toEqual(["/api/threads/select"])
    expect(doc.querySelector(".sidebar.open")).not.toBeNull()

    permission = true
    await click(".new-thread")
    await click(".new-thread")
    expect(posts).toEqual(["/api/threads/select", "/api/threads"])
    expect(doc.querySelector(".sidebar.open")).toBeNull()
    expect(doc.querySelector(".header-title")?.textContent).toContain(
      "Workspace B",
    )
    expect(newPage()).toContain("What are we working on?")
    expect(newPage()).toContain("Preparing conversation")
    expect(doc.querySelector(".workspace form")).toBeNull()
    await prior.emit(old)
    expect(newPage()).not.toContain("Old content")
    expect(doc.querySelector(".topbar")?.textContent).not.toContain("Old title")

    // A failed create must keep the still-authorized selection and its draft.
    await act(async () => fail(new TypeError("Failed to fetch")))
    expect(newPage()).toContain("Failed to fetch")
    expect(newPage()).toContain("Old content")
    expect(doc.querySelector("textarea")?.value).toBe("Unsent input")

    await click(".new-thread")
    await act(async () =>
      finish(Response.json({ ...fresh, draft: { ...draft, projectId: "a" } })),
    )
    expect(newPage()).toContain("Conversation is unavailable")
    expect(doc.querySelector("textarea")?.value).toBe("Unsent input")

    await click(".new-thread")
    await act(async () => finish(Response.json(fresh)))
    expect(newPage()).not.toContain("Preparing conversation")
    const current = streams.at(-1)!
    expect(current.url).toContain("threadId=draft-real")
    await prior.emit(old)
    expect(newPage()).not.toContain("Old content")
    expect(doc.querySelector("textarea")?.disabled).toBe(true)
    await click('[aria-label="Send"]')
    expect(posts).not.toContain("/api/messages")
    await current.emit(fresh)
    expect(doc.querySelector("textarea")?.disabled).toBe(false)
    expect(doc.querySelector("textarea")?.value).toBe("")
  } finally {
    await win.happyDOM.abort()
    for (const name of Object.keys(globals)) {
      const descriptor = previous[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
