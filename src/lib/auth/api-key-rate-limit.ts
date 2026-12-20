import type {
  ApiKeyRateLimitConfig,
  ApiKeyRateLimitLease as MemoryLease,
  ApiKeyRateLimitUsage,
  GatewayApiKeyConfig,
} from "@copilot-api/core/types/api-key"

export interface ApiKeyRateLimitLease extends Omit<MemoryLease, "release"> {
  readonly lost?: AbortSignal
  release: (options?: { refundRequest?: boolean }) => void | Promise<void>
}

export const RATE_LIMIT_WINDOW_SECONDS = 60
const RATE_LIMIT_WINDOW_MS = RATE_LIMIT_WINDOW_SECONDS * 1000
const IDLE_STATE_TTL_MS = RATE_LIMIT_WINDOW_MS * 2

const RATE_LIMITED_PATH =
  /^(?:(?:\/[^/]+)?(?:\/v1)?\/(?:chat\/completions|responses|messages|embeddings|decisions|alpha\/search|images\/(?:generations|edits)|videos\/generations)|\/v1beta\/models\/[\s\S]+:(?:streamGenerateContent|generateContent))\/?$/u

export type ApiKeyRateLimitReason = "concurrency" | "rpm" | "tpm"

export type ApiKeyRateLimitErrorCode =
  | "api_key_concurrency_exceeded"
  | "api_key_rpm_exceeded"
  | "api_key_tpm_exceeded"

export interface ApiKeyRateLimitHeaders {
  limitRequests?: number
  remainingRequests?: number
  resetRequestsSec?: number
  limitTokens?: number
  remainingTokens?: number
  resetTokensSec?: number
}

export type ApiKeyRateLimitDecision<Lease = ApiKeyRateLimitLease> =
  | {
      allowed: true
      lease: Lease
      headers: ApiKeyRateLimitHeaders
    }
  | {
      allowed: false
      reason: ApiKeyRateLimitReason
      code: ApiKeyRateLimitErrorCode
      message: string
      retryAfterSec: number
      headers: ApiKeyRateLimitHeaders
    }

export function hasApiKeyRateLimit(
  rateLimit: ApiKeyRateLimitConfig | undefined,
): rateLimit is ApiKeyRateLimitConfig {
  return Boolean(
    rateLimit
    && (rateLimit.rpm !== undefined
      || rateLimit.tpm !== undefined
      || rateLimit.maxConcurrency !== undefined),
  )
}

export function isRateLimitedRequest(method: string, path: string): boolean {
  return method.toUpperCase() === "POST" && RATE_LIMITED_PATH.test(path)
}

class SlidingWindowCounter {
  private readonly counts = new Float64Array(RATE_LIMIT_WINDOW_SECONDS)
  private readonly seconds = new Float64Array(RATE_LIMIT_WINDOW_SECONDS).fill(
    Number.NEGATIVE_INFINITY,
  )

  private static toSlot(second: number): number {
    return (
      ((second % RATE_LIMIT_WINDOW_SECONDS) + RATE_LIMIT_WINDOW_SECONDS)
      % RATE_LIMIT_WINDOW_SECONDS
    )
  }

  add(nowMs: number, delta: number): number {
    const nowSec = Math.floor(nowMs / 1000)
    const slot = SlidingWindowCounter.toSlot(nowSec)
    if (this.seconds[slot] !== nowSec) {
      this.seconds[slot] = nowSec
      this.counts[slot] = 0
    }
    this.counts[slot] += delta
    return nowSec
  }

  subtract(recordedSec: number, delta: number): void {
    const slot = SlidingWindowCounter.toSlot(recordedSec)
    if (this.seconds[slot] === recordedSec) {
      this.counts[slot] = Math.max(0, this.counts[slot] - delta)
    }
  }

  sum(nowMs: number): number {
    const nowSec = Math.floor(nowMs / 1000)
    let total = 0
    for (let i = 0; i < RATE_LIMIT_WINDOW_SECONDS; i++) {
      const age = nowSec - this.seconds[i]
      if (age >= 0 && age < RATE_LIMIT_WINDOW_SECONDS) {
        total += this.counts[i]
      }
    }
    return total
  }

  earliestActiveResetAtMs(nowMs: number): number | null {
    const nowSec = Math.floor(nowMs / 1000)
    let earliestSec = Number.POSITIVE_INFINITY
    for (let i = 0; i < RATE_LIMIT_WINDOW_SECONDS; i++) {
      const sec = this.seconds[i]
      const age = nowSec - sec
      if (
        age >= 0
        && age < RATE_LIMIT_WINDOW_SECONDS
        && this.counts[i] > 0
        && sec < earliestSec
      ) {
        earliestSec = sec
      }
    }
    return Number.isFinite(earliestSec) ?
        (earliestSec + RATE_LIMIT_WINDOW_SECONDS) * 1000
      : null
  }

  nextAvailableAtMs(nowMs: number, limit: number, needed: number): number {
    const nowSec = Math.floor(nowMs / 1000)
    const active: Array<{ sec: number; count: number }> = []
    let total = 0
    for (let i = 0; i < RATE_LIMIT_WINDOW_SECONDS; i++) {
      const sec = this.seconds[i]
      const age = nowSec - sec
      if (age >= 0 && age < RATE_LIMIT_WINDOW_SECONDS && this.counts[i] > 0) {
        const count = this.counts[i]
        active.push({ sec, count })
        total += count
      }
    }
    if (total + needed <= limit) {
      return nowMs
    }
    active.sort((a, b) => a.sec - b.sec)
    let remaining = total
    for (const entry of active) {
      remaining -= entry.count
      if (remaining + needed <= limit) {
        return (entry.sec + RATE_LIMIT_WINDOW_SECONDS) * 1000
      }
    }
    const latest = active.at(-1)
    return latest ?
        (latest.sec + RATE_LIMIT_WINDOW_SECONDS) * 1000
      : nowMs + RATE_LIMIT_WINDOW_MS
  }
}

interface KeyRateLimitState {
  requests: SlidingWindowCounter
  tokens: SlidingWindowCounter
  inFlight: number
  lastActiveAt: number
}

function toResetSeconds(nowMs: number, resetAtMs: number | null): number {
  if (resetAtMs === null) return 0
  return Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000))
}

function buildHeaders(
  rateLimit: ApiKeyRateLimitConfig,
  nowMs: number,
  options: {
    usedRequests: number
    usedTokens: number
    requestsResetAtMs: number | null
    tokensResetAtMs: number | null
  },
): ApiKeyRateLimitHeaders {
  const headers: ApiKeyRateLimitHeaders = {}
  if (rateLimit.rpm !== undefined) {
    headers.limitRequests = rateLimit.rpm
    headers.remainingRequests = Math.max(
      0,
      rateLimit.rpm - options.usedRequests,
    )
    headers.resetRequestsSec = toResetSeconds(nowMs, options.requestsResetAtMs)
  }
  if (rateLimit.tpm !== undefined) {
    headers.limitTokens = rateLimit.tpm
    headers.remainingTokens = Math.max(0, rateLimit.tpm - options.usedTokens)
    headers.resetTokensSec = toResetSeconds(nowMs, options.tokensResetAtMs)
  }
  return headers
}

/** Shared admission boundary; file-backed deployments retain the in-process implementation. */
export interface RateLimitStore {
  acquire(
    key: GatewayApiKeyConfig,
  ): ApiKeyRateLimitDecision | null | Promise<ApiKeyRateLimitDecision | null>
  inspect(
    key: GatewayApiKeyConfig,
  ): ApiKeyRateLimitUsage | Promise<ApiKeyRateLimitUsage>
}

export class ApiKeyRateLimiter implements RateLimitStore {
  private readonly states = new Map<string, KeyRateLimitState>()
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  private getOrCreateState(apiKeyId: string, nowMs: number): KeyRateLimitState {
    let state = this.states.get(apiKeyId)
    if (!state) {
      state = {
        requests: new SlidingWindowCounter(),
        tokens: new SlidingWindowCounter(),
        inFlight: 0,
        lastActiveAt: nowMs,
      }
      this.states.set(apiKeyId, state)
    }
    state.lastActiveAt = nowMs
    return state
  }

  acquire(
    key: GatewayApiKeyConfig,
  ): ApiKeyRateLimitDecision<MemoryLease> | null {
    const rateLimit = key.rateLimit
    if (!hasApiKeyRateLimit(rateLimit)) return null

    const nowMs = this.now()
    const state = this.getOrCreateState(key.id, nowMs)
    const usedRequests = state.requests.sum(nowMs)
    const usedTokens = state.tokens.sum(nowMs)

    if (
      rateLimit.maxConcurrency !== undefined
      && state.inFlight >= rateLimit.maxConcurrency
    ) {
      return {
        allowed: false,
        reason: "concurrency",
        code: "api_key_concurrency_exceeded",
        message: "API key concurrent request limit exceeded",
        retryAfterSec: 1,
        headers: buildHeaders(rateLimit, nowMs, {
          usedRequests,
          usedTokens,
          requestsResetAtMs: state.requests.earliestActiveResetAtMs(nowMs),
          tokensResetAtMs: state.tokens.earliestActiveResetAtMs(nowMs),
        }),
      }
    }

    if (rateLimit.rpm !== undefined && usedRequests >= rateLimit.rpm) {
      const resetAtMs = state.requests.nextAvailableAtMs(
        nowMs,
        rateLimit.rpm,
        1,
      )
      return {
        allowed: false,
        reason: "rpm",
        code: "api_key_rpm_exceeded",
        message: "API key request rate limit (RPM) exceeded",
        retryAfterSec: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
        headers: buildHeaders(rateLimit, nowMs, {
          usedRequests,
          usedTokens,
          requestsResetAtMs: resetAtMs,
          tokensResetAtMs: state.tokens.earliestActiveResetAtMs(nowMs),
        }),
      }
    }

    if (rateLimit.tpm !== undefined && usedTokens >= rateLimit.tpm) {
      const resetAtMs = state.tokens.nextAvailableAtMs(nowMs, rateLimit.tpm, 1)
      return {
        allowed: false,
        reason: "tpm",
        code: "api_key_tpm_exceeded",
        message: "API key token rate limit (TPM) exceeded",
        retryAfterSec: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
        headers: buildHeaders(rateLimit, nowMs, {
          usedRequests,
          usedTokens,
          requestsResetAtMs: state.requests.earliestActiveResetAtMs(nowMs),
          tokensResetAtMs: resetAtMs,
        }),
      }
    }

    state.inFlight += 1
    const recordedReqSec = state.requests.add(nowMs, 1)
    let released = false

    const lease: MemoryLease = {
      apiKeyId: key.id,
      settleTokens: (tokens: number) => {
        if (!Number.isFinite(tokens) || tokens <= 0) return
        const normalized = Math.floor(tokens)
        if (normalized <= 0) return
        const at = this.now()
        state.lastActiveAt = at
        state.tokens.add(at, normalized)
      },
      release: (options) => {
        if (released) return
        released = true
        state.inFlight = Math.max(0, state.inFlight - 1)
        state.lastActiveAt = this.now()
        if (options?.refundRequest) {
          state.requests.subtract(recordedReqSec, 1)
        }
      },
    }

    return {
      allowed: true,
      lease,
      headers: buildHeaders(rateLimit, nowMs, {
        usedRequests: usedRequests + 1,
        usedTokens,
        requestsResetAtMs: state.requests.earliestActiveResetAtMs(nowMs),
        tokensResetAtMs: state.tokens.earliestActiveResetAtMs(nowMs),
      }),
    }
  }

  inspect(key: GatewayApiKeyConfig): ApiKeyRateLimitUsage {
    const nowMs = this.now()
    const state = this.states.get(key.id)
    const requestsInWindow = state ? state.requests.sum(nowMs) : 0
    const tokensInWindow = state ? state.tokens.sum(nowMs) : 0
    const activeRequests = state?.inFlight ?? 0
    const rateLimit = key.rateLimit

    return {
      requestsInWindow,
      tokensInWindow,
      activeRequests,
      remainingRequests:
        rateLimit?.rpm !== undefined ?
          Math.max(0, rateLimit.rpm - requestsInWindow)
        : null,
      remainingTokens:
        rateLimit?.tpm !== undefined ?
          Math.max(0, rateLimit.tpm - tokensInWindow)
        : null,
      remainingConcurrency:
        rateLimit?.maxConcurrency !== undefined ?
          Math.max(0, rateLimit.maxConcurrency - activeRequests)
        : null,
      requestsResetAt:
        state ? state.requests.earliestActiveResetAtMs(nowMs) : null,
      tokensResetAt: state ? state.tokens.earliestActiveResetAtMs(nowMs) : null,
    }
  }

  syncKeys(validKeyIds: Iterable<string>): void {
    const valid = new Set(validKeyIds)
    for (const keyId of this.states.keys()) {
      if (!valid.has(keyId)) {
        this.states.delete(keyId)
      }
    }
  }

  pruneIdle(nowMs = this.now()): void {
    for (const [keyId, state] of this.states) {
      if (
        state.inFlight === 0
        && nowMs - state.lastActiveAt >= IDLE_STATE_TTL_MS
      ) {
        this.states.delete(keyId)
      }
    }
  }

  clear(): void {
    this.states.clear()
  }
}

const defaultLimiter = new ApiKeyRateLimiter()
let sharedStore: RateLimitStore | undefined

export function setSharedRateLimitStore(
  store: RateLimitStore | undefined,
): void {
  sharedStore = store
}
let pruneTimer: ReturnType<typeof setInterval> | undefined

function ensurePruneTimer(): void {
  if (pruneTimer) return
  pruneTimer = setInterval(() => {
    defaultLimiter.pruneIdle()
  }, RATE_LIMIT_WINDOW_MS)
  pruneTimer.unref?.()
}

export function acquireApiKeyRateLimit(
  key: GatewayApiKeyConfig,
): ReturnType<RateLimitStore["acquire"]> {
  if (sharedStore) return sharedStore.acquire(key)
  const decision = defaultLimiter.acquire(key)
  if (decision) ensurePruneTimer()
  return decision
}

export function getApiKeyRateLimitUsage(
  key: GatewayApiKeyConfig,
): ReturnType<RateLimitStore["inspect"]> {
  return (sharedStore ?? defaultLimiter).inspect(key)
}

export function syncApiKeyRateLimitKeys(validKeyIds: Iterable<string>): void {
  defaultLimiter.syncKeys(validKeyIds)
}

export function resetApiKeyRateLimits(): void {
  defaultLimiter.clear()
  if (pruneTimer) {
    clearInterval(pruneTimer)
    pruneTimer = undefined
  }
}
