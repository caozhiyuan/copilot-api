import { Hono, type Context } from "hono"
import fs from "node:fs"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

export interface ConsoleRouteOptions {
  webDir?: string
}

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
}

const CONSOLE_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'sha256-87HnO4veKkSqRtUfJ9yxw4VFVAzXdT/0T8Mjavv1NmQ='",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
].join("; ")

const MISSING_CONSOLE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Copilot API Web Console</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; margin: 3rem auto; max-width: 38rem; padding: 0 1.25rem; color: #18181b; background: #fafafa; line-height: 1.6; }
      code { background: #e4e4e7; padding: 0.15rem 0.4rem; border-radius: 0.25rem; }
      @media (prefers-color-scheme: dark) {
        body { color: #f4f4f5; background: #0a0a0c; }
        code { background: #27272a; }
      }
    </style>
  </head>
  <body>
    <h1>Web Console assets are not built</h1>
    <p>Run <code>bun run build:web</code> from the repository root (or use a published npm / Docker build) to enable the built-in Web Console.</p>
  </body>
</html>
`

let cachedDefaultWebDir: string | null | undefined

function resolveDefaultWebDir(): string | null {
  if (
    cachedDefaultWebDir
    && fs.existsSync(path.join(cachedDefaultWebDir, "index.html"))
  ) {
    return cachedDefaultWebDir
  }
  const candidates = [
    fileURLToPath(new URL("./web", import.meta.url)),
    fileURLToPath(new URL("../dist/web", import.meta.url)),
    fileURLToPath(new URL("../../../dist/web", import.meta.url)),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "index.html"))) {
      cachedDefaultWebDir = path.resolve(candidate)
      return cachedDefaultWebDir
    }
  }
  cachedDefaultWebDir = null
  return null
}

export function hasBuiltConsoleWebDir(): boolean {
  return resolveDefaultWebDir() !== null
}

function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return MIME_TYPES[ext] ?? "application/octet-stream"
}

function resolveSafeFilePath(
  rootDir: string,
  rawSubPath: string,
): { filePath: string; isHashedAsset: boolean } | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawSubPath)
  } catch {
    return null
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return null
  }
  const normalized = decoded.replace(/^\/+/, "")
  if (!normalized) {
    return { filePath: path.join(rootDir, "index.html"), isHashedAsset: false }
  }
  const segments = normalized.split("/")
  if (segments.some((segment) => segment === ".." || segment === ".")) {
    return null
  }
  const resolved = path.resolve(rootDir, normalized)
  const boundary =
    rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`
  if (!resolved.startsWith(boundary)) {
    return null
  }
  const relative = path.relative(rootDir, resolved)
  const isHashedAsset = relative.startsWith(`assets${path.sep}`)
  return { filePath: resolved, isHashedAsset }
}

type ContainedFileResult =
  | { status: "ok"; filePath: string }
  | { status: "missing" }
  | { status: "outside" }

async function resolveContainedFilePath(
  rootDir: string,
  filePath: string,
): Promise<ContainedFileResult> {
  try {
    const [realRootDir, realFilePath] = await Promise.all([
      fsPromises.realpath(rootDir),
      fsPromises.realpath(filePath),
    ])
    const boundary =
      realRootDir.endsWith(path.sep) ? realRootDir : `${realRootDir}${path.sep}`
    return realFilePath.startsWith(boundary) ?
        { status: "ok", filePath: realFilePath }
      : { status: "outside" }
  } catch {
    return { status: "missing" }
  }
}

function invalidPathResponse(): Response {
  return new Response("Invalid path", { status: 400 })
}

function missingConsoleResponse(): Response {
  return new Response(MISSING_CONSOLE_HTML, {
    status: 503,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": CONSOLE_CONTENT_SECURITY_POLICY,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Cache-Control": "no-store",
    },
  })
}

export function createConsoleRoutes(options: ConsoleRouteOptions = {}): Hono {
  const routes = new Hono()

  const getRootDir = (): string | null => {
    if (options.webDir) {
      const resolved = path.resolve(options.webDir)
      return fs.existsSync(path.join(resolved, "index.html")) ? resolved : null
    }
    return resolveDefaultWebDir()
  }

  const serveFile = async (
    realFilePath: string,
    requestedPath: string,
    isImmutableAsset: boolean,
  ) => {
    const content = await fsPromises.readFile(realFilePath)
    const contentType = getContentType(requestedPath)
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control":
        isImmutableAsset ? "public, max-age=31536000, immutable" : "no-cache",
    }
    if (contentType.startsWith("text/html")) {
      headers["Content-Security-Policy"] = CONSOLE_CONTENT_SECURITY_POLICY
      headers["X-Frame-Options"] = "DENY"
    }
    return new Response(content, { status: 200, headers })
  }

  const serveIndex = async () => {
    const rootDir = getRootDir()
    if (!rootDir) {
      return missingConsoleResponse()
    }
    const indexPath = path.join(rootDir, "index.html")
    const resolvedIndex = await resolveContainedFilePath(rootDir, indexPath)
    if (resolvedIndex.status === "outside") {
      return invalidPathResponse()
    }
    if (resolvedIndex.status === "missing") {
      return missingConsoleResponse()
    }
    return serveFile(resolvedIndex.filePath, indexPath, false)
  }

  routes.get("/", serveIndex)

  routes.get("/*", async (c) => {
    const rootDir = getRootDir()
    if (!rootDir) {
      return serveIndex()
    }

    const prefix = "/console/"
    const reqPath = c.req.path
    const subPath =
      reqPath.startsWith(prefix) ? reqPath.slice(prefix.length) : ""

    const resolved = resolveSafeFilePath(rootDir, subPath)
    if (!resolved) {
      return c.text("Invalid path", 400)
    }

    const contained = await resolveContainedFilePath(rootDir, resolved.filePath)
    if (contained.status === "outside") {
      return invalidPathResponse()
    }

    try {
      if (contained.status === "ok") {
        const stat = await fsPromises.stat(contained.filePath)
        if (stat.isFile()) {
          return await serveFile(
            contained.filePath,
            resolved.filePath,
            resolved.isHashedAsset,
          )
        }
      }
    } catch {
      // Fall through to 404 for missing asset files, or SPA fallback for routes.
    }

    if (path.extname(resolved.filePath)) {
      return c.text("Not Found", 404)
    }

    return serveIndex()
  })

  const methodNotAllowed = (c: Context) => {
    c.header("Allow", "GET, HEAD")
    return c.text("Method Not Allowed", 405)
  }

  routes.all("/", methodNotAllowed)
  routes.all("/*", methodNotAllowed)

  return routes
}
