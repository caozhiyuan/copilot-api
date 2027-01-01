import { describe, expect, test } from "bun:test"

import { type SubagentFeed } from "../src/server/codex"
import {
  childDetail,
  childPath,
  fixture,
  liveFixture,
  sseEvent,
} from "./fixtures/http-fixture"

describe("Remote subagent event streams", () => {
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
      childPath + "&patch=0",
      childPath + "&patch=1&patch=1",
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

  test("opt-in child SSE starts full and sends only the new text across coalesced revisions", async () => {
    const f = await fixture()
    const auth = await f.login()
    let live!: ReturnType<typeof liveFixture>
    f.setWatchSubagent((parentId, childId, notify) => {
      live = liveFixture(parentId, childId, notify)
      return Promise.resolve(live.feed)
    })
    const connect = async () => {
      const response = await f.request(childPath + "&patch=1", undefined, auth)
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      expect((await sseEvent(reader)).event).toBe("detail")
      expect((await sseEvent(reader)).event).toBe("activity")
      return reader
    }
    const reader = await connect()
    const prefix = "a".repeat(16000)
    live.change(2, prefix)
    const first = await sseEvent(reader)
    expect(first.event).toBe("patch")
    expect(JSON.stringify(first.data)).toContain(prefix)
    live.change(3, prefix + "b")
    live.change(4, prefix + "bc")
    const next = await sseEvent(reader)
    expect(next).toMatchObject({
      event: "patch",
      data: {
        baseRevision: 2,
        revision: 4,
        items: [{ id: "live-item", offset: 16000, append: "bc" }],
      },
    })
    expect(JSON.stringify(next)).not.toContain("private RPC")
    expect(JSON.stringify(next).length).toBeLessThan(400)
    await reader.cancel()
    const reconnected = await connect()
    await reconnected.cancel()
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
      expect(f.retained()).toEqual(["parent"])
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
      expect(f.retained()).toEqual([])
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
})
