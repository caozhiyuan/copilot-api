import { describe, expect, test } from "bun:test"

import { RemoteActionError, type SubagentDetail } from "../src/server/codex"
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

async function fixture(configuredOrigin = origin) {
  let now = 1000
  let selectError: Error | undefined
  let readChild = async (): Promise<SubagentDetail> => childDetail
  const calls: Array<unknown> = []
  const snapshot = {
    projects: [{ id: "p1", name: "Project 1" }],
    threads: [],
    draft: null,
    activeThreadId: null,
    models: [],
    messages: [],
    subagents: [],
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
    send: async (...args: unknown[]) => {
      calls.push(args)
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
    expire: () => {
      now += 1001
    },
  }
}

describe("Remote HTTP boundaries", () => {
  test("requires HTTPS even on loopback", async () => {
    for (const insecureOrigin of [
      "http://127.0.0.1:4747",
      "http://localhost:4747",
      "http://[::1]:4747",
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
      ["t1", "hi", "m1", "high", "1"],
      ["t1", "a1", "decline"],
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
