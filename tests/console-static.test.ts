import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  invalidateConfigCache,
  reloadConfig,
} from "@copilot-api/runtime/config"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { createServer } from "~/server"

const originalConfigPath = PATHS.CONFIG_PATH

let tempRoot = ""
let webDir = ""

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-console-web-"))
  webDir = path.join(tempRoot, "web")
  fs.mkdirSync(path.join(webDir, "assets"), { recursive: true })
  fs.writeFileSync(
    path.join(webDir, "index.html"),
    '<!doctype html><html><head><title>Console</title></head><body><div id="root"></div></body></html>',
  )
  fs.writeFileSync(
    path.join(webDir, "assets", "app.js"),
    'console.log("console");',
  )
  fs.writeFileSync(
    path.join(webDir, "assets", "app.css"),
    "body { margin: 0; }",
  )
  fs.writeFileSync(path.join(tempRoot, "secret.txt"), "top-secret")

  PATHS.CONFIG_PATH = path.join(tempRoot, "config.json")
  fs.writeFileSync(
    PATHS.CONFIG_PATH,
    JSON.stringify({
      auth: {
        adminApiKey: "admin-key",
        apiKeyConfigs: [{ id: "k1", key: "client-key", enabled: true }],
      },
    }),
  )
  invalidateConfigCache()
  reloadConfig()
})

afterEach(() => {
  PATHS.CONFIG_PATH = originalConfigPath
  invalidateConfigCache()
  if (tempRoot) {
    fs.rmSync(tempRoot, { recursive: true, force: true })
    tempRoot = ""
  }
})

describe("console static hosting", () => {
  test("serves the website icon without credentials at the browser fallback URL", async () => {
    const app = createServer({ networkExposed: true, consoleWebDir: webDir })
    const icon = fs.readFileSync(
      new URL("../desktop/assets/tray-icon-colored.svg", import.meta.url),
      "utf8",
    )
    const html = fs.readFileSync(
      new URL("../desktop/index.html", import.meta.url),
      "utf8",
    )
    expect(html).toContain(
      'rel="icon" type="image/svg+xml" href="/assets/tray-icon-colored.svg"',
    )

    const res = await app.request("/favicon.ico")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("image/svg+xml")
    expect(await res.text()).toBe(icon)
    expect((await app.request("/favicon.ico", { method: "HEAD" })).status).toBe(
      200,
    )
    expect((await app.request("/favicon.ico", { method: "POST" })).status).toBe(
      401,
    )
  })

  test("serves static console shell without auth while keeping APIs protected", async () => {
    const app = createServer({ networkExposed: true, consoleWebDir: webDir })

    const rootRes = await app.request("/console")
    expect(rootRes.status).toBe(200)
    expect(rootRes.headers.get("content-type")).toContain("text/html")
    expect(rootRes.headers.get("cache-control")).toBe("no-cache")
    expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(rootRes.headers.get("x-frame-options")).toBe("DENY")
    const csp = rootRes.headers.get("content-security-policy")
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(await rootRes.text()).toContain("<title>Console</title>")

    const slashRes = await app.request("/console/")
    expect(slashRes.status).toBe(200)
    expect(await slashRes.text()).toContain("<title>Console</title>")

    const jsRes = await app.request("/console/assets/app.js")
    expect(jsRes.status).toBe(200)
    expect(jsRes.headers.get("content-type")).toContain(
      "application/javascript",
    )
    expect(jsRes.headers.get("cache-control")).toContain("immutable")

    const cssRes = await app.request("/console/assets/app.css")
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers.get("content-type")).toContain("text/css")

    // SPA fallback for client-side sub-routes without an extension.
    const spaRes = await app.request("/console/providers")
    expect(spaRes.status).toBe(200)
    expect(spaRes.headers.get("content-security-policy")).toContain(
      "default-src 'self'",
    )
    expect(await spaRes.text()).toContain("<title>Console</title>")

    // Missing asset with extension returns 404.
    const missingAsset = await app.request("/console/assets/missing.js")
    expect(missingAsset.status).toBe(404)

    // Protected API routes still require authentication.
    expect((await app.request("/admin/status")).status).toBe(401)
    expect((await app.request("/v1/models")).status).toBe(401)

    const report = await app.request("/console/usage?period=this_week")
    expect(report.status).toBe(200)
    expect(await report.text()).toContain("<title>Console</title>")
    expect(report.headers.get("content-security-policy")).toContain(
      "connect-src 'self'",
    )
    for (const path of [
      "/usage-viewer",
      "/usage-viewer/",
      "/token-usage",
      "/usage/codex",
    ]) {
      expect((await app.request(path)).status).toBe(401)
    }
  })

  test("requires auth and blocks non-GET requests under /console from reaching provider routes", async () => {
    const app = createServer({ networkExposed: true, consoleWebDir: webDir })

    // HEAD remains allowed for static console assets without auth.
    const headRes = await app.request("/console", { method: "HEAD" })
    expect(headRes.status).toBe(200)

    // Unauthenticated non-GET requests under /console must be rejected with 401.
    for (const reqPath of [
      "/console",
      "/console/v1/responses",
      "/console/responses",
      "/console/v1/messages",
    ]) {
      const res = await app.request(reqPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test" }),
      })
      expect(res.status).toBe(401)
    }

    // Authenticated non-GET requests under /console return 405 instead of falling through to /:provider/*.
    for (const reqPath of ["/console", "/console/v1/responses"]) {
      const res = await app.request(reqPath, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": "client-key",
        },
        body: JSON.stringify({ model: "test" }),
      })
      expect(res.status).toBe(405)
      expect(res.headers.get("allow")).toBe("GET, HEAD")
    }
  })

  test("rejects path traversal and malformed encodings under /console", async () => {
    const app = createServer({ consoleWebDir: webDir })

    // Normalized outside /console -> hits protected auth middleware (401), never leaks.
    const normalizedOut = await app.request("/console/%2e%2e/secret.txt")
    expect(normalizedOut.status).toBe(401)
    expect(await normalizedOut.text()).not.toContain("top-secret")

    // Traversal staying under /console/* is rejected with 400 by the route guard.
    const encodedTraversal = await app.request(
      "/console/assets/%2e%2e%2f%2e%2e%2fsecret.txt",
    )
    expect(encodedTraversal.status).toBe(400)
    expect(await encodedTraversal.text()).not.toContain("top-secret")

    // Traversal attempting to serve index.html via assets/ prefix is rejected with 400.
    const indexViaAssets = await app.request(
      "/console/assets/%2e%2e%2findex.html",
    )
    expect(indexViaAssets.status).toBe(400)

    const backslash = await app.request("/console/%5c..%5csecret.txt")
    expect(backslash.status).toBe(400)

    const badEncoding = await app.request("/console/%E0%A4%A")
    expect(badEncoding.status).toBe(400)
  })

  test("resolves default dist/web directory when built and returns 503 when missing", async () => {
    const emptyDir = path.join(tempRoot, "empty")
    fs.mkdirSync(emptyDir, { recursive: true })
    const missingApp = createServer({ consoleWebDir: emptyDir })

    const res = await missingApp.request("/console")
    expect(res.status).toBe(503)
    expect(res.headers.get("x-frame-options")).toBe("DENY")
    expect(res.headers.get("content-security-policy")).toContain(
      "default-src 'self'",
    )
    expect(await res.text()).toContain("bun run build:web")

    const subRes = await missingApp.request("/console/assets/app.js")
    expect(subRes.status).toBe(503)

    // Default resolution finds built dist/web when present, or falls back to 503.
    const defaultApp = createServer()
    const defaultRes = await defaultApp.request("/console")
    expect([200, 503]).toContain(defaultRes.status)
  })

  test("locks the CSP script hash to the inline theme bootstrap", async () => {
    const html = fs.readFileSync(
      new URL("../desktop/index.html", import.meta.url),
      "utf8",
    )
    const match = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(match?.[1]).toBeDefined()
    const hash = createHash("sha256")
      .update(match![1].replace(/\r\n?/g, "\n"), "utf8")
      .digest("base64")

    const app = createServer({ consoleWebDir: webDir })
    const res = await app.request("/console")
    expect(res.headers.get("content-security-policy")).toContain(
      `script-src 'self' 'sha256-${hash}'`,
    )
  })

  test("preserves HTML headers for an index symlink within the web root", async () => {
    const indexPath = path.join(webDir, "index.html")
    const target = path.join(webDir, "entry")
    fs.renameSync(indexPath, target)
    try {
      fs.symlinkSync(target, indexPath, "file")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return
      throw error
    }

    const app = createServer({ consoleWebDir: webDir })
    for (const url of [
      "/console",
      "/console/index.html",
      "/console/providers",
    ]) {
      const res = await app.request(url)
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toContain("text/html")
      expect(res.headers.get("content-security-policy")).toContain(
        "default-src 'self'",
      )
      expect(res.headers.get("x-frame-options")).toBe("DENY")
      expect(await res.text()).toContain("<title>Console</title>")
    }
  })

  test("rejects symlinks that escape the console web root", async () => {
    const linkPath = path.join(webDir, "assets", "escaped.txt")
    try {
      fs.symlinkSync(path.join(tempRoot, "secret.txt"), linkPath, "file")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return
      throw error
    }

    const app = createServer({ consoleWebDir: webDir })
    const res = await app.request("/console/assets/escaped.txt")
    expect(res.status).toBe(400)
    expect(await res.text()).not.toContain("top-secret")
  })
})
