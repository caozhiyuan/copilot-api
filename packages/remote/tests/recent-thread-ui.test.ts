import { expect, spyOn, test } from "bun:test"
import { Window, type HTMLButtonElement } from "happy-dom"
import { act, createElement } from "react"
import type { Root } from "react-dom/client"
import { RecentThread } from "../web/src/RecentThread"
import type { Snapshot } from "../src/server/codex"

test("recent actions support keyboard, touch hold, cancellation, pinning and protected rows", async () => {
  const win = new Window({ url: "https://remote.example.test" })
  const doc = win.document
  doc.body.innerHTML = '<div id="root"></div>'
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const globals = {
    window: win,
    document: doc,
    Node: win.Node,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const calls: string[] = []
  const base: Snapshot["threads"][number] = {
    id: "recent",
    projectId: "p",
    title: "Review changes",
  }
  let root: Root | undefined
  const row = () => doc.querySelector<HTMLButtonElement>(".thread")!
  const more = () => doc.querySelector<HTMLButtonElement>(".thread-more")!
  const action = (selector: string) =>
    doc.querySelector<HTMLButtonElement>(selector)!
  const click = (selector: string) => act(async () => action(selector).click())
  const pointer = (
    type: string,
    x = 10,
    pointerType = "touch",
    target = row(),
  ) =>
    target.dispatchEvent(
      new win.PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType,
        isPrimary: true,
        button: 0,
        clientX: x,
        clientY: 10,
      }),
    )
  const touchClick = (target: HTMLButtonElement) =>
    target.dispatchEvent(
      new win.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
      }),
    )
  const render = (thread = base, canNavigate = true, hasDraft = false) =>
    act(async () =>
      root!.render(
        createElement(RecentThread, {
          thread,
          selected: true,
          projectName: "Project",
          canNavigate,
          hasDraft,
          onNavigate: () => calls.push("navigate"),
          onPin: (pinned) => calls.push(pinned ? "pin" : "unpin"),
          onRemove: () => calls.push("remove"),
          onArchive: () => calls.push("archive"),
        }),
      ),
    )
  const originalSetTimeout = globalThis.setTimeout
  const holdTimer = spyOn(globalThis, "setTimeout").mockImplementation(((
    ...args: Parameters<typeof setTimeout>
  ) => {
    if (args[1] === 500) args[1] = 5
    return originalSetTimeout(...args)
  }) as typeof setTimeout)
  const waitForHold = () => Bun.sleep(20)
  try {
    for (const [name, value] of Object.entries(globals))
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value,
        writable: true,
      })
    const { createRoot } = await import("react-dom/client")
    root = createRoot(doc.querySelector("#root") as unknown as Element)
    await render()
    more().focus()
    await click(".thread-more")
    expect(
      doc.querySelector(".recent-actions")?.classList.contains("sheet"),
    ).toBe(false)
    expect(doc.activeElement).toBe(action(".recent-pin"))
    await click(".recent-pin")
    expect(calls).toEqual(["pin"])
    await render({ ...base, pinned: true })
    expect(doc.querySelector(".thread-pin")).not.toBeNull()
    await click(".thread-more")
    expect(action(".recent-pin").textContent).toContain("Unpin conversation")
    await click(".recent-pin")
    expect(calls.at(-1)).toBe("unpin")

    await render({
      ...base,
      busy: true,
      goalActive: true,
      approvalCount: 1,
      removalBlocked: true,
    })
    await click(".thread-more")
    expect(action(".recent-pin").disabled).toBe(false)
    expect(action(".recent-remove").disabled).toBe(true)
    expect(action(".recent-archive").disabled).toBe(true)
    await click(".recent-pin")
    expect(calls.at(-1)).toBe("pin")
    await render(base, true, true)
    await click(".thread-more")
    expect(action(".recent-remove").disabled).toBe(true)
    expect(action(".recent-archive").disabled).toBe(false)
    await click(".recent-archive")
    expect(calls.at(-1)).toBe("archive")
    await render(base)

    // Touch short tap navigates; movement or cancellation does not open a sheet.
    await act(async () => {
      pointer("pointerdown")
      pointer("pointerup")
      touchClick(row())
    })
    expect(calls.at(-1)).toBe("navigate")
    const count = calls.length
    await act(async () => {
      pointer("pointerdown")
      pointer("pointermove", 32)
      await waitForHold()
      pointer("pointerup")
      touchClick(row())
    })
    expect(doc.querySelector(".recent-actions")).toBeNull()
    expect(calls).toHaveLength(count)
    await act(async () => {
      pointer("pointerdown")
      pointer("pointercancel")
      await waitForHold()
    })
    expect(doc.querySelector(".recent-actions")).toBeNull()

    // A long press opens the sheet and suppresses both the originating tap
    // and a click generated by the release. A fresh press can choose an action.
    await act(async () => {
      pointer("pointerdown")
      await waitForHold()
    })
    expect(doc.querySelector(".recent-actions.sheet")).not.toBeNull()
    await act(async () => {
      pointer("pointerup")
      touchClick(row())
      touchClick(action(".recent-remove"))
    })
    expect(calls).toHaveLength(count)
    expect(doc.querySelector(".recent-actions.sheet")).not.toBeNull()
    await act(async () => {
      pointer("pointerdown", 10, "touch", action(".recent-remove"))
      touchClick(action(".recent-remove"))
    })
    expect(calls.at(-1)).toBe("remove")
    expect(doc.querySelector(".recent-actions")).toBeNull()
    await act(async () => {
      pointer("pointerdown")
      await waitForHold()
    })
    expect(doc.querySelector(".recent-actions.sheet")).not.toBeNull()
    await render(base, false)
    expect(doc.querySelector(".recent-actions")).toBeNull()
    expect(more().disabled).toBe(true)
  } finally {
    holdTimer.mockRestore()
    await act(async () => root?.unmount())
    for (const name of Object.keys(globals)) {
      if (previous[name])
        Object.defineProperty(globalThis, name, previous[name])
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})
