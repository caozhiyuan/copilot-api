import { $ } from "bun"
import { beforeAll, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Window } from "happy-dom"

import { locales } from "../../desktop/shared/locales"
import {
  createDefaultWebClientInput,
  generateWebClientConfig,
} from "../../desktop/src/lib/web-client-config"
import config from "../astro.config"
import { platformFor, setupHome } from "../src/browser"
import { copy, repository } from "../src/content"
import { resolveDesktop } from "../src/desktop"

const base = new URL(config.base ?? "/", config.site).href
const dist = new URL("../dist/", import.meta.url)

// Pages tests the exact build it will publish, including its release metadata.
beforeAll(async () => {
  if (process.env.WEBSITE_TEST_PREBUILT === "1") return
  await $`bun run build`.cwd(fileURLToPath(new URL("../", import.meta.url)))
}, 120_000)

test("both READMEs link directly to the Pages project root and its Chinese page", () => {
  expect(base).toBe("https://caozhiyuan.github.io/copilot-api/")
  for (const [file, path] of [
    ["README.md", ""],
    ["README.zh-CN.md", "zh/"],
  ]) {
    const readme = readFileSync(
      new URL(`../../${file}`, import.meta.url),
      "utf8",
    )
    expect(readme).toContain(`href="${base}${path}"`)
  }
})

test("only complete desktop releases are advertised", () => {
  const local = resolveDesktop()
  expect(local.installers).toHaveLength(3)
  const assets = [
    "Copilot.API.Setup.1.2.3.exe",
    "Copilot.API-1.2.3-arm64.dmg",
    "Copilot-API-1.2.3-linux-x86_64.AppImage",
  ]
  const incomplete = [
    { tag: "v1.2.4", assets: [] },
    { tag: "preview", assets },
  ]
  expect(() => resolveDesktop(JSON.stringify(incomplete))).toThrow(
    "No complete",
  )
  const result = resolveDesktop(
    JSON.stringify([...incomplete, { tag: "v1.2.3", assets }]),
  )
  expect(result.version).toBe("1.2.3")
  expect(assets).toEqual(result.installers.map((item) => item[2]))
})

test("recommend only a supported desktop OS", () => {
  expect(platformFor("Windows NT 10.0")).toBe("Windows")
  expect(platformFor("Macintosh; Intel Mac OS X")).toBe("macOS")
  expect(platformFor("Linux x86_64")).toBe("Linux")
  expect(platformFor("Linux; Android")).toBeUndefined()
  expect(platformFor("Macintosh Mobile")).toBeUndefined()
  expect(platformFor("Other")).toBeUndefined()
})

for (const lang of ["en", "zh-CN"] as const) {
  const path = lang === "en" ? "" : "zh/"
  const t = copy[lang]
  test(`${lang} links privacy guidance, data controls and private reporting`, async () => {
    const url = base + path + "privacy/"
    const file = path ? "README.zh-CN.md" : "README.md"
    const read = (name: string) =>
      readFileSync(new URL("../../" + name, import.meta.url), "utf8")
    expect(read(file)).toContain(url)
    expect(read("packages/remote/" + file)).toContain(url + "#remote")
    expect(read("SECURITY.md")).toContain(url)
    const win = new Window({ url })
    try {
      const doc = win.document as unknown as Document
      doc.documentElement.innerHTML = readFileSync(
        new URL(path + "privacy/index.html", dist),
        "utf8",
      )
      expect(doc.querySelector("h1")?.textContent).toBe(t.privacy)
      expect(
        doc.querySelector("link[rel=canonical]")?.getAttribute("href"),
      ).toBe(url)
      expect(doc.querySelector<HTMLAnchorElement>("header .brand")?.href).toBe(
        base + path,
      )
      expect(doc.querySelector<HTMLAnchorElement>("header a[lang]")?.href).toBe(
        base + (path ? "" : "zh/") + "privacy/",
      )
      const links = doc.querySelectorAll<HTMLAnchorElement>("nav a")
      expect(links).toHaveLength(6)
      for (const link of links) {
        expect(doc.querySelector(link.hash + " h2")?.textContent).toBe(
          link.textContent,
        )
      }
      expect(doc.querySelector("#keys")?.textContent).toContain(
        "COPILOT_API_HOME",
      )
      const records = doc.querySelector("#records")?.textContent
      for (const setting of [
        "requestTrace.retentionDays",
        "requestTrace.mode",
        "tokenUsageRetentionDays",
        "--show-token",
      ]) {
        expect(records).toContain(setting)
      }
      expect(records).toContain(path ? "7 天" : "7 days")
      expect(doc.querySelector("#remote")?.textContent).toContain(
        "COPILOT_REMOTE_HOME",
      )
      expect(doc.querySelector("#cleanup")?.textContent).toContain(
        "COPILOT_API_SQLITE_DB_PATH",
      )
      expect(doc.querySelector<HTMLAnchorElement>("#report a")?.href).toBe(
        repository + "/blob/dev/SECURITY.md",
      )
      expect(doc.querySelector("script")).toBeNull()
      for (const link of doc.querySelectorAll<HTMLAnchorElement>("article a")) {
        const prefix = repository + "/blob/dev/"
        if (link.href.startsWith(prefix)) {
          expect(read(link.href.slice(prefix.length))).not.toBeEmpty()
        }
      }
    } finally {
      await win.happyDOM.close()
    }
  })

  test(`${lang} links the first-request guide and serves the matching setup and screenshot`, async () => {
    const guide = path + "guides/codex-copilot/"
    const home = readFileSync(new URL(path + "index.html", dist), "utf8")
    const html = readFileSync(new URL(guide + "index.html", dist), "utf8")
    const readme = readFileSync(
      new URL(
        `../../${lang === "en" ? "README" : "README.zh-CN"}.md`,
        import.meta.url,
      ),
      "utf8",
    )
    expect(home).toContain(`href="/copilot-api/${guide}"`)
    expect(readme).toContain(base + guide)
    expect(html).toContain(`lang="${lang}"`)
    expect(html).toContain(base + guide)
    expect(html).toContain(
      `${repository}/blob/dev/docs/guides/${lang}/codex.md`,
    )
    expect(html).toContain(
      `${repository}/blob/dev/docs/guides/${lang}/usage.md`,
    )
    const ui = locales[lang === "en" ? "en" : "zh"]
    const { tabDashboard, usageSnapshot, tabTokenUsage, traceList } =
      ui.dashboard
    expect(html).toContain(ui.providers.title)
    expect(html).toContain(ui.clients.title + " → Codex")
    expect(html).toContain(
      [tabDashboard, usageSnapshot, tabTokenUsage].join(" → "),
    )
    expect(html).toContain(traceList)
    expect(html).toContain("requestTrace.mode")
    const expected = generateWebClientConfig({
      ...createDefaultWebClientInput("http://localhost:4141"),
      agent: "codex",
      model: "gpt-6.1-sol",
    }).files[0].content
    const win = new Window()
    try {
      const template = win.document.createElement("template")
      template.innerHTML = html
      const code = (id: string) =>
        template.content.querySelector(id)?.textContent
      expect(code("#config-snippet")).toBe(expected)
      expect(html).toContain(ui.advancedConfig.mapCopilot)
      expect(JSON.parse(code("#mapping-snippet") ?? "")).toEqual({
        modelMappings: { "codex-auto-review": "gpt-6-luna" },
      })
    } finally {
      await win.happyDOM.close()
    }
    const image = /<img[^>]+src="([^"]*guide-codex-trace[^"]+)"/u.exec(
      html,
    )?.[1]
    expect(image).toStartWith("/copilot-api/")
    expect(
      existsSync(new URL(image!.slice("/copilot-api/".length), dist)),
    ).toBe(true)
  })

  test(`${lang} redirects old bookmarks to the corresponding project page`, () => {
    const legacy = readFileSync(new URL(`home/${path}index.html`, dist), "utf8")
    expect(legacy).toContain(`content="0;url=/copilot-api/${path}"`)
    expect(legacy).toContain(`href="${base}${path}"`)
  })

  test(`${lang} serves the website directly under the Pages project root`, async () => {
    const win = new Window({
      url: base + path,
      settings: {
        disableJavaScriptEvaluation: true,
        disableCSSFileLoading: true,
        disableJavaScriptFileLoading: true,
        disableIframePageLoading: true,
      },
    })
    try {
      const doc = win.document as unknown as Document
      doc.documentElement.innerHTML = readFileSync(
        new URL(path + "index.html", dist),
        "utf8",
      )
      doc.documentElement.lang = lang
      expect(doc.title).toBe(t.title)
      for (const selector of [
        '[name="description"]',
        '[property="og:description"]',
      ]) {
        expect(doc.querySelector(selector)?.getAttribute("content")).toContain(
          "Copilot Remote",
        )
      }
      expect(doc.querySelectorAll('header nav a[href="#remote"]')).toHaveLength(
        2,
      )
      const remote = doc.querySelector("#remote")!
      expect(remote.querySelector("h2")?.textContent).toBe(t.remote.heading)
      const guide = `packages/remote/README${path ? ".zh-CN" : ""}.md`
      const readme = readFileSync(
        new URL("../../" + guide, import.meta.url),
        "utf8",
      )
      expect(readme).toContain('id="tailscale-quick-start"')
      expect(
        remote.querySelector(".remote-actions a")?.getAttribute("href"),
      ).toBe(`${repository}/blob/dev/${guide}#tailscale-quick-start`)
      const official = remote.querySelector(".remote-official")!
      expect(official.textContent).toContain("ChatGPT")
      expect(official.querySelector("a")?.getAttribute("href")).toBe(
        "https://learn.chatgpt.com/docs/mobile",
      )
      expect(doc.querySelector("#faq")?.textContent).toContain("Copilot Remote")
      const demo = remote.querySelector<HTMLVideoElement>("#remote-demo")!
      expect(demo.hasAttribute("controls")).toBe(true)
      expect(demo.hasAttribute("playsinline")).toBe(true)
      expect(demo.getAttribute("preload")).toBe("none")
      const sources = demo.querySelectorAll("source")
      expect(sources).toHaveLength(2)
      expect(readme).toContain(sources[0].getAttribute("src")!)
      for (const asset of [
        demo.getAttribute("poster")!,
        sources[1].getAttribute("src")!,
      ]) {
        expect(asset).toStartWith("/copilot-api/")
        expect(
          existsSync(new URL(asset.slice("/copilot-api/".length), dist)),
        ).toBe(true)
      }
      expect(doc.querySelector('meta[http-equiv="refresh"]')).toBeNull()
      expect(doc.querySelector(".network")?.getAttribute("aria-label")).toBe(
        t.diagram,
      )
      expect(
        Array.from(
          doc.querySelectorAll(".caption"),
          (item) => item.textContent,
        ),
      ).toEqual([...t.columns])
      expect(
        Array.from(
          doc.querySelectorAll(".side:not(.right) .node span"),
          (item) => item.textContent,
        ),
      ).toEqual(["Claude Code", "Codex CLI", "OpenCode"])
      expect(
        doc.querySelector<HTMLLinkElement>("link[rel=canonical]")?.href,
      ).toBe(base + path)
      expect(
        doc.querySelector<HTMLAnchorElement>("footer a:nth-child(2)")?.href,
      ).toBe(`${repository}/blob/dev/docs/guides/${lang}/usage.md`)
      const privacy = doc.querySelector<HTMLAnchorElement>(
        'footer a[href$="/privacy/"]',
      )
      expect(privacy?.href).toBe(base + path + "privacy/")
      expect(privacy?.textContent).toBe(t.privacy)
      expect(
        doc.querySelector<HTMLAnchorElement>("header a[aria-label]")?.href,
      ).toBe(base + (path ? "" : "zh/"))
      expect(
        Array.from(
          doc.querySelectorAll(".side.right .node span"),
          (item) => item.textContent,
        ),
      ).toEqual(["GitHub Copilot", "OpenCode Go", "Codex"])
      const triggers = doc.querySelectorAll(".network button.more")
      expect(triggers).toHaveLength(2)
      for (const [index, button] of triggers.entries()) {
        const id = button.getAttribute("popovertarget")!
        const panel = doc.getElementById(id)!
        expect(button.textContent.trim()).toBe(t.more[index])
        expect(panel.getAttribute("popover")).toBe("auto")
        expect(panel.getAttribute("aria-label")).toBe(t.more[index])
        expect(
          panel
            .querySelector('[popovertargetaction="hide"]')
            ?.getAttribute("popovertarget"),
        ).toBe(id)
        for (const link of panel.querySelectorAll<HTMLAnchorElement>("a")) {
          const file = link.href.split("/").pop()
          expect(link.href).toBe(
            `${repository}/blob/dev/docs/guides/${lang}/${file}`,
          )
          expect(
            existsSync(
              new URL(`../../docs/guides/${lang}/${file}`, import.meta.url),
            ),
          ).toBe(true)
        }
      }
      expect(doc.querySelector("#more-0")?.textContent).toContain(
        "Antigravity CLI",
      )
      expect(doc.querySelector("#more-0")?.textContent).toContain(
        "DeepSeek Harness",
      )
      expect(doc.querySelectorAll("#more-1 li")).toHaveLength(6)
      expect(
        doc.querySelectorAll(".wires path[stroke-dasharray]"),
      ).toHaveLength(2)
      expect(doc.querySelectorAll("#faq details")).toHaveLength(t.faq.length)
      const screenshots = Array.from(
        doc.querySelectorAll<HTMLImageElement>(".gallery img"),
      )
      expect(screenshots).toHaveLength(t.tabs.length)
      expect(t.tabs).toHaveLength(7)
      const tabs = Array.from(
        doc.querySelectorAll<HTMLInputElement>(".gallery input"),
      )
      expect(tabs.map((tab) => tab.value)).toEqual(
        t.tabs.map((_, index) => String(index)),
      )
      expect(tabs.filter((tab) => tab.checked)).toEqual([tabs[0]])
      expect(
        Array.from(
          doc.querySelectorAll(".gallery figcaption h3"),
          (heading) => heading.textContent,
        ),
      ).toEqual(t.tabs.map(([, title]) => title))
      const decodes = screenshots.map((image, index) => {
        expect(image.getAttribute("loading")).toBe("lazy")
        expect(image.getAttribute("fetchpriority")).toBe(index ? "low" : "auto")
        expect(image.closest("a")?.href).toBe(image.src)
        // Simulate a cached first screenshot on the Chinese page.
        Object.defineProperty(image, "complete", {
          value: lang === "zh-CN" && index === 0,
        })
        const pending = Promise.withResolvers<void>()
        image.decode = () => pending.promise
        return pending
      })
      for (const asset of doc.querySelectorAll(
        'figure img, script[src], link[rel="stylesheet"]',
      )) {
        const src = asset.getAttribute("src") ?? asset.getAttribute("href")!
        expect(src.startsWith("/copilot-api/")).toBe(true)
        expect(
          existsSync(new URL(src.slice("/copilot-api/".length), dist)),
        ).toBe(true)
      }
      for (const anchor of doc.querySelectorAll<HTMLAnchorElement>(
        'a[href^="#"]',
      )) {
        expect(doc.getElementById(anchor.hash.slice(1))).not.toBeNull()
      }
      let copied = ""
      const browser = {
        userAgent: "Windows",
        clipboard: {
          writeText(text: string) {
            copied = text
            if (path) throw new Error("Denied")
          },
        },
      }
      setupHome(doc, browser as unknown as Navigator)
      let played = false
      let focused = false
      demo.play = () => {
        played = true
        return path ?
            Promise.reject(new Error("Playback blocked"))
          : Promise.resolve()
      }
      demo.focus = () => {
        focused = true
      }
      remote.querySelector<HTMLAnchorElement>('a[href="#remote-demo"]')!.click()
      await Promise.resolve()
      expect(played).toBe(true)
      expect(focused).toBe(Boolean(path))
      const loading = () =>
        screenshots.map((img) => img.classList.contains("loading"))
      expect(loading()).toEqual([
        lang === "en",
        ...screenshots.slice(1).map(() => true),
      ])
      decodes[0].resolve()
      await Promise.resolve()
      expect(loading()).toEqual([
        false,
        ...screenshots.slice(1).map(() => true),
      ])
      for (const image of screenshots.slice(1))
        expect(image.loading).toBe("eager")
      decodes[2].resolve()
      decodes[3].reject(new Error("Image unavailable"))
      await Promise.resolve()
      expect(loading()).toEqual([
        false,
        true,
        false,
        false,
        ...screenshots.slice(4).map(() => true),
      ])
      decodes[1].resolve()
      for (const pending of decodes.slice(4)) pending.resolve()
      await Promise.resolve()
      expect(loading()).toEqual(screenshots.map(() => false))

      const [firstAction, desktop, docker] =
        doc.querySelectorAll(".actions > *")
      expect(firstAction.getAttribute("href")).toBe("#start")
      expect(firstAction.textContent).toContain("npx / bunx")
      const download = doc.querySelector<HTMLAnchorElement>("#download")!
      expect(desktop.contains(download)).toBe(true)
      expect(docker.getAttribute("href")).toBe(
        `${repository}/blob/dev/docs/guides/${lang}/docker.md`,
      )
      expect(download.href).toStartWith(repository + "/releases/download/v")
      expect(download.href).toEndWith(".exe")
      expect(download.textContent).toContain("Windows")
      doc.getElementById("theme")!.click()
      expect(doc.documentElement.classList.contains("light")).toBe(true)
      const menu = doc.querySelector<HTMLDetailsElement>(".split details")!
      menu.open = true
      doc.dispatchEvent(
        new win.KeyboardEvent("keydown", { key: "Tab" }) as unknown as Event,
      )
      expect(menu.open).toBe(true)
      doc.dispatchEvent(
        new win.KeyboardEvent("keydown", { key: "Escape" }) as unknown as Event,
      )
      expect(menu.open).toBe(false)
      menu.open = true
      const buttons = doc.querySelectorAll<HTMLButtonElement>(
        "#start .command button",
      )
      expect(buttons).toHaveLength(2)
      const expected = [
        "npx @jeffreycao/copilot-api@latest start",
        "bunx --bun @jeffreycao/copilot-api start",
      ]
      for (const [index, button] of buttons.entries()) {
        const runner = expected[index].split(" ")[0]
        expect(button.getAttribute("aria-label")).toContain(runner)
        button.click()
        await Promise.resolve()
        expect(menu.open).toBe(false)
        expect(copied).toBe(expected[index])
        expect(doc.getElementById("status")?.textContent).toBe(
          path ? t.failed : `${t.copied} (${runner})`,
        )
      }
    } finally {
      await win.happyDOM.close()
    }
  })
}
