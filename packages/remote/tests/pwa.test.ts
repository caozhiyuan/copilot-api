import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { pwaIcons, versionedAssetType } from "../src/pwa-static"
import { build } from "vite"
import { renderPwaWorker, remotePwaPlugin } from "../pwa-build"
import { installStaticWorker } from "../web/src/pwa-worker"
import { registerRemoteWorker } from "../web/src/pwa"
import { fixture, origin, password } from "./fixtures/http-fixture"

const script = "/assets/index-abcdefgh.js"
const css = "/assets/index-abcdefgh.css"
const icon = "/icons/ca-192-v1.png"
const publicAssets: Record<string, string> = {
  [script]: "text/javascript",
  [css]: "text/css",
  [icon]: "image/png",
}
const cachePrefix = "copilot-remote-static-"

type Scope = Parameters<typeof installStaticWorker>[0]
type TestEvent = {
  request: Request
  waitUntil: (work: Promise<unknown>) => void
  respondWith: (response: Promise<Response>) => void
}

const request = (
  path: string,
  destination = "script",
  init: RequestInit = {},
) => {
  const input = new Request(new URL(path, origin), init)
  Object.defineProperty(input, "destination", { value: destination })
  return input
}

function response(
  url: string,
  mime: string,
  overrides: {
    status?: number
    marker?: string
    redirected?: boolean
    type?: ResponseType
    url?: string
  } = {},
) {
  const result = new Response("fixture", {
    status: overrides.status ?? 200,
    headers: {
      "Content-Type": mime + "; charset=utf-8",
      "X-Remote-Public-Asset": overrides.marker ?? "1",
      "Cache-Control": "no-store",
    },
  })
  Object.defineProperties(result, {
    url: { value: overrides.url ?? url },
    type: { value: overrides.type ?? "basic" },
    redirected: { value: overrides.redirected ?? false },
    clone: { value: () => response(url, mime, overrides) },
  })
  return result
}

function scopeFixture() {
  const listeners = new Map<string, (event: TestEvent) => void>()
  const stored = new Map<string, Response>()
  const fetched: string[] = []
  const deleted: string[] = []
  const opened: string[] = []
  const background: Promise<unknown>[] = []
  let skip = 0,
    claims = 0
  const state = {
    failOpen: false,
    failPut: false,
    putGate: undefined as Promise<void> | undefined,
    failKeys: false,
    offline: false,
    network: (req: Request) =>
      response(
        req.url,
        publicAssets[new URL(req.url).pathname] ?? "text/plain",
      ),
  }
  const cache = {
    async match(url: string) {
      return stored.get(url)?.clone()
    },
    async put(url: string, item: Response) {
      if (state.putGate) await state.putGate
      if (state.failPut) throw new Error("Quota exceeded")
      stored.set(url, item)
    },
  } as unknown as Cache
  const scope: Scope = {
    location: { origin },
    caches: {
      async keys() {
        if (state.failKeys) throw new Error("Unavailable")
        return [cachePrefix + "old", cachePrefix + "v1", "unrelated"]
      },
      async delete(name) {
        deleted.push(name)
        return true
      },
      async open(name) {
        if (state.failOpen) throw new Error("Unavailable")
        opened.push(name)
        return cache
      },
    },
    clients: {
      async claim() {
        claims++
      },
    },
    async skipWaiting() {
      skip++
    },
    async fetch(req) {
      fetched.push(req.url)
      if (state.offline) throw new Error("Offline")
      return state.network(req)
    },
    addEventListener(type, listener) {
      listeners.set(type, listener)
    },
  }
  async function lifetime(type: "install" | "activate") {
    let work: Promise<unknown> | undefined
    listeners.get(type)!({
      request: request("/"),
      waitUntil: (value) => {
        work = value
      },
      respondWith: () => {
        throw Error("Unexpected response")
      },
    })
    await work
  }
  function intercept(req: Request) {
    let result: Promise<Response> | undefined
    listeners.get("fetch")!({
      request: req,
      waitUntil: (work) => {
        background.push(work)
      },
      respondWith: (value) => {
        result = value
      },
    })
    return result
  }
  return {
    scope,
    state,
    stored,
    fetched,
    deleted,
    opened,
    background,
    lifetime,
    intercept,
    skips: () => skip,
    claims: () => claims,
  }
}

test("PWA worker only handles exact build assets, with static response validation and safe update cleanup", async () => {
  const f = scopeFixture()
  installStaticWorker(f.scope, publicAssets, "v1")
  await f.lifetime("install")
  await f.lifetime("activate")
  expect(f.skips()).toBe(1)
  expect(f.claims()).toBe(1)
  expect(f.deleted).toEqual([cachePrefix + "old"])
  for (const [path, destination] of [
    [script, "script"],
    [css, "style"],
    [icon, "image"],
  ]) {
    expect(await (await f.intercept(request(path, destination)))?.text()).toBe(
      "fixture",
    )
  }
  expect(f.fetched).toHaveLength(3)
  expect(f.opened).toEqual(Array.from({ length: 3 }, () => cachePrefix + "v1"))
  expect([...f.stored.keys()]).toEqual(
    Object.keys(publicAssets).map((path) => origin + path),
  )
  f.state.offline = true
  expect(await (await f.intercept(request(script)))?.text()).toBe("fixture")
  expect(f.fetched).toHaveLength(3)
  const navigation = request(script)
  Object.defineProperty(navigation, "mode", { value: "navigate" })
  for (const blocked of [
    request("/", "document"),
    request("/api/state"),
    request("/api/session"),
    request("/api/events"),
    request("/api/preview", "image"),
    request("/api/login", "", { method: "POST" }),
    request("/api/logout-all", "", { method: "POST" }),
    request("/api/messages", "", { method: "POST" }),
    request("/manifest.webmanifest"),
    request("/sw.js"),
    request("/assets/secret-abcdefgh.js"),
    request(script + "?user=private"),
    request(script + "#other"),
    request("https://other.example" + script),
    request(script, "script", { method: "POST" }),
    request(script, "style"),
    navigation,
    request(script, "script", { cache: "no-store" }),
    request(script, "script", { headers: { Range: "bytes=0-1" } }),
  ])
    expect(f.intercept(blocked)).toBeUndefined()
  expect(f.fetched).toHaveLength(3)
  expect(f.stored.size).toBe(3)
  f.state.failKeys = true
  await f.lifetime("activate")
  expect(f.claims()).toBe(2)
})

test("static responses reach the page while the worker finishes a slow cache write", async () => {
  const f = scopeFixture()
  installStaticWorker(f.scope, publicAssets, "v1")
  const write = Promise.withResolvers<void>()
  f.state.putGate = write.promise
  expect(await (await f.intercept(request(script)))?.text()).toBe("fixture")
  expect(f.background).toHaveLength(1)
  expect(f.stored.size).toBe(0)
  write.resolve()
  await Promise.all(f.background)
  expect(f.stored.has(origin + script)).toBe(true)
})

test("non-static responses and cache/storage failures never poison or block the network", async () => {
  const f = scopeFixture()
  installStaticWorker(f.scope, publicAssets, "v2")
  for (const invalid of [
    response(origin + script, "text/javascript", { status: 404 }),
    response(origin + script, "text/javascript", { marker: "" }),
    response(origin + script, "text/html"),
    response(origin + script, "text/javascript", { redirected: true }),
    response(origin + script, "text/javascript", { type: "cors" }),
    response(origin + script, "text/javascript", { url: origin + css }),
  ]) {
    f.state.network = () => invalid
    expect(await f.intercept(request(script))).toBe(invalid)
    expect(f.stored.size).toBe(0)
  }
  f.state.network = (req) => response(req.url, "text/javascript")
  f.stored.set(origin + script, response(origin + script, "text/html"))
  expect(await (await f.intercept(request(script)))?.text()).toBe("fixture")
  expect(f.stored.get(origin + script)?.headers.get("Content-Type")).toBe(
    "text/javascript; charset=utf-8",
  )
  f.stored.clear()
  f.state.failOpen = true
  expect((await f.intercept(request(script)))?.status).toBe(200)
  f.state.failOpen = false
  f.state.failPut = true
  expect((await f.intercept(request(script)))?.status).toBe(200)
  await Promise.all(f.background)
  expect(f.stored.size).toBe(0)
  f.state.offline = true
  await expect(f.intercept(request(script))).rejects.toThrow("Offline")
})

test("built worker is an executable classic script with versioned asset paths and a new cache version on changes", async () => {
  const source = await readFile(
    new URL("../web/src/pwa-worker.ts", import.meta.url),
    "utf8",
  )
  const files = [
    "index.html",
    "manifest.webmanifest",
    "assets/index-abcdefgh.js",
    "assets/index-abcdefgh.css",
    "assets/private.js",
  ]
  const alpha = await renderPwaWorker(files, source, [new Uint8Array([1])])
  const next = await renderPwaWorker(["assets/index-eeeeeeee.js"], source, [
    new Uint8Array([1]),
  ])
  const iconChange = await renderPwaWorker(files, source, [new Uint8Array([2])])
  expect(next).not.toBe(alpha)
  expect(iconChange).not.toBe(alpha)
  expect(next).not.toContain(script)
  const a = scopeFixture(),
    b = scopeFixture()
  runInNewContext(alpha, { self: a.scope, URL })
  runInNewContext(next, { self: b.scope, URL })
  expect((await a.intercept(request(script)))?.status).toBe(200)
  expect(a.intercept(request("/assets/private.js"))).toBeUndefined()
  expect(a.intercept(request("/index.html", "document"))).toBeUndefined()
  expect(b.intercept(request(script))).toBeUndefined()
  expect(
    (await b.intercept(request("/assets/index-eeeeeeee.js")))?.status,
  ).toBe(200)
  expect(a.opened[0]).not.toBe(b.opened[0])
  expect(versionedAssetType(script)).toBe("text/javascript")
  expect(versionedAssetType(css)).toBe("text/css")
  expect(versionedAssetType("/assets/private.js")).toBeUndefined()
})

test("Vite emits the exact hashed JavaScript and CSS names in its PWA worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "remote-pwa-vite-"))
  try {
    await writeFile(
      join(root, "index.html"),
      '<link rel="stylesheet" href="/style.css"><script type="module" src="/main.js"></script>',
    )
    await writeFile(join(root, "style.css"), "body { color: black }")
    await writeFile(
      join(root, "main.js"),
      'document.body.textContent = "fixture"',
    )
    const result = await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [remotePwaPlugin()],
      build: { write: false },
    })
    if (Array.isArray(result) || !("output" in result))
      throw Error("Expected bundle")
    const worker = result.output.find((entry) => entry.fileName === "sw.js")
    if (worker?.type !== "asset" || typeof worker.source !== "string")
      throw Error("Expected worker")
    const names = result.output
      .map((entry) => entry.fileName)
      .filter((name) => versionedAssetType("/" + name))
    expect(names).toHaveLength(2)
    for (const name of names) expect(worker.source).toContain("/" + name)
    expect(worker.source).not.toContain("/index.html")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("registration is optional and only attempted in secure contexts", async () => {
  const calls: unknown[] = []
  const serviceWorker = {
    async register(...args: unknown[]) {
      calls.push(args)
      throw new Error("Blocked")
    },
  }
  await registerRemoteWorker({
    isSecureContext: false,
    navigator: { serviceWorker },
  })
  await registerRemoteWorker({ isSecureContext: true, navigator: {} })
  expect(calls).toEqual([])
  await registerRemoteWorker({
    isSecureContext: true,
    navigator: { serviceWorker },
  })
  expect(calls).toEqual([["/sw.js", { scope: "/", updateViaCache: "none" }]])
})

test("PWA HTTP assets are public, exact and marked only for versioned static files; auth/API and CSP stay strict", async () => {
  const path = await mkdtemp(join(tmpdir(), "remote-pwa-"))
  const f = await fixture(origin, false, undefined, undefined, path)
  try {
    await mkdir(join(path, "assets"))
    await mkdir(join(path, "icons"))
    await writeFile(join(path, "index.html"), "<html>fixture</html>")
    await writeFile(join(path, "sw.js"), "worker")
    await writeFile(join(path, "assets", script.split("/").at(-1)!), "script")
    await writeFile(join(path, "assets", "plain.js"), "plain")
    await writeFile(join(path, "assets", css.split("/").at(-1)!), "style")
    const manifestPath = new URL(
      "../web/public/manifest.webmanifest",
      import.meta.url,
    )
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      display: string
      scope: string
      start_url: string
      icons: { src: string; sizes: string; purpose: string }[]
    }
    expect(manifest).toMatchObject({
      display: "standalone",
      scope: "/",
      start_url: "/",
    })
    expect(
      manifest.icons.some(
        (entry) => entry.sizes === "512x512" && entry.purpose === "maskable",
      ),
    ).toBe(true)
    await writeFile(
      join(path, "manifest.webmanifest"),
      JSON.stringify(manifest),
    )
    for (const iconPath of Object.keys(pwaIcons)) {
      const bytes = await readFile(
        new URL("../web/public" + iconPath, import.meta.url),
      )
      const size = Number(/ca-(\d+)/.exec(iconPath)?.[1])
      expect(bytes.subarray(0, 8)).toEqual(
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      )
      expect(bytes.readUInt32BE(16)).toBe(size)
      expect(bytes.readUInt32BE(20)).toBe(size)
      await writeFile(join(path, iconPath.slice(1)), bytes)
    }
    for (const [route, mime, marker] of [
      ["/", "text/html", null],
      ["/manifest.webmanifest", "application/manifest+json", null],
      ["/sw.js", "text/javascript", null],
      [script, "text/javascript", "1"],
      [css, "text/css", "1"],
      ["/assets/plain.js", "text/javascript", null],
      ...Object.keys(pwaIcons).map((name) => [name, "image/png", "1"]),
    ] as [string, string, string | null][]) {
      const got = await f.request(route)
      expect(got.status).toBe(200)
      expect(got.headers.get("Cache-Control")).toBe("no-store")
      expect(got.headers.get("Content-Type")).toStartWith(mime)
      expect(got.headers.get("X-Remote-Public-Asset")).toBe(marker)
      expect(got.headers.get("Content-Security-Policy")).toContain(
        "worker-src 'self'; manifest-src 'self'",
      )
      expect(
        (await f.request(route, undefined, { host: "unexpected.example" }))
          .status,
      ).toBe(403)
    }
    for (const invalid of [
      "/icons/secret.png",
      "/assets/config.json",
      "/assets/missing-abcdefgh.js",
    ]) {
      const got = await f.request(invalid)
      expect(got.status).toBe(404)
      expect(got.headers.get("X-Remote-Public-Asset")).toBeNull()
    }
    await rm(join(path, "sw.js"))
    expect((await f.request("/sw.js")).status).toBe(404)
    expect((await f.request("/api/state")).status).toBe(401)
    const auth = await f.login()
    for (const route of ["/api/session", "/api/state"]) {
      const got = await f.request(route, undefined, auth)
      expect(got.status).toBe(200)
      expect(got.headers.get("Cache-Control")).toBe("no-store")
      expect(got.headers.get("X-Remote-Public-Asset")).toBeNull()
    }
    const login = await f.request("/api/login", { password })
    expect(login.headers.get("X-Remote-Public-Asset")).toBeNull()
    expect(login.headers.get("Cache-Control")).toBe("no-store")
    expect((await f.request("/api/logout-all", {}, auth)).status).toBe(200)
  } finally {
    f.close()
    await rm(path, { recursive: true, force: true })
  }
})
