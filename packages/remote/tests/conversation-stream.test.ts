import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { act, createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import type { Snapshot } from "../src/server/codex"
import type { Session } from "../web/src/api"
import { useConversationStream } from "../web/src/useConversationStream"

class Clock {
  now = 1_000_000
  private id = 0
  readonly timers = new Map<number, { due: number; run: () => void }>()

  setTimeout = (run: () => void, delay: number) => {
    const id = ++this.id
    this.timers.set(id, { due: this.now + delay, run })
    return id
  }
  clearTimeout = (id: number) => {
    this.timers.delete(id)
  }
  delays() {
    return [...this.timers.values()].map(({ due }) => due - this.now).sort()
  }
  advance(ms: number) {
    const end = this.now + ms
    for (;;) {
      const next = [...this.timers.entries()]
        .filter(([, timer]) => timer.due <= end)
        .sort((a, b) => a[1].due - b[1].due)[0]
      if (!next) break
      this.timers.delete(next[0])
      this.now = next[1].due
      next[1].run()
    }
    this.now = end
  }
}

class Stream extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2
  readyState = Stream.CONNECTING
  onerror: (() => void) | null = null
  readonly url: string

  constructor(url: string) {
    super()
    this.url = url
  }

  close() {
    this.readyState = Stream.CLOSED
  }

  frame(type: string, data: string) {
    this.dispatchEvent(new MessageEvent(type, { data }))
  }

  state(id: string | null = null) {
    this.readyState = Stream.OPEN
    this.frame(
      "state",
      JSON.stringify({
        activeThreadId: id,
        threads: id ? [{ id, projectId: "p", title: id }] : [],
        messages: [],
      }),
    )
  }

  fail(status = Stream.CLOSED) {
    this.readyState = status
    this.onerror!()
  }
}

type Harness = ReturnType<typeof harness>

function harness(win: Window, clock: Clock) {
  const doc = win.document
  const streams: Stream[] = []
  const snapshots: Snapshot[] = []
  const auth = {
    authenticated: true,
    csrf: "first",
    currentCsrf: undefined as string | undefined,
    pending: undefined as ((response: Response) => void) | undefined,
  }
  const currentThread = { current: null as string | null }
  let hidden = false
  let live = false
  let controls!: ReturnType<typeof useConversationStream>
  const options = {
    currentThread,
    setLive: (value: boolean) => {
      live = value
    },
    applySnapshot: (snapshot: Snapshot) => {
      currentThread.current = snapshot.activeThreadId
      snapshots.push(snapshot)
    },
    onScopeMismatch: () => {},
    onDisconnect: () => {},
    setError: () => {},
  }
  function Viewer() {
    const [session, setSession] = useState<Session>({
      authenticated: auth.authenticated,
      csrf: auth.csrf,
    })
    auth.currentCsrf = session.csrf
    controls = useConversationStream({
      ...options,
      session,
      setSession,
      clearSession: () => setSession({ authenticated: false }),
    })
    return null
  }
  Object.assign(win, {
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  Object.defineProperty(doc, "hidden", { get: () => hidden })
  const globals = {
    window: win,
    document: doc,
    EventSource: class extends Stream {
      constructor(url: string) {
        super(url)
        streams.push(this)
      }
    },
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: () =>
      auth.csrf === "pending" ?
        new Promise<Response>((resolve) => {
          auth.pending = resolve
        })
      : Response.json({ authenticated: auth.authenticated, csrf: auth.csrf }),
  }
  const current = () => streams.at(-1)!
  return {
    Viewer,
    globals,
    auth,
    clock,
    streams,
    snapshots,
    current,
    live: () => live,
    select: (id: string) => act(async () => controls.selectView(id)),
    epoch: () => controls.viewEpoch.current,
    advance: (ms: number) => act(async () => clock.advance(ms)),
    fail: (status = Stream.CLOSED) => act(async () => current().fail(status)),
    state: (id: string | null = null) => act(async () => current().state(id)),
    frame: (type: string, data: string) =>
      act(async () => current().frame(type, data)),
    visibility: (value: boolean) =>
      act(async () => {
        hidden = value
        doc.dispatchEvent(new win.Event("visibilitychange"))
      }),
    pageshow: (persisted: boolean) =>
      act(async () => {
        const event = new win.Event("pageshow")
        Object.defineProperty(event, "persisted", { value: persisted })
        win.dispatchEvent(event)
      }),
    online: () => act(async () => win.dispatchEvent(new win.Event("online"))),
  }
}

async function withStream(run: (h: Harness) => Promise<void>) {
  const win = new Window()
  const clock = new Clock()
  const h = harness(win, clock)
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const now = Date.now
  Date.now = () => clock.now
  try {
    for (const [name, value] of Object.entries(h.globals))
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value,
        writable: true,
      })
    const root = createRoot(
      win.document.body.appendChild(
        win.document.createElement("div"),
      ) as unknown as HTMLElement,
    )
    try {
      await act(async () => root.render(createElement(h.Viewer)))
      await run(h)
    } finally {
      await act(async () => root.unmount())
      expect(clock.timers.size).toBe(0)
    }
  } finally {
    Date.now = now
    await win.happyDOM.close()
    for (const name of Object.keys(h.globals)) {
      const descriptor = previous[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
}

test("native connecting retries, terminal backoff and auth revalidation stay scoped", async () => {
  await withStream(async (h) => {
    await h.fail(Stream.CONNECTING)
    expect(h.streams).toHaveLength(1)
    expect(h.clock.delays()).toEqual([45000])
    const before = h.current()
    await h.online()
    expect(before.readyState).toBe(Stream.CLOSED)
    expect(h.streams).toHaveLength(2)
    for (const delay of [1000, 2000, 4000, 8000, 15000, 15000]) {
      await h.fail()
      expect(h.clock.delays()).toEqual([delay])
      const old = h.current()
      await h.advance(delay)
      expect(h.current()).not.toBe(old)
      await act(async () => old.state())
      expect(h.live()).toBe(false)
    }
    await h.state()
    expect(h.live()).toBe(true)
    expect(h.auth.currentCsrf).toBe("first")
    // Another tab signs in while the disconnect check is still pending.
    h.auth.csrf = "pending"
    await h.fail(Stream.CONNECTING)
    h.auth.csrf = "second"
    await h.state()
    expect(h.auth.currentCsrf).toBe("second")
    expect(h.live()).toBe(false)
    await act(async () =>
      h.auth.pending!(Response.json({ authenticated: false })),
    )
    expect(h.auth.currentCsrf).toBe("second")
    await h.state()
    expect(h.live()).toBe(true)
    await h.fail()
    expect(h.live()).toBe(false)
    expect(h.clock.delays()).toEqual([1000])
    const stale = [...h.clock.timers.values()][0].run
    const count = h.streams.length
    // A visibility event and online in the same render cannot revive the
    // old closed connection or its still-pending retry callback.
    await h.visibility(false)
    await act(async () => stale())
    expect(h.streams).toHaveLength(count + 1)
    expect(h.clock.delays()).toEqual([45000])
    h.auth.authenticated = false
    await h.fail()
    expect(h.clock.timers.size).toBe(0)
    await h.online()
    expect(h.streams).toHaveLength(count + 1)
  })
})

test("healthy foreground and short background keep SSE and valid frames extend its deadline", async () => {
  await withStream(async (h) => {
    await h.select("thread")
    await h.state("thread")
    const stream = h.current()
    const epoch = h.epoch()
    await h.visibility(true)
    expect(h.clock.timers.size).toBe(0)
    await h.advance(20_000)
    await h.visibility(false)
    expect(h.current()).toBe(stream)
    expect(h.clock.delays()).toEqual([25000])
    await h.advance(10_000)
    await h.frame("heartbeat", "{}")
    await h.advance(15_000)
    // The original timer rechecks the remaining deadline, not the number
    // of times a timer happened to fire while data were being streamed.
    expect(h.clock.delays()).toEqual([30000])
    await h.frame(
      "patch",
      '{"threadId":"thread","sequence":1,"fields":{"busy":true}}',
    )
    expect(h.snapshots.at(-1)?.busy).toBe(true)
    await h.advance(44_000)
    expect(h.current()).toBe(stream)
    await h.state("thread")
    await h.advance(44_999)
    expect(h.current()).toBe(stream)
    await h.advance(1)
    expect(stream.readyState).toBe(Stream.CLOSED)
    expect(h.current().url).toBe(stream.url)
    expect(h.epoch()).toBe(epoch)
    expect(h.live()).toBe(false)
    await h.state("thread")
    expect(h.live()).toBe(true)
  })
})

test("only stale OPEN and CONNECTING streams get one foreground grace before restart", async () => {
  await withStream(async (h) => {
    await h.select("thread")
    for (const readyState of [Stream.OPEN, Stream.CONNECTING]) {
      await h.state("thread")
      const stream = h.current()
      const epoch = h.epoch()
      stream.readyState = readyState
      await h.visibility(true)
      await h.advance(60_000)
      await h.online()
      expect(h.current()).toBe(stream)
      expect(h.clock.timers.size).toBe(0)
      await h.visibility(false)
      expect(h.clock.delays()).toEqual([4000])
      expect(h.live()).toBe(false)
      await h.advance(2000)
      await h.pageshow(true)
      await h.visibility(false)
      // Repeated resume events may not extend the grace.
      expect(h.clock.delays()).toEqual([2000])
      await h.frame("heartbeat", "malformed")
      await h.advance(1999)
      expect(h.current()).toBe(stream)
      await h.advance(1)
      expect(stream.readyState).toBe(Stream.CLOSED)
      expect(h.current().url).toBe(stream.url)
      expect(h.epoch()).toBe(epoch)
      const updates = h.snapshots.length
      await act(async () => {
        stream.state("wrong")
        stream.frame("heartbeat", "{}")
      })
      expect(h.snapshots).toHaveLength(updates)
      expect(h.live()).toBe(false)
    }
  })
})

test("valid heartbeat, patch or snapshot end foreground grace without a full reconnect", async () => {
  await withStream(async (h) => {
    await h.select("thread")
    for (const dataFrame of ["heartbeat", "patch", "state"]) {
      await h.state("thread")
      const stream = h.current()
      await h.visibility(true)
      await h.advance(60_000)
      await h.visibility(false)
      await h.advance(2000)
      if (dataFrame === "state") await h.state("thread")
      else
        await h.frame(
          dataFrame,
          dataFrame === "heartbeat" ? "{}" : (
            '{"threadId":"thread","sequence":1,"fields":{"busy":true}}'
          ),
        )
      expect(h.clock.delays()).toEqual([45000])
      await h.advance(4000)
      expect(h.current()).toBe(stream)
      expect(h.live()).toBe(true)
    }
  })
})

test("a valid frame restores controls after hiding again during grace", async () => {
  await withStream(async (h) => {
    await h.select("thread")
    const stream = h.current()
    for (const type of ["heartbeat", "patch"]) {
      await h.state("thread")
      await h.visibility(true)
      await h.advance(60_000)
      await h.visibility(false)
      await h.advance(1000)
      expect(h.live()).toBe(false)
      await h.visibility(true)
      await h.frame(
        type,
        type === "heartbeat" ? "{}" : '{"threadId":"thread","sequence":1}',
      )
      await h.visibility(false)
      await h.advance(4000)
      expect(h.live()).toBe(true)
      expect(h.current()).toBe(stream)
      expect(h.clock.delays()).toEqual([41000])
    }
  })
})

test("a heartbeat cannot revive a mismatched lobby snapshot", async () => {
  await withStream(async (h) => {
    await h.state()
    await h.state("wrong")
    await h.frame("heartbeat", "{}")
    expect(h.live()).toBe(false)
    await h.state()
    expect(h.live()).toBe(true)
  })
})

test("no baseline heartbeat or malformed state cannot hide a silent failure", async () => {
  await withStream(async (h) => {
    const stream = h.current()
    await h.advance(44_000)
    await h.frame("heartbeat", "{}")
    await h.frame("state", "malformed")
    expect(h.clock.delays()).toEqual([1000])
    await h.advance(1000)
    expect(stream.readyState).toBe(Stream.CLOSED)
    expect(h.current()).not.toBe(stream)
    await h.select("thread")
    await h.state("thread")
    const selected = h.current()
    await h.frame("patch", '{"threadId":"wrong","sequence":1}')
    expect(selected.readyState).toBe(Stream.CLOSED)
    expect(h.current().url).toBe(selected.url)
  })
})

test("persisted pageshow resumes a frozen tab, scope switch discards its old watchdog", async () => {
  await withStream(async (h) => {
    await h.select("thread")
    await h.state("thread")
    const stream = h.current()
    // Simulate a suspended runtime: the wall clock advances but the queued
    // timer has not run yet. Normal pageshow must not open a new stream.
    h.clock.now += 60_000
    await h.pageshow(false)
    expect(h.current()).toBe(stream)
    await h.pageshow(true)
    expect(h.clock.delays()).toEqual([4000])
    const stale = [...h.clock.timers.values()][0].run
    await h.select("other")
    await h.state("other")
    const other = h.current()
    expect(other.url).not.toBe(stream.url)
    await act(async () => stale())
    expect(h.current()).toBe(other)
    expect(h.clock.delays()).toEqual([45000])
    expect(h.live()).toBe(true)
  })
})
