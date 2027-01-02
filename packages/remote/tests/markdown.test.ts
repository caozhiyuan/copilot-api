import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { MessageContent, MessageText } from "../web/src/Message"
import { parseFileReference } from "../src/file-preview"
import { mentionsFile } from "../src/server/security/project-file"

function markup(text: string) {
  return renderToStaticMarkup(
    createElement(MessageContent, {
      message: { id: "reply", role: "assistant", text },
      preview: {
        projectId: "p",
        threadId: "thread",
        csrf: "test",
        onUnauthorized: () => {},
      },
    }),
  )
}

test("file references apply source-specific decoding, location and image rules", () => {
  expect(parseFileReference("file:///tmp/a%20b.md#L4-L7", "markdown")).toEqual({
    path: "/tmp/a b.md",
    value: "/tmp/a b.md#L4-L7",
    line: 4,
    kind: "text",
  })
  expect(parseFileReference("/tmp/a%20b.md:2:4", "absolute")).toEqual({
    path: "/tmp/a%20b.md",
    value: "/tmp/a%20b.md:2:4",
    line: 2,
    kind: "text",
  })
  expect(parseFileReference("a%20b.md", "citation")?.path).toBe("a%20b.md")
  expect(parseFileReference("/tmp/a%20b.png", "generated")?.path).toBe(
    "/tmp/a%20b.png",
  )
  for (const source of ["citation", "generated"] as const) {
    expect(parseFileReference("/tmp/a.png:2", source)).toBeUndefined()
    expect(parseFileReference("/tmp/a.png#L2", source)).toBeUndefined()
  }
  for (const source of ["absolute", "generated"] as const) {
    expect(parseFileReference("a.png", source)).toBeUndefined()
    expect(parseFileReference("/tmp/a\tb.png", source)).toBeUndefined()
  }
  expect(parseFileReference("/tmp/a.md", "generated")).toBeUndefined()
})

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

test("file references preserve labels and line positions without fetching local or external resources", () => {
  const text = [
    "图片：D:\\My Files\\示例.png，或 docs/pic.gif。",
    "`src/index.ts:12:4` [code](/D:/project/index.ts#L8-L10)",
    "![图](<C:\\dir\\a b.webp>) [log](file:///tmp/out%20file.log)",
    "file:///D:/file.jpg ./docs/result.md.",
    "/Users/me/My Project/截图.png /home/me/code/main.rs:42",
    "[source](file:///Users/me/src/app.swift#L12) /tmp/demo.webp",
    "%TEMP%\\pic.png $TMPDIR/log.txt ~/.codex/generated_images/a.png $CODEX_HOME/generated_images/b.png",
    "",
    "[report](/tmp/build(1).log) [ref][report-ref]",
    "",
    "[report-ref]: /tmp/build%20report.log",
    "",
    "![external](https://example.org/a.png) [docs](https://example.org/a.ts)",
    "[escape](../a.png) [network](//server/a.png) `../x.txt`",
    "[bad](file:///tmp/%FF.txt) [unsafe](javascript:evil.png) `a.exe`",
    "",
    "```ts",
    "const path = 'test.png'",
    "```",
  ].join("\n")
  const html = markup(text)
  const paths = [
    ...html.matchAll(/<button[^>]*class="file-link" title="([^"]+)"/g),
  ].map((m) => m[1])
  expect(paths).toEqual([
    "D:\\My Files\\示例.png",
    "D:/project/index.ts#L8-L10",
    "C:\\dir\\a b.webp",
    "/tmp/out file.log",
    "/Users/me/My Project/截图.png",
    "/home/me/code/main.rs:42",
    "/Users/me/src/app.swift#L12",
    "/tmp/demo.webp",
    "/tmp/build(1).log",
    "/tmp/build report.log",
  ])
  const message = { id: "reply", role: "assistant" as const, text }
  for (const path of paths)
    expect(mentionsFile(message, path.split(/(?::\d+|#L\d+)/, 1)[0])).toBe(true)
  for (const path of [
    "docs/pic.gif",
    "src/index.ts",
    "D:/file.jpg",
    "$TMPDIR/log.txt",
    "test.png",
    "/tmp/build.log",
    "https://example.org/a.ts",
    "../a.png",
  ])
    expect(mentionsFile(message, path)).toBe(false)
  expect(html).toContain("图</button>")
  expect(html).toContain("[Image: external]")
  expect(html).toContain('href="https://example.org/a.ts"')
  expect(html).not.toMatch(/<img|javascript:|href="file:|href="D:/)
  expect(html).toContain("<pre><code>const path =")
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

test("only explicit Codex citations create the same preview in the UI and server", () => {
  const citation = ':codex-file-citation{path="src/standalone.ts"}'
  const explicit = [
    [citation, "src/standalone.ts"],
    ["\uFEFF" + citation, "src/standalone.ts"],
    ["\uFEFFResults: " + citation, "src/standalone.ts"],
    [
      '::codex-file-citation{purpose=output path="docs/a b%20(1).md"}',
      "docs/a b%20(1).md",
    ],
    [":::codex-file-citation{path='out/a*b*.png'}", "out/a*b*.png"],
    [
      String.raw`:codex-file-citation{path=C:\src\a.ts}`,
      String.raw`C:\src\a.ts`,
    ],
    [String.raw`:codex-file-citation{path="a\"b.txt"}`, 'a"b.txt'],
    [':codex-file-citation{path="file:///tmp/x%20y.png"}', "/tmp/x%20y.png"],
    ['&amp;:codex-file-citation{path="a&amp;.txt"}!', "a&amp;.txt"],
  ]
  const literal = [
    `\`${citation}\``,
    `\`\`\`md\n${citation}\n\`\`\``,
    "\\" + citation,
    "&#58;" + citation.slice(1),
    `[${citation}](https://example.org)`,
    `![${citation}](https://example.org/img.png)`,
    `<!-- ${citation} -->`,
    `[ref]: ${citation}`,
    `:other{value='${citation}'}`,
    "::::" + citation.slice(1),
    ':codex-file-citation{path="src/standalone.ts" path="other.txt"}',
    ':codex-file-citation{path="src/standalone.ts"',
    ':codex-file-citation{path="src/standalone.ts:5"}',
    ':codex-file-citation{path="src/standalone.ts#L5"}',
    ':codex-file-citation{path="../src/standalone.ts"}',
    ':codex-file-citation{path="https://example.org/src/standalone.ts"}',
  ]
  for (const [text, path] of explicit) {
    expect(markup(text)).toContain('class="file-link"')
    expect(mentionsFile({ id: "reply", role: "assistant", text }, path)).toBe(
      true,
    )
    expect(mentionsFile({ id: "reply", role: "user", text }, path)).toBe(false)
  }
  for (const text of literal) {
    expect(markup(text)).not.toContain('class="file-link"')
    expect(
      mentionsFile(
        { id: "reply", role: "assistant", text },
        "src/standalone.ts",
      ),
    ).toBe(false)
  }
})

test("only full local absolute paths become bare preview references", () => {
  const explicit = [
    ["/tmp/a.png", "/tmp/a.png"],
    ["/tmp/build(1).log", "/tmp/build(1).log"],
    ["/tmp/my (copy).png", "/tmp/my (copy).png"],
    ["`/tmp/build(1).log:22`", "/tmp/build(1).log:22"],
    [String.raw`C:\My Files\结果.png`, String.raw`C:\My Files\结果.png`],
    [
      String.raw`C:\Users\alice\generated_images\output.png`,
      String.raw`C:\Users\alice\generated_images\output.png`,
    ],
    ["`C:/workspace/src/index.ts`", "C:/workspace/src/index.ts"],
    ["`z:/workspace/image.png`", "z:/workspace/image.png"],
    ["`D:/project/README`", "D:/project/README"],
    ["Output: /tmp/report.md#L7-L9.", "/tmp/report.md#L7-L9"],
  ]
  const literals = [
    "a.png docs/a.png ./docs/a.png `src/app.ts:42`",
    "~/a.png $CODEX_HOME/generated_images/a.png",
    "[remote](https://example.org/tmp/a.png)",
    "https://example.org/tmp/a.png `https://example.org/tmp/a.png`",
    "file:///tmp/a.png `//example.org/tmp/a.png`",
    "```sh\n/tmp/a.png C:/a.png\n```",
    "    /tmp/a.png",
    "/tmp/a.png.bak",
    "/tmp/a.png?secret=x",
    "/tmp/../a.png",
    '\\:codex-file-citation{path="/tmp/a.png"}',
    ':codex-file-citation{path="/tmp/a.png" path="x"}',
    String.raw`\\server\tmp\a.png`,
  ]
  for (const [text, paths] of [
    ["/tmp/README (/tmp/a.txt)", ["/tmp/README", "/tmp/a.txt"]],
    ["/tmp/logs (see /tmp/a.log)", ["/tmp/a.log"]],
    ["/tmp/README /tmp/a.txt", ["/tmp/README", "/tmp/a.txt"]],
    ["C:/work/README (notes.txt)", ["C:/work/README"]],
    ["**C:\\work\\(new)\\result.txt**", ["C:\\work\\(new)\\result.txt"]],
    ["[file](<C:\\work\\(new)\\result.txt>)", ["C:\\work\\(new)\\result.txt"]],
    ["![img](<C:\\work\\_out\\result.png>)", ["C:\\work\\_out\\result.png"]],
    [
      '/tmp/a.png \\:codex-file-citation{path="a} /tmp/no.png"} /tmp/b.png',
      ["/tmp/a.png", "/tmp/b.png"],
    ],
    [
      "See C:\\work\\(new)\\result.txt and C:\\work\\_build\\out.png",
      ["C:\\work\\(new)\\result.txt", "C:\\work\\_build\\out.png"],
    ],
    [
      "C:\\Users\\alice\\.codex\\generated_images\\a.png",
      ["C:\\Users\\alice\\.codex\\generated_images\\a.png"],
    ],
    [
      '/tmp/a.png\n:codex-file-citation{path="/tmp/no.png"\n/tmp/b.png',
      ["/tmp/a.png", "/tmp/b.png"],
    ],
    [
      '/tmp/a.png \\:codex-file-citation{path="/tmp/no.png"} /tmp/b.png',
      ["/tmp/a.png", "/tmp/b.png"],
    ],
    [
      '/tmp/a.png :codex-file-citation{path="/tmp/no.png" path="bad"} /tmp/b.png',
      ["/tmp/a.png", "/tmp/b.png"],
    ],
  ] satisfies [string, string[]][]) {
    const message = { id: "reply", role: "assistant" as const, text }
    expect(
      [...markup(text).matchAll(/class="file-link" title="([^"]+)"/g)].map(
        (match) => match[1],
      ),
    ).toEqual(paths)
    for (const path of paths) expect(mentionsFile(message, path)).toBe(true)
    for (const path of [
      "/tmp/no.png",
      "/tmp/README (/tmp/a.txt",
      "C:\\work(new)\\result.txt",
    ])
      expect(mentionsFile(message, path)).toBe(false)
  }
  for (const [text, path] of explicit) {
    expect(markup(text)).toContain('title="' + path + '"')
    expect(
      mentionsFile(
        { id: "reply", role: "assistant", text },
        path.split(/(?::\d+|#L\d+)/, 1)[0],
      ),
    ).toBe(true)
  }
  for (const text of literals) {
    expect(markup(text)).not.toContain('class="file-link"')
    expect(
      mentionsFile({ id: "reply", role: "assistant", text }, "/tmp/a.png"),
    ).toBe(false)
  }
})
