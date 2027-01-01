import { randomBytes, scrypt, timingSafeEqual } from "node:crypto"
import { promisify } from "node:util"
import type { Context, Hono } from "hono"

import { maxBodyBytes, readJson, stringField } from "./http-validation"
import type { AppOptions, Environment, Session } from "./http-types"

const deriveKey = promisify(scrypt)
const token = () => randomBytes(32).toString("hex")
const cookieName = "copilot_remote_session"
const sessionLifetime = 8 * 60 * 60 * 1000
const maxSessions = 16
export const maxStreams = 4

export async function hashPassword(password: string): Promise<string> {
  if (
    password.length < 12
    || Buffer.byteLength(password) > 1024
    || /\s/.test(password)
  ) {
    throw new Error(
      "Password must have at least 12 characters, at most 1024 bytes, and no whitespace.",
    )
  }
  const salt = randomBytes(16)
  const key = (await deriveKey(password, salt, 64)) as Buffer
  return `scrypt:${salt.toString("hex")}:${key.toString("hex")}`
}

async function verifyPassword(
  password: string,
  hash: string,
): Promise<boolean> {
  if (Buffer.byteLength(password) > 1024) return false
  const [, salt, stored] = hash.split(":")
  const expected = Buffer.from(stored, "hex")
  const actual = (await deriveKey(
    password,
    Buffer.from(salt, "hex"),
    64,
  )) as Buffer
  return timingSafeEqual(expected, actual)
}

export class InvalidSession extends Error {}

// All protected routes and streams share the same session identity and pool.
export function registerAuth(app: Hono<Environment>, options: AppOptions) {
  const { passwordHash, now = Date.now, lifetimeMs = sessionLifetime } = options
  if (!/^scrypt:[a-f\d]{32}:[a-f\d]{128}$/.test(passwordHash)) {
    throw new Error("Invalid password hash.")
  }
  const sessions = new Map<string, Session>()
  let loginInProgress = false
  let attempts: number[] = []

  function revoke(id: string) {
    const session = sessions.get(id)
    sessions.delete(id)
    session?.streams.forEach((end) => end())
  }

  function prune() {
    for (const [id, session] of sessions) {
      if (session.expires <= now()) revoke(id)
    }
  }

  function sessionId(cookie: string | undefined): string {
    const parts = (cookie ?? "")
      .split(";")
      .map((entry) => entry.trim())
      .filter((entry) => entry.startsWith(cookieName + "="))
    if (parts.length !== 1) return ""
    const id = parts[0].slice(cookieName.length + 1)
    return /^[a-f\d]{64}$/.test(id) ? id : ""
  }

  function cookie(id: string, age: number) {
    return `${cookieName}=${id}; Max-Age=${age}; Path=/; HttpOnly; SameSite=Strict; Secure`
  }

  app.get("/api/session", (c) => {
    prune()
    const session = sessions.get(sessionId(c.req.header("cookie")))
    return session ?
        c.json({ authenticated: true, csrf: session.csrf })
      : c.json({ authenticated: false })
  })

  app.post("/api/login", async (c) => {
    const password = stringField(await readJson(c.req.raw), "password", 1024)
    attempts = attempts.filter((time) => now() - time < 60_000)
    // A global bound works behind a reverse proxy without trusting forwarded IPs.
    if (loginInProgress || attempts.length >= 5) {
      c.header("Retry-After", "60")
      return c.json(
        { error: "Too many login attempts. Try again shortly." },
        429,
      )
    }
    loginInProgress = true
    attempts.push(now())
    try {
      if (!(await verifyPassword(password, passwordHash))) {
        return c.json({ error: "Invalid password." }, 401)
      }
      prune()
      revoke(sessionId(c.req.header("cookie")))
      while (sessions.size >= maxSessions) {
        const oldest = sessions.keys().next().value
        if (oldest === undefined) break
        revoke(oldest)
      }
      const id = token()
      const session: Session = {
        csrf: token(),
        expires: now() + lifetimeMs,
        streams: new Set(),
      }
      sessions.set(id, session)
      c.header("Set-Cookie", cookie(id, Math.floor(lifetimeMs / 1000)))
      return c.json({ authenticated: true, csrf: session.csrf })
    } finally {
      loginInProgress = false
    }
  })

  app.use("/api/*", async (c, next) => {
    prune()
    const id = sessionId(c.req.header("cookie"))
    const session = sessions.get(id)
    if (!session) return c.json({ error: "Sign in required." }, 401)
    if (
      c.req.method === "POST"
      && c.req.header("x-csrf-token") !== session.csrf
    ) {
      return c.json({ error: "Invalid CSRF token." }, 403)
    }
    c.set("sessionId", id)
    c.set("session", session)
    await next()
  })

  app.post("/api/logout", (c) => {
    revoke(c.get("sessionId"))
    c.header("Set-Cookie", cookie("", 0))
    return c.json({ authenticated: false })
  })

  app.post("/api/logout-all", (c) => {
    for (const id of sessions.keys()) revoke(id)
    c.header("Set-Cookie", cookie("", 0))
    return c.json({ authenticated: false })
  })

  function assertAuthorized(c: Context<Environment>) {
    prune()
    if (sessions.get(c.get("sessionId")) !== c.get("session"))
      throw new InvalidSession()
  }

  async function authorizedBody(c: Context<Environment>, limit = maxBodyBytes) {
    const body = await readJson(c.req.raw, limit)
    assertAuthorized(c)
    return body
  }

  function validSession(c: Context<Environment>, revokeStream: () => void) {
    const id = c.get("sessionId")
    const session = c.get("session")
    if (sessions.get(id) === session && session.expires > now()) return true
    if (sessions.get(id) === session) revoke(id)
    else revokeStream()
    return false
  }

  return {
    assertAuthorized,
    authorizedBody,
    validSession,
    close() {
      for (const id of sessions.keys()) revoke(id)
    },
  }
}

export type HttpAuth = ReturnType<typeof registerAuth>
