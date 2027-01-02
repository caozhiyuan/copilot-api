import { expect, test } from "bun:test"
import type {
  Subagent,
  SubagentDetail,
  SubagentLiveUpdate,
} from "../src/server/codex"
import {
  SubagentDetailFeed,
  type DetailMonitor,
  type DetailView,
} from "../web/src/subagent-detail-feed"
import {
  detailMessages,
  emptyDetailOverlay,
  reconcileDetail,
  visibleOverlay,
} from "../web/src/subagent-detail-state"

const agent: Subagent = {
  id: "child",
  name: "Reviewer",
  status: "running",
  model: null,
  effort: null,
  prompt: null,
}
const detail: SubagentDetail = {
  parentThreadId: "parent",
  agent,
  available: true,
  messages: [{ id: "a", role: "assistant", text: "First" }],
}
const item = {
  id: "a",
  role: "assistant" as const,
  text: "First streamed",
  revision: 1,
  partial: true,
  complete: false,
}
const activity: SubagentLiveUpdate = {
  parentThreadId: "parent",
  childId: "child",
  revision: 1,
  settled: 0,
  activity: "responding",
  items: [item],
}

async function harness(
  run: (h: ReturnType<typeof createHarness>) => Promise<void>,
) {
  const h = createHarness()
  try {
    h.feed.start()
    await run(h)
  } finally {
    h.feed.dispose()
    h.restore()
  }
}

function createHarness() {
  class Page extends EventTarget {
    hidden = false
  }
  const page = new Page()
  const streams: Stream[] = []
  class Stream extends EventTarget {
    closed = false
    onerror: (() => void) | null = null
    readonly url: string
    constructor(url: string) {
      super()
      this.url = url
      streams.push(this)
    }
    emit(type: string, frame: object | string) {
      this.dispatchEvent(
        new MessageEvent(type, {
          data: typeof frame === "string" ? frame : JSON.stringify(frame),
        }),
      )
    }
    close() {
      this.closed = true
    }
  }
  const timers = new Map<number, { callback: () => void; delay: number }>()
  let next = 0
  const requests: {
    signal: AbortSignal
    resolve: (value: Response) => void
    reject: (reason: Error) => void
  }[] = []
  const globals = {
    document: page,
    EventSource: Stream,
    setTimeout: (callback: () => void, delay: number) => {
      const id = ++next
      timers.set(id, { callback, delay })
      return id
    },
    clearTimeout: (id: number) => timers.delete(id),
    fetch: (path: string, init: RequestInit) => {
      expect(path).toBe("/api/subagents/read")
      expect(JSON.parse(init.body as string)).toEqual({
        parentThreadId: "parent",
        childId: "child",
      })
      expect(new Headers(init.headers).get("X-CSRF-Token")).toBe("csrf")
      return new Promise<Response>((resolve, reject) =>
        requests.push({ signal: init.signal!, resolve, reject }),
      )
    },
  }
  const originals = Object.getOwnPropertyDescriptors(globalThis)
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    })
  const monitor: DetailMonitor = { parentBusy: true, status: "running" }
  const view: DetailView = {
    detail: null,
    overlay: [],
    nativeLive: false,
    childActivity: null,
    error: "",
    loading: true,
    fetching: true,
  }
  const calls: string[] = []
  const feed = new SubagentDetailFeed(
    {
      parentThreadId: "parent",
      childId: "child",
      csrf: "csrf",
      onClose: () => calls.push("close"),
      onUnauthorized: () => calls.push("unauthorized"),
    },
    () => monitor,
    (patch) => Object.assign(view, patch),
  )
  const flush = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  }
  const tick = async (delay: number) => {
    // Execute only timers already queued for this delay; reads can schedule a
    // new poll while resolving. This clock never waits on wall time.
    for (const [id, timer] of [...timers]) {
      if (timer.delay === delay && timers.delete(id)) timer.callback()
    }
    await flush()
  }
  const respond = async (value: Response, index = requests.length - 1) => {
    requests[index].resolve(value)
    await flush()
  }
  return {
    feed,
    monitor,
    streams,
    calls,
    view,
    requests,
    timers,
    tick,
    respond,
    flush,
    visibility(hidden: boolean) {
      page.hidden = hidden
      page.dispatchEvent(new Event("visibilitychange"))
    },
    restore() {
      for (const name of Object.keys(globals)) {
        const descriptor = originals[name]
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

test("child stream reconnect uses bounded reads, ignores stale streams and resets revision", async () => {
  await harness(async (h) => {
    const first = h.streams[0]
    expect(first.url).toBe(
      "/api/subagents/events?parentThreadId=parent&childId=child&patch=1",
    )
    first.emit("detail", detail)
    first.emit("activity", { ...activity, revision: 0, items: [] })
    expect(h.view.nativeLive).toBe(false)
    first.emit("activity", activity)
    expect(h.view.childActivity).toBe("responding")
    expect(h.view.nativeLive).toBe(true)
    expect(h.view.overlay).toEqual([item])
    expect(h.timers.size).toBe(0)
    first.emit("patch", { ...activity, revision: 2, baseRevision: 0 })
    expect(first.closed).toBe(true)
    expect(h.view.nativeLive).toBe(false)
    expect(h.view.childActivity).toBeNull()
    await h.tick(4000)
    expect(h.requests).toHaveLength(1)
    await h.respond(Response.json(detail))
    expect(h.streams).toHaveLength(2)
    const second = h.streams[1]
    first.emit("activity", {
      ...activity,
      revision: 100,
      items: [{ ...item, text: "stale" }],
    })
    second.emit("detail", detail)
    second.emit("activity", { ...activity, activity: "thinking" })
    expect(h.view.overlay).toEqual([item])
    expect(h.view.childActivity).toBe("thinking")
    second.emit("activity", { ...activity, items: [], revision: 0 })
    expect(h.view.overlay).toEqual([item])
    second.emit("closed", {})
    expect(second.closed).toBe(true)
    expect(h.view.detail).toBeNull()
    expect(h.view.overlay).toEqual([])
    expect(h.calls).toEqual(["close"])
  })
})

test("forced refresh waits for initial detail, coalesces reads and retains newer live revisions", async () => {
  await harness(async (h) => {
    const stream = h.streams[0]
    h.feed.retry()
    await h.tick(0)
    expect(h.requests).toHaveLength(0)
    stream.emit("detail", detail)
    stream.emit("activity", { ...activity, settled: 1 })
    await h.tick(0)
    expect(h.requests).toHaveLength(1)
    const newer = { ...item, revision: 2, text: "Newer" }
    stream.emit("activity", {
      ...activity,
      revision: 2,
      settled: 2,
      items: [newer],
    })
    h.feed.retry()
    await h.tick(0)
    expect(h.requests).toHaveLength(1)
    await h.respond(Response.json({ ...detail, messages: [item] }))
    expect(h.view.overlay).toEqual([newer])
    expect(detailMessages(h.view.detail, h.view.overlay)[0].text).toBe(
      "… Newer",
    )
    await h.tick(0)
    expect(h.requests).toHaveLength(2)
    await h.respond(Response.json({ ...detail, messages: [newer] }))
    expect(h.view.overlay).toEqual([])
    stream.emit("activity", { ...activity, revision: 3, settled: 0, items: [] })
    stream.emit("activity", { ...activity, revision: 4, settled: 2, items: [] })
    await h.tick(0)
    expect(h.requests).toHaveLength(2)
    const previous = { ...h.monitor }
    h.monitor.status = "completed"
    h.monitor.parentBusy = false
    h.feed.statusChanged(previous)
    expect(h.view.childActivity).toBeNull()
    await h.tick(0)
    expect(h.requests).toHaveLength(3)
  })
})

test("hidden page aborts the active refresh and stale replies cannot affect resumed history", async () => {
  await harness(async (h) => {
    const original = h.streams[0]
    original.emit("detail", detail)
    h.feed.retry()
    await h.tick(0)
    h.visibility(true)
    expect(h.requests[0].signal.aborted).toBe(true)
    expect(original.closed).toBe(true)
    expect(h.view.fetching).toBe(false)
    h.visibility(false)
    const resumed = h.streams[1]
    const safe = {
      ...detail,
      messages: [{ ...detail.messages[0], text: "Resumed" }],
    }
    resumed.emit("detail", safe)
    await h.respond(Response.json({ ...detail, parentThreadId: "wrong" }))
    expect(h.view.detail).toEqual(safe)
    expect(h.calls).toEqual([])
    h.feed.retry()
    await h.tick(0)
    expect(h.requests).toHaveLength(2)
    await h.respond(
      Response.json({ error: "busy", code: "busy" }, { status: 409 }),
    )
    expect(h.view.error).toContain("busy")
    expect(h.calls).toEqual([])
    await h.tick(4000)
    expect(h.requests).toHaveLength(3)
    await h.respond(Response.json(safe))
    expect(h.view.error).toBe("")
  })
})

test("initial stream timeout, transient read failure and authorization loss", async () => {
  await harness(async (h) => {
    await h.tick(7000)
    expect(h.streams[0].closed).toBe(true)
    await h.tick(0)
    expect(h.requests).toHaveLength(1)
    h.requests[0].reject(new Error("offline"))
    await h.flush()
    expect(h.view.error).toContain("Unable to refresh")
    await h.tick(4000)
    expect(h.requests).toHaveLength(2)
    await h.respond(Response.json(detail))
    expect(h.view.error).toBe("")
    expect(h.streams).toHaveLength(2)
    h.streams[1].emit("detail", detail)
    h.streams[1].onerror?.()
    await h.tick(4000)
    await h.respond(Response.json({}, { status: 401 }))
    expect(h.calls).toEqual(["unauthorized"])
    expect(h.view.detail).toBeNull()
    h.visibility(false)
    expect(h.streams).toHaveLength(2)
    expect(h.timers.size).toBe(0)
  })
})

test("unavailable history retries; revoked scope or mismatched response closes and clears it", async () => {
  for (const response of [
    Response.json({}, { status: 403 }),
    Response.json({}, { status: 404 }),
    Response.json({}, { status: 409 }),
    Response.json({ ...detail, agent: { ...agent, id: "wrong" } }),
  ]) {
    await harness(async (h) => {
      const stream = h.streams[0]
      stream.emit("detail", { ...detail, available: false })
      expect(stream.closed).toBe(true)
      expect(h.view.detail?.available).toBe(false)
      await h.tick(4000)
      await h.respond(Response.json({ ...detail, available: false }))
      expect(h.view.loading).toBe(false)
      await h.tick(4000)
      await h.respond(response)
      expect(h.calls).toEqual(["close"])
      expect(h.view.detail).toBeNull()
      expect(h.view.overlay).toEqual([])
    })
  }
  await harness(async (h) => {
    h.streams[0].emit("detail", { ...detail, parentThreadId: "wrong" })
    expect(h.calls).toEqual(["close"])
  })
  await harness(async (h) => {
    h.streams[0].emit("detail", "{")
    expect(h.streams[0].closed).toBe(true)
  })
  await harness(async (h) => {
    h.streams[0].emit("detail", detail)
    h.streams[0].emit("activity", "{")
    expect(h.streams[0].closed).toBe(true)
  })
})

test("detail overlay limits persisted coverage and preserves tool metrics", () => {
  const items = Array.from({ length: 257 }, (_, index) => ({
    ...item,
    partial: false,
    complete: true,
    id: String(index),
  }))
  const base = { ...activity, items }
  const overlay = reconcileDetail(
    { ...emptyDetailOverlay(), base },
    { ...detail, messages: items },
    1,
  )
  expect(overlay.covered.size).toBe(256)
  expect(visibleOverlay(overlay)).toEqual([items[0]])
  const tool = {
    id: "tool",
    role: "tool" as const,
    text: "Command execution: completed · Exit 0",
  }
  expect(
    detailMessages({ ...detail, messages: [tool] }, [
      {
        ...item,
        ...tool,
        text: "Command execution: completed",
        complete: true,
        partial: false,
      },
    ])[0].text,
  ).toBe(tool.text)
})
