import { createHash } from "node:crypto"

import {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "../http/http-error"
import { requestContext } from "../http/request-context-store"
import { parseCopilotRateLimitHeader } from "./copilot-rate-limit"

export type UpstreamFailureKind = "auth" | "rate_limit" | "transient"

export interface UpstreamFailure {
  kind: UpstreamFailureKind
  status?: number
  retryAfterMs?: number
}

export interface FailoverCandidate<T> {
  id: string
  value: T
}

const MIN_RETRY_AFTER_MS = 5_000
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000
const MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 60_000
const AUTH_COOLDOWN_MS = 10 * 60_000
const DEFAULT_TRANSIENT_COOLDOWN_MS = 30_000
const MAX_TRANSIENT_COOLDOWN_MS = 5 * 60_000
const SESSION_AFFINITY_TTL_MS = 5 * 60_000
const MAX_SESSION_AFFINITY_ENTRIES = 2_000

const TRANSIENT_STATUS_CODES = new Set([500, 502, 503, 504, 529])
const TRANSIENT_NETWORK_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
])

const DURATION_TOKEN_PATTERN = /(\d+(?:\.\d+)?)(ms|s|m|h)/giu

export function getCredentialSlotId(
  secret: string,
  explicitId?: string,
): string {
  const normalizedExplicitId = explicitId?.trim()
  if (normalizedExplicitId) {
    return normalizedExplicitId
  }
  const digest = createHash("sha256").update(secret).digest("hex").slice(0, 12)
  return `key:${digest}`
}

export function resolveActiveSessionId(): string | undefined {
  const store = requestContext.getStore()
  const rootSessionId = store?.rootSessionId?.trim()
  if (rootSessionId) {
    return rootSessionId
  }
  const sessionAffinity = store?.sessionAffinity?.trim()
  return sessionAffinity || undefined
}

export function hashSessionCandidate(sessionId: string, candidateId: string) {
  return createHash("sha256")
    .update(sessionId)
    .update("\0")
    .update(candidateId)
    .digest()
}

export function upstreamClientKeyAffinity(
  clientKeyId: string | undefined,
  sessionId: string | undefined,
): string | undefined {
  if (clientKeyId) return JSON.stringify(["client-key", clientKeyId])
  if (sessionId) return JSON.stringify(["session", sessionId])
  return undefined
}

function clampRetryAfterMs(delayMs: number): number | undefined {
  if (!Number.isFinite(delayMs) || delayMs <= 0) {
    return undefined
  }
  return Math.min(
    Math.max(Math.round(delayMs), MIN_RETRY_AFTER_MS),
    MAX_RATE_LIMIT_COOLDOWN_MS,
  )
}

function parseDurationMs(value: string): number | undefined {
  let totalMs = 0
  let matched = false
  for (const match of value.matchAll(DURATION_TOKEN_PATTERN)) {
    const amount = Number(match[1])
    if (!Number.isFinite(amount) || amount < 0) continue
    matched = true
    const unit = match[2].toLowerCase()
    if (unit === "ms") totalMs += amount
    else if (unit === "s") totalMs += amount * 1_000
    else if (unit === "m") totalMs += amount * 60_000
    else if (unit === "h") totalMs += amount * 3_600_000
  }
  return matched && totalMs > 0 ? totalMs : undefined
}

function parseCopilotResetDelayMs(
  headers: Headers,
  nowMs: number,
): number | undefined {
  for (const headerName of [
    "x-usage-ratelimit-session",
    "x-usage-ratelimit-weekly",
  ]) {
    const raw = headers.get(headerName)
    if (!raw) continue
    const parsed = parseCopilotRateLimitHeader(raw)
    if (!parsed) continue
    const remaining = Number(parsed.remaining)
    if (!Number.isFinite(remaining) || remaining > 0) continue

    const resetRaw = parsed.resetAt.trim()
    let resetMs: number | undefined
    if (/^\d+(?:\.\d+)?$/u.test(resetRaw)) {
      const resetSeconds = Number(resetRaw)
      if (Number.isFinite(resetSeconds) && resetSeconds > 0) {
        resetMs = resetSeconds * 1_000
      }
    } else {
      const parsedDate = Date.parse(resetRaw)
      if (Number.isFinite(parsedDate)) {
        resetMs = parsedDate
      }
    }
    if (resetMs !== undefined) {
      const clamped = clampRetryAfterMs(resetMs - nowMs)
      if (clamped !== undefined) return clamped
    }
  }
  return undefined
}

export function parseRetryAfterMs(
  headers: Headers,
  nowMs: number = Date.now(),
): number | undefined {
  const retryAfter = headers.get("retry-after")?.trim()
  if (retryAfter) {
    if (/^\d+(?:\.\d+)?$/u.test(retryAfter)) {
      const clamped = clampRetryAfterMs(Number(retryAfter) * 1_000)
      if (clamped !== undefined) return clamped
    } else {
      const dateMs = Date.parse(retryAfter)
      if (Number.isFinite(dateMs)) {
        const clamped = clampRetryAfterMs(dateMs - nowMs)
        if (clamped !== undefined) return clamped
      }
    }
  }

  const copilotResetMs = parseCopilotResetDelayMs(headers, nowMs)
  if (copilotResetMs !== undefined) {
    return copilotResetMs
  }

  for (const headerName of [
    "x-codex-primary-reset-at",
    "x-ratelimit-reset-requests",
    "x-ratelimit-reset-tokens",
  ]) {
    const raw = headers.get(headerName)?.trim()
    if (!raw) continue
    if (/^\d+(?:\.\d+)?$/u.test(raw)) {
      const numeric = Number(raw)
      const delayMs =
        numeric > 1_000_000_000 ? numeric * 1_000 - nowMs : numeric * 1_000
      const clamped = clampRetryAfterMs(delayMs)
      if (clamped !== undefined) return clamped
    } else {
      const durationMs = parseDurationMs(raw)
      if (durationMs !== undefined) {
        const clamped = clampRetryAfterMs(durationMs)
        if (clamped !== undefined) return clamped
      }
    }
  }

  return undefined
}

export function classifyUpstreamResponse(
  response: Pick<Response, "headers" | "status">,
  nowMs: number = Date.now(),
): UpstreamFailure | null {
  const { status, headers } = response
  if (status === 429 || status === 402) {
    return {
      kind: "rate_limit",
      status,
      retryAfterMs: parseRetryAfterMs(headers, nowMs),
    }
  }
  if (status === 401 || status === 403) {
    return { kind: "auth", status }
  }
  if (TRANSIENT_STATUS_CODES.has(status)) {
    return { kind: "transient", status }
  }
  return null
}

function isAbortLikeError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError")
    || (typeof DOMException !== "undefined"
      && error instanceof DOMException
      && error.name === "AbortError")
  )
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined
  }
  const direct = (error as { code?: unknown }).code
  if (typeof direct === "string") {
    return direct
  }
  const cause = (error as { cause?: unknown }).cause
  if (typeof cause === "object" && cause !== null) {
    const causeCode = (cause as { code?: unknown }).code
    if (typeof causeCode === "string") {
      return causeCode
    }
  }
  return undefined
}

const FETCH_NETWORK_TYPE_ERROR_PATTERN =
  /^(?:fetch failed|failed to fetch|load failed|networkerror|unable to connect|socket connection)/iu

function isNetworkFetchTypeError(error: TypeError): boolean {
  const code = getErrorCode(error)
  if (code && TRANSIENT_NETWORK_CODES.has(code)) {
    return true
  }
  return FETCH_NETWORK_TYPE_ERROR_PATTERN.test(error.message.trim())
}

export function classifyUpstreamError(
  error: unknown,
  clientSignal?: AbortSignal,
  nowMs: number = Date.now(),
): UpstreamFailure | null {
  if (clientSignal?.aborted || isAbortLikeError(error)) {
    return null
  }

  let candidateError: unknown = error
  if (error instanceof TypeError && error.cause instanceof HTTPError) {
    candidateError = error.cause
  }

  if (candidateError instanceof HTTPError) {
    if (candidateError.isLocalGatewayError) {
      return null
    }
    return classifyUpstreamResponse(candidateError.response, nowMs)
  }

  if (candidateError instanceof UpstreamHeadersTimeoutError) {
    return { kind: "transient" }
  }

  if (candidateError instanceof UpstreamStreamInactivityTimeoutError) {
    return null
  }

  const code = getErrorCode(candidateError)
  if (code && TRANSIENT_NETWORK_CODES.has(code)) {
    return { kind: "transient" }
  }

  if (
    candidateError instanceof TypeError
    && isNetworkFetchTypeError(candidateError)
  ) {
    return { kind: "transient" }
  }

  return null
}

function computeCooldownMs(failure: UpstreamFailure, strikes: number): number {
  const exponent = Math.max(0, strikes - 1)
  if (failure.kind === "rate_limit") {
    if (failure.retryAfterMs !== undefined) {
      return failure.retryAfterMs
    }
    return Math.min(
      DEFAULT_RATE_LIMIT_COOLDOWN_MS * 2 ** exponent,
      MAX_RATE_LIMIT_COOLDOWN_MS,
    )
  }
  if (failure.kind === "auth") {
    return AUTH_COOLDOWN_MS
  }
  return Math.min(
    DEFAULT_TRANSIENT_COOLDOWN_MS * 2 ** exponent,
    MAX_TRANSIENT_COOLDOWN_MS,
  )
}

interface CooldownEntry {
  until: number
  strikes: number
  reason: UpstreamFailureKind
  status?: number
}

export interface ActiveCooldownRecord {
  scope: string
  candidateId: string
  reason: UpstreamFailureKind
  status?: number
  strikes: number
  until: number
  remainingMs: number
}

interface SessionPinEntry {
  candidateId: string
  expiresAt: number
}

export class UpstreamCooldownTracker {
  private readonly cooldowns = new Map<string, CooldownEntry>()
  private readonly sessionPins = new Map<string, SessionPinEntry>()
  private readonly now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now())
  }

  private cooldownKey(scope: string, candidateId: string): string {
    return `${scope}\0${candidateId}`
  }

  private sessionKey(scope: string, sessionId: string): string {
    return `${scope}\0${sessionId}`
  }

  private isStrikeRetentionExpired(
    entry: CooldownEntry,
    nowMs: number,
  ): boolean {
    return entry.until + MAX_RATE_LIMIT_COOLDOWN_MS <= nowMs
  }

  getCooldownRemainingMs(scope: string, candidateId: string): number {
    const key = this.cooldownKey(scope, candidateId)
    const entry = this.cooldowns.get(key)
    if (!entry) return 0
    const nowMs = this.now()
    const remaining = entry.until - nowMs
    if (remaining <= 0) {
      if (this.isStrikeRetentionExpired(entry, nowMs)) {
        this.cooldowns.delete(key)
      }
      return 0
    }
    return remaining
  }

  getActiveCooldowns(): Array<ActiveCooldownRecord> {
    const nowMs = this.now()
    const active: Array<ActiveCooldownRecord> = []
    for (const [key, entry] of this.cooldowns) {
      const remainingMs = entry.until - nowMs
      if (remainingMs <= 0) {
        if (this.isStrikeRetentionExpired(entry, nowMs)) {
          this.cooldowns.delete(key)
        }
        continue
      }
      const separatorIndex = key.lastIndexOf("\0")
      if (separatorIndex <= 0) continue
      active.push({
        scope: key.slice(0, separatorIndex),
        candidateId: key.slice(separatorIndex + 1),
        reason: entry.reason,
        ...(entry.status !== undefined ? { status: entry.status } : {}),
        strikes: entry.strikes,
        until: entry.until,
        remainingMs,
      })
    }
    active.sort(
      (left, right) =>
        left.remainingMs - right.remainingMs
        || left.scope.localeCompare(right.scope)
        || left.candidateId.localeCompare(right.candidateId),
    )
    return active
  }

  getActiveSessionPinCount(): number {
    const nowMs = this.now()
    let count = 0
    for (const [pinKey, pin] of this.sessionPins) {
      if (pin.expiresAt <= nowMs) {
        this.sessionPins.delete(pinKey)
      } else {
        count += 1
      }
    }
    return count
  }

  orderCandidates<T>(
    scope: string,
    candidates: Array<FailoverCandidate<T>>,
    sessionId?: string,
  ): Array<FailoverCandidate<T>> {
    if (candidates.length <= 1) {
      return candidates
    }

    const nowMs = this.now()
    const healthy: Array<FailoverCandidate<T>> = []
    const cooling: Array<{
      candidate: FailoverCandidate<T>
      until: number
    }> = []

    for (const candidate of candidates) {
      const key = this.cooldownKey(scope, candidate.id)
      const entry = this.cooldowns.get(key)
      if (entry && entry.until > nowMs) {
        cooling.push({ candidate, until: entry.until })
      } else {
        if (entry && this.isStrikeRetentionExpired(entry, nowMs)) {
          this.cooldowns.delete(key)
        }
        healthy.push(candidate)
      }
    }

    if (sessionId && healthy.length > 1) {
      const pinKey = this.sessionKey(scope, sessionId)
      const pin = this.sessionPins.get(pinKey)
      if (pin && pin.expiresAt > nowMs) {
        const pinnedIndex = healthy.findIndex(
          (candidate) => candidate.id === pin.candidateId,
        )
        if (pinnedIndex > 0) {
          const [pinned] = healthy.splice(pinnedIndex, 1)
          healthy.unshift(pinned)
        }
      } else if (pin) {
        this.sessionPins.delete(pinKey)
      }
    }

    cooling.sort((left, right) => left.until - right.until)
    return [...healthy, ...cooling.map((item) => item.candidate)]
  }

  recordFailure(
    scope: string,
    candidateId: string,
    failure: UpstreamFailure,
  ): number {
    const nowMs = this.now()
    const key = this.cooldownKey(scope, candidateId)
    const previous = this.cooldowns.get(key)
    const strikes =
      previous && !this.isStrikeRetentionExpired(previous, nowMs) ?
        previous.strikes + 1
      : 1
    const cooldownMs = computeCooldownMs(failure, strikes)
    this.cooldowns.set(key, {
      until: nowMs + cooldownMs,
      strikes,
      reason: failure.kind,
      ...(failure.status !== undefined ? { status: failure.status } : {}),
    })

    const prefix = `${scope}\0`
    for (const [pinKey, pin] of this.sessionPins) {
      if (pinKey.startsWith(prefix) && pin.candidateId === candidateId) {
        this.sessionPins.delete(pinKey)
      }
    }
    return cooldownMs
  }

  recordSuccess(scope: string, candidateId: string, sessionId?: string): void {
    this.cooldowns.delete(this.cooldownKey(scope, candidateId))
    if (!sessionId) return

    const nowMs = this.now()
    const pinKey = this.sessionKey(scope, sessionId)
    if (
      !this.sessionPins.has(pinKey)
      && this.sessionPins.size >= MAX_SESSION_AFFINITY_ENTRIES
    ) {
      for (const [existingKey, existingPin] of this.sessionPins) {
        if (existingPin.expiresAt <= nowMs) {
          this.sessionPins.delete(existingKey)
        }
      }
      if (this.sessionPins.size >= MAX_SESSION_AFFINITY_ENTRIES) {
        const oldestKey = this.sessionPins.keys().next().value
        if (oldestKey !== undefined) {
          this.sessionPins.delete(oldestKey)
        }
      }
    }
    this.sessionPins.set(pinKey, {
      candidateId,
      expiresAt: nowMs + SESSION_AFFINITY_TTL_MS,
    })
  }

  clearScope(scope: string): void {
    const prefix = `${scope}\0`
    for (const key of this.cooldowns.keys()) {
      if (key.startsWith(prefix)) {
        this.cooldowns.delete(key)
      }
    }
    for (const pinKey of this.sessionPins.keys()) {
      if (pinKey.startsWith(prefix)) {
        this.sessionPins.delete(pinKey)
      }
    }
  }

  clear(): void {
    this.cooldowns.clear()
    this.sessionPins.clear()
  }
}

export const upstreamCooldownTracker = new UpstreamCooldownTracker()
