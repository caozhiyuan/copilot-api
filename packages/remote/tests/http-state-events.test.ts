import { describe, expect, spyOn, test } from "bun:test"

import { type Snapshot } from "../src/server/codex"
import { applySnapshotPatch, type SnapshotPatch } from "../src/snapshot-patch"
import { fixture, sseEvent } from "./fixtures/http-fixture"

describe("Remote state event streams", () => {
  test("two authenticated browser views independently select and stream only their conversation", async () => {
    const f = await fixture()
    const authA = await f.login()
    const authB = await f.login()
    const privateView = (
      threadId: string,
      text: string,
      busy = true,
    ): Partial<Snapshot> => ({
      activeThreadId: threadId,
      activeTurnId: busy ? "turn-" + threadId : null,
      busy,
      messages: [{ id: "message-" + threadId, role: "assistant", text }],
      approvals:
        busy ?
          [
            {
              id: "approval-" + threadId,
              threadId,
              kind: "command",
              description: "approval " + text,
            },
          ]
        : [],
    })
    f.snapshot.threads = [
      {
        id: "t1",
        projectId: "p1",
        title: "Conversation A",
        busy: true,
        approvalCount: 1,
      },
      {
        id: "t2",
        projectId: "p1",
        title: "Conversation B",
        busy: true,
        approvalCount: 1,
      },
    ]
    f.snapshot.runningCount = 2
    f.setView("t1", privateView("t1", "secret A"))
    f.setView("t2", privateView("t2", "secret B"))
    for (const endpoint of ["state", "events"]) {
      for (const query of [
        "?threadId=",
        "?threadId=t1&threadId=t2",
        "?threadId=t1&all=1",
        "?other=t1",
        "?threadId=" + "x".repeat(257),
      ]) {
        expect(
          (await f.request("/api/" + endpoint + query, undefined, authA))
            .status,
        ).toBe(400)
      }
    }
    for (const [query, expected] of [
      ["", null],
      ["?threadId=unknown", "unknown"],
    ] as const) {
      const response = await f.request("/api/state" + query, undefined, authA)
      expect(response.status).toBe(200)
      expect(f.scopes.at(-1)).toBe(expected)
      expect(await response.json()).toEqual(f.snapshot)
    }
    const selectedA = await f.request(
      "/api/state?threadId=t1",
      undefined,
      authA,
    )
    const selectedB = await f.request(
      "/api/state?threadId=t2",
      undefined,
      authB,
    )
    expect(await selectedA.json()).toEqual({
      ...f.snapshot,
      ...privateView("t1", "secret A"),
    })
    expect(await selectedB.json()).toEqual({
      ...f.snapshot,
      ...privateView("t2", "secret B"),
    })
    const streamA = await f.request("/api/events?threadId=t1", undefined, authA)
    const streamB = await f.request("/api/events?threadId=t2", undefined, authB)
    const overview = await f.request("/api/events", undefined, authB)
    const readerA = streamA.body!.getReader()
    const readerB = streamB.body!.getReader()
    const readerOverview = overview.body!.getReader()
    expect(f.retained()).toEqual(["t1", "t2"])
    expect(await sseEvent(readerA)).toEqual({
      event: "state",
      data: { ...f.snapshot, ...privateView("t1", "secret A") },
    })
    expect(await sseEvent(readerB)).toEqual({
      event: "state",
      data: { ...f.snapshot, ...privateView("t2", "secret B") },
    })
    expect(await sseEvent(readerOverview)).toEqual({
      event: "state",
      data: f.snapshot,
    })
    // Local deltas should not even build snapshots for idle views.
    f.scopes.length = 0
    for (let i = 0; i < 13; i++) {
      f.setView("t1", privateView("t1", "delta " + i))
      f.notify(new Set(["t1"]))
      expect((await sseEvent(readerA)).data).toEqual({
        ...f.snapshot,
        ...privateView("t1", "delta " + i),
      })
    }
    expect(f.scopes).toEqual(Array<string>(13).fill("t1"))
    f.setView("t1", privateView("t1", "updated A"))
    f.setView("t2", privateView("t2", "updated B", false))
    f.snapshot.threads[1] = {
      id: "t2",
      projectId: "p1",
      title: "Conversation B",
    }
    f.snapshot.runningCount = 1
    f.notify()
    expect(await sseEvent(readerA)).toEqual({
      event: "state",
      data: { ...f.snapshot, ...privateView("t1", "updated A") },
    })
    expect(await sseEvent(readerB)).toEqual({
      event: "state",
      data: { ...f.snapshot, ...privateView("t2", "updated B", false) },
    })
    expect(await sseEvent(readerOverview)).toEqual({
      event: "state",
      data: f.snapshot,
    })
    // A global Recent metadata update reaches every browser without
    // changing the conversation selected in another browser.
    expect(
      (
        await f.request(
          "/api/threads/pin",
          { threadId: "t1", pinned: true },
          authB,
        )
      ).status,
    ).toBe(200)
    f.snapshot.threads[0].pinned = true
    f.notify()
    for (const reader of [readerA, readerB, readerOverview]) {
      const event = await sseEvent(reader)
      expect((event.data as Snapshot).threads[0].pinned).toBe(true)
    }
    expect(
      (await f.request("/api/threads/remove", { threadId: "t2" }, authB))
        .status,
    ).toBe(200)
    f.snapshot.threads.pop()
    f.notify()
    for (const reader of [readerA, readerB, readerOverview]) {
      const event = await sseEvent(reader)
      expect(
        (event.data as Snapshot).threads.map((thread) => thread.id),
      ).toEqual(["t1"])
    }
    // Revocation must discard a selected transcript already enqueued but not yet read.
    f.notify()
    expect((await f.request("/api/logout-all", {}, authB)).status).toBe(200)
    expect(f.retained()).toEqual([])
    for (const reader of [readerA, readerB, readerOverview])
      await expect(reader.read()).rejects.toThrow("Stream closed.")
    f.close()
  })

  test("opt-in SSE patches reconstruct the exact snapshot without resending history", async () => {
    const f = await fixture()
    const auth = await f.login()
    const path = "/api/events?threadId=t1&patch=1"
    for (const bad of [
      path + "&patch=1",
      path + "&extra=1",
      path + "0",
      "/api/events?patch=1",
      "/api/state?threadId=t1&patch=1",
    ]) {
      expect((await f.request(bad, undefined, auth)).status).toBe(400)
    }
    const history = {
      id: "old",
      role: "user" as const,
      text: "history".repeat(4000),
    }
    f.snapshot.threads = [
      { id: "t1", projectId: "p1", title: "Test", busy: true },
    ]
    f.snapshot.activeThreadId = "t1"
    f.snapshot.activeTurnId = "turn"
    f.snapshot.busy = true
    f.snapshot.messages = [history]
    const open = async () =>
      (await f.request(path, undefined, auth)).body!.getReader()
    const reader = await open()
    const first = await sseEvent(reader)
    expect(first).toEqual({ event: "state", data: f.snapshot })
    let base = first.data as Snapshot
    let sequence = 0
    async function update(change: Partial<Snapshot>) {
      Object.assign(f.snapshot, change)
      f.notify()
      const frame = await sseEvent(reader)
      expect(frame.event).toBe("patch")
      expect(JSON.stringify(frame.data)).not.toContain("history")
      const patch = frame.data as SnapshotPatch
      const next = applySnapshotPatch(base, patch, ++sequence)
      expect(next).toEqual(f.snapshot)
      base = next!
      return patch
    }
    const user = { id: "u", role: "user" as const, text: "hello" }
    const tool = { id: "tool", role: "tool" as const, text: "running" }
    const reply = { id: "a", role: "assistant" as const, text: "测试😀" }
    f.notify() // An unchanged snapshot consumes no sequence number.
    expect((await update({ messages: [history, user] })).messages).toEqual([
      { index: 1, message: user },
    ])
    expect(await update({ activity: "thinking" })).toEqual({
      threadId: "t1",
      sequence: 2,
      fields: { activity: "thinking" },
    })
    await update({
      messages: [history, user, tool, reply],
      activity: "responding",
    })
    const done = { ...tool, text: "completed" }
    const longer = { ...reply, text: reply.text + "\nmore" }
    const patch = await update({ messages: [history, user, done, longer] })
    expect(patch.messages).toEqual([
      { index: 2, message: done },
      { index: 3, id: "a", offset: 4, append: "\nmore" },
    ])
    const correction = await update({
      messages: [history, user, done, { ...reply, text: "final" }],
    })
    expect(correction.messages).toEqual([
      { index: 3, message: { ...reply, text: "final" } },
    ])
    const current = f.snapshot.messages.slice()
    const image = {
      id: "generated",
      role: "status" as const,
      text: "Image generated",
      imageStatus: "completed" as const,
      generatedImage: "/tmp/generated.png",
    }
    expect((await update({ messages: [...current, image] })).messages).toEqual([
      { index: 4, message: image },
    ])
    const correctedImage = { ...image, generatedImage: "/tmp/other.png" }
    expect(
      (await update({ messages: [...current, correctedImage] })).messages,
    ).toEqual([{ index: 4, message: correctedImage }])
    const removedImage = { id: image.id, role: image.role, text: image.text }
    expect(
      (await update({ messages: [...current, removedImage] })).messages,
    ).toEqual([{ index: 4, message: removedImage }])
    const statusOnly = { ...removedImage, imageStatus: "unconfirmed" as const }
    expect(
      (await update({ messages: [...current, statusOnly] })).messages,
    ).toEqual([{ index: 4, message: statusOnly }])
    const activity = {
      id: "activity-row",
      role: "tool" as const,
      text: "Started agent",
      agentActivity: "terminal" as const,
      agentId: "old",
      agentLabel: "Old",
    }
    await update({ messages: [...current, statusOnly, activity] })
    const renamed = { ...activity, agentLabel: "New", agentId: "new" }
    expect(
      (await update({ messages: [...current, statusOnly, renamed] })).messages,
    ).toEqual([{ index: 5, message: renamed }])
    delete f.snapshot.activity
    const stopped = await update({
      activeTurnId: null,
      busy: false,
      approvals: [],
      contextUsage: { usedTokens: 10, windowTokens: null },
    })
    expect(stopped.clearActivity).toBe(true)
    expect(stopped.messages).toBeUndefined()
    expect(base.activity).toBeUndefined()

    // Rotation can evict the oldest entry without shrinking the array.
    f.snapshot.messages = [user, done, reply, { ...user, id: "next" }]
    f.notify()
    expect(await sseEvent(reader)).toEqual({ event: "state", data: f.snapshot })
    f.snapshot.messages = [user]
    f.notify()
    expect(await sseEvent(reader)).toEqual({ event: "state", data: f.snapshot })
    await reader.cancel()
    const reconnected = await open()
    expect(await sseEvent(reconnected)).toEqual({
      event: "state",
      data: f.snapshot,
    })
    f.snapshot.activeThreadId = null
    f.snapshot.messages = []
    f.notify()
    expect(await sseEvent(reconnected)).toEqual({
      event: "state",
      data: f.snapshot,
    })
    await reconnected.cancel()
    f.close()
  })

  test("named heartbeats keep patch sequence intact and respect backpressure and session expiry", async () => {
    const f = await fixture()
    const auth = await f.login()
    f.snapshot.threads = [{ id: "t1", projectId: "p1", title: "Test" }]
    f.snapshot.activeThreadId = "t1"
    const reply = { id: "a", role: "assistant" as const, text: "prefix" }
    f.snapshot.messages = [reply]
    const timers = spyOn(globalThis, "setInterval")
    const cleared = spyOn(globalThis, "clearInterval")
    try {
      const reader = (
        await f.request("/api/events?threadId=t1&patch=1", undefined, auth)
      ).body!.getReader()
      const index = timers.mock.calls.findIndex((args) => args[1] === 15_000)
      expect(index).toBeGreaterThanOrEqual(0)
      const callback = timers.mock.calls[index][0]
      const timer = timers.mock.results[index]
      if (typeof callback !== "function" || timer.type !== "return")
        throw new Error("Missing state heartbeat timer")
      const tick = () => Reflect.apply(callback, globalThis, [])
      // An unread initial snapshot already fills the stream's queue.
      tick()
      expect(await sseEvent(reader)).toEqual({
        event: "state",
        data: f.snapshot,
      })
      f.notify() // A no-op update must not result in another state or patch.
      const scopes = f.scopes.length
      tick()
      const heartbeat = await reader.read()
      expect(new TextDecoder().decode(heartbeat.value)).toBe(
        "event: heartbeat\ndata: {}\n\n",
      )
      expect(f.scopes).toHaveLength(scopes)

      // While a heartbeat is queued, coalesce updates rather than enqueue
      // another heartbeat or send intermediate snapshots.
      tick()
      for (const suffix of ["a", "ab", "abc"]) {
        f.snapshot.messages = [{ ...reply, text: reply.text + suffix }]
        f.notify()
        tick()
      }
      expect(f.scopes).toHaveLength(scopes)
      expect(await sseEvent(reader)).toEqual({ event: "heartbeat", data: {} })
      expect(await sseEvent(reader)).toEqual({
        event: "patch",
        data: {
          threadId: "t1",
          sequence: 1,
          messages: [{ id: "a", index: 0, offset: 6, append: "abc" }],
        },
      })
      expect(f.scopes).toHaveLength(scopes + 1)

      // The heartbeat callback itself checks expiry, even with no API
      // requests and an unread frame still occupying the queue.
      tick()
      f.expire()
      tick()
      expect(f.retained()).toEqual([])
      expect(cleared).toHaveBeenCalledWith(timer.value)
      await expect(reader.read()).rejects.toThrow("Stream closed.")
      expect((await f.request("/api/state", undefined, auth)).status).toBe(401)
    } finally {
      f.close()
      timers.mockRestore()
      cleared.mockRestore()
    }
  })

  test("slow readers coalesce from their own last enqueued text and legacy readers receive full snapshots", async () => {
    const f = await fixture()
    const auth = await f.login()
    const path = "/api/events?threadId=t1"
    f.snapshot.threads = [{ id: "t1", projectId: "p1", title: "Test" }]
    f.snapshot.activeThreadId = "t1"
    const reply = { id: "a", role: "assistant" as const, text: "prefix" }
    f.snapshot.messages = [reply]
    const slow = (
      await f.request(path + "&patch=1", undefined, auth)
    ).body!.getReader()
    const legacy = (await f.request(path, undefined, auth)).body!.getReader()
    await sseEvent(legacy)
    const initial = structuredClone(f.snapshot)
    for (const suffix of ["a", "ab", "abc"]) {
      f.snapshot.messages = [{ ...reply, text: reply.text + suffix }]
      f.notify()
      expect(await sseEvent(legacy)).toEqual({
        event: "state",
        data: f.snapshot,
      })
    }
    expect(await sseEvent(slow)).toEqual({ event: "state", data: initial })
    const delta = await sseEvent(slow)
    expect(delta).toEqual({
      event: "patch",
      data: {
        threadId: "t1",
        sequence: 1,
        messages: [{ id: "a", index: 0, offset: 6, append: "abc" }],
      },
    })
    const patch = delta.data as SnapshotPatch
    expect(applySnapshotPatch(initial, patch, 1)).toEqual(f.snapshot)
    expect(applySnapshotPatch(initial, patch, 2)).toBeNull()
    expect(
      applySnapshotPatch(initial, { ...patch, threadId: "t2" }, 1),
    ).toBeNull()
    expect(applySnapshotPatch(f.snapshot, patch, 1)).toBeNull()
    expect(initial.messages[0].text).toBe("prefix")
    await slow.cancel()
    await legacy.cancel()
    f.close()
  })

  test("SSE sends a snapshot on connect and ends on logout-all, including other sessions", async () => {
    const f = await fixture()
    const auth = await f.login()
    const second = await f.login()
    const response = await f.request("/api/events", undefined, auth)
    const reader = response.body!.getReader()
    const initial = await reader.read()
    expect(new TextDecoder().decode(initial.value)).toContain("event: state")
    f.notify()
    for (let i = 0; i < 20; i++) {
      f.snapshot.projects[0].name = `Updated ${i}`
      f.notify()
    }
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      "Project 1",
    )
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      "Updated 19",
    )
    expect((await f.request("/api/logout-all", {}, second)).status).toBe(200)
    expect((await reader.read()).done).toBe(true)
    expect((await f.request("/api/state", undefined, auth)).status).toBe(401)
    expect((await f.request("/api/state", undefined, second)).status).toBe(401)
    f.close()
  })

  test("absolute expiry revokes authentication and attached event readers", async () => {
    const f = await fixture()
    const auth = await f.login()
    const response = await f.request("/api/events", undefined, auth)
    const reader = response.body!.getReader()
    await reader.read()
    f.expire()
    expect((await f.request("/api/state", undefined, auth)).status).toBe(401)
    expect((await reader.read()).done).toBe(true)
    f.close()
  })
})
