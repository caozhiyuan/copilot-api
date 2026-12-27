import { describe, expect, test } from "bun:test"

import {
  RemoteActionError,
  type HistoryPage,
  type SubagentDetail,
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
  messages: [{ id: "m1", role: "assistant", text: "Fixture child reply" }],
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
  let listHistory = async (): Promise<HistoryPage> => historyPage
  let resumeHistory = (): Promise<void> => Promise.resolve()
  const calls: Array<unknown> = []
  const snapshot = {
    projects: [{ id: "p1", name: "Project 1" }],
    threads: [],
    draft: null,
    activeThreadId: null,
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
    },
    selectThread: async (id: string) => {
      calls.push(id)
      if (selectError) throw selectError
    },
    archiveThread: async (id: string) => {
      calls.push(["archive", id])
    },
    readSubagent: async (parentThreadId: string, childId: string) => {
      calls.push(["subagent", parentThreadId, childId])
      return readChild()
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
    compact: async (id: string) => {
      calls.push(["compact", id])
    },
    interrupt: async (id: string) => {
      calls.push(id)
    },
    approve: async (...args: unknown[]) => {
      calls.push(args)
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
  ) {
    return server.app.request(origin + path, {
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
    setListHistory(read: () => Promise<HistoryPage>) {
      listHistory = read
    },
    setResumeHistory(resume: () => Promise<void>) {
      resumeHistory = resume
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
