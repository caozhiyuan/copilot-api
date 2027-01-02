import { expect, mock, spyOn, test } from "bun:test"
import type { FormEvent } from "react"
import type { Snapshot } from "../src/server/codex"
import {
  createConversationActions,
  type DraftTransition,
  type MessageRetry,
  type SteerRetry,
} from "../web/src/conversation-actions"

const ref = <T>(current: T) => ({ current })

function fixture(busy = false) {
  const thread = { id: "thread", projectId: "project", title: "Conversation" }
  const state: Snapshot = {
    projects: [{ id: "project", name: "Project" }],
    threads: [thread],
    draft: null,
    activeThreadId: thread.id,
    activeTurnId: busy ? "turn" : null,
    activeModel: null,
    activeEffort: null,
    plan: false,
    fast: false,
    models: [],
    messages: [],
    contextUsage: null,
    subagents: [],
    approvals: [],
    busy,
    error: null,
  }
  const refs = {
    actionPending: ref(false),
    steerPending: ref(false),
    retry: ref<MessageRetry | null>(null),
    goalDraft: ref<DraftTransition | null>(null),
    steerRetry: ref<SteerRetry | null>(null),
    keepBottom: ref(false),
    currentThread: ref<string | null>(thread.id),
  }
  const stream = {
    selectedView: ref<string | null>(thread.id),
    viewEpoch: ref(0),
    selectView: mock((id: string | null) => {
      stream.selectedView.current = id
      stream.viewEpoch.current++
    }),
    resetSession: mock(() => {}),
  }
  const composer = {
    canSend: true,
    homeProject: "",
    canSwitch: !busy,
    canSteer: busy,
    draft: "Hello",
    messageContent: () => ({ text: composer.draft }),
    clearDraft: mock(() => {
      composer.draft = ""
    }),
    setDraft: mock((text: string) => {
      composer.draft = text
    }),
  }
  const setError = mock((_error: string) => {})
  const applySnapshot = mock((_snapshot: Snapshot) => {})
  const setWorking = mock((_working: boolean) => {})
  const setSteering = mock((_steering: boolean) => {})
  const actions = () =>
    createConversationActions({
      state,
      session: { authenticated: true, csrf: "csrf" },
      working: false,
      composer,
      refs,
      stream,
      applySnapshot,
      setError,
      setWorking,
      setSteering,
      setPendingFirstMessage: mock(() => {}),
      setSendingFirstMessage: mock(() => {}),
      projectAllowed: () => true,
    })
  const event = {
    preventDefault: mock(() => {}),
  } as unknown as FormEvent<HTMLFormElement>
  return {
    state,
    refs,
    stream,
    composer,
    setError,
    applySnapshot,
    actions,
    event,
    setWorking,
    setSteering,
  }
}

function mockTransport() {
  const calls: { path: string; body: Record<string, unknown> }[] = []
  const replies: (() => Promise<Response>)[] = []
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (
    input,
    init,
  ) => {
    if (typeof input !== "string" || typeof init?.body !== "string")
      throw new Error("Unexpected request shape")
    calls.push({
      path: input,
      body: JSON.parse(init.body) as Record<string, unknown>,
    })
    const reply = replies.shift()
    if (!reply) throw new Error("Unexpected request")
    return reply()
  }) as typeof globalThis.fetch)
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  const confirm = mock((_message: string) => true)
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { confirm },
  })
  return {
    calls,
    replies,
    confirm,
    close() {
      fetch.mockRestore()
      if (previous) Object.defineProperty(globalThis, "window", previous)
      else Reflect.deleteProperty(globalThis, "window")
    },
  }
}
const ok = () => Promise.resolve(new Response(null, { status: 204 }))
const error = (status: number, code: string) => () =>
  Promise.resolve(Response.json({ error: code, code }, { status }))

test("a lost message response retries the same request ID, while uncertain dispatch requires confirmation", async () => {
  const transport = mockTransport()
  try {
    const f = fixture()
    transport.replies.push(() => Promise.reject(new TypeError("Network")))
    await f.actions().send(f.event)
    expect(f.refs.retry.current?.uncertain).toBe("transport")
    expect(f.composer.draft).toBe("Hello")
    const original = transport.calls[0].body.requestId
    transport.replies.push(error(409, "dispatch_unknown"))
    await f.actions().send(f.event)
    expect(transport.calls[1].body.requestId).toBe(original)
    expect(f.refs.retry.current?.uncertain).toBe("dispatch_unknown")
    transport.confirm.mockReturnValueOnce(false)
    await f.actions().send(f.event)
    expect(transport.calls).toHaveLength(2)
    transport.replies.push(ok)
    await f.actions().send(f.event)
    expect(transport.calls[2].body.requestId).not.toBe(original)
    expect(f.composer.clearDraft).toHaveBeenCalledTimes(1)
    expect(f.refs.retry.current).toBeNull()
    expect(f.refs.actionPending.current).toBe(false)
  } finally {
    transport.close()
  }
})

test("a steering retry keeps the exact turn and draft across transport failures and native stale-turn rejection", async () => {
  const transport = mockTransport()
  try {
    const f = fixture(true)
    transport.replies.push(() => Promise.reject(new TypeError("Network")))
    await f.actions().send(f.event)
    const first = transport.calls[0]
    expect(first.path).toBe("/api/steer")
    expect(first.body.expectedTurnId).toBe("turn")
    expect(f.refs.steerRetry.current?.uncertain).toBe("transport")
    expect(f.composer.draft).toBe("Hello")
    transport.confirm.mockReturnValueOnce(false)
    await f.actions().send(f.event)
    expect(transport.calls).toHaveLength(1)
    transport.replies.push(error(409, "stale_turn"))
    await f.actions().send(f.event)
    expect(transport.calls[1].body.requestId).toBe(first.body.requestId)
    expect(f.composer.draft).toBe("Hello")
    expect(f.setError).toHaveBeenLastCalledWith(
      "That turn has ended or changed. Your message was kept; review it before sending again.",
    )
    expect(f.refs.steerPending.current).toBe(false)
  } finally {
    transport.close()
  }
})

test("a promoted draft acknowledgement selects only its own view, and stale acknowledgements do not change a newer view", async () => {
  const transport = mockTransport()
  try {
    const f = fixture()
    f.stream.selectedView.current = "draft"
    transport.replies.push(() =>
      Promise.resolve(
        Response.json({
          activeThreadId: "native",
          materializedDraftId: "draft",
        }),
      ),
    )
    expect(await f.actions().action("messages", { threadId: "draft" })).toBe(
      true,
    )
    expect(f.stream.selectedView.current).toBe("native")
    transport.replies.push(async () => {
      f.stream.selectView("other")
      return Response.json({
        activeThreadId: "late",
        materializedDraftId: "native",
      })
    })
    expect(await f.actions().action("messages", { threadId: "native" })).toBe(
      false,
    )
    expect(f.stream.selectedView.current).toBe("other")
    expect(f.applySnapshot).not.toHaveBeenCalled()
    expect(f.refs.actionPending.current).toBe(false)
  } finally {
    transport.close()
  }
})
