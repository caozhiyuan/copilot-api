import { expect, test } from "bun:test"
import { Window, type HTMLButtonElement } from "happy-dom"
import { act, createElement, createRef } from "react"
import type { Root } from "react-dom/client"
import type { Snapshot } from "../src/server/codex"
import { Sidebar } from "../web/src/Sidebar"

test("workspace picker selects a project with pointer or keyboard and respects navigation state", async () => {
  const win = new Window({ url: "https://remote.example.test" })
  const doc = win.document
  doc.body.innerHTML =
    '<div id="root"></div><button id="outside">Outside</button>'
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const globals = {
    window: win,
    document: doc,
    Node: win.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const longName = "Project-" + "long-name-".repeat(20)
  const projects = [
    { id: "p1", name: "First project" },
    { id: "p2", name: "Second project" },
    { id: "p3", name: longName },
  ]
  const state: Snapshot = {
    projects,
    threads: [],
    draft: null,
    activeThreadId: null,
    activeTurnId: null,
    activeModel: null,
    activeEffort: null,
    plan: false,
    fast: false,
    models: [],
    messages: [],
    contextUsage: null,
    subagents: [],
    approvals: [],
    busy: false,
    error: null,
  }
  const changes: string[] = []
  const history: string[] = []
  const newThreadButton = createRef<globalThis.HTMLButtonElement>()
  const historyButton = createRef<globalThis.HTMLButtonElement>()
  let root: Root | undefined
  try {
    for (const [name, value] of Object.entries(globals))
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value,
        writable: true,
      })
    const { createRoot } = await import("react-dom/client")
    root = createRoot(doc.querySelector("#root") as unknown as Element)
    const render = (
      selectedProject: string,
      canNavigate = true,
      snapshot: Snapshot | null = state,
    ) =>
      act(async () => {
        root!.render(
          createElement(Sidebar, {
            state: snapshot,
            active: undefined,
            showThreads: true,
            selectedProject,
            canNavigate,
            working: !canNavigate,
            hasDraft: false,
            newThreadButton,
            historyButton,
            onProject: (value) => changes.push(value),
            onHistory: (value) => history.push(value),
            onArchive: () => {},
            onPin: () => {},
            onRemove: () => {},
            onClose: () => {},
            onNavigate: () => {},
            signOut: async () => {},
          }),
        )
      })
    const trigger = () =>
      doc.querySelector<HTMLButtonElement>(
        '[role="combobox"][aria-label="Project"]',
      )!
    const click = (selector: string) =>
      act(async () => doc.querySelector<HTMLButtonElement>(selector)!.click())
    const key = (value: string) =>
      act(async () => {
        trigger().dispatchEvent(
          new win.KeyboardEvent("keydown", {
            key: value,
            bubbles: true,
            cancelable: true,
          }),
        )
      })

    await render("p1")
    expect(trigger().textContent).toContain("First project")
    await click(".project .select-trigger")
    expect(trigger().getAttribute("aria-expanded")).toBe("true")
    expect(doc.querySelector('[role="listbox"]')?.id).toBe(
      trigger().getAttribute("aria-controls")!,
    )
    expect(
      doc.querySelector('[role="option"][aria-selected="true"]')?.textContent,
    ).toContain("First project")
    expect(
      doc.querySelector('[role="option"]:last-child')?.getAttribute("title"),
    ).toBe(longName)
    await click('[role="option"]:nth-child(2)')
    expect(changes).toEqual(["p2"])
    expect(doc.activeElement).toBe(trigger())
    expect(doc.querySelector('[role="listbox"]')).toBeNull()

    await render("p2")
    expect(trigger().textContent).toContain("Second project")
    await click(".history-entry-button")
    expect(history).toEqual(["p2"])
    await key("ArrowDown")
    await key("End")
    expect(
      doc.getElementById(trigger().getAttribute("aria-activedescendant")!)
        ?.textContent,
    ).toContain(longName)
    await key("Enter")
    expect(changes).toEqual(["p2", "p3"])
    await render("p3")
    expect(trigger().title).toBe(longName)

    await key("Home")
    await key("ArrowDown")
    await key("ArrowUp")
    await key(" ")
    expect(changes).toEqual(["p2", "p3", "p1"])
    await render("p1")
    await key("ArrowDown")
    await click('[role="option"]:first-child')
    expect(changes).toHaveLength(3)
    await key("ArrowDown")
    await key("Escape")
    expect(doc.querySelector('[role="listbox"]')).toBeNull()
    await click(".project .select-trigger")
    await key("Tab")
    expect(doc.querySelector('[role="listbox"]')).toBeNull()
    await click(".project .select-trigger")
    await act(async () => {
      doc
        .querySelector("#outside")!
        .dispatchEvent(new win.PointerEvent("pointerdown", { bubbles: true }))
    })
    expect(doc.querySelector('[role="listbox"]')).toBeNull()

    await click(".project .select-trigger")
    await render("p1", false)
    expect(trigger().disabled).toBe(true)
    expect(doc.querySelector('[role="listbox"]')).toBeNull()
    await render("", true, { ...state, projects: [] })
    expect(trigger().textContent).toContain("No projects")
    expect(trigger().disabled).toBe(true)
    expect(doc.querySelector<HTMLButtonElement>(".new-thread")?.disabled).toBe(
      true,
    )
    expect(
      doc.querySelector<HTMLButtonElement>(".history-entry-button")?.disabled,
    ).toBe(true)
    await render("", true, null)
    expect(trigger().disabled).toBe(true)
    expect(changes).toHaveLength(3)
    await render("p2")
    expect(trigger().disabled).toBe(false)
    expect(trigger().getAttribute("aria-expanded")).toBe("false")
  } finally {
    await act(async () => root?.unmount())
    for (const name of Object.keys(globals)) {
      if (previous[name])
        Object.defineProperty(globalThis, name, previous[name])
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})
