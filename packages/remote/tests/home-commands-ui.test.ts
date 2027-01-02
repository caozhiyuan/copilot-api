import { expect, mock, test } from "bun:test"
import {
  Window,
  type HTMLButtonElement,
  type HTMLTextAreaElement,
} from "happy-dom"
import { act } from "react"
import type { Snapshot } from "../src/server/codex"

test("homepage commands discover only project skills and start one authorized Goal on confirmation", async () => {
  const win = new Window({ url: "https://remote.example.test" })
  const confirm = mock((_question: string) => true)
  Object.defineProperty(win, "confirm", { value: confirm })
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
        id: "m",
        name: "Model",
        efforts: ["low", "high"],
        images: true,
        fast: true,
        isDefault: true,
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
  const promoted: Snapshot = {
    ...lobby,
    activeThreadId: "native",
    threads: [{ id: "native", projectId: "b", title: "New conversation" }],
    materializedDraftId: "draft-home",
  }
  const skill = {
    id: "a".repeat(64),
    name: "review",
    description: "Review code",
  }
  const streams: Stream[] = []
  class Stream extends EventTarget {
    readyState = 1
    readonly url: string
    constructor(url: string) {
      super()
      this.url = url
      streams.push(this)
    }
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
  const requests: Array<{ path: string; body: Record<string, unknown> }> = []
  const globals = {
    window: win,
    document: doc,
    Node: win.Node,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    EventSource: Stream,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch(path: string, init: RequestInit) {
      if (path === "/api/session")
        return Response.json({ authenticated: true, csrf: "test" })
      if (path === "/api/projects/defaults")
        return Response.json({ model: null, effort: null })
      expect(new Headers(init.headers).get("X-CSRF-Token")).toBe("test")
      requests.push({
        path,
        body: JSON.parse(init.body as string) as Record<string, unknown>,
      })
      return new Promise<Response>((resolve) => {
        finish = resolve
      })
    },
  }
  const original = Object.getOwnPropertyDescriptors(globalThis)
  const click = (selector: string) =>
    act(async () => doc.querySelector<HTMLButtonElement>(selector)!.click())
  const input = () =>
    doc.querySelector<HTMLTextAreaElement>(".compose > form textarea")!
  const type = (text: string, target = input(), cursor = text.length) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(
        win.HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(target, text)
      target.setSelectionRange(cursor, cursor)
      target.dispatchEvent(new win.Event("input", { bubbles: true }))
    })
  const send = () => click('[aria-label="Send"]')
  const chooseProject = async (index: number) => {
    await click(".home-project .select-trigger")
    await click(".home-project [role=option]:nth-child(" + index + ")")
  }
  const goalInput = () =>
    doc.querySelector<HTMLTextAreaElement>(".goal-dialog textarea")!
  const startGoal = () => click(".goal-dialog .primary")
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
    await home.emit(lobby)
    await type("/")
    expect(doc.querySelectorAll(".slash-options button")).toHaveLength(2)
    await click(".slash-options button:first-child")
    expect(requests.at(-1)).toEqual({
      path: "/api/skills/list",
      body: { projectId: "a" },
    })
    await act(async () => finish(Response.json({ skills: [skill] })))
    await click(".skill-results li button")
    expect(input().value).toBe("$review ")
    expect(doc.querySelector(".selected-skill")).not.toBeNull()
    const prefix = "echo $review\n"
    await type(prefix + "$review ", input(), prefix.length)
    await type(prefix + "$review explain echo $review here")
    expect(doc.querySelector(".selected-skill")).not.toBeNull()
    expect(requests.every((r) => r.path === "/api/skills/list")).toBe(true)
    await chooseProject(2)
    expect(doc.querySelector(".selected-skill")).toBeNull()
    expect(input().value).toBe(prefix + " explain echo $review here")
    await type("$")
    await act(async () => finish(Response.json({ skills: [skill] })))
    await click(".skill-results li button")
    await type("$review echo $review here")
    await type("echo $review here", input(), 0)
    expect(doc.querySelector(".selected-skill")).toBeNull()
    expect(input().value).toBe("echo $review here")
    await type("$")
    expect(doc.querySelector(".skill-dialog")).not.toBeNull()
    expect(requests.at(-1)).toEqual({
      path: "/api/skills/list",
      body: { projectId: "b" },
    })
    // Revocation causes the old request and modal to be discarded.
    await home.emit({ ...lobby, projects: [lobby.projects[0]] })
    await act(async () => finish(Response.json({ skills: [skill] })))
    expect(doc.querySelector(".skill-dialog")).toBeNull()
    await home.emit(lobby)
    await chooseProject(2)
    await type("/skills")
    await send()
    await click('[aria-label="Close skills"]')
    await act(async () => finish(Response.json({ skills: [skill] })))
    expect(input().value).toBe("/skills")
    expect(doc.querySelector(".skill-dialog")).toBeNull()
    await type("/goal Initial")
    await send()
    expect(goalInput().value).toBe("Initial")
    await type("Edited objective", goalInput())
    await click(".goal-dialog > button")
    expect(requests.every((r) => r.path === "/api/skills/list")).toBe(true)
    await click('[aria-label="Model"]')
    await click(".model [role=option]:last-child")
    await click('[aria-label="Reasoning"]')
    await click(".reasoning [role=option]:last-child")
    await click(".composer-tools summary")
    await click(".composer-tools button:nth-child(2)")
    await type("/goal Test")
    await send()
    expect(
      doc.querySelector<HTMLButtonElement>(".goal-dialog .primary")!.disabled,
    ).toBe(true)
    await startGoal()
    expect(requests.every((r) => r.path === "/api/skills/list")).toBe(true)
    await click(".goal-dialog > button")
    await click('[aria-label="Turn off Plan mode"]')
    await click(".composer-tools summary")
    await click(".composer-tools button:nth-child(3)")
    await type("/goal Initial")
    await send()
    await type("Edited objective", goalInput())
    await startGoal()
    await startGoal()
    expect(requests.filter((r) => r.path === "/api/threads")).toHaveLength(1)
    await act(async () =>
      finish(Response.json({ error: "Project check failed" }, { status: 403 })),
    )
    expect(goalInput().value).toBe("Edited objective")
    expect(input().value).toBe("/goal Initial")
    await startGoal()
    expect(requests.at(-1)).toEqual({
      path: "/api/threads",
      body: { projectId: "b" },
    })
    await act(async () =>
      doc
        .querySelector(".goal-dialog")!
        .dispatchEvent(new win.Event("cancel", { cancelable: true })),
    )
    expect(goalInput().value).toBe("Edited objective")
    await home.emit({ ...lobby, projects: [lobby.projects[0]] })
    await act(async () => finish(Response.json(draft)))
    expect(doc.querySelector(".goal-dialog")).toBeNull()
    expect(requests.every((r) => r.path !== "/api/goal")).toBe(true)
    await home.emit(lobby)
    await chooseProject(2)
    await type("/goal Edited objective")
    await send()
    await startGoal()
    await act(async () => finish(Response.json(draft)))
    const dispatch = requests.at(-1)!
    expect(dispatch).toMatchObject({
      path: "/api/goal",
      body: {
        threadId: "draft-home",
        change: "create",
        objective: "Edited objective",
        model: "m",
        effort: "high",
        plan: false,
        fast: true,
      },
    })
    expect(dispatch.body.requestId).toBeString()
    const draftStream = streams.at(-1)!
    await draftStream.emit(draft)
    await draftStream.emit(promoted)
    expect(goalInput().value).toBe("Edited objective")
    expect(input().value).toBe("/goal Edited objective")
    await draftStream.emit(draft)
    await act(async () =>
      finish(Response.json({ error: "Goal unavailable" }, { status: 409 })),
    )
    expect(goalInput().value).toBe("Edited objective")
    await startGoal()
    expect(requests.at(-1)).toEqual(dispatch) // same authorized draft and goal request ID
    await act(async () =>
      finish(
        Response.json(
          { error: "Delivery uncertain", code: "dispatch_unknown" },
          { status: 409 },
        ),
      ),
    )
    confirm.mockReturnValueOnce(false)
    await startGoal()
    expect(requests.at(-1)).toEqual(dispatch)
    await startGoal()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(requests.at(-1)?.body.threadId).toBe("draft-home")
    expect(requests.at(-1)?.body.requestId).not.toBe(dispatch.body.requestId)
    await draftStream.emit(promoted)
    await act(async () =>
      finish(
        Response.json({
          activeThreadId: "native",
          materializedDraftId: "draft-home",
        }),
      ),
    )
    await streams.at(-1)!.emit(promoted)
    expect(doc.querySelector(".goal-dialog")).toBeNull()
    expect(input().value).toBe("")
    expect(requests.filter((r) => r.path === "/api/threads")).toHaveLength(3)
    expect(requests.filter((r) => r.path === "/api/goal")).toHaveLength(3)
  } finally {
    await win.happyDOM.abort()
    for (const name of Object.keys(globals)) {
      const descriptor = original[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
