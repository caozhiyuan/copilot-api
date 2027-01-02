import type { Hono } from "hono"

import { validatePublicOrigin } from "../config"
import type { AppOptions, Environment } from "./types"

// Install before all routes, including login and public static files.
export function registerOriginGuard(
  app: Hono<Environment>,
  options: AppOptions,
) {
  const listenerOrigin = new URL(options.origin)
  if (
    listenerOrigin.href !== listenerOrigin.origin + "/"
    || listenerOrigin.username
    || listenerOrigin.password
    || (options.loopbackHttp === true ?
      !listenerOrigin.port
      || options.origin !== `http://127.0.0.1:${listenerOrigin.port}`
    : listenerOrigin.protocol !== "https:")
  ) {
    throw new Error(
      "Use an HTTPS origin or explicitly enable HTTP on 127.0.0.1.",
    )
  }
  const publicOrigin = validatePublicOrigin(
    options.publicOrigin,
    options.loopbackHttp === true,
  )
  const browserOrigins = [listenerOrigin]
  if (publicOrigin) browserOrigins.push(new URL(publicOrigin))

  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store")
    c.header("X-Content-Type-Options", "nosniff")
    c.header("X-Frame-Options", "DENY")
    c.header("Referrer-Policy", "no-referrer")
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    )
    // Match Host and Origin as one pair. Forwarded headers never select a
    // browser origin; a proxy must preserve the original Host.
    const host = c.req.header("host")?.toLowerCase()
    if (!browserOrigins.some((url) => url.host === host)) {
      return c.json({ error: "Unexpected host." }, 403)
    }
    const origin = c.req.header("origin")
    const api = c.req.path.startsWith("/api/")
    const fetchSite = c.req.header("sec-fetch-site")
    if (
      (api && (fetchSite === "cross-site" || fetchSite === "same-site"))
      || ((c.req.method === "POST" || (api && origin !== undefined))
        && !browserOrigins.some(
          (url) => url.host === host && url.origin === origin,
        ))
    ) {
      return c.json({ error: "Unexpected origin." }, 403)
    }
    await next()
  })
}
