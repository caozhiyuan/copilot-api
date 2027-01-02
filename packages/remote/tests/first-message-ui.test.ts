import { expect, test } from "bun:test"
import { Window, type HTMLButtonElement } from "happy-dom"
import { act } from "react"
import type { Snapshot } from "../src/server/codex"

test("first send previews input immediately and never replaces authoritative messages", async () => {
  const win = new Window({ url: "https://remote.example.test" })
  const doc = win.document
  doc.body.innerHTML = '<div id="root"></div>'
  const initial: Snapshot = {
    projects: [{ id: "p", name: "Project" }],
    threads: [],
    activeThreadId: null,
    activeTurnId: null,
    activeModel: null,
    activeEffort: null,
    plan: false,
    fast: false,
    models: [],
    messages: [],
    approvals: [],
    contextUsage: null,
    subagents: [],
    busy: false,
    draft: null,
    error: null,
  }
  let selected = initial
  let next = 0
  const sends: { threadId: string; text: string; requestId: string }[] = []
  let finish!: (reply: Response) => void
  let fail!: (error: Error) => void
  let confirmed = false
  Object.assign(win, { confirm: () => confirmed })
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
  const prior = Object.getOwnPropertyDescriptors(globalThis)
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
      if (path === "/api/threads") {
        const id = "draft-" + ++next
        selected = {
          ...initial,
          activeThreadId: id,
          draft: { id, projectId: "p", title: "New conversation" },
        }
        return Response.json(selected)
      }
      if (path === "/api/messages") {
        sends.push(JSON.parse(init.body as string) as (typeof sends)[number])
        return new Promise<Response>((resolve, reject) => {
          finish = resolve
          fail = reject
        })
      }
      throw Error("Unexpected request: " + path)
    },
  }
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
  const userMessages = () =>
    [...doc.querySelectorAll(".conversation article.user")].map(
      (node) => node.textContent,
    )
  const newDraft = async () => {
    await click(".new-thread")
    const stream = streams.at(-1)!
    await stream.emit(selected)
    expect(doc.querySelector(".empty")?.textContent).toContain(
      "What are we working on?",
    )
    return stream
  }
  const send = () => click('[aria-label="Send"]')
  const promoted = (nativeId: string): Snapshot => ({
    ...selected,
    draft: null,
    activeThreadId: nativeId,
    materializedDraftId: selected.activeThreadId,
    threads: [{ id: nativeId, projectId: "p", title: "First task" }],
    busy: true,
    activeTurnId: "turn",
  })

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
    let stream = await newDraft()
    await type("First task")
    await send()
    await send()
    expect(sends).toHaveLength(1)
    expect(userMessages()).toEqual(["First task"])
    expect(doc.querySelector(".empty")).toBeNull()
    expect(doc.querySelector(".turn-activity")?.textContent).toBe(
      "Starting conversation…",
    )
    expect(input().disabled).toBe(true)
    expect(input().value).toBe("")
    await stream.emit({ ...selected, busy: true })
    expect(userMessages()).toEqual(["First task"])
    const native = promoted("native")
    // SSE may confirm promotion before the response, but before userMessage.
    await stream.emit(native)
    expect(userMessages()).toEqual(["First task"])
    const authoritative: Snapshot = {
      ...native,
      activity: "thinking",
      messages: [{ id: "native-user", role: "user", text: "First task" }],
    }
    await stream.emit(authoritative)
    expect(userMessages()).toEqual(["First task"])
    expect(doc.querySelector(".turn-activity")?.textContent).toBe("Thinking…")
    expect(input().value).toBe("")
    await act(async () =>
      finish(
        Response.json({
          activeThreadId: native.activeThreadId,
          materializedDraftId: native.materializedDraftId,
        }),
      ),
    )
    expect(input().value).toBe("")
    await stream.emit(selected) // stale original draft transport
    expect(userMessages()).toEqual(["First task"])
    await streams.at(-1)!.emit({ ...authoritative, busy: false })

    stream = await newDraft()
    await type("Please keep this")
    const imageInput = doc.querySelector('input[type="file"]')!
    Object.defineProperty(imageInput, "files", {
      value: [new win.File(["fixture"], "fixture.png", { type: "image/png" })],
      configurable: true,
    })
    await act(async () => {
      imageInput.dispatchEvent(new win.Event("change", { bubbles: true }))
    })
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
    await send()
    const request = sends.at(-1)!
    expect(request).toMatchObject({ images: [attachment] })
    expect(userMessages()).toEqual(["Please keep this\n[Image]"])
    expect(doc.querySelector(".attachments")).toBeNull()
    await act(async () => fail(new TypeError("Transport lost")))
    expect(userMessages()).toEqual([])
    expect(input().value).toBe("Please keep this")
    expect(input().disabled).toBe(false)
    expect(doc.querySelector(".attachments img")?.getAttribute("src")).toBe(
      attachment,
    )
    expect(doc.querySelector(".compose [role=alert]")?.textContent).toContain(
      "Transport lost",
    )
    await send()
    expect(sends.at(-1)).toEqual(request)
    // Native thread can be created but then rejected before dispatch.
    await stream.emit(promoted("rollback"))
    await stream.emit(selected)
    expect(userMessages()).toEqual(["Please keep this\n[Image]"])
    await act(async () =>
      finish(
        Response.json(
          {
            code: "draft_start_rejected",
            error: "Try sending again",
          },
          { status: 409 },
        ),
      ),
    )
    expect(userMessages()).toEqual([])
    expect(input().value).toBe("Please keep this")
    expect(doc.querySelector(".empty")).not.toBeNull()
    await send()
    expect(sends.at(-1)).toEqual(request)
    await act(async () =>
      finish(
        Response.json(
          {
            code: "dispatch_unknown",
            error: "Message delivery is uncertain",
          },
          { status: 409 },
        ),
      ),
    )
    expect(input().value).toBe("Please keep this")
    const count = sends.length
    await send()
    expect(sends).toHaveLength(count)
    confirmed = true
    await send()
    expect(sends.at(-1)?.requestId).not.toBe(request.requestId)
    // ACK can precede a new SSE baseline. Keep the preview through this gap.
    const second = promoted("second")
    await act(async () =>
      finish(
        Response.json({
          activeThreadId: second.activeThreadId,
          materializedDraftId: second.materializedDraftId,
        }),
      ),
    )
    expect(userMessages()).toEqual(["Please keep this\n[Image]"])
    expect(doc.querySelector(".empty")).toBeNull()
    const secondStream = streams.at(-1)!
    expect(secondStream.url).toContain("threadId=second")
    await secondStream.emit(second)
    expect(userMessages()).toEqual(["Please keep this\n[Image]"])
    await secondStream.emit({
      ...second,
      threads: [],
      // Revoked scope may retain the native ID for Stop.
      messages: [],
    })
    expect(userMessages()).toEqual([])
    expect(doc.querySelector(".turn-activity")).toBeNull()
    await secondStream.emit(initial)
    await streams.at(-1)!.emit(initial)
    await newDraft()
    await type("Revoked before ACK")
    await send()
    const third = streams.at(-1)!
    await third.emit(initial)
    expect(userMessages()).toEqual([])
    expect(input().value).toBe("")
    await act(async () =>
      finish(
        Response.json({
          activeThreadId: "stale",
          materializedDraftId: selected.activeThreadId,
        }),
      ),
    )
    expect(userMessages()).toEqual([])
    expect(doc.querySelector(".header-title h1")?.textContent).toBe(
      "Your conversations",
    )
  } finally {
    await win.happyDOM.abort()
    for (const name of Object.keys(globals)) {
      const descriptor = prior[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
