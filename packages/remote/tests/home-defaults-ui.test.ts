import { expect, test } from "bun:test"
import { Window, type HTMLButtonElement } from "happy-dom"
import { act } from "react"
import type { Snapshot } from "../src/server/codex"
import type { ProjectDefaults } from "../src/server/codex/types"

test("native project defaults hydrate only the current unsent view and remain inherited on send", async () => {
  const win = new Window({ url: "https://remote.example.test" })
  const doc = win.document
  doc.body.innerHTML = '<div id="root"></div>'
  const lobby: Snapshot = {
    projects: [
      { id: "a", name: "First" },
      { id: "b", name: "Second" },
    ],
    threads: [],
    draft: null,
    activeThreadId: null,
    activeTurnId: null,
    activeModel: null,
    activeEffort: null,
    plan: false,
    fast: false,
    busy: false,
    models: [
      {
        id: "one",
        name: "One",
        isDefault: true,
        efforts: ["low", "high"],
        fast: false,
        images: true,
      },
      {
        id: "two",
        name: "Two",
        isDefault: false,
        efforts: ["low", "high"],
        fast: true,
        images: true,
      },
    ],
    messages: [],
    approvals: [],
    contextUsage: null,
    subagents: [],
    error: null,
  }
  const draft: Snapshot = {
    ...lobby,
    activeThreadId: "draft-home",
    draft: { id: "draft-home", projectId: "b", title: "New conversation" },
  }
  const defaults: Array<{
    projectId: string
    signal?: AbortSignal | null
    finish: (result: Response) => void
  }> = []
  const writes: Array<{ path: string; body: Record<string, unknown> }> = []
  const streams: Stream[] = []
  class Stream extends EventTarget {
    constructor(_url: string) {
      super()
      streams.push(this)
    }
    readyState = 1
    emit(data: Snapshot) {
      return act(async () =>
        this.dispatchEvent(
          new MessageEvent("state", { data: JSON.stringify(data) }),
        ),
      )
    }
    close() {}
  }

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
      const body = JSON.parse(init.body as string) as Record<string, unknown>
      if (path === "/api/projects/defaults")
        return new Promise<Response>((finish) =>
          defaults.push({
            projectId: String(body.projectId),
            signal: init.signal,
            finish,
          }),
        )
      writes.push({ path, body })
      if (path === "/api/threads") return Response.json(draft)
      if (path === "/api/messages")
        return Response.json({ error: "Retry the message" }, { status: 409 })
      throw Error("Unexpected request")
    },
  }
  const original = Object.getOwnPropertyDescriptors(globalThis)
  const click = (selector: string) =>
    act(async () => doc.querySelector<HTMLButtonElement>(selector)!.click())
  const label = (name: string) =>
    doc.querySelector('[aria-label="' + name + '"]')?.textContent
  const resolve = (index: number, data: ProjectDefaults) =>
    act(async () => defaults[index].finish(Response.json(data)))
  const newPrompt = async () => {
    await act(async () => {
      const input = doc.querySelector("textarea")!
      Object.getOwnPropertyDescriptor(
        win.HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(input, "Inspect project")
      input.dispatchEvent(new win.Event("input", { bubbles: true }))
    })
    await click('[aria-label="Send"]')
  }

  try {
    for (const [key, value] of Object.entries(globals))
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value,
      })
    await act(async () => {
      await import("../web/src/main")
    })
    await streams.at(-1)!.emit({ ...lobby, projects: [] })
    expect(defaults).toHaveLength(0)
    await streams.at(-1)!.emit(lobby)
    expect(label("Model")).toBe("Default model")
    expect(defaults[0]?.projectId).toBe("a")
    await click(".home-project .select-trigger")
    await click(".home-project [role=option]:last-child")
    expect(defaults[0].signal?.aborted).toBe(true)
    expect(defaults[1]?.projectId).toBe("b")
    await resolve(1, { model: "two", effort: "high" })
    expect(label("Model")).toBe("two")
    expect(label("Reasoning")).toBe("high")
    await resolve(0, { model: "one", effort: "low" })
    expect(label("Model")).toBe("two")
    expect(label("Reasoning")).toBe("high")
    expect(writes).toEqual([])
    await newPrompt()
    expect(writes).toHaveLength(2)
    expect(writes[1].body).toMatchObject({
      threadId: "draft-home",
      text: "Inspect project",
    })
    expect(writes[1].body).not.toHaveProperty("model")
    expect(writes[1].body).not.toHaveProperty("effort")

    // The empty authorized draft refetches its native defaults after connecting.
    const current = streams.at(-1)!
    await current.emit(draft)
    expect(defaults[2]?.projectId).toBe("b")
    expect(label("Model")).toBe("Default model")
    // Explicit overrides are chosen before the asynchronous native default arrives.
    await click('[aria-label="Model"]')
    await click(".model [role=option]:last-child")
    await click('[aria-label="Reasoning"]')
    await click(".reasoning [role=option]:last-child")
    await resolve(2, { model: "two", effort: "high" })
    expect(label("Model")).toBe("Two")
    expect(label("Reasoning")).toBe("high")
    await newPrompt()
    expect(writes.at(-1)?.body).toMatchObject({
      threadId: "draft-home",
      model: "two",
      effort: "high",
    })

    // A real thread owns its setting regardless of the earlier project default.
    await current.emit({
      ...lobby,
      activeThreadId: "native",
      materializedDraftId: "draft-home",
      threads: [{ id: "native", projectId: "b", title: "Native" }],
      activeModel: "one",
      activeEffort: "low",
      messages: [{ id: "u", role: "user", text: "Inspect project" }],
    })
    expect(defaults[2].signal?.aborted).toBe(true)
    // The prior explicit retry remains in the composer; the blank choice uses
    // the real active model and effort, never the project's previous metadata.
    await click('[aria-label="Model"]')
    await click(".model [role=option]:first-child")
    expect(label("Model")).toContain("one")
    expect(label("Reasoning")).toContain("low")
    expect(defaults).toHaveLength(3)
  } finally {
    await win.happyDOM.abort()
    for (const name of Object.keys(globals)) {
      const descriptor = original[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
