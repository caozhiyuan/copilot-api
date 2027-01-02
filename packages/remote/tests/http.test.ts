import { describe, expect, test } from "bun:test"
import { scryptSync } from "node:crypto"

import {
  RemoteActionError,
  type HistoryView,
  type Snapshot,
  type SubagentDetail,
} from "../src/server/codex"
import type { RemoteSkill } from "../src/composer"
import { hashPassword } from "../src/server/http"
import {
  childDetail,
  fixture,
  historyCursor,
  historyPage,
  historyView,
  origin,
  password,
  sseEvent,
} from "./fixtures/http-fixture"

describe("Remote HTTP boundaries", () => {
  test("project defaults require an authorized project ID and live session", async () => {
    const f = await fixture()
    const auth = await f.login()
    const route = "/api/projects/defaults"
    try {
      expect((await f.request(route, { projectId: "p1" })).status).toBe(401)
      expect(
        (await f.request(route, { projectId: "p1" }, { cookie: auth.cookie }))
          .status,
      ).toBe(403)
      expect(
        (await f.request(route, { projectId: "p1", cwd: "other" }, auth))
          .status,
      ).toBe(400)
      expect(f.calls).toEqual([])
      const response = await f.request(route, { projectId: "p1" }, auth)
      expect(response.status).toBe(200)
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(await response.json()).toEqual({
        model: "fixture-model",
        effort: "high",
      })
      expect(f.calls).toEqual([["project-defaults", "p1"]])
      f.setDispatchMutation(async () => f.expire())
      expect((await f.request(route, { projectId: "p1" }, auth)).status).toBe(
        401,
      )
    } finally {
      f.close()
    }
  })

  test("file previews require a live session and CSRF and return uncached bytes", async () => {
    const f = await fixture()
    const body = {
      projectId: "p1",
      path: "a.png",
      threadId: "thread",
      messageId: "message",
    }
    const auth = await f.login()
    try {
      expect((await f.request("/api/preview", body)).status).toBe(401)
      expect(
        (await f.request("/api/preview", body, { cookie: auth.cookie })).status,
      ).toBe(403)
      expect(
        (await f.request("/api/preview", { ...body, path: "" }, auth)).status,
      ).toBe(400)
      for (const missing of ["threadId", "messageId"] as const) {
        expect(
          (
            await f.request(
              "/api/preview",
              { ...body, [missing]: undefined },
              auth,
            )
          ).status,
        ).toBe(400)
      }
      expect(f.calls).toEqual([])
      const result = await f.request("/api/preview", body, auth)
      expect(result.headers.get("content-type")).toBe("image/png")
      expect(result.headers.get("cache-control")).toBe("no-store")
      expect(result.headers.get("x-content-type-options")).toBe("nosniff")
      expect(await result.bytes()).toEqual(new Uint8Array([137, 80, 78, 71]))
      expect(f.calls).toEqual([["preview", "p1", "a.png"]])
      const code = await f.request(
        "/api/preview",
        { ...body, path: "code.ts" },
        auth,
      )
      expect(code.headers.get("content-type")).toBe("text/plain; charset=utf-8")
      expect(await code.text()).toBe("<b>text</b>")
      for (const invalid of [{ path: "missing.png" }, { projectId: "other" }]) {
        const response = await f.request(
          "/api/preview",
          { ...body, ...invalid },
          auth,
        )
        expect(response.status).toBe(404)
        expect(await response.json()).toEqual({ error: "File unavailable." })
      }
      f.setDispatchMutation(async () => f.expire())
      expect((await f.request("/api/preview", body, auth)).status).toBe(401)
    } finally {
      f.close()
    }
  })

  test("logout-all revokes an in-flight file preview", async () => {
    const f = await fixture()
    const auth = await f.login()
    try {
      f.setDispatchMutation(async () => {
        expect((await f.request("/api/logout-all", {}, auth)).status).toBe(200)
      })
      const result = await f.request(
        "/api/preview",
        {
          projectId: "p1",
          path: "code.ts",
          threadId: "thread",
          messageId: "message",
        },
        auth,
      )
      expect(result.status).toBe(401)
      expect(await result.text()).not.toContain("<b>text</b>")
    } finally {
      f.close()
    }
  })

  test("new passwords reject whitespace but existing passwords still work", async () => {
    for (const value of [
      " ".repeat(12),
      " " + password,
      password + " ",
      "local password",
      "local\tpassword",
      "local\u3000password",
    ]) {
      await expect(hashPassword(value)).rejects.toThrow("whitespace")
    }
    const legacy = "local password"
    const salt = Buffer.alloc(16)
    const key = scryptSync(legacy, salt, 64)
    const hash = `scrypt:${salt.toString("hex")}:${key.toString("hex")}`
    const f = await fixture(origin, false, undefined, hash)
    try {
      const login = await f.request("/api/login", { password: legacy })
      expect(login.status).toBe(200)
    } finally {
      f.close()
    }
  })

  test("requires HTTPS unless loopback HTTP is explicitly enabled", async () => {
    for (const insecureOrigin of [
      "http://127.0.0.1:4151",
      "http://localhost:4151",
      "http://[::1]:4151",
      "http://remote.example.test",
    ]) {
      await expect(fixture(insecureOrigin)).rejects.toThrow("HTTPS origin")
    }
  })

  test("loopback HTTP still checks the configured Host, Origin, session and CSRF", async () => {
    const local = "http://127.0.0.1:4151"
    const f = await fixture(local, true)
    try {
      expect((await f.request("/api/state")).status).toBe(401)
      expect(
        (
          await f.request(
            "/api/login",
            { password },
            { host: "remote.example.test" },
          )
        ).status,
      ).toBe(403)
      expect(
        (
          await f.request(
            "/api/login",
            { password },
            { origin: "https://remote.example.test" },
          )
        ).status,
      ).toBe(403)
      expect(
        (
          await f.request("/api/session", undefined, {
            host: "remote.example.test",
            "x-forwarded-host": "127.0.0.1:4151",
          })
        ).status,
      ).toBe(403)
      const auth = await f.login()
      expect((await f.request("/api/state", undefined, auth)).status).toBe(200)
      expect(
        (await f.request("/api/logout-all", {}, { cookie: auth.cookie }))
          .status,
      ).toBe(403)
      expect((await f.request("/api/logout-all", {}, auth)).status).toBe(200)
      expect((await f.request("/api/state", undefined, auth)).status).toBe(401)
    } finally {
      f.close()
    }
    for (const invalid of [
      "http://localhost:4151",
      "http://127.1:4151",
      "http://192.168.1.2:4151",
      "http://127.0.0.1:4151/path",
    ]) {
      await expect(fixture(invalid, true)).rejects.toThrow("HTTPS origin")
    }
  })

  test("serves loopback and the authorized HTTPS proxy with paired Host and Origin checks", async () => {
    const local = "http://127.0.0.1:4151"
    const external = "https://remote.example.test:8443"
    await expect(fixture(origin, false, external)).rejects.toThrow(
      "publicOrigin requires",
    )
    await expect(
      fixture(local, true, "http://remote.example.test"),
    ).rejects.toThrow("publicOrigin")
    const f = await fixture(local, true, external)
    try {
      const forged = {
        forwarded: "host=remote.example.test:8443;proto=https",
        "x-forwarded-host": "remote.example.test:8443",
        "x-forwarded-proto": "https",
        "x-forwarded-port": "8443",
      }
      const rejectedHeaders: Array<Record<string, string>> = [
        { host: "127.0.0.1:4151", origin: external, ...forged },
        { host: "127.0.0.1:4152", origin: local, ...forged },
        { host: "localhost:4151", origin: local, ...forged },
        { host: "remote.example.test", ...forged },
        { host: "remote.example.test:8444", ...forged },
        { host: "evil.example.test", ...forged },
        { origin: local, ...forged },
        { origin: "http://remote.example.test:8443", ...forged },
        { origin: "https://evil.example.test", ...forged },
        { origin: "null", ...forged },
        { origin: "", ...forged },
        { "sec-fetch-site": "cross-site", ...forged },
      ]
      for (const headers of rejectedHeaders) {
        expect(
          (await f.request("/api/login", { password }, headers)).status,
        ).toBe(403)
      }
      expect((await f.request("/api/state")).status).toBe(401)
      const localHeaders = { host: new URL(local).host, origin: local }
      expect(
        (await f.request("/api/state", undefined, localHeaders)).status,
      ).toBe(401)
      const localAuth = await f.login(localHeaders)
      // Same-origin browser GETs (including EventSource) may omit Origin;
      // POSTs must still provide it. Only a session cookie authenticates either path.
      for (const url of [new URL(local), new URL(external)]) {
        expect(
          (
            await f.app.request(local + "/api/session", {
              headers: { host: url.host },
            })
          ).status,
        ).toBe(200)
        expect(
          (
            await f.app.request(local + "/api/login", {
              method: "POST",
              headers: { host: url.host },
            })
          ).status,
        ).toBe(403)
      }
      const localStream = await f.app.request(local + "/api/events", {
        headers: { host: localHeaders.host, cookie: localAuth.cookie },
      })
      expect(localStream.status).toBe(200)
      const localReader = localStream.body!.getReader()
      expect((await sseEvent(localReader)).event).toBe("state")
      const auth = await f.login()
      expect((await f.request("/api/state", undefined, auth)).status).toBe(200)
      expect(
        (await f.request("/api/events", undefined, { ...auth, origin: local }))
          .status,
      ).toBe(403)
      expect(
        (
          await f.request("/api/events", undefined, {
            ...auth,
            host: "127.0.0.1:4151",
            ...forged,
          })
        ).status,
      ).toBe(403)
      expect(
        (await f.request("/api/logout-all", {}, { cookie: auth.cookie }))
          .status,
      ).toBe(403)
      const stream = await f.request("/api/events", undefined, auth)
      expect(stream.status).toBe(200)
      const reader = stream.body!.getReader()
      expect((await sseEvent(reader)).event).toBe("state")
      expect((await f.request("/api/logout-all", {}, auth)).status).toBe(200)
      expect((await localReader.read()).done).toBe(true)
      expect(
        (
          await f.request("/api/state", undefined, {
            ...localHeaders,
            ...localAuth,
          })
        ).status,
      ).toBe(401)
      expect((await reader.read()).done).toBe(true)
      expect((await f.request("/api/state", undefined, auth)).status).toBe(401)
    } finally {
      f.close()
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
    for (const fetchSite of ["cross-site", "same-site"])
      expect(
        (
          await f.request("/api/events", undefined, {
            ...auth,
            "sec-fetch-site": fetchSite,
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

  test("diff reads require a valid session and CSRF through delivery", async () => {
    const f = await fixture()
    const path = "/api/diff"
    const body = { threadId: "t", messageId: "m" }
    try {
      expect((await f.request(path, body)).status).toBe(401)
      const auth = await f.login()
      expect(
        (await f.request(path, body, { cookie: auth.cookie })).status,
      ).toBe(403)
      for (const bad of [
        { threadId: "t" },
        { ...body, messageId: 0 },
        { ...body, path: "/secret" },
      ])
        expect((await f.request(path, bad, auth)).status).toBe(400)
      const result = await f.request(path, body, auth)
      expect(f.calls).toEqual([["diff", "t", "m"]])
      expect(result.headers.get("cache-control")).toBe("no-store")
      expect(await result.json()).toEqual({
        diff: "+private change",
        revision: 2,
      })
      f.setDispatchMutation(async () => f.expire())
      const expired = await f.request(path, body, auth)
      expect(expired.status).toBe(401)
      expect(await expired.text()).not.toContain("private change")
    } finally {
      f.close()
    }
  })

  test("lists skills through authenticated project or thread-scoped requests and accepts opaque skill IDs", async () => {
    const f = await fixture()
    const path = "/api/skills/list"
    const body = { threadId: "t" }
    const skill = {
      id: "a".repeat(64),
      name: "review",
      description: "Review code",
    }
    f.setListSkills(async () => [{ ...skill, path: "PRIVATE_SKILL_PATH" }])
    try {
      expect((await f.request(path, body)).status).toBe(401)
      const auth = await f.login()
      expect(
        (await f.request(path, body, { cookie: auth.cookie })).status,
      ).toBe(403)
      for (const bad of [
        {},
        { threadId: 1 },
        { ...body, cwd: "/private" },
        { projectId: 1 },
        { ...body, projectId: "p1" },
      ]) {
        expect((await f.request(path, bad, auth)).status).toBe(400)
      }
      const listed = await f.request(path, body, auth)
      expect(listed.status).toBe(200)
      expect(await listed.json()).toEqual({ skills: [skill] })
      const projectSkills = await f.request(path, { projectId: "p1" }, auth)
      expect(projectSkills.status).toBe(200)
      expect(await projectSkills.json()).toEqual({ skills: [skill] })
      const message = { threadId: "t", text: "$review", requestId: "one" }
      for (const bad of [
        null,
        1,
        "",
        "a",
        "../../SKILL.md",
        ["a".repeat(64)],
      ]) {
        expect(
          (await f.request("/api/messages", { ...message, skillId: bad }, auth))
            .status,
        ).toBe(400)
      }
      expect(
        (
          await f.request(
            "/api/messages",
            { ...message, skillId: skill.id },
            auth,
          )
        ).status,
      ).toBe(200)
      expect(
        (
          await f.request(
            "/api/steer",
            { ...message, expectedTurnId: "turn", skillId: skill.id },
            auth,
          )
        ).status,
      ).toBe(400)
      expect(f.calls).toEqual([
        ["skills-list", "t"],
        ["project-skills-list", "p1"],
        ["t", "$review", undefined, undefined, "one", { skillId: skill.id }],
      ])
    } finally {
      f.close()
    }
  })

  test("in-flight skill inventory never outlives logout-all or session expiry", async () => {
    for (const action of ["logout-all", "expire"] as const) {
      for (const reject of [false, true]) {
        const f = await fixture()
        const auth = await f.login()
        const started = Promise.withResolvers<void>()
        const read = Promise.withResolvers<RemoteSkill[]>()
        f.setListSkills(() => {
          started.resolve()
          return read.promise
        })
        const pending = f.request(
          "/api/skills/list",
          action === "expire" ? { projectId: "p1" } : { threadId: "t" },
          auth,
        )
        await started.promise
        if (action === "logout-all")
          expect((await f.request("/api/logout-all", {}, auth)).status).toBe(
            200,
          )
        else f.expire()
        if (reject) read.reject(new Error("PRIVATE_SKILL_PATH"))
        else
          read.resolve([
            {
              id: "a".repeat(64),
              name: "review",
              description: "PRIVATE_SKILL_DESCRIPTION",
            },
          ])
        const response = await pending
        expect(response.status).toBe(401)
        expect(await response.json()).toEqual({ error: "Sign in required." })
        f.close()
      }
    }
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

  test("takeover requires authentication, CSRF and the observed turn", async () => {
    const f = await fixture()
    const path = "/api/takeover"
    const body = { threadId: "t1", expectedTurnId: "turn1" }
    expect((await f.request(path, body)).status).toBe(401)
    const auth = await f.login()
    expect((await f.request(path, body, { cookie: auth.cookie })).status).toBe(
      403,
    )
    expect((await f.request(path, { threadId: "t1" }, auth)).status).toBe(400)
    expect(f.calls).toEqual([])
    expect((await f.request(path, body, auth)).status).toBe(200)
    expect(f.calls).toEqual([["takeover", "t1", "turn1"]])
    f.close()
  })

  test("stop is bound to the observed native turn and rejects missing or stale targets", async () => {
    const f = await fixture()
    const path = "/api/interrupt"
    const body = { threadId: "t1", expectedTurnId: "turn1" }
    expect((await f.request(path, body)).status).toBe(401)
    const auth = await f.login()
    expect((await f.request(path, body, { cookie: auth.cookie })).status).toBe(
      403,
    )
    for (const invalid of [
      {},
      { threadId: "t1" },
      { expectedTurnId: "turn1" },
      { ...body, expectedTurnId: "" },
      { ...body, expectedTurnId: " " },
      { ...body, expectedTurnId: 123 },
      { ...body, expectedTurnId: "x".repeat(257) },
      { ...body, threadId: "x".repeat(257) },
      { ...body, turnId: "turn2" },
      { ...body, force: true },
    ]) {
      expect((await f.request(path, invalid, auth)).status).toBe(400)
    }
    expect(f.calls).toEqual([])
    const response = await f.request(path, body, auth)
    expect(response.status).toBe(200)
    expect(f.calls).toEqual([["interrupt", "t1", "turn1"]])
    expect(f.scopes.at(-1)).toBe("t1")
    f.setDispatchMutation(async () => {
      throw new RemoteActionError("stale_turn", "private replacement turn info")
    })
    const stale = await f.request(path, body, auth)
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({
      code: "stale_turn",
      error:
        "The active turn changed or finished. Check the conversation before sending again.",
    })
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

  test("remove requires authentication, exact origin, CSRF and a valid thread ID", async () => {
    const f = await fixture()
    const path = "/api/threads/remove"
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
    expect(f.calls).toEqual([["remove", "t1"]])
    f.close()
  })

  test("pin requires authentication and a strict boolean without extra fields", async () => {
    const f = await fixture()
    const path = "/api/threads/pin"
    const body = { threadId: "t1", pinned: true }
    expect((await f.request(path, body)).status).toBe(401)
    const auth = await f.login()
    expect((await f.request(path, body, { cookie: auth.cookie })).status).toBe(
      403,
    )
    for (const invalid of [
      { threadId: "t1" },
      { threadId: "t1", pinned: "true" },
      { ...body, extra: true },
    ]) {
      expect((await f.request(path, invalid, auth)).status).toBe(400)
    }
    expect(f.calls).toEqual([])
    expect((await f.request(path, body, auth)).status).toBe(200)
    expect(
      (await f.request(path, { ...body, pinned: false }, auth)).status,
    ).toBe(200)
    expect(f.calls).toEqual([
      ["pin", "t1", true],
      ["pin", "t1", false],
    ])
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

  test("read-only history view requires exact authenticated scope and projects only safe fields", async () => {
    const f = await fixture()
    const path = "/api/history/view"
    const body = { projectId: "p1", threadId: "old-thread" }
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
      { projectId: "p1" },
      { threadId: "old-thread" },
      { ...body, projectId: "" },
      { ...body, projectId: "x".repeat(129) },
      { ...body, threadId: " " },
      { ...body, threadId: 15 },
      { ...body, threadId: "x".repeat(257) },
      { ...body, cwd: "/private" },
      { ...body, cursor: "native cursor" },
      { ...body, method: "thread/read" },
    ]) {
      expect((await f.request(path, invalid, auth)).status).toBe(400)
    }
    expect(f.calls).toEqual([])
    const extra = {
      ...historyView,
      raw: "private RPC metadata",
      entry: {
        ...historyView.entry,
        cwd: "/private",
        preview: "private preview",
      },
      messages: historyView.messages.map((message) => ({
        ...message,
        raw: "private raw item",
      })),
    }
    f.setViewHistory(() => Promise.resolve(extra))
    const response = await f.request(path, body, auth)
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toEqual(historyView)
    expect(f.calls).toEqual([["history-view", "p1", "old-thread"]])
    expect(f.scopes).toEqual([]) // No selection, resume or snapshot operation.
    expect(f.snapshot.threads).toEqual([])
    f.setListHistory(async () => ({
      entries: [historyView.entry],
      nextCursor: null,
    }))
    const list = await f.request("/api/history/list", { projectId: "p1" }, auth)
    expect(await list.json()).toEqual({
      entries: [historyView.entry],
      nextCursor: null,
    })
    f.setViewHistory(() =>
      Promise.resolve({
        ...historyView,
        entry: { ...historyView.entry, id: "other-thread" },
      }),
    )
    const mismatched = await f.request(path, body, auth)
    expect(mismatched.status).toBe(409)
    expect(await mismatched.text()).not.toContain("Fixture saved reply")
    f.setViewHistory(async () => {
      throw new RemoteActionError(
        "history_expired",
        "private path and native metadata",
      )
    })
    const stale = await f.request(path, body, auth)
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({
      error: "This history listing expired. Refresh the list and try again.",
      code: "history_expired",
    })
    f.close()
  })

  test("in-flight read-only history view does not return data or errors after session revocation", async () => {
    for (const action of ["logout-all", "expire"] as const) {
      for (const reject of [false, true]) {
        const f = await fixture()
        const auth = await f.login()
        const started = Promise.withResolvers<void>()
        const read = Promise.withResolvers<HistoryView>()
        f.setViewHistory(() => {
          started.resolve()
          return read.promise
        })
        const pending = f.request(
          "/api/history/view",
          { projectId: "p1", threadId: "old-thread" },
          auth,
        )
        await started.promise
        if (action === "logout-all")
          expect((await f.request("/api/logout-all", {}, auth)).status).toBe(
            200,
          )
        else f.expire()
        if (reject)
          read.reject(
            new RemoteActionError("read_rejected", "private RPC data"),
          )
        else read.resolve(historyView)
        const response = await pending
        expect(response.status).toBe(401)
        expect(await response.json()).toEqual({ error: "Sign in required." })
        expect(f.scopes).toEqual([])
        f.close()
      }
    }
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

  test("goal changes require an authenticated, scoped request with an explicit action", async () => {
    const f = await fixture()
    try {
      const auth = await f.login()
      const payload = {
        threadId: "t1",
        change: "create",
        requestId: "g",
        objective: "ship",
      }
      expect((await f.request("/api/goal", payload)).status).toBe(401)
      for (const invalid of [
        { ...payload, objective: "   " },
        { ...payload, origin: "automatic" },
        { ...payload, change: "pause" },
        { ...payload, change: "execute" },
        { threadId: "t1", requestId: "a", change: "clear" },
        {
          threadId: "t1",
          requestId: "a",
          change: "clear",
          expectedGoalId: "invalid",
        },
        { ...payload, plan: "true" },
      ])
        expect((await f.request("/api/goal", invalid, auth)).status).toBe(400)
      expect(f.calls).toEqual([])
    } finally {
      f.close()
    }
  })
  const mutations = [
    [
      "/api/goal",
      { threadId: "t1", change: "create", requestId: "g", objective: "ship" },
      [
        "goal",
        "t1",
        "create",
        "g",
        {
          objective: "ship",
          model: undefined,
          effort: undefined,
          plan: undefined,
          fast: undefined,
        },
      ],
    ],
    ["/api/threads", { projectId: "p1" }, "p1"],
    ["/api/threads/select", { threadId: "t1" }, "t1"],
    ["/api/threads/archive", { threadId: "t1" }, ["archive", "t1"]],
    ["/api/threads/remove", { threadId: "t1" }, ["remove", "t1"]],
    ["/api/threads/pin", { threadId: "t1", pinned: true }, ["pin", "t1", true]],
    [
      "/api/interrupt",
      { threadId: "t1", expectedTurnId: "turn1" },
      ["interrupt", "t1", "turn1"],
    ],
    [
      "/api/messages",
      { threadId: "t1", text: "hello", requestId: "r1" },
      [
        "t1",
        "hello",
        undefined,
        undefined,
        "r1",
        { plan: undefined, fast: undefined },
      ],
    ],
    ["/api/compact", { threadId: "t1" }, ["compact", "t1"]],
    [
      "/api/answers",
      { threadId: "t1", approvalId: "a1", answers: ["answer"] },
      ["t1", "a1", ["answer"]],
    ],
    [
      "/api/approval",
      { threadId: "t1", approvalId: "a1", decision: "accept" },
      ["t1", "a1", "accept"],
    ],
  ] as const

  test("minimal action responses skip snapshot creation and preserve draft promotion", async () => {
    const f = await fixture()
    const auth = { ...(await f.login()), Prefer: "return=minimal" }
    for (const [path, body] of mutations) {
      if (path.startsWith("/api/threads")) continue
      const response = await f.request(path, body, auth)
      expect(response.status).toBe(204)
      expect(await response.text()).toBe("")
    }
    const steer = await f.request(
      "/api/steer",
      {
        threadId: "t1",
        expectedTurnId: "turn1",
        text: "more",
        requestId: "r2",
      },
      auth,
    )
    expect(steer.status).toBe(204)
    const first = await f.request(
      "/api/messages",
      { threadId: "draft", text: "hello", requestId: "r3" },
      auth,
    )
    expect(await first.json()).toEqual({
      activeThreadId: "native",
      materializedDraftId: "draft",
    })
    expect(f.scopes).toEqual([])
    f.close()
  })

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

  test("every conversation mutation returns exactly its requested view or overview", async () => {
    const f = await fixture()
    const auth = await f.login()
    f.setView("t1", {
      activeThreadId: "t1",
      messages: [{ id: "a", role: "assistant", text: "private A" }],
    })
    f.setView("t2", {
      activeThreadId: "t2",
      messages: [{ id: "b", role: "assistant", text: "private B" }],
    })
    f.setView("new-draft", { activeThreadId: "new-draft" })
    f.setView("draft-alias", {
      activeThreadId: "t2",
      materializedDraftId: "draft-alias",
      messages: [{ id: "b", role: "assistant", text: "private B" }],
    })
    const cases = [
      ["/api/threads", { projectId: "p1" }, "new-draft", "new-draft"],
      ["/api/threads/select", { threadId: "t1" }, "t1", "t1"],
      ["/api/history/resume", { projectId: "p1", threadId: "t2" }, "t2", "t2"],
      [
        "/api/messages",
        { threadId: "draft-alias", text: "hi", requestId: "r1" },
        "draft-alias",
        "t2",
      ],
      [
        "/api/steer",
        {
          threadId: "t1",
          expectedTurnId: "turn1",
          text: "hi",
          requestId: "r2",
        },
        "t1",
        "t1",
      ],
      ["/api/compact", { threadId: "t2" }, "t2", "t2"],
      [
        "/api/interrupt",
        { threadId: "t1", expectedTurnId: "turn1" },
        "t1",
        "t1",
      ],
      [
        "/api/approval",
        { threadId: "t2", approvalId: "a1", decision: "accept" },
        "t2",
        "t2",
      ],
      [
        "/api/answers",
        { threadId: "t1", approvalId: "a1", answers: ["answer"] },
        "t1",
        "t1",
      ],
      ["/api/threads/archive", { threadId: "t2" }, null, null],
      ["/api/threads/remove", { threadId: "t2" }, null, null],
      ["/api/threads/pin", { threadId: "t2", pinned: true }, null, null],
    ] as const
    for (const [path, body, scope, resolved] of cases) {
      const response = await f.request(path, body, auth)
      expect(response.status).toBe(200)
      expect(f.scopes.at(-1)).toBe(scope)
      const snapshot = (await response.json()) as Snapshot
      expect(snapshot.activeThreadId).toBe(resolved)
      if (resolved !== "t1")
        expect(JSON.stringify(snapshot)).not.toContain("private A")
      if (resolved !== "t2")
        expect(JSON.stringify(snapshot)).not.toContain("private B")
    }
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
