import type { Hono } from "hono"

import { subagentPatch } from "../subagent-patch"
import { RemoteActionError } from "./codex-errors"
import type { SubagentFeed, SubagentLiveUpdate } from "./codex-types"
import { maxStreams, type HttpAuth } from "./http-auth"
import {
  publicSubagentActivity,
  publicSubagentDetail,
} from "./http-subagent-view"
import type { Controller, Environment } from "./http-types"
import { BadRequest, stringField } from "./http-validation"

export function registerSubagentEvents(
  app: Hono<Environment>,
  controller: Controller,
  auth: HttpAuth,
) {
  const encoder = new TextEncoder()

  app.get("/api/subagents/events", async (c) => {
    // The global origin guard also covers EventSource's cookie-only GETs.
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
    const validSession = () => auth.validSession(c, revokeStream)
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
      auth.assertAuthorized(c)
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
      auth.assertAuthorized(c)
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
}
