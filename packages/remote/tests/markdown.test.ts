import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { MessageText } from "../web/src/Message"

function render(text: string) {
  return renderToStaticMarkup(createElement(MessageText, { text }))
}

test("assistant Markdown supports GFM, inline formatting and scrollable tables", () => {
  const html = render(
    [
      "## Results",
      "",
      "> **Done** with `check` and ~~retry~~",
      "",
      "1. First",
      "2. Second",
      "",
      "- [x] Tested",
      "",
      "| Name | Count |",
      "| --- | ---: |",
      "| Tests | 42 |",
    ].join("\n"),
  )
  expect(html).toContain("<h2>Results</h2>")
  expect(html).toContain("<blockquote>")
  expect(html).toContain("<strong>Done</strong>")
  expect(html).toContain("<code>check</code>")
  expect(html).toContain("<del>retry</del>")
  expect(html).toContain("<ol>")
  expect(html).toContain('type="checkbox"')
  expect(html).toContain('class="table-scroll"><table>')
  expect(html).toContain("<td>Tests</td>")
})

test("assistant messages open only web links and never embed HTML or images", () => {
  const html = render(
    [
      "[docs](https://example.org) [local](/api/session) [other](//example.org)",
      "[unsafe](javascript:alert%281%29) [data](data:text/html,hello)",
      "![chart](https://example.org/chart.png) ![](data:image/png,abc)",
      "",
      "<img src=x onerror=alert(1)>",
      "",
      "<script>alert(1)</script>",
    ].join("\n"),
  )
  expect(html.match(/<a /g)).toHaveLength(1)
  expect(html).toContain('href="https://example.org"')
  expect(html).toContain('target="_blank"')
  expect(html).toContain('rel="noopener noreferrer"')
  expect(html).toContain("local")
  expect(html).toContain("[Image: chart]")
  expect(html).toContain("[Image]")
  expect(html).not.toMatch(/<img|<script|onerror|javascript:|data:|chart\.png/)
})

test("code blocks stream safely and copy the current contents without the fence", async () => {
  const win = new Window()
  const container = win.document.createElement("div")
  const writes: string[] = []
  const globals = {
    window: win,
    document: win.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    navigator: {
      clipboard: {
        writeText: (text: string) => {
          if (writes.length)
            return Promise.reject(new Error("Clipboard blocked"))
          writes.push(text)
          return Promise.resolve()
        },
      },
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
    const root = createRoot(container as unknown as HTMLElement)
    const update = (text: string) =>
      act(async () => {
        root.render(createElement(MessageText, { text }))
      })
    try {
      const partial = "```html\n  <b>hello"
      await update(partial)
      expect(container.querySelector("pre code")?.textContent).toBe(
        "  <b>hello",
      )
      expect(container.querySelector(".code-language")?.textContent).toBe(
        "html",
      )
      await update(partial + "</b>\n\n```\n\nDone")
      expect(container.querySelector("b")).toBeNull()
      expect(container.querySelector("p")?.textContent).toBe("Done")
      const copy = container.querySelector("button")!
      await act(async () => copy.click())
      expect(writes).toEqual(["  <b>hello</b>\n"])
      expect(copy.textContent).toBe("Copied")
      await act(async () => copy.click())
      expect(copy.textContent).toBe("Copy failed")
      await update("```")
      expect(container.querySelector(".code-language")?.textContent).toBe(
        "Text",
      )
      expect(container.querySelector("button")?.disabled).toBe(true)
    } finally {
      await act(async () => root.unmount())
    }
  } finally {
    await win.happyDOM.abort()
    for (const name of Object.keys(globals)) {
      const descriptor = previous[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})

test("long Markdown streams flush the latest append and finish immediately", async () => {
  const win = new Window()
  const container = win.document.createElement("div")
  const timers = new Map<number, () => void>()
  let scheduled = 0
  Object.assign(win, {
    setTimeout(callback: () => void, delay: number) {
      expect(delay).toBe(180)
      timers.set(++scheduled, callback)
      return scheduled
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
  })
  const globals = {
    window: win,
    document: win.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  try {
    for (const [name, value] of Object.entries(globals))
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value,
        writable: true,
      })
    const root = createRoot(container as unknown as HTMLElement)
    let flushes = 0
    const onFlush = () => {
      flushes++
    }
    const update = (text: string, streaming = true) =>
      act(async () => {
        root.render(createElement(MessageText, { text, streaming, onFlush }))
      })
    const long = "a".repeat(4096)
    try {
      await update("short")
      await update("short **reply**")
      expect(container.querySelector("strong")?.textContent).toBe("reply")
      await update(long)
      const before = flushes
      await update(long + " 1")
      await update(long + " 12")
      expect(scheduled).toBe(1)
      expect(container.textContent).toBe(long)
      await act(async () => timers.get(1)!())
      expect(flushes).toBe(before + 1)
      expect(container.textContent).toBe(long + " 12")
      await update(long + " 123")
      expect(timers.size).toBe(1)
      await update(long + " 1234", false)
      expect(container.textContent).toBe(long + " 1234")
      expect(timers.size).toBe(0)
      await update(long)
      await update(long + " old")
      await update("corrected " + long)
      expect(container.textContent).toBe("corrected " + long)
      expect(timers.size).toBe(0)
      await update("corrected " + long + " pending")
      expect(timers.size).toBe(1)
    } finally {
      await act(async () => root.unmount())
    }
    expect(timers.size).toBe(0)
  } finally {
    await win.happyDOM.close()
    for (const name of Object.keys(globals)) {
      const descriptor = previous[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
