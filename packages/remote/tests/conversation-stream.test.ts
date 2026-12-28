import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { act, createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import type { Session } from "../web/src/api"
import { useConversationStream } from "../web/src/useConversationStream"

test("only closed streams back off, resume in the foreground and stop on expiry", async () => {
  const win = new Window()
  const timers = new Map<number, () => void>()
  Object.assign(win, {
    setTimeout(callback: () => void, delay: number) {
      timers.set(delay, callback)
      return delay
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
  })
  let authenticated = true
  let csrf = "first"
  let currentCsrf: string | undefined
  let pending: ((response: Response) => void) | undefined
  let live = false
  const streams: Stream[] = []
  class Stream extends EventTarget {
    static CLOSED = 2
    readyState = 0
    onerror: (() => void) | null = null
    constructor() {
      super()
      streams.push(this)
    }
    close() {
      this.readyState = Stream.CLOSED
    }
    state() {
      this.readyState = 1
      this.dispatchEvent(
        new MessageEvent("state", { data: '{"activeThreadId":null}' }),
      )
    }
  }
  const globals = {
    window: win,
    document: win.document,
    EventSource: Stream,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: () =>
      csrf === "pending" ?
        new Promise<Response>((resolve) => {
          pending = resolve
        })
      : Response.json({ authenticated, csrf }),
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const options = {
    currentThread: { current: null },
    setLive: (value: boolean) => {
      live = value
    },
    applySnapshot: () => {},
    onScopeMismatch: () => {},
    onDisconnect: () => {},
    setError: () => {},
  }
  function Viewer() {
    const [session, setSession] = useState<Session>({ authenticated, csrf })
    currentCsrf = session.csrf
    useConversationStream({
      ...options,
      session,
      setSession,
      clearSession: () => setSession({ authenticated: false }),
    })
    return null
  }
  const current = () => streams.at(-1)!
  const fail = () =>
    act(async () => {
      current().close()
      current().onerror!()
    })
  try {
    for (const [name, value] of Object.entries(globals))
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
      await act(async () => root.render(createElement(Viewer)))
      await act(async () => current().onerror!())
      win.dispatchEvent(new win.Event("online"))
      expect(streams).toHaveLength(1)
      expect(timers.size).toBe(0)
      for (const delay of [1000, 2000, 4000, 8000, 15000, 15000]) {
        await fail()
        expect([...timers.keys()]).toEqual([delay])
        const old = current()
        await act(async () => timers.get(delay)!())
        expect(current()).not.toBe(old)
        await act(async () => old.state())
        expect(live).toBe(false)
      }
      await act(async () => current().state())
      expect(live).toBe(true)
      expect(currentCsrf).toBe("first")
      // Another tab signs in while the disconnect check is still pending.
      csrf = "pending"
      await act(async () => current().onerror!())
      csrf = "second"
      await act(async () => current().state())
      expect(currentCsrf).toBe("second")
      expect(live).toBe(false)
      await act(async () => pending!(Response.json({ authenticated: false })))
      expect(currentCsrf).toBe("second")
      await act(async () => current().state())
      expect(live).toBe(true)
      await fail()
      expect(live).toBe(false)
      expect([...timers.keys()]).toEqual([1000])
      const stale = timers.get(1000)!
      const before = streams.length
      await act(async () => {
        win.document.dispatchEvent(new win.Event("visibilitychange"))
      })
      await act(async () => stale())
      expect(streams).toHaveLength(before + 1)
      expect(timers.size).toBe(0)
      authenticated = false
      await fail()
      expect(timers.size).toBe(0)
      win.dispatchEvent(new win.Event("online"))
      expect(streams).toHaveLength(before + 1)
    } finally {
      await act(async () => root.unmount())
    }
  } finally {
    await win.happyDOM.close()
    for (const name of Object.keys(globals)) {
      const descriptor = previous[name]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
