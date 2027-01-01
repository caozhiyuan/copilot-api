import { randomBytes, scrypt, timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { isDeepStrictEqual, promisify } from "node:util"

import { Hono, type Context } from "hono"
import { validatePublicOrigin } from "./config"
import type { SnapshotPatch } from "../snapshot-patch"
import type { PreviewSource } from "../file-preview"
import { subagentPatch } from "../subagent-patch"
import {
  goalPlanHint,
  maxGoalChars,
  type MessageOptions,
  type RemoteSkill,
} from "../composer"
import {
  BadRequest,
  answerList,
  historyQuery,
  maxBodyBytes,
  maxMessageBytes,
  messageOptions,
  optionalField,
  readJson,
  stringField,
  viewThread,
} from "./http-validation"

import {
  RemoteActionError,
  type HistoryPage,
  type HistoryView,
  type Snapshot,
  type SubagentDetail,
  type SubagentFeed,
  type SubagentLiveUpdate,
} from "./codex"

export { maxMessageBytes }

// Diff only the public snapshots. A dropped or reordered history prefix
// invalidates every index, so the next event must replace the entire view.
function snapshotPatch(
  previous: Snapshot,
  next: Snapshot,
  sequence: number,
): SnapshotPatch | null {
  const threadId = next.activeThreadId
  if (
    !threadId
    || previous.activeThreadId !== threadId
    || !next.threads.some((thread) => thread.id === threadId)
    || next.messages.length < previous.messages.length
    || Object.keys(previous).some(
      (key) => key !== "activity" && !Object.hasOwn(next, key),
    )
  )
    return null

  const patch: SnapshotPatch = { threadId, sequence }
  for (const key of Object.keys(next) as (keyof Snapshot)[]) {
    if (key === "messages" || key === "activeThreadId") continue
    if (!isDeepStrictEqual(previous[key], next[key]))
      Object.assign((patch.fields ??= {}), { [key]: next[key] })
  }
  if (previous.activity && !next.activity) patch.clearActivity = true

  for (const [index, message] of next.messages.entries()) {
    const old = previous.messages[index]
    if (old && (old.id !== message.id || old.role !== message.role)) return null
    if (
      old
      && message.text === old.text
      && message.imageStatus === old.imageStatus
      && message.generatedImage === old.generatedImage
    )
      continue
    const changes = (patch.messages ??= [])
    if (
      old
      && message.role === "assistant"
      && message.text.startsWith(old.text)
    ) {
      changes.push({
        index,
        id: message.id,
        offset: old.text.length,
        append: message.text.slice(old.text.length),
      })
    } else {
      // New messages, tool updates and authoritative text corrections.
      changes.push({ index, message })
    }
  }
  return patch
}

interface Controller {
  changeGoal(
    threadId: string,
    change: import("./codex-goal").GoalChange,
    requestId: string,
    details?: import("./codex-goal").GoalDetails,
  ): Promise<void>
  retainView(threadId: string): () => void
  snapshot(threadId?: string | null): Snapshot
  promotedThreadId(draftId: string): string | null
  createThread(projectId: string): Promise<string>
  selectThread(threadId: string): Promise<unknown>
  archiveThread(threadId: string): Promise<unknown>
  removeThread(threadId: string): Promise<unknown>
  pinThread(threadId: string, pinned: boolean): Promise<void>
  listSkills(threadId: string): Promise<RemoteSkill[]>
  readPreview(
    projectId: string,
    path: string,
    source?: PreviewSource,
  ): Promise<{ type: string; bytes: Buffer } | null>
  readDiff(
    threadId: string,
    messageId: string,
  ): Promise<{ diff: string; revision: number }>
  listHistory(projectId: string, cursor?: string): Promise<HistoryPage>
  viewHistory(projectId: string, threadId: string): Promise<HistoryView>
  resumeHistory(projectId: string, threadId: string): Promise<void>
  readSubagent(parentThreadId: string, childId: string): Promise<SubagentDetail>
  watchSubagent(
    parentThreadId: string,
    childId: string,
    notify: () => void,
  ): Promise<SubagentFeed>
  send(
    threadId: string,
    text: string,
    model: string | undefined,
    effort: string | undefined,
    requestId: string,
    options?: MessageOptions,
  ): Promise<unknown>
  steer(
    threadId: string,
    expectedTurnId: string,
    text: string,
    requestId: string,
  ): Promise<void>
  compact(threadId: string): Promise<unknown>
  takeControl(threadId: string, expectedTurnId: string): Promise<void>
  interrupt(threadId: string, expectedTurnId: string): Promise<unknown>
  approve(
    threadId: string,
    approvalId: string,
    decision: "accept" | "decline" | string[],
  ): Promise<unknown>
}

const deriveKey = promisify(scrypt)
const token = () => randomBytes(32).toString("hex")
const cookieName = "copilot_remote_session"
const sessionLifetime = 8 * 60 * 60 * 1000
const maxSessions = 16
const maxStreams = 4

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

class InvalidSession extends Error {}

// Only trusted, typed controller errors can select a fixed user-facing message.
// Never forward Codex's raw RPC errors, exception messages, paths, or logs.
const actionMessages: Record<RemoteActionError["code"], string> = {
  busy: "A Codex operation is in progress. Wait for it to finish or stop the active turn.",
  disconnected:
    "The Codex connection is unavailable. Restart Remote and try again.",
  unknown_thread:
    "This conversation is no longer available to Remote. Refresh the recent conversations.",
  unknown_project:
    "This project is no longer available to Remote. Check the local project registration.",
  project_changed:
    "The registered project has changed or is no longer accessible. Check it on the host.",
  thread_mismatch:
    "The conversation does not match its registered project. Check the project registration on the host.",
  thread_not_idle:
    "This conversation is still active. Wait for it to finish before switching or archiving.",
  thread_missing:
    "Codex no longer has this conversation. Archive the stale entry or start a new conversation.",
  history_expired:
    "This history listing expired. Refresh the list and try again.",
  unsupported_options:
    "The selected model does not support these settings. Check the model, images and Fast mode.",
  goal_plan_mode: goalPlanHint,
  goal_unavailable:
    "This Codex installation does not support goals or has them disabled.",
  goal_changed:
    "The goal has changed. Check its current status before trying again.",
  skill_unavailable:
    "This Codex skill is unavailable. Open the skill picker and choose an available skill again.",
  dispatch_unknown:
    "Delivery could not be confirmed. Check the conversation before sending again.",
  stale_turn:
    "The active turn changed or finished. Check the conversation before sending again.",
  history_too_large:
    "The latest history is too large to display. Open it in Codex or select another conversation.",
  draft_start_rejected:
    "Codex dropped the new conversation before its first message. Your draft is still available; try sending it again.",
  codex_rejected:
    "Codex rejected the operation. Check the active conversation and try again.",
  resume_rejected:
    "Codex could not resume the saved conversation. Restart Remote and try selecting it again.",
  read_rejected:
    "Codex could not read the conversation. Restart Remote and try again, or start a new conversation.",
  index_failed:
    "Remote could not save or read its conversation list. Check the Remote data directory on the host.",
}

function publicSubagentDetail(detail: SubagentDetail): SubagentDetail {
  return {
    parentThreadId: detail.parentThreadId,
    agent: {
      id: detail.agent.id,
      name: detail.agent.name,
      status: detail.agent.status,
      model: detail.agent.model,
      effort: detail.agent.effort,
      prompt: detail.agent.prompt,
    },
    available: detail.available,
    messages:
      detail.available ?
        detail.messages.map(({ id, role, text }) => ({ id, role, text }))
      : [],
    ...(detail.available
      && detail.legacyTurnId && { legacyTurnId: detail.legacyTurnId }),
    ...(detail.reason && { reason: detail.reason }),
  }
}

function publicSubagentActivity(
  update: SubagentLiveUpdate,
): SubagentLiveUpdate {
  return {
    parentThreadId: update.parentThreadId,
    childId: update.childId,
    revision: update.revision,
    settled: update.settled,
    ...(update.activity && { activity: update.activity }),
    items: update.items.map(
      ({ id, turnId, role, text, partial, complete, revision }) => ({
        id,
        turnId,
        role,
        text,
        partial,
        complete,
        revision,
      }),
    ),
  }
}

interface Session {
  csrf: string
  expires: number
  streams: Set<() => void>
}

type Environment = {
  Variables: { sessionId: string; session: Session }
}

interface AppOptions {
  controller: Controller
  origin: string
  loopbackHttp?: boolean
  publicOrigin?: string
  passwordHash: string
  webDir: string
  // Injectable clock and lifetime keep expiry tests independent of wall time.
  now?: () => number
  lifetimeMs?: number
}

export function createApp(options: AppOptions) {
  const {
    controller,
    passwordHash,
    webDir,
    now = Date.now,
    lifetimeMs = sessionLifetime,
  } = options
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
  if (!/^scrypt:[a-f\d]{32}:[a-f\d]{128}$/.test(passwordHash)) {
    throw new Error("Invalid password hash.")
  }

  const app = new Hono<Environment>()
  const sessions = new Map<string, Session>()
  const subscribers = new Set<(threads?: ReadonlySet<string>) => void>()
  const encoder = new TextEncoder()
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

  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store")
    c.header("X-Content-Type-Options", "nosniff")
    c.header("X-Frame-Options", "DENY")
    c.header("Referrer-Policy", "no-referrer")
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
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

  app.get("/api/state", (c) =>
    c.json(controller.snapshot(viewThread(new URL(c.req.url).searchParams))),
  )

  app.get("/api/events", (c) => {
    // Each stream captures its own requested view. Never infer a selection
    // from another authenticated browser or from a global active thread.
    // Older tabs still understand only state events.
    const query = new URL(c.req.url).searchParams
    const patches =
      query.get("patch") === "1" && query.getAll("patch").length === 1
    if (patches && query.has("threadId")) query.delete("patch")
    const threadId = viewThread(query)
    let previous: Snapshot | undefined
    let sequence = 0
    const session = c.get("session")
    if (session.streams.size >= maxStreams)
      return c.json({ error: "Too many connections." }, 429)

    const releaseView = threadId ? controller.retainView(threadId) : undefined
    let control: ReadableStreamDefaultController<Uint8Array>
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let closed = false
    let dirty = true
    const end = (revoked = false) => {
      if (closed) return
      closed = true
      previous = undefined
      releaseView?.()
      subscribers.delete(send)
      session.streams.delete(revokeStream)
      c.req.raw.signal.removeEventListener("abort", revokeStream)
      clearInterval(heartbeat)
      try {
        // Discard an unread private snapshot when authentication ends.
        if (revoked && (control.desiredSize ?? 0) <= 0)
          control.error(new Error("Stream closed."))
        else control.close()
      } catch {
        /* already canceled */
      }
    }
    const revokeStream = () => end(true)
    const validSession = () => {
      const id = c.get("sessionId")
      if (sessions.get(id) === session && session.expires > now()) return true
      if (sessions.get(id) === session) revoke(id)
      else revokeStream()
      return false
    }
    const flush = () => {
      if (closed || !validSession()) return
      // Retain only a dirty flag while the network reader catches up.
      if (!dirty || (control.desiredSize ?? 0) <= 0) return
      try {
        dirty = false
        const snapshot = controller.snapshot(threadId)
        const patch =
          previous && snapshotPatch(previous, snapshot, sequence + 1)
        if (patch && !patch.messages && !patch.fields && !patch.clearActivity)
          return
        const event = patch ? "patch" : "state"
        control.enqueue(
          encoder.encode(
            `event: ${event}\ndata: ${JSON.stringify(patch ?? snapshot)}\n\n`,
          ),
        )
        // Advance only after enqueue. Backpressure may coalesce many changes.
        if (patches) previous = snapshot
        sequence = patch?.sequence ?? 0
      } catch {
        end()
      }
    }
    const send = (threads?: ReadonlySet<string>) => {
      if (threads && (!threadId || !threads.has(threadId))) return
      dirty = true
      flush()
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        control = controller
        session.streams.add(revokeStream)
        subscribers.add(send)
        c.req.raw.signal.addEventListener("abort", revokeStream, { once: true })
        if (c.req.raw.signal.aborted) {
          revokeStream()
          return
        }
        send()
        if (closed) return
        heartbeat = setInterval(() => {
          if (closed || !validSession()) return
          if ((control.desiredSize ?? 0) <= 0) return
          if (dirty) {
            flush()
            return
          }
          try {
            control.enqueue(encoder.encode(": heartbeat\n\n"))
          } catch {
            end()
          }
        }, 15_000)
        heartbeat.unref?.()
      },
      pull: flush,
      cancel: revokeStream,
    })
    return c.body(stream, 200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    })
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

  app.post("/api/threads", async (c) => {
    let threadId: string
    try {
      threadId = await controller.createThread(
        stringField(await authorizedBody(c), "projectId"),
      )
    } finally {
      assertAuthorized(c)
    }
    return c.json(controller.snapshot(threadId))
  })
  app.post("/api/threads/select", async (c) => {
    const threadId = stringField(await authorizedBody(c), "threadId")
    try {
      await controller.selectThread(threadId)
    } finally {
      assertAuthorized(c)
    }
    return c.json(controller.snapshot(threadId))
  })
  for (const action of ["archive", "remove"] as const) {
    app.post(`/api/threads/${action}`, async (c) => {
      try {
        const body = await authorizedBody(c)
        if (action === "remove" && Object.keys(body).length !== 1)
          throw new BadRequest("Expected threadId only.")
        const threadId = stringField(body, "threadId")
        if (action === "archive") await controller.archiveThread(threadId)
        else await controller.removeThread(threadId)
      } finally {
        assertAuthorized(c)
      }
      return c.json(controller.snapshot(null))
    })
  }
  app.post("/api/threads/pin", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 2 || typeof body.pinned !== "boolean")
      throw new BadRequest("Expected threadId and pinned only.")
    const threadId = stringField(body, "threadId")
    try {
      await controller.pinThread(threadId, body.pinned)
    } finally {
      assertAuthorized(c)
    }
    return c.json(controller.snapshot(null))
  })
  app.post("/api/history/list", async (c) => {
    const body = await authorizedBody(c)
    const { projectId, cursor } = historyQuery(body)
    let page: HistoryPage
    try {
      page = await controller.listHistory(projectId, cursor)
    } finally {
      assertAuthorized(c)
    }
    return c.json({
      entries: page.entries.map(
        ({ id, projectId, title, updatedAt, source, status }) => ({
          id,
          projectId,
          title,
          updatedAt,
          source,
          status,
        }),
      ),
      nextCursor: page.nextCursor,
    } satisfies HistoryPage)
  })
  app.post("/api/history/view", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 2)
      throw new BadRequest("Expected projectId and threadId only.")
    const projectId = stringField(body, "projectId", 128)
    const threadId = stringField(body, "threadId")
    let view: HistoryView
    try {
      view = await controller.viewHistory(projectId, threadId)
    } finally {
      assertAuthorized(c)
    }
    if (view.entry.id !== threadId || view.entry.projectId !== projectId)
      throw new RemoteActionError(
        "thread_mismatch",
        "History view scope mismatch",
      )
    const { id, title, updatedAt, source, status } = view.entry
    return c.json({
      entry: { id, projectId, title, updatedAt, source, status },
      messages: view.messages.map(({ id, role, text }) => ({ id, role, text })),
    } satisfies HistoryView)
  })
  app.post("/api/history/resume", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 2)
      throw new BadRequest("Expected projectId and threadId only.")
    const projectId = stringField(body, "projectId", 128)
    const threadId = stringField(body, "threadId")
    try {
      await controller.resumeHistory(projectId, threadId)
    } finally {
      assertAuthorized(c)
    }
    return c.json(controller.snapshot(threadId))
  })
  app.get("/api/subagents/events", async (c) => {
    // EventSource cannot attach CSRF headers; this is a same-origin, cookie-
    // authenticated read. Reject same-site siblings too, if the browser
    // supplies fetch metadata. Existing middleware handles Host and Origin.
    if (c.req.header("sec-fetch-site") === "same-site")
      return c.json({ error: "Unexpected origin." }, 403)
    const query = new URL(c.req.url).searchParams
    const patches =
      query.get("patch") === "1" && query.getAll("patch").length === 1
    if (patches) query.delete("patch")
    if ([...query].length !== 2)
      throw new BadRequest(
        "Expected parentThreadId, childId and optional patch=1.",
      )
    const fields = Object.fromEntries(query)
    const parentThreadId = stringField(fields, "parentThreadId")
    const childId = stringField(fields, "childId")
    const session = c.get("session")
    if (session.streams.size >= maxStreams)
      return c.json({ error: "Too many connections." }, 429)

    const releaseView = controller.retainView(parentThreadId)
    let previous: SubagentLiveUpdate | undefined
    let feed: SubagentFeed | undefined
    let control: ReadableStreamDefaultController<Uint8Array> | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let dirty = true
    let ended = false
    const releaseFeed = () => {
      const current = feed
      feed = undefined
      try {
        current?.close()
      } catch {
        /* already closed */
      }
    }
    const end = (discard = false) => {
      if (ended) return
      ended = true
      releaseView()
      session.streams.delete(revokeStream)
      c.req.raw.signal.removeEventListener("abort", revokeStream)
      clearInterval(heartbeat)
      clearTimeout(timer)
      releaseFeed()
      try {
        // Logout/expiry must drop a potentially unread queued detail or
        // activity chunk, not let the revoked browser drain it later.
        if (discard) control?.error(new Error("Stream closed."))
        else control?.close()
      } catch {
        /* already canceled */
      }
    }
    const revokeStream = () => end(true)
    function validSession() {
      if (
        session.expires > now()
        && sessions.get(c.get("sessionId")) === session
      )
        return true
      if (sessions.get(c.get("sessionId")) === session)
        revoke(c.get("sessionId"))
      else revokeStream()
      return false
    }
    const sendEvent = (event: string, data: unknown) =>
      control?.enqueue(
        encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      )
    const flush = (checkScope = false) => {
      if (ended || !feed || !control || !validSession()) return
      if (!dirty && !checkScope) return
      try {
        const update = feed.snapshot()
        if (
          !update
          || update.parentThreadId !== parentThreadId
          || update.childId !== childId
        ) {
          // Do not let a browser drain previously queued private detail when
          // the parent/scope has been invalidated. A normal closed event is
          // safe only when there is no unread queued chunk.
          if ((control.desiredSize ?? 0) <= 0) revokeStream()
          else {
            sendEvent("closed", {})
            end()
          }
          return
        }
        if (!dirty || timer || (control.desiredSize ?? 0) <= 0) return
        dirty = false
        const next = publicSubagentActivity(update)
        const patch = previous && subagentPatch(previous, next)
        if (patch) sendEvent("patch", patch)
        else sendEvent("activity", next)
        if (patches) previous = next
      } catch {
        revokeStream()
      }
    }
    const notify = () => {
      if (ended) return
      dirty = true
      if (!control) return
      // Check scope immediately under backpressure: the browser must not be
      // able to drain a private chunk during the coalescing window after a
      // parent change. Activity itself remains throttled to 75 ms.
      if ((control.desiredSize ?? 0) <= 0) flush(true)
      if (ended || timer) return
      timer = setTimeout(() => {
        timer = undefined
        flush()
      }, 75)
      timer.unref?.()
    }

    // Reserve the slot before the asynchronous native metadata read. Logout
    // or request abort can revoke the reservation even during that read.
    session.streams.add(revokeStream)
    c.req.raw.signal.addEventListener("abort", revokeStream, { once: true })
    if (c.req.raw.signal.aborted) revokeStream()
    if (ended) return c.body(null, 204)
    try {
      feed = await controller.watchSubagent(parentThreadId, childId, notify)
      assertAuthorized(c)
      if (ended) {
        releaseFeed()
        return c.body(null, 204)
      }
      const initial = feed.snapshot()
      if (
        !initial
        || initial.parentThreadId !== parentThreadId
        || initial.childId !== childId
        || feed.detail.parentThreadId !== parentThreadId
        || feed.detail.agent.id !== childId
      )
        throw new RemoteActionError(
          "thread_mismatch",
          "Child detail scope mismatch",
        )
    } catch (error) {
      releaseFeed()
      revokeStream()
      assertAuthorized(c)
      throw error
    }

    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        control = streamController
        if (!validSession()) return
        try {
          sendEvent("detail", publicSubagentDetail(feed!.detail))
          heartbeat = setInterval(() => {
            if (!validSession() || ended) return
            flush(true)
            if (!ended && !dirty && (control?.desiredSize ?? 0) > 0)
              control?.enqueue(encoder.encode(": heartbeat\n\n"))
          }, 15_000)
          heartbeat.unref?.()
        } catch {
          revokeStream()
        }
      },
      pull: () => flush(),
      cancel: revokeStream,
    })
    return c.body(stream, 200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    })
  })
  app.post("/api/subagents/read", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 2)
      throw new BadRequest("Expected parentThreadId and childId only.")
    const parentThreadId = stringField(body, "parentThreadId")
    const childId = stringField(body, "childId")
    let detail: SubagentDetail
    try {
      detail = await controller.readSubagent(parentThreadId, childId)
    } finally {
      // Child history may be sensitive. Never deliver the result (or an
      // operation-specific error) to a session that expired or was revoked.
      assertAuthorized(c)
    }
    return c.json(publicSubagentDetail(detail))
  })
  // The browser already receives state over SSE. Preserve full responses for
  // older clients and return only the IDs needed to adopt a promoted draft.
  function actionResponse(
    c: Context<Environment>,
    threadId: string,
    message = false,
  ) {
    if (c.req.header("Prefer") !== "return=minimal")
      return c.json(controller.snapshot(threadId))
    const activeThreadId = message && controller.promotedThreadId(threadId)
    return activeThreadId ?
        c.json({ activeThreadId, materializedDraftId: threadId })
      : c.body(null, 204)
  }

  app.post("/api/goal", async (c) => {
    const body = await authorizedBody(c)
    const change = body.change
    if (
      change !== "create"
      && change !== "pause"
      && change !== "resume"
      && change !== "clear"
    )
      throw new BadRequest("Invalid goal action.")
    const activating = change === "create" || change === "resume"
    const allowed = [
      "threadId",
      "change",
      "requestId",
      change === "create" ? "objective" : "expectedGoalId",
      ...(activating ? ["model", "effort", "plan", "fast"] : []),
    ]
    if (Object.keys(body).some((key) => !allowed.includes(key)))
      throw new BadRequest("Invalid goal action.")
    const threadId = stringField(body, "threadId")
    const requestId = stringField(body, "requestId", 128)
    let objective: string | undefined
    if (change === "create") {
      const value = body.objective
      if (
        typeof value !== "string"
        || value.length > maxGoalChars
        || !value.trim()
      )
        throw new BadRequest("Invalid objective.")
      objective = value.trim()
    }
    const expectedGoalId =
      change !== "create" ? stringField(body, "expectedGoalId", 64) : undefined
    if (expectedGoalId && !/^[a-f0-9]{64}$/.test(expectedGoalId))
      throw new BadRequest("Invalid goal identity.")
    const { plan, fast } = messageOptions(body)
    try {
      await controller.changeGoal(threadId, change, requestId, {
        ...(objective && { objective }),
        ...(expectedGoalId && { expectedGoalId }),
        ...(activating && {
          model: optionalField(body, "model"),
          effort: optionalField(body, "effort"),
          plan,
          fast,
        }),
      })
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId, true)
  })
  app.post("/api/preview", async (c) => {
    const body = await authorizedBody(c)
    const projectId = stringField(body, "projectId", 128)
    const path = stringField(body, "path", 4096)
    const source = {
      threadId: stringField(body, "threadId"),
      messageId: stringField(body, "messageId", 4096),
      history: body.history === true,
      childId: optionalField(body, "childId"),
    }
    const file = await controller
      .readPreview(projectId, path, source)
      .catch(() => null)
    assertAuthorized(c)
    if (!file) return c.json({ error: "File unavailable." }, 404)
    return c.body(new Uint8Array(file.bytes), 200, {
      "Content-Type": file.type,
    })
  })

  app.post("/api/diff", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 2)
      throw new BadRequest("Expected threadId and messageId only.")
    const threadId = stringField(body, "threadId")
    const messageId = stringField(body, "messageId")
    try {
      const { diff, revision } = await controller.readDiff(threadId, messageId)
      return c.json({ diff, revision })
    } finally {
      assertAuthorized(c)
    }
  })
  app.post("/api/skills/list", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 1)
      throw new BadRequest("Expected threadId only.")
    const threadId = stringField(body, "threadId")
    let skills: RemoteSkill[]
    try {
      skills = await controller.listSkills(threadId)
    } finally {
      assertAuthorized(c)
    }
    return c.json({
      skills: skills.map(({ id, name, description }) => ({
        id,
        name,
        description,
      })),
    })
  })
  app.post("/api/messages", async (c) => {
    const body = await authorizedBody(c, maxMessageBytes)
    const options = messageOptions(body)
    const text =
      options.images?.length && (body.text === undefined || body.text === "") ?
        ""
      : stringField(body, "text", 64 * 1024)
    const threadId = stringField(body, "threadId")
    try {
      await controller.send(
        threadId,
        text,
        optionalField(body, "model"),
        optionalField(body, "effort"),
        stringField(body, "requestId"),
        options,
      )
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId, true)
  })
  app.post("/api/steer", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 4)
      throw new BadRequest(
        "Expected threadId, expectedTurnId, text and requestId only.",
      )
    const threadId = stringField(body, "threadId")
    try {
      await controller.steer(
        threadId,
        stringField(body, "expectedTurnId"),
        stringField(body, "text", 64 * 1024),
        stringField(body, "requestId", 128),
      )
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId)
  })
  app.post("/api/compact", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 1)
      throw new BadRequest("Expected threadId only.")
    const threadId = stringField(body, "threadId")
    try {
      await controller.compact(threadId)
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId)
  })
  app.post("/api/answers", async (c) => {
    const body = await authorizedBody(c)
    const answers = answerList(body)
    const threadId = stringField(body, "threadId")
    try {
      await controller.approve(
        threadId,
        stringField(body, "approvalId"),
        answers,
      )
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId)
  })
  for (const action of ["takeover", "interrupt"] as const) {
    app.post(`/api/${action}`, async (c) => {
      const body = await authorizedBody(c)
      if (Object.keys(body).length !== 2)
        throw new BadRequest("Expected threadId and expectedTurnId only.")
      const threadId = stringField(body, "threadId")
      const expectedTurnId = stringField(body, "expectedTurnId")
      try {
        if (action === "takeover")
          await controller.takeControl(threadId, expectedTurnId)
        else await controller.interrupt(threadId, expectedTurnId)
      } finally {
        assertAuthorized(c)
      }
      return actionResponse(c, threadId)
    })
  }
  app.post("/api/approval", async (c) => {
    const body = await authorizedBody(c)
    const decision = body.decision
    if (decision !== "accept" && decision !== "decline")
      throw new BadRequest("Invalid approval decision.")
    const threadId = stringField(body, "threadId")
    try {
      await controller.approve(
        threadId,
        stringField(body, "approvalId"),
        decision,
      )
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId)
  })

  app.get("/", async (c) => {
    try {
      return c.html(await readFile(join(webDir, "index.html"), "utf8"))
    } catch {
      return c.text("Remote UI is not built.", 503)
    }
  })
  app.get("/assets/:file", async (c) => {
    const name = c.req.param("file")
    if (!/^[\w-]+\.(?:js|css)$/.test(name)) return c.notFound()
    try {
      const content = await readFile(join(webDir, "assets", name))
      return c.body(new Uint8Array(content), 200, {
        "Content-Type":
          name.endsWith(".js") ?
            "text/javascript; charset=utf-8"
          : "text/css; charset=utf-8",
      })
    } catch {
      return c.notFound()
    }
  })

  app.onError((error, c) => {
    if (error instanceof BadRequest)
      return c.json({ error: error.message }, 400)
    if (error instanceof InvalidSession)
      return c.json({ error: "Sign in required." }, 401)
    if (error instanceof RemoteActionError)
      return c.json(
        { error: actionMessages[error.code], code: error.code },
        409,
      )
    return c.json(
      {
        error:
          c.req.path === "/api/threads/select" ?
            "Could not open this conversation. Refresh the list and try again. If the problem persists, restart Remote."
          : "Operation failed. Check the current state and try again.",
      },
      409,
    )
  })

  return {
    app,
    notify(threads?: ReadonlySet<string>) {
      subscribers.forEach((send) => send(threads))
    },
    close() {
      for (const id of sessions.keys()) revoke(id)
    },
  }
}
