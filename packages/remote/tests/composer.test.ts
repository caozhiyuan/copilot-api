import { expect, test } from "bun:test"
import { Window, type HTMLButtonElement } from "happy-dom"
import { act } from "react"

test("message, steering and goal retries require confirmation before replaying uncertain actions", async () => {
  const win = new Window({ url: "https://remote.example.test" })
  win.document.body.innerHTML = '<div id="root"></div>'
  const calls: string[] = []
  let minimal = true
  const steerIds: string[] = []
  const goalIds: string[] = []
  let retrySteer = false
  let lostResponse = true
  let confirmed = false
  let prompts = 0
  Object.assign(win, {
    confirm: () => {
      prompts++
      return confirmed
    },
  })
  const draft = { id: "draft", projectId: "p", title: "New conversation" }
  const initial = {
    projects: [{ id: "p", name: "Project" }],
    threads: [],
    models: [],
    messages: [],
    approvals: [],
    activeThreadId: null,
    draft: null,
    busy: false,
  }
  const selected = { ...initial, activeThreadId: draft.id, draft }
  const running = {
    ...initial,
    activeThreadId: "native",
    materializedDraftId: draft.id,
    threads: [{ ...draft, id: "native", busy: true }],
    busy: true,
    activeTurnId: "turn",
  }
  const streams: string[] = []
  let emit: (state: object, event?: string) => void
  class Stream extends EventTarget {
    constructor(url: string) {
      super()
      streams.push(url)
      emit = (state, event = "state") =>
        this.dispatchEvent(
          new MessageEvent(event, { data: JSON.stringify(state) }),
        )
    }
    close() {}
  }
  const globals = {
    window: win,
    document: win.document,
    EventSource: Stream,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (path: string, init: RequestInit) => {
      if (path === "/api/projects/defaults")
        return Response.json({ model: null, effort: null })
      if (path === "/api/session")
        return Response.json({ authenticated: true, csrf: "test" })
      if (path === "/api/threads") return Response.json(selected)
      calls.push(path)
      if (path === "/api/goal" || (retrySteer && path === "/api/steer")) {
        const body = JSON.parse(init.body as string) as { requestId: string }
        const ids = path === "/api/goal" ? goalIds : steerIds
        ids.push(body.requestId)
        if (ids.length === 1) throw new TypeError("Response lost")
        if (ids.length === 2)
          return Response.json({ code: "dispatch_unknown" }, { status: 409 })
        return new Response(null, { status: 204 })
      }
      if (
        minimal
        && new Headers(init.headers).get("Prefer") === "return=minimal"
      )
        return calls.length === 1 ?
            Response.json({
              activeThreadId: "native",
              materializedDraftId: draft.id,
            })
          : new Response(null, { status: 204 })
      if (path === "/api/messages") {
        emit(running)
        if (lostResponse) throw new TypeError("Response lost")
        return Response.json({ code: "dispatch_unknown" }, { status: 409 })
      }
      if (!lostResponse)
        return Response.json({ code: "stale_turn" }, { status: 409 })
      return Response.json(running)
    },
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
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
    await act(async () => emit(initial))
    await act(async () =>
      win.document
        .querySelector<HTMLButtonElement>("button.new-thread")!
        .click(),
    )
    await act(async () => emit(selected))
    let input = win.document.querySelector("textarea")!
    expect(input.maxLength).toBe(20000)
    const typeMessage = (text = "hello") =>
      act(async () => {
        const descriptor = Object.getOwnPropertyDescriptor(
          win.HTMLTextAreaElement.prototype,
          "value",
        )!
        descriptor.set!.call(input, text)
        input.dispatchEvent(new win.Event("input", { bubbles: true }))
      })
    const send = () =>
      act(async () =>
        win.document
          .querySelector<HTMLButtonElement>("button.send-action.primary")!
          .click(),
      )
    // A minimal promotion can arrive before SSE. Wait for the native stream
    // to populate the view, then accept an empty ACK without switching again.
    await typeMessage()
    await send()
    expect(streams.at(-1)).toBe("/api/events?threadId=native&patch=1")
    expect(input.disabled).toBe(true)
    await act(async () => emit({ ...running, busy: false, activeTurnId: null }))
    const nativeStreams = streams.length
    await typeMessage()
    await send()
    expect(input.value).toBe("")
    expect(streams).toHaveLength(nativeStreams)
    expect(calls).toEqual(["/api/messages", "/api/messages"])
    calls.length = 0
    minimal = false
    await act(async () =>
      win.document
        .querySelector<HTMLButtonElement>("button.new-thread")!
        .click(),
    )
    await act(async () => emit(selected))
    // A new workspace mounts its own composer; type into the visible input.
    input = win.document.querySelector("textarea")!
    await typeMessage()
    await send()
    // Multiple SSE frames in one render must preserve both the draft and text.
    expect(streams.at(-1)).toBe("/api/events?threadId=draft&patch=1")
    await act(async () => {
      emit(
        {
          threadId: "native",
          sequence: 1,
          fields: { activity: "responding" },
          messages: [
            {
              index: 0,
              message: { id: "a", role: "assistant", text: "first" },
            },
          ],
        },
        "patch",
      )
      emit(
        {
          threadId: "native",
          sequence: 2,
          messages: [{ index: 0, id: "a", offset: 5, append: " part" }],
        },
        "patch",
      )
    })
    expect(win.document.body.textContent).toContain("first part")
    expect(win.document.body.textContent).toContain("Responding")
    const previousStream = emit!
    const count = streams.length
    await act(async () =>
      emit(
        { threadId: "native", sequence: 4, fields: { activity: "thinking" } },
        "patch",
      ),
    )
    expect(streams).toHaveLength(count + 1)
    expect(input.disabled).toBe(true)
    await act(async () => {
      emit(running)
      previousStream(
        { threadId: "native", sequence: 3, fields: { activity: "thinking" } },
        "patch",
      )
    })
    expect(win.document.body.textContent).not.toContain("first part")
    expect(win.document.body.textContent).not.toContain("Thinking")
    await send()
    expect(calls).toEqual(["/api/messages"])
    expect(prompts).toBe(1)
    expect(input.value).toBe("hello")
    confirmed = true
    await send()
    expect(prompts).toBe(2)
    expect(calls).toEqual(["/api/messages", "/api/steer"])
    expect(input.value).toBe("")

    // A typed uncertain response on an existing thread needs the same guard.
    // The target may finish while the operator is confirming the steer.
    lostResponse = false
    confirmed = false
    calls.length = 0
    await act(async () => emit({ ...running, busy: false, activeTurnId: null }))
    await typeMessage()
    await send()
    await send()
    expect(calls).toEqual(["/api/messages"])
    expect(prompts).toBe(3)
    confirmed = true
    await send()
    expect(calls).toEqual(["/api/messages", "/api/steer"])
    expect(input.value).toBe("hello")
    expect(win.document.body.textContent).toContain("That turn has ended")

    // Retry a lost response with the original ID. Only explicit consent
    // after a definitive dispatch_unknown permits a fresh submission.
    retrySteer = true
    await act(async () => emit({ ...running, activeTurnId: "next" }))
    await send()
    await send()
    expect(steerIds).toHaveLength(2)
    expect(steerIds[1]).toBe(steerIds[0])
    confirmed = false
    await send()
    expect(steerIds).toHaveLength(2)
    expect(input.value).toBe("hello")
    confirmed = true
    await send()
    expect(steerIds).toHaveLength(3)
    expect(steerIds[2]).not.toBe(steerIds[0])
    expect(input.value).toBe("")

    // Keep the same dialog open across a lost response and an uncertain write.
    await act(async () => emit({ ...running, busy: false, activeTurnId: null }))
    await typeMessage("/goal Write tests")
    await send()
    const submitGoal = () =>
      act(async () =>
        win.document
          .querySelector<HTMLButtonElement>(".goal-dialog button.primary")!
          .click(),
      )
    confirmed = false
    const beforeGoal = prompts
    await submitGoal()
    await submitGoal()
    expect(goalIds).toHaveLength(2)
    expect(goalIds[0]).toBeTruthy()
    expect(goalIds[1]).toBe(goalIds[0])
    expect(prompts).toBe(beforeGoal)
    await submitGoal()
    expect(prompts).toBe(beforeGoal + 1)
    expect(goalIds).toHaveLength(2)
    expect(input.value).toBe("/goal Write tests")
    confirmed = true
    await submitGoal()
    expect(prompts).toBe(beforeGoal + 2)
    expect(goalIds).toHaveLength(3)
    expect(goalIds[2]).toBeTruthy()
    expect(goalIds[2]).not.toBe(goalIds[0])
    expect(win.document.querySelector(".goal-dialog")).toBeNull()
    expect(input.value).toBe("")
  } finally {
    await win.happyDOM.close()
    for (const name of Object.keys(globals)) {
      const descriptor = Reflect.get(previous, name) as
        PropertyDescriptor | undefined
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
