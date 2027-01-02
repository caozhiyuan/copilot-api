type LifetimeEvent = { waitUntil: (work: Promise<unknown>) => void }
type StaticFetchEvent = LifetimeEvent & {
  request: Request
  respondWith: (response: Promise<Response>) => void
}

type StaticWorker = {
  location: { origin: string }
  caches: Pick<CacheStorage, "keys" | "delete" | "open">
  clients: { claim: () => Promise<void> }
  skipWaiting: () => Promise<void>
  fetch: (request: Request) => Promise<Response>
  addEventListener: {
    (
      type: "install" | "activate",
      listener: (event: LifetimeEvent) => void,
    ): void
    (type: "fetch", listener: (event: StaticFetchEvent) => void): void
  }
}

// This entry is rendered as a classic isolated worker by the build. The
// allowlist and version come from the actual immutable Vite output, not from
// request parameters or the server's API routes.
export function installStaticWorker(
  scope: StaticWorker,
  assets: Record<string, string>,
  version: string,
) {
  const prefix = "copilot-remote-static-"
  const cacheName = prefix + version
  const allowed = new Map(Object.entries(assets))
  const safeResponse = (response: Response, url: string, mime: string) =>
    response.status === 200
    && response.type === "basic"
    && !response.redirected
    && response.url === url
    && response.headers.get("X-Remote-Public-Asset") === "1"
    && response.headers.get("Content-Type")?.split(";")[0] === mime

  async function staticResponse(event: StaticFetchEvent, mime: string) {
    const { request } = event
    let cache: Cache | undefined
    try {
      cache = await scope.caches.open(cacheName)
      const hit = await cache.match(request.url)
      if (hit && safeResponse(hit, request.url, mime)) return hit
    } catch {
      // Storage may be unavailable or full; do not turn that into a UI outage.
    }
    const response = await scope.fetch(request)
    if (cache && safeResponse(response, request.url, mime))
      event.waitUntil(cache.put(request.url, response.clone()).catch(() => {}))
    return response
  }

  scope.addEventListener("install", (event) =>
    event.waitUntil(scope.skipWaiting()),
  )
  scope.addEventListener("activate", (event) => {
    event.waitUntil(
      (async () => {
        try {
          const names = await scope.caches.keys()
          await Promise.all(
            names
              .filter((name) => name.startsWith(prefix) && name !== cacheName)
              .map((name) => scope.caches.delete(name)),
          )
        } catch {
          // A failed cleanup must not prevent the network-only parts of Remote.
        }
        await scope.clients.claim()
      })(),
    )
  })
  scope.addEventListener("fetch", (event) => {
    const request = event.request
    const url = new URL(request.url)
    const mime = allowed.get(url.pathname)
    const destination =
      mime === "text/javascript" ? "script"
      : mime === "text/css" ? "style"
      : "image"
    if (
      !mime
      || request.method !== "GET"
      || request.mode === "navigate"
      || request.destination !== destination
      || request.cache === "no-store"
      || request.headers.has("Range")
      || url.origin !== scope.location.origin
      || url.search
      || url.hash
    )
      return
    event.respondWith(staticResponse(event, mime))
  })
}
