import { isDeepStrictEqual } from "node:util"
import type { Hono } from "hono"

import type { SnapshotPatch } from "../../snapshot-patch"
import type { Snapshot } from "../codex/types"
import { maxStreams, type HttpAuth } from "./auth"
import type { Controller, Environment } from "./types"
import { viewThread } from "./validation"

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
      && message.agentId === old.agentId
      && isDeepStrictEqual(message.agentIds, old.agentIds)
      && message.agentLabel === old.agentLabel
      && message.agentActivity === old.agentActivity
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

export function registerStateEvents(
  app: Hono<Environment>,
  controller: Controller,
  auth: HttpAuth,
) {
  const subscribers = new Set<(threads?: ReadonlySet<string>) => void>()
  const encoder = new TextEncoder()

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
    const validSession = () => auth.validSession(c, revokeStream)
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
            control.enqueue(encoder.encode("event: heartbeat\ndata: {}\n\n"))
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

  return (threads?: ReadonlySet<string>) => {
    subscribers.forEach((send) => send(threads))
  }
}
