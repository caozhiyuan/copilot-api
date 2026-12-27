import { describe, expect, test } from "bun:test"

import {
  RemoteActionError,
  type HistoryPage,
  type SubagentDetail,
  type SubagentFeed,
  type SubagentLiveUpdate,
} from "../src/server/codex"
import { createApp, hashPassword } from "../src/server/http"

const origin = "https://remote.example.test"
const password = "a-private-local-password"
const passwordHash = await hashPassword(password)

const childDetail: SubagentDetail = {
  parentThreadId: "parent",
  agent: {
    id: "child",
    name: "Worker",
    status: "completed",
    model: "fixture-model",
    effort: "high",
    prompt: null,
  },
  available: true,
  legacyTurnId: "child-turn",
  messages: [{ id: "m1", role: "assistant", text: "Fixture child reply" }],
}

const childPath = "/api/subagents/events?parentThreadId=parent&childId=child"

function liveFixture(
  parentThreadId: string,
  childId: string,
  notify = () => {},
) {
  const detail = {
    ...childDetail,
    parentThreadId,
    agent: { ...childDetail.agent, id: childId },
    raw: "private metadata",
  }
  let update: SubagentLiveUpdate | null = {
    parentThreadId,
    childId,
    revision: 1,
    settled: 0,
    items: [],
  }
  let closed = 0
  const feed: SubagentFeed = {
    detail,
    snapshot: () => update,
    close: () => {
      closed++
    },
  }
  return {
    feed,
    change(revision: number, text: string) {
      const activity = {
        parentThreadId,
        childId,
        revision,
        settled: 0,
        items: [
          {
            id: "live-item",
            turnId: "child-turn",
            role: "assistant" as const,
            text,
            partial: true,
            complete: false,
            revision,
            raw: "private RPC fields",
          },
        ],
        raw: "private RPC envelope",
      }
      update = activity
      notify()
    },
    invalidate() {
      update = null
      notify()
    },
    closed: () => closed,
  }
}

async function sseEvent(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const result = await reader.read()
  expect(result.done).toBe(false)
  const text = new TextDecoder().decode(result.value)
  const match = /^event: ([^\n]+)\ndata: (.*)\n\n$/.exec(text)
  if (!match) throw new Error("Expected SSE event")
  return { event: match[1], data: JSON.parse(match[2]) as unknown }
}

const historyCursor = "11111111-1111-4111-8111-111111111111"
const historyPage: HistoryPage = {
  entries: [
    {
      id: "old-thread",
      projectId: "p1",
      title: "Fixture saved conversation",
      updatedAt: 123456789,
      source: "cli",
      status: "notLoaded",
    },
  ],
  nextCursor: historyCursor,
}

async function fixture(configuredOrigin = origin) {
  let now = 1000
  let selectError: Error | undefined
  let readChild = async (): Promise<SubagentDetail> => childDetail
  let watchChild = (
    _parentId: string,
    _childId: string,
    _notify: () => void,
  ): Promise<SubagentFeed> =>
    Promise.reject(new RemoteActionError("unknown_thread", "Unknown child"))

  let listHistory = async (): Promise<HistoryPage> => historyPage
  let resumeHistory = (): Promise<void> => Promise.resolve()
  let steerAction = (): Promise<void> => Promise.resolve()
  let dispatchMutation = (): Promise<void> => Promise.resolve()
  const calls: Array<unknown> = []
  const snapshot = {
    projects: [{ id: "p1", name: "Project 1" }],
    threads: [],
    draft: null,
    activeThreadId: null,
    activeTurnId: null as string | null,
    activeModel: null,
    activeEffort: null,
    plan: false,
    fast: false,
    models: [],
    messages: [],
    subagents: [],
    contextUsage: null,
    approvals: [],
    busy: false,
    error: null,
  }
  const controller = {
    snapshot: () => snapshot,
    createThread: async (id: string) => {
      calls.push(id)
      await dispatchMutation()
    },
    selectThread: async (id: string) => {
      calls.push(id)
      if (selectError) throw selectError
      await dispatchMutation()
    },
    archiveThread: async (id: string) => {
      calls.push(["archive", id])
      await dispatchMutation()
    },
    readSubagent: async (parentThreadId: string, childId: string) => {
      calls.push(["subagent", parentThreadId, childId])
      return readChild()
    },
    watchSubagent(parentId: string, childId: string, notify: () => void) {
      calls.push(["watch-subagent", parentId, childId])
      return watchChild(parentId, childId, notify)
    },
    listHistory: async (projectId: string, cursor?: string) => {
      calls.push(["history-list", projectId, cursor])
      return listHistory()
    },
    resumeHistory: async (projectId: string, threadId: string) => {
      calls.push(["history-resume", projectId, threadId])
      await resumeHistory()
    },
    send: async (...args: unknown[]) => {
      calls.push(args)
    },
    steer: async (
      threadId: string,
      expectedTurnId: string,
      text: string,
      requestId: string,
    ) => {
      calls.push(["steer", threadId, expectedTurnId, text, requestId])
      await steerAction()
    },
    compact: async (id: string) => {
      calls.push(["compact", id])
    },
    interrupt: async (id: string) => {
      calls.push(id)
      await dispatchMutation()
    },
    approve: async (...args: unknown[]) => {
      calls.push(args)
      await dispatchMutation()
    },
  }
  const server = createApp({
    controller,
    origin: configuredOrigin,
    passwordHash,
    webDir: "/nonexistent",
    now: () => now,
    lifetimeMs: 1000,
  })
  function request(
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ) {
    return server.app.request(origin + path, {
      signal,
      headers: {
        host: new URL(origin).host,
        origin,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  async function login() {
    const response = await request("/api/login", { password })
    expect(response.status).toBe(200)
    const attrs = response.headers.get("set-cookie") ?? ""
    expect(attrs).toContain("HttpOnly")
    expect(attrs).toContain("SameSite=Strict")
    expect(attrs).toContain("Secure")
    const payload = (await response.json()) as { csrf: string }
    return { cookie: attrs.split(";")[0], "x-csrf-token": payload.csrf }
  }
  return {
    ...server,
    request,
    login,
    calls,
    snapshot,
    setSelectError(error: Error) {
      selectError = error
    },
    setReadSubagent(read: () => Promise<SubagentDetail>) {
      readChild = read
    },
    setWatchSubagent(
      watch: (
        parentId: string,
        childId: string,
        notify: () => void,
      ) => Promise<SubagentFeed>,
    ) {
      watchChild = watch
    },
    setListHistory(read: () => Promise<HistoryPage>) {
      listHistory = read
    },
    setResumeHistory(resume: () => Promise<void>) {
      resumeHistory = resume
    },
    setSteer(steer: () => Promise<void>) {
      steerAction = steer
    },
    setDispatchMutation(dispatch: () => Promise<void>) {
      dispatchMutation = dispatch
    },
    expire: () => {
      now += 1001
    },
  }
}

describe("Remote HTTP boundaries", () => {
  test("requires HTTPS even on loopback", async () => {
    for (const insecureOrigin of [
      "http://127.0.0.1:4151",
      "http://localhost:4151",
      "http://[::1]:4151",
      "http://remote.example.test",
    ]) {
      await expect(fixture(insecureOrigin)).rejects.toThrow(
        "Use an HTTPS origin.",
      )
    }
  })

  test("rejects rogue Host, Origin, unauthorized API and CSRF omissions", async () => {
    const f = await fixture()
    expect((await f.request("/api/state")).status).toBe(401)
    expect((await f.request("/api/events")).status).toBe(401)
    expect((await f.request("/api/threads", { projectId: "p1" })).status).toBe(
      401,
    )
    expect(
      (await f.request("/api/session", undefined, { host: "attacker.example" }))
        .status,
    ).toBe(403)
    expect(
      (
        await f.request(
          "/api/login",
          { password },
          { origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403)
    const auth = await f.login()
    expect(
      (
        await f.request("/api/events", undefined, {
          ...auth,
          "sec-fetch-site": "cross-site",
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await f.request(
          "/api/threads",
          { projectId: "p1" },
          { cookie: auth.cookie },
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await f.request(
          "/api/threads",
          { projectId: "p1" },
          { ...auth, origin: "null" },
        )
      ).status,
    ).toBe(403)
    expect(f.calls).toEqual([])
    expect(
      (await f.request("/api/threads", { projectId: "p1" }, auth)).status,
    ).toBe(200)
    expect(f.calls).toEqual(["p1"])
    f.close()
  })

  test("validates payload, limits raw RPC and dispatches only typed actions", async () => {
    const f = await fixture()
    const auth = await f.login()
    expect(
      (
        await f.request(
          "/api/messages",
          { threadId: "t1", text: "a".repeat(131072), requestId: "1" },
          auth,
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await f.request(
          "/api/messages",
          {
            threadId: "t1",
            text: "hi",
            requestId: "1",
            model: "m1",
            effort: "high",
          },
          auth,
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await f.request(
          "/api/approval",
          { threadId: "t1", approvalId: "a1", decision: "acceptForSession" },
          auth,
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await f.request(
          "/api/approval",
          { threadId: "t1", approvalId: "a1", decision: "decline" },
          auth,
        )
      ).status,
    ).toBe(200)
    expect(
      (await f.request("/api/rpc", { method: "command/exec" }, auth)).status,
    ).toBe(404)
    expect(
      (await f.request("/assets/config.json", undefined, auth)).status,
    ).toBe(404)
    expect(f.calls).toEqual([
      ["t1", "hi", "m1", "high", "1", {}],
      ["t1", "a1", "decline"],
    ])
    f.close()
  })

  test("limits inline images and validates mode, compaction and answer requests", async () => {
    const f = await fixture()
    const auth = await f.login()
    const message = { threadId: "t", requestId: "one", text: "" }
    const png = "data:image/png;base64,iVBORw0KGgo="
    for (const images of [
      [],
      [1],
      [png.repeat(2)],
      [png, png, png, png, png],
      ["file:///tmp/image"],
      ["https://example.com/a.png"],
      ["data:image/jpeg;base64,iVBORw0KGgo="],
      ["data:image/png;base64,iVBORw0KGgo=!"],
    ]) {
      expect(
        (await f.request("/api/messages", { ...message, images }, auth)).status,
      ).toBe(400)
    }
    for (const path of ["compact", "answers", "messages"]) {
      expect(
        (await f.request("/api/" + path, message, { cookie: auth.cookie }))
          .status,
      ).toBe(403)
    }
    expect(
      (
        await f.request(
          "/api/messages",
          { ...message, text: "hi", plan: "yes" },
          auth,
        )
      ).status,
    ).toBe(400)
    expect((await f.request("/api/compact", message, auth)).status).toBe(400)
    expect(
      (await f.request("/api/answers", { ...message, answers: [1] }, auth))
        .status,
    ).toBe(400)
    expect(f.calls).toEqual([])
    const options = { images: [png], fast: true, plan: false }
    expect(
      (await f.request("/api/messages", { ...message, ...options }, auth))
        .status,
    ).toBe(200)
    expect(
      (await f.request("/api/compact", { threadId: "t" }, auth)).status,
    ).toBe(200)
    expect(
      (
        await f.request(
          "/api/answers",
          { threadId: "t", approvalId: "a", answers: ["yes"] },
          auth,
        )
      ).status,
    ).toBe(200)
    expect(f.calls).toEqual([
      ["t", "", undefined, undefined, "one", options],
      ["compact", "t"],
      ["t", "a", ["yes"]],
    ])
    f.close()
  })

  test("steer dispatch requires exact text-only payload, authentication, origin and CSRF", async () => {
    const f = await fixture()
    const path = "/api/steer"
    const body = {
      threadId: "t1",
      expectedTurnId: "turn1",
      text: "Change the plan",
      requestId: "r1",
    }
    expect((await f.request(path, body)).status).toBe(401)
    const auth = await f.login()
    expect((await f.request(path, body, { cookie: auth.cookie })).status).toBe(
      403,
    )
    expect(
      (await f.request(path, body, { ...auth, origin: "https://evil.example" }))
        .status,
    ).toBe(403)
    expect(
      (await f.request(path, body, { ...auth, host: "evil.example" })).status,
    ).toBe(403)
    expect(
      (await f.request(path, body, { ...auth, "sec-fetch-site": "cross-site" }))
        .status,
    ).toBe(403)
    expect((await f.request(path, undefined, auth)).status).toBe(404)
    for (const invalid of [
      {},
      { ...body, threadId: " " },
      { ...body, expectedTurnId: "" },
      { ...body, expectedTurnId: "x".repeat(257) },
      { ...body, text: "" },
      { ...body, text: " ".repeat(8) },
      { ...body, text: ["not", "text"] },
      { ...body, text: "x".repeat(64 * 1024 + 1) },
      { ...body, text: "中".repeat(22_000) },
      { ...body, text: "x".repeat(128 * 1024) },
      { ...body, requestId: "x".repeat(129) },
      { ...body, model: "other" },
      { ...body, effort: "high" },
      { ...body, plan: true },
      { ...body, fast: true },
      { ...body, images: ["data:image/png;base64,fixture"] },
      { ...body, attachments: ["fixture"] },
      {
        threadId: body.threadId,
        turnId: body.expectedTurnId,
        text: body.text,
        requestId: body.requestId,
      },
    ]) {
      expect((await f.request(path, invalid, auth)).status).toBe(400)
    }
    expect(f.calls).toEqual([])
    f.snapshot.activeTurnId = "turn1"
    const accepted = await f.request(path, body, auth)
    expect(accepted.status).toBe(200)
    expect(accepted.headers.get("cache-control")).toBe("no-store")
    expect(await accepted.json()).toEqual(f.snapshot)
    expect(f.calls).toEqual([["steer", "t1", "turn1", "Change the plan", "r1"]])
    for (const [code, message] of [
      [
        "stale_turn",
        "The active turn changed or finished. Check the conversation before sending again.",
      ],
      [
        "dispatch_unknown",
        "Delivery could not be confirmed. Check the conversation before sending again.",
      ],
    ] as const) {
      f.setSteer(async () => {
        throw new RemoteActionError(code, "private RPC payload /path and token")
      })
      const failed = await f.request(path, body, auth)
      expect(failed.status).toBe(409)
      expect(await failed.json()).toEqual({ error: message, code })
    }
    f.close()
  })

  test("in-flight steering response cannot outlive logout-all or session expiry", async () => {
    for (const action of ["logout-all", "expire"] as const) {
      for (const reject of [false, true]) {
        const f = await fixture()
        const auth = await f.login()
        const started = Promise.withResolvers<void>()
        const dispatched = Promise.withResolvers<void>()
        f.setSteer(() => {
          started.resolve()
          return dispatched.promise
        })
        const pending = f.request(
          "/api/steer",
          {
            threadId: "t1",
            expectedTurnId: "turn1",
            text: "Change the plan",
            requestId: "r1",
          },
          auth,
        )
        await started.promise
        if (action === "logout-all")
          expect((await f.request("/api/logout-all", {}, auth)).status).toBe(
            200,
          )
        else f.expire()
        if (reject)
          dispatched.reject(
            new RemoteActionError("dispatch_unknown", "private upstream data"),
          )
        else dispatched.resolve()
        const response = await pending
        expect(response.status).toBe(401)
        expect(await response.json()).toEqual({ error: "Sign in required." })
        f.close()
      }
    }
  })

  test("recent selection returns fixed actionable errors without leaking RPC details", async () => {
    const f = await fixture()
    const auth = await f.login()
    const source = "private /home/example/workspace token sk-private"
    for (const [code, expected] of [
      ["busy", "A Codex operation is in progress"],
      ["thread_missing", "Codex no longer has this conversation"],
      ["resume_rejected", "Codex could not resume the saved conversation"],
      [
        "thread_mismatch",
        "The conversation does not match its registered project",
      ],
    ] as const) {
      const error = new RemoteActionError(code, source)
      f.setSelectError(error)
      const response = await f.request(
        "/api/threads/select",
        { threadId: "t1" },
        auth,
      )
      expect(response.status).toBe(409)
      const body = (await response.json()) as { error: string; code: string }
      expect(body.code).toBe(code)
      expect(body.error).toContain(expected)
      expect(JSON.stringify(body)).not.toContain(source)
    }

    // Unclassified failures and fake code fields cannot bypass the fixed mapping.
    f.setSelectError(
      Object.assign(new Error(source), { code: "thread_missing" }),
    )
    const response = await f.request(
      "/api/threads/select",
      { threadId: "t1" },
      auth,
    )
    expect(response.status).toBe(409)
    const body = (await response.json()) as { error: string; code?: string }
    expect(body.code).toBeUndefined()
    expect(body.error).toContain("Could not open this conversation")
    expect(JSON.stringify(body)).not.toContain(source)
    f.close()
  })

  test("archive requires authentication, exact origin, CSRF and a valid thread ID", async () => {
    const f = await fixture()
    const path = "/api/threads/archive"
    const body = { threadId: "t1" }
    expect((await f.request(path, body)).status).toBe(401)
    const auth = await f.login()
    expect((await f.request(path, body, { cookie: auth.cookie })).status).toBe(
      403,
    )
    expect(
      (await f.request(path, body, { ...auth, origin: "https://evil.example" }))
        .status,
    ).toBe(403)
    expect(
      (await f.request(path, body, { ...auth, host: "evil.example" })).status,
    ).toBe(403)
    for (const invalid of [
      {},
      { threadId: "" },
      { threadId: 123 },
      { threadId: "a".repeat(257) },
    ]) {
      expect((await f.request(path, invalid, auth)).status).toBe(400)
    }
    expect(f.calls).toEqual([])
    expect((await f.request(path, body, auth)).status).toBe(200)
    expect(f.calls).toEqual([["archive", "t1"]])
    f.close()
  })

  test("child detail is a fixed authenticated read with no cache or raw fields", async () => {
    const f = await fixture()
    const path = "/api/subagents/read"
    const body = { parentThreadId: "parent", childId: "child" }
    expect((await f.request(path, body)).status).toBe(401)
    const auth = await f.login()
    expect((await f.request(path, body, { cookie: auth.cookie })).status).toBe(
      403,
    )
    expect(
      (await f.request(path, body, { ...auth, origin: "https://evil.example" }))
        .status,
    ).toBe(403)
    expect(
      (await f.request(path, body, { ...auth, host: "evil.example" })).status,
    ).toBe(403)
    for (const invalid of [
      {},
      { ...body, parentThreadId: "" },
      { ...body, childId: 123 },
      { ...body, childId: "a".repeat(257) },
      { ...body, method: "thread/read" },
      { ...body, cwd: "/private" },
    ]) {
      expect((await f.request(path, invalid, auth)).status).toBe(400)
    }
    expect((await f.request(path, undefined, auth)).status).toBe(404)
    expect((await f.request("/api/subagents/send", body, auth)).status).toBe(
      404,
    )
    expect(f.calls).toEqual([])
    const extra = {
      ...childDetail,
      raw: "private RPC envelope",
      agent: { ...childDetail.agent, raw: "private metadata" },
      messages: childDetail.messages.map((message) => ({
        ...message,
        raw: "private output",
      })),
    }
    f.setReadSubagent(async () => extra)
    const response = await f.request(path, body, auth)
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toEqual(childDetail)
    expect(f.calls).toEqual([["subagent", "parent", "child"]])
    f.setReadSubagent(async () => {
      throw new RemoteActionError(
        "thread_mismatch",
        "private /workspace/path and credential",
      )
    })
    const failed = await f.request(path, body, auth)
    expect(failed.status).toBe(409)
    expect(await failed.json()).toEqual({
      error:
        "The conversation does not match its registered project. Check the project registration on the host.",
      code: "thread_mismatch",
    })
    f.close()
  })

  test("child detail in flight is not disclosed after logout-all or session expiry", async () => {
    for (const revocation of ["logout-all", "expire"] as const) {
      const f = await fixture()
      const auth = await f.login()
      const started = Promise.withResolvers<void>()
      const detail = Promise.withResolvers<SubagentDetail>()
      f.setReadSubagent(() => {
        started.resolve()
        return detail.promise
      })
      const pending = f.request(
        "/api/subagents/read",
        {
          parentThreadId: "parent",
          childId: "child",
        },
        auth,
      )
      await started.promise
      if (revocation === "logout-all") {
        expect((await f.request("/api/logout-all", {}, auth)).status).toBe(200)
      } else {
        f.expire()
      }
      detail.resolve(childDetail)
      const response = await pending
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: "Sign in required." })
      f.close()
    }
  })

  test("native history list and resume are fixed authenticated, non-cached actions", async () => {
    const f = await fixture()
    const listPath = "/api/history/list"
    const resumePath = "/api/history/resume"
    const listBody = { projectId: "p1" }
    const resumeBody = { projectId: "p1", threadId: "old-thread" }
    for (const [path, body] of [
      [listPath, listBody],
      [resumePath, resumeBody],
    ] as const) {
      expect((await f.request(path, body)).status).toBe(401)
    }
    const auth = await f.login()
    for (const [path, body] of [
      [listPath, listBody],
      [resumePath, resumeBody],
    ] as const) {
      expect(
        (await f.request(path, body, { cookie: auth.cookie })).status,
      ).toBe(403)
      expect(
        (
          await f.request(path, body, {
            ...auth,
            origin: "https://evil.example",
          })
        ).status,
      ).toBe(403)
      expect(
        (await f.request(path, body, { ...auth, host: "evil.example" })).status,
      ).toBe(403)
      expect((await f.request(path, undefined, auth)).status).toBe(404)
    }
    for (const body of [
      {},
      { projectId: "" },
      { projectId: "x".repeat(129) },
      { ...listBody, cwd: "/private" },
      { ...listBody, cursor: 1 },
      { ...listBody, cursor: "native-RPC-cursor" },
      { ...listBody, method: "thread/list" },
    ]) {
      expect((await f.request(listPath, body, auth)).status).toBe(400)
    }
    for (const body of [
      {},
      { projectId: "p1", threadId: 15 },
      { projectId: "p1", threadId: "x".repeat(257) },
      { ...resumeBody, cwd: "/private" },
      { ...resumeBody, method: "thread/resume" },
    ]) {
      expect((await f.request(resumePath, body, auth)).status).toBe(400)
    }
    expect(f.calls).toEqual([])
    const extra = {
      ...historyPage,
      raw: "native cursor",
      entries: historyPage.entries.map((entry) => ({
        ...entry,
        cwd: "/private",
        preview: "private history",
      })),
    }
    f.setListHistory(async () => extra)
    const list = await f.request(listPath, listBody, auth)
    expect(list.status).toBe(200)
    expect(list.headers.get("cache-control")).toBe("no-store")
    expect(await list.json()).toEqual(historyPage)
    expect(
      (await f.request(listPath, { ...listBody, cursor: historyCursor }, auth))
        .status,
    ).toBe(200)
    const resume = await f.request(resumePath, resumeBody, auth)
    expect(resume.status).toBe(200)
    expect(resume.headers.get("cache-control")).toBe("no-store")
    expect(await resume.json()).toEqual(f.snapshot)
    expect(f.calls).toEqual([
      ["history-list", "p1", undefined],
      ["history-list", "p1", historyCursor],
      ["history-resume", "p1", "old-thread"],
    ])
    for (const [path, body] of [
      [listPath, listBody],
      [resumePath, resumeBody],
    ] as const) {
      const expired = new RemoteActionError(
        "history_expired",
        "raw native cursor and private path",
      )
      f.setListHistory(async () => {
        throw expired
      })
      f.setResumeHistory(async () => {
        throw expired
      })
      const rejected = await f.request(path, body, auth)
      expect(rejected.status).toBe(409)
      expect(await rejected.json()).toEqual({
        error: "This history listing expired. Refresh the list and try again.",
        code: "history_expired",
      })
    }
    f.close()
  })

  test("in-flight history list and resume responses cannot outlive authentication", async () => {
    for (const endpoint of ["list", "resume"] as const) {
      for (const revoked of ["logout-all", "expire"] as const) {
        const f = await fixture()
        const auth = await f.login()
        const started = Promise.withResolvers<void>()
        const complete = Promise.withResolvers<void>()
        f.setListHistory(async () => {
          started.resolve()
          await complete.promise
          return historyPage
        })
        f.setResumeHistory(async () => {
          started.resolve()
          await complete.promise
        })
        const pending = f.request(
          "/api/history/" + endpoint,
          endpoint === "list" ?
            { projectId: "p1" }
          : { projectId: "p1", threadId: "old-thread" },
          auth,
        )
        await started.promise
        if (revoked === "logout-all") {
          expect((await f.request("/api/logout-all", {}, auth)).status).toBe(
            200,
          )
        } else {
          f.expire()
        }
        complete.resolve()
        const response = await pending
        expect(response.status).toBe(401)
        expect(await response.json()).toEqual({ error: "Sign in required." })
        f.close()
      }
    }
  })

  const mutations = [
    ["/api/threads", { projectId: "p1" }, "p1"],
    ["/api/threads/select", { threadId: "t1" }, "t1"],
    ["/api/threads/archive", { threadId: "t1" }, ["archive", "t1"]],
    ["/api/interrupt", { threadId: "t1" }, "t1"],
    [
      "/api/approval",
      { threadId: "t1", approvalId: "a1", decision: "accept" },
      ["t1", "a1", "accept"],
    ],
  ] as const

  test("authorized conversation mutations still return the current snapshot", async () => {
    const f = await fixture()
    const auth = await f.login()
    for (const [path, body] of mutations) {
      const response = await f.request(path, body, auth)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(f.snapshot)
    }
    expect(f.calls).toEqual(mutations.map(([, , args]) => args))
    f.close()
  })

  for (const [path, body] of mutations) {
    test(`${path} cannot return a snapshot or dispatch failure after session revocation`, async () => {
      for (const action of ["logout-all", "expire"] as const) {
        for (const reject of [false, true]) {
          const f = await fixture()
          const auth = await f.login()
          const started = Promise.withResolvers<void>()
          const dispatched = Promise.withResolvers<void>()
          f.setDispatchMutation(() => {
            started.resolve()
            return dispatched.promise
          })
          const pending = f.request(path, body, auth)
          await started.promise
          if (action === "logout-all") {
            expect((await f.request("/api/logout-all", {}, auth)).status).toBe(
              200,
            )
          } else {
            f.expire()
          }
          if (reject)
            dispatched.reject(
              new RemoteActionError("dispatch_unknown", "private RPC data"),
            )
          else dispatched.resolve()
          const response = await pending
          expect(response.status).toBe(401)
          expect(await response.json()).toEqual({ error: "Sign in required." })
          f.close()
        }
      }
    })
  }

  test("scoped child SSE requires exact query and same-origin cookie authentication", async () => {
    const f = await fixture()
    expect((await f.request(childPath)).status).toBe(401)
    const auth = await f.login()
    expect(
      (await f.request(childPath, undefined, { ...auth, host: "evil.example" }))
        .status,
    ).toBe(403)
    expect(
      (
        await f.request(childPath, undefined, {
          ...auth,
          origin: "https://evil.example",
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await f.request(childPath, undefined, {
          ...auth,
          "sec-fetch-site": "cross-site",
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await f.request(childPath, undefined, {
          ...auth,
          "sec-fetch-site": "same-site",
        })
      ).status,
    ).toBe(403)
    for (const path of [
      "/api/subagents/events",
      childPath + "&method=thread/read",
      "/api/subagents/events?childId=child&childId=parent",
      "/api/subagents/events?parentThreadId=&childId=child",
      "/api/subagents/events?parentThreadId=parent&childId=" + "a".repeat(257),
    ]) {
      expect((await f.request(path, undefined, auth)).status).toBe(400)
    }
    expect(f.calls).toEqual([])
    const rejected = await f.request(childPath, undefined, auth)
    expect(rejected.status).toBe(409)
    expect(f.calls).toEqual([["watch-subagent", "parent", "child"]])
    // The controller must not be able to accidentally return another scope.
    const wrong = liveFixture("parent", "other-child")
    f.setWatchSubagent(() => Promise.resolve(wrong.feed))
    expect((await f.request(childPath, undefined, auth)).status).toBe(409)
    expect(wrong.closed()).toBe(1)
    // Even a matching detail cannot be delivered if scope expired during
    // the asynchronous subscription establishment.
    const revoked = liveFixture("parent", "child")
    revoked.invalidate()
    f.setWatchSubagent(() => Promise.resolve(revoked.feed))
    const unavailable = await f.request(childPath, undefined, auth)
    expect(unavailable.status).toBe(409)
    expect(await unavailable.text()).not.toContain("Fixture child reply")
    expect(revoked.closed()).toBe(1)
    f.close()
  })

  test("child SSE sends only its detail and coalesced scoped activity, then closes on invalidation", async () => {
    const f = await fixture()
    const first = await f.login()
    const second = await f.login()
    const feeds = new Map<string, ReturnType<typeof liveFixture>>()
    f.setWatchSubagent((parentId, childId, notify) => {
      const mock = liveFixture(parentId, childId, notify)
      feeds.set(childId, mock)
      return Promise.resolve(mock.feed)
    })
    const responseA = await f.request(childPath, undefined, first)
    const responseB = await f.request(
      "/api/subagents/events?parentThreadId=parent&childId=other-child",
      undefined,
      second,
    )
    expect(responseA.status).toBe(200)
    expect(responseB.status).toBe(200)
    expect(responseA.headers.get("cache-control")).toBe("no-store")
    expect(responseA.headers.get("content-type")).toContain("text/event-stream")
    const a = responseA.body!.getReader()
    const b = responseB.body!.getReader()
    const parentResponse = await f.request("/api/events", undefined, second)
    const parent = parentResponse.body!.getReader()
    await parent.read()
    expect(await sseEvent(a)).toEqual({ event: "detail", data: childDetail })
    expect(await sseEvent(b)).toEqual({
      event: "detail",
      data: {
        ...childDetail,
        agent: { ...childDetail.agent, id: "other-child" },
      },
    })
    expect((await sseEvent(a)).event).toBe("activity")
    expect((await sseEvent(b)).event).toBe("activity")
    const feedA = feeds.get("child")!
    const feedB = feeds.get("other-child")!
    for (let i = 2; i <= 20; i++) feedA.change(i, "child A " + i)
    feedB.change(2, "child B")
    const updateA = await sseEvent(a)
    expect(updateA).toEqual({
      event: "activity",
      data: {
        parentThreadId: "parent",
        childId: "child",
        revision: 20,
        settled: 0,
        items: [
          {
            id: "live-item",
            turnId: "child-turn",
            role: "assistant",
            text: "child A 20",
            partial: true,
            complete: false,
            revision: 20,
          },
        ],
      },
    })
    const updateB = await sseEvent(b)
    expect(JSON.stringify(updateB)).toContain("child B")
    expect(JSON.stringify(updateB)).not.toContain("child A")
    f.notify()
    const parentEvent = new TextDecoder().decode((await parent.read()).value)
    expect(parentEvent).toContain("event: state")
    expect(parentEvent).not.toContain("child A")
    expect(parentEvent).not.toContain("child B")
    feedA.invalidate()
    expect(await sseEvent(a)).toEqual({ event: "closed", data: {} })
    expect((await a.read()).done).toBe(true)
    expect(feedA.closed()).toBe(1)
    expect(feedB.closed()).toBe(0)
    await b.cancel()
    expect(feedB.closed()).toBe(1)
    await parent.cancel()
    f.close()
  })

  test("parent scope invalidation immediately purges an unread child detail", async () => {
    const f = await fixture()
    const auth = await f.login()
    let mock: ReturnType<typeof liveFixture> | undefined
    f.setWatchSubagent((parentId, childId, notify) => {
      mock = liveFixture(parentId, childId, notify)
      return Promise.resolve(mock.feed)
    })
    const response = await f.request(childPath, undefined, auth)
    expect(response.status).toBe(200)
    expect(mock).toBeDefined()
    const reader = response.body!.getReader()
    // Do not read the already-enqueued initial detail. Invalidation may
    // occur during the 75 ms activity coalescing window.
    mock!.invalidate()
    await expect(reader.read()).rejects.toThrow("Stream closed.")
    expect(mock!.closed()).toBe(1)
    f.close()
  })

  test("child SSE revocation/expiry discards unread data and releases the feed", async () => {
    for (const action of ["logout-all", "expire"] as const) {
      const f = await fixture()
      const auth = await f.login()
      const mock = liveFixture("parent", "child")
      f.setWatchSubagent(() => Promise.resolve(mock.feed))
      const response = await f.request(childPath, undefined, auth)
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      // Deliberately leave initial detail unread. Revocation must purge it.
      if (action === "logout-all") {
        expect((await f.request("/api/logout-all", {}, auth)).status).toBe(200)
      } else {
        f.expire()
        expect((await f.request("/api/state", undefined, auth)).status).toBe(
          401,
        )
      }
      await expect(reader.read()).rejects.toThrow("Stream closed.")
      expect(mock.closed()).toBe(1)
      f.close()
    }
  })

  test("pending child SSE openings share the stream cap and are released after session revocation", async () => {
    const f = await fixture()
    const auth = await f.login()
    const started = Promise.withResolvers<void>()
    const pending = Array.from({ length: 4 }, () =>
      Promise.withResolvers<SubagentFeed>(),
    )
    let opens = 0
    f.setWatchSubagent(() => {
      const current = pending[opens++]
      if (opens === 4) started.resolve()
      if (!current) throw new Error("Stream cap bypassed")
      return current.promise
    })
    const responses = Array.from({ length: 4 }, () =>
      f.request(childPath, undefined, auth),
    )
    await started.promise
    expect((await f.request(childPath, undefined, auth)).status).toBe(429)
    expect((await f.request("/api/events", undefined, auth)).status).toBe(429)
    expect((await f.request("/api/logout-all", {}, auth)).status).toBe(200)
    const mocks = pending.map((entry) => {
      const mock = liveFixture("parent", "child")
      entry.resolve(mock.feed)
      return mock
    })
    for (const response of await Promise.all(responses))
      expect(response.status).toBe(401)
    expect(mocks.map((mock) => mock.closed())).toEqual([1, 1, 1, 1])
    f.close()
  })

  test("expiry and abort during child SSE metadata lookup close any subsequently acquired feed", async () => {
    for (const action of ["expire", "abort"] as const) {
      const f = await fixture()
      const auth = await f.login()
      const signal = new AbortController()
      const started = Promise.withResolvers<void>()
      const acquired = Promise.withResolvers<SubagentFeed>()
      f.setWatchSubagent(() => {
        started.resolve()
        return acquired.promise
      })
      const pending = f.request(childPath, undefined, auth, signal.signal)
      await started.promise
      if (action === "expire") f.expire()
      else signal.abort()
      const mock = liveFixture("parent", "child")
      acquired.resolve(mock.feed)
      expect((await pending).status).toBe(action === "expire" ? 401 : 204)
      expect(mock.closed()).toBe(1)
      f.close()
    }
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

  test("bounds repeated login attempts", async () => {
    const f = await fixture()
    for (let i = 0; i < 5; i++) {
      expect(
        (await f.request("/api/login", { password: "wrong-password" })).status,
      ).toBe(401)
    }
    expect((await f.request("/api/login", { password })).status).toBe(429)
    f.close()
  })
})
