import { describe, expect, test } from "bun:test"

import {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "@copilot-api/runtime/http/http-error"
import { requestContext } from "@copilot-api/runtime/http/request-context-store"
import {
  classifyUpstreamError,
  classifyUpstreamResponse,
  getCredentialSlotId,
  parseRetryAfterMs,
  resolveActiveSessionId,
  UpstreamCooldownTracker,
} from "@copilot-api/runtime/providers/upstream-cooldown"

describe("getCredentialSlotId", () => {
  test("returns explicit id when provided and opaque hash otherwise", () => {
    expect(getCredentialSlotId("sk-secret-1", "account-1")).toBe("account-1")

    const hashed = getCredentialSlotId("sk-super-secret-value")
    expect(hashed).toMatch(/^key:[0-9a-f]{12}$/)
    expect(hashed).not.toContain("super-secret")
    expect(hashed).toBe(getCredentialSlotId("sk-super-secret-value"))
    expect(hashed).not.toBe(getCredentialSlotId("sk-another-secret"))
  })
})

describe("resolveActiveSessionId", () => {
  test("prefers rootSessionId over sessionAffinity and returns undefined outside context", () => {
    expect(resolveActiveSessionId()).toBeUndefined()

    const withRoot = requestContext.run(
      {
        traceId: "t1",
        startTime: 0,
        userAgent: "claude-code",
        sessionAffinity: "child-session",
        rootSessionId: "parent-session",
        parentSessionId: "parent-session",
      },
      () => resolveActiveSessionId(),
    )
    expect(withRoot).toBe("parent-session")

    const withAffinityOnly = requestContext.run(
      {
        traceId: "t2",
        startTime: 0,
        userAgent: "codex",
        sessionAffinity: "thread-1",
        parentSessionId: undefined,
      },
      () => resolveActiveSessionId(),
    )
    expect(withAffinityOnly).toBe("thread-1")
  })
})

describe("parseRetryAfterMs", () => {
  const now = Date.UTC(2026, 11, 3, 12, 0, 0)

  test("parses numeric Retry-After seconds and clamps bounds", () => {
    expect(parseRetryAfterMs(new Headers({ "retry-after": "1" }), now)).toBe(
      5_000,
    )
    expect(parseRetryAfterMs(new Headers({ "retry-after": "45" }), now)).toBe(
      45_000,
    )
    expect(
      parseRetryAfterMs(new Headers({ "retry-after": "99999" }), now),
    ).toBe(30 * 60_000)
  })

  test("parses HTTP-date Retry-After", () => {
    const futureDate = new Date(now + 120_000).toUTCString()
    expect(
      parseRetryAfterMs(new Headers({ "retry-after": futureDate }), now),
    ).toBe(120_000)
  })

  test("parses Copilot rate limit reset header when remaining is 0", () => {
    const resetIso = new Date(now + 90_000).toISOString()
    expect(
      parseRetryAfterMs(
        new Headers({
          "x-usage-ratelimit-session": `rem=0.0&rst=${encodeURIComponent(resetIso)}`,
        }),
        now,
      ),
    ).toBe(90_000)

    const resetEpoch = Math.floor((now + 90_000) / 1000)
    expect(
      parseRetryAfterMs(
        new Headers({
          "x-usage-ratelimit-weekly": `rem=0&rst=${resetEpoch}`,
        }),
        now,
      ),
    ).toBe(90_000)

    expect(
      parseRetryAfterMs(
        new Headers({
          "x-usage-ratelimit-session": `rem=50.0&rst=${encodeURIComponent(resetIso)}`,
        }),
        now,
      ),
    ).toBeUndefined()
  })

  test("parses Codex epoch and duration reset headers", () => {
    const resetEpoch = Math.floor((now + 180_000) / 1000)
    expect(
      parseRetryAfterMs(
        new Headers({ "x-codex-primary-reset-at": String(resetEpoch) }),
        now,
      ),
    ).toBe(180_000)

    expect(
      parseRetryAfterMs(
        new Headers({ "x-ratelimit-reset-requests": "1m30s" }),
        now,
      ),
    ).toBe(90_000)

    expect(
      parseRetryAfterMs(new Headers({ "x-ratelimit-reset-tokens": "20" }), now),
    ).toBe(20_000)
  })
})

describe("classifyUpstreamResponse and classifyUpstreamError", () => {
  test("classifies HTTP statuses accurately", () => {
    expect(
      classifyUpstreamResponse(
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "30" },
        }),
      ),
    ).toEqual({ kind: "rate_limit", status: 429, retryAfterMs: 30_000 })

    expect(
      classifyUpstreamResponse(new Response("payment", { status: 402 })),
    ).toEqual({ kind: "rate_limit", status: 402, retryAfterMs: undefined })

    expect(
      classifyUpstreamResponse(new Response("unauthorized", { status: 401 })),
    ).toEqual({ kind: "auth", status: 401 })

    expect(
      classifyUpstreamResponse(new Response("forbidden", { status: 403 })),
    ).toEqual({ kind: "auth", status: 403 })

    expect(
      classifyUpstreamResponse(new Response("unavailable", { status: 503 })),
    ).toEqual({ kind: "transient", status: 503 })

    expect(
      classifyUpstreamResponse(new Response("bad request", { status: 400 })),
    ).toBeNull()
    expect(
      classifyUpstreamResponse(new Response("not found", { status: 404 })),
    ).toBeNull()
  })

  test("classifies thrown errors and ignores aborts, local gateway errors, programming TypeErrors, and stream inactivity timeouts", () => {
    const aborted = new AbortController()
    aborted.abort()
    expect(
      classifyUpstreamError(
        new UpstreamHeadersTimeoutError(10_000),
        aborted.signal,
      ),
    ).toBeNull()

    const abortErr = new Error("Aborted")
    abortErr.name = "AbortError"
    expect(classifyUpstreamError(abortErr)).toBeNull()

    const localPolicyErr = new HTTPError(
      "Model is not allowed for this API key",
      new Response("forbidden", { status: 403 }),
      { local: true },
    )
    expect(classifyUpstreamError(localPolicyErr)).toBeNull()

    expect(
      classifyUpstreamError(new UpstreamHeadersTimeoutError(10_000)),
    ).toEqual({ kind: "transient" })
    expect(
      classifyUpstreamError(new UpstreamStreamInactivityTimeoutError(10_000)),
    ).toBeNull()

    const wrappedHttp = new TypeError("body error", {
      cause: new HTTPError(
        "rate limit",
        new Response("too many", { status: 429 }),
      ),
    })
    expect(classifyUpstreamError(wrappedHttp)).toEqual({
      kind: "rate_limit",
      status: 429,
      retryAfterMs: undefined,
    })

    const socketErr = Object.assign(new Error("reset"), {
      cause: { code: "ECONNRESET" },
    })
    expect(classifyUpstreamError(socketErr)).toEqual({ kind: "transient" })

    expect(classifyUpstreamError(new TypeError("fetch failed"))).toEqual({
      kind: "transient",
    })
    expect(
      classifyUpstreamError(
        new TypeError("Cannot read properties of undefined"),
      ),
    ).toBeNull()
    expect(classifyUpstreamError(new Error("validation failed"))).toBeNull()
  })
})

describe("UpstreamCooldownTracker", () => {
  test("orders healthy candidates before cooling ones and keeps soonest-expiring fallback", () => {
    let now = 1_000_000
    const tracker = new UpstreamCooldownTracker({ now: () => now })
    const candidates = [
      { id: "k1", value: "v1" },
      { id: "k2", value: "v2" },
      { id: "k3", value: "v3" },
    ]

    expect(tracker.orderCandidates("p", candidates)).toEqual(candidates)

    tracker.recordFailure("p", "k1", {
      kind: "rate_limit",
      retryAfterMs: 60_000,
    })
    expect(tracker.orderCandidates("p", candidates).map((c) => c.id)).toEqual([
      "k2",
      "k3",
      "k1",
    ])

    tracker.recordFailure("p", "k2", {
      kind: "rate_limit",
      retryAfterMs: 120_000,
    })
    tracker.recordFailure("p", "k3", {
      kind: "rate_limit",
      retryAfterMs: 20_000,
    })

    // All cooling -> sorted ascending by expiry (k3=20s, k1=60s, k2=120s)
    expect(tracker.orderCandidates("p", candidates).map((c) => c.id)).toEqual([
      "k3",
      "k1",
      "k2",
    ])

    // Advance 25s -> k3 recovers
    now += 25_000
    expect(tracker.getCooldownRemainingMs("p", "k3")).toBe(0)
    expect(tracker.orderCandidates("p", candidates).map((c) => c.id)).toEqual([
      "k3",
      "k1",
      "k2",
    ])

    tracker.clear()
    expect(tracker.getCooldownRemainingMs("p", "k1")).toBe(0)
  })

  test("applies exponential backoff on repeated failures and resets strikes on success", () => {
    let now = 1_000_000
    const tracker = new UpstreamCooldownTracker({ now: () => now })

    expect(tracker.recordFailure("p", "k1", { kind: "rate_limit" })).toBe(
      60_000,
    )
    now += 61_000
    expect(tracker.recordFailure("p", "k1", { kind: "rate_limit" })).toBe(
      120_000,
    )
    expect(tracker.recordFailure("p", "k2", { kind: "auth" })).toBe(600_000)
    expect(tracker.recordFailure("p", "k3", { kind: "transient" })).toBe(30_000)
    now += 31_000
    expect(tracker.recordFailure("p", "k3", { kind: "transient" })).toBe(60_000)

    tracker.recordSuccess("p", "k1")
    expect(tracker.recordFailure("p", "k1", { kind: "rate_limit" })).toBe(
      60_000,
    )
  })

  test("preserves failure strikes across cooldown expiry checks until success or retention window elapses", () => {
    let now = 1_000_000
    const tracker = new UpstreamCooldownTracker({ now: () => now })
    const candidates = [
      { id: "k1", value: "v1" },
      { id: "k2", value: "v2" },
    ]

    // First failure -> 60s cooldown
    expect(tracker.recordFailure("p", "k1", { kind: "rate_limit" })).toBe(
      60_000,
    )

    // Cooldown expires; both getCooldownRemainingMs and orderCandidates treat k1
    // as healthy, but must keep strikes within the 30-minute retention window.
    now += 61_000
    expect(tracker.getCooldownRemainingMs("p", "k1")).toBe(0)
    expect(tracker.orderCandidates("p", candidates).map((c) => c.id)).toEqual([
      "k1",
      "k2",
    ])

    // Failing again escalates to 120s (strike 2) instead of resetting to 60s
    expect(tracker.recordFailure("p", "k1", { kind: "rate_limit" })).toBe(
      120_000,
    )

    // Same across another expiry check -> escalates to 240s (strike 3)
    now += 121_000
    expect(tracker.orderCandidates("p", candidates).map((c) => c.id)).toEqual([
      "k1",
      "k2",
    ])
    expect(tracker.recordFailure("p", "k1", { kind: "rate_limit" })).toBe(
      240_000,
    )

    // Once the 30-minute retention window elapses after cooldown expiry,
    // lookup/ordering evicts the stale entry and the next failure resets to 60s.
    now += 240_000 + 30 * 60_000
    expect(tracker.getCooldownRemainingMs("p", "k1")).toBe(0)
    expect(tracker.recordFailure("p", "k1", { kind: "rate_limit" })).toBe(
      60_000,
    )

    // Also verify orderCandidates evicts entries past the retention window
    now += 60_000 + 30 * 60_000
    expect(tracker.orderCandidates("p", candidates).map((c) => c.id)).toEqual([
      "k1",
      "k2",
    ])
    expect(tracker.recordFailure("p", "k1", { kind: "rate_limit" })).toBe(
      60_000,
    )
  })

  test("pins session affinity to last successful candidate and evicts on failure or TTL", () => {
    let now = 1_000_000
    const tracker = new UpstreamCooldownTracker({ now: () => now })
    const candidates = [
      { id: "k1", value: "v1" },
      { id: "k2", value: "v2" },
    ]

    tracker.recordSuccess("p", "k2", "sess-1")
    expect(
      tracker.orderCandidates("p", candidates, "sess-1").map((c) => c.id),
    ).toEqual(["k2", "k1"])
    // Different session keeps default order
    expect(
      tracker.orderCandidates("p", candidates, "sess-2").map((c) => c.id),
    ).toEqual(["k1", "k2"])

    // Failing k2 clears its session pin
    tracker.recordFailure("p", "k2", { kind: "transient" })
    now += 60_000
    expect(
      tracker.orderCandidates("p", candidates, "sess-1").map((c) => c.id),
    ).toEqual(["k1", "k2"])

    // Pin expires after 5 minutes
    tracker.recordSuccess("p", "k2", "sess-1")
    now += 5 * 60_000 + 1
    expect(
      tracker.orderCandidates("p", candidates, "sess-1").map((c) => c.id),
    ).toEqual(["k1", "k2"])
  })

  test("clearScope removes cooldowns and session pins only for the targeted scope", () => {
    const tracker = new UpstreamCooldownTracker({ now: () => 2_000_000 })
    const candidates = [
      { id: "k1", value: "v1" },
      { id: "k2", value: "v2" },
    ]

    tracker.recordFailure("route:m1", "k1", { kind: "rate_limit" })
    tracker.recordSuccess("route:m1", "k2", "sess-1")
    tracker.recordFailure("route:m2", "k1", { kind: "rate_limit" })
    tracker.recordSuccess("route:m2", "k2", "sess-1")
    tracker.recordFailure("provider:p1", "k1", { kind: "rate_limit" })

    tracker.clearScope("route:m1")

    expect(tracker.getCooldownRemainingMs("route:m1", "k1")).toBe(0)
    expect(
      tracker
        .orderCandidates("route:m1", candidates, "sess-1")
        .map((c) => c.id),
    ).toEqual(["k1", "k2"])

    expect(tracker.getCooldownRemainingMs("route:m2", "k1")).toBeGreaterThan(0)
    expect(
      tracker
        .orderCandidates("route:m2", candidates, "sess-1")
        .map((c) => c.id),
    ).toEqual(["k2", "k1"])
    expect(tracker.getCooldownRemainingMs("provider:p1", "k1")).toBeGreaterThan(
      0,
    )
  })
})
