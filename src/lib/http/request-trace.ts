import consola from "consola"
import { hasCodexClientHeader, isCodexUserAgent } from "~/lib/cli/user-agent"
import { getConfig } from "@copilot-api/runtime/config/config-store"
import {
  requestContext,
  type RequestContext,
} from "@copilot-api/runtime/http/request-context-store"
import { getCredentialSlotId } from "@copilot-api/runtime/providers/upstream-cooldown"
import type {
  PersistedTrace,
  TokenUsageEndpoint,
  TraceAttempt,
  TraceDetail,
} from "@copilot-api/core/types/token-usage"
import {
  getUsageWorker,
  isTokenUsageStorageEnabled,
} from "../token-usage/runtime"

function protocol(path: string): TokenUsageEndpoint {
  if (path.endsWith("/messages")) return "messages"
  if (path.endsWith("/responses")) return "responses"
  if (path.endsWith("/completions")) return "chat_completions"
  if (path.endsWith("/search")) return "alpha_search"
  if (path.endsWith("/edits")) return "images_edits"
  if (path.endsWith("/generations")) return "images_generations"
  return "generate_content"
}

function client(store: RequestContext, headers?: Headers) {
  if (store.safeguardsReview) return "Safeguard"
  if (hasCodexClientHeader(headers)) return "Codex"
  if (store.isClaudeCode || /claude[- ](?:cli|code)/iu.test(store.userAgent))
    return "Claude Code"
  if (isCodexUserAgent(store.userAgent) || /codex/iu.test(store.userAgent))
    return "Codex"
  if (/opencode/iu.test(store.userAgent)) return "OpenCode"
  return "API"
}

export function traceLabel(value: string) {
  return typeof value === "string" ?
      value.slice(0, 256).replaceAll("\0", "").toWellFormed()
    : ""
}

export function startTrace(
  store: RequestContext,
  path: string,
  started: number,
  headers?: Headers,
) {
  if (!isTokenUsageStorageEnabled()) return
  const mode = getConfig().requestTrace?.mode ?? "all"
  if (mode !== "all" && mode !== "errors") return
  store.traceStarted = started
  store.trace = {
    version: 1,
    client: client(store, headers),
    protocol: protocol(path),
    stream: false,
    attempts: [],
  }
  return mode
}

function offset(store: RequestContext) {
  return Math.max(0, performance.now() - (store.traceStarted ?? 0))
}

export function beginTraceAttempt(
  target: string,
  credential: boolean,
  index: number,
) {
  const store = requestContext.getStore()
  if (!store?.trace) return
  const attempts = store.trace.attempts
  const previous = attempts.at(-1)
  // The first key is part of the model attempt. Each subsequent key is a new dispatch.
  if (credential && !index && previous && previous.durationMs === undefined)
    return
  const attempt: TraceAttempt = { startMs: offset(store) }
  if (credential && previous) {
    const {
      provider,
      model,
      protocol,
      transport,
      target: previousTarget,
    } = previous
    Object.assign(attempt, {
      provider,
      model,
      protocol,
      transport,
      target: previousTarget,
    })
  } else if (!credential) attempt.target = traceLabel(target)
  attempts.push(attempt)
}

export function traceDispatch(
  model: string,
  provider: string,
  endpoint?: TokenUsageEndpoint,
  transport: TraceAttempt["transport"] = "http",
) {
  const store = requestContext.getStore()
  if (!store?.trace) return
  const { attempts } = store.trace
  const last = attempts.at(-1)
  const attempt: TraceAttempt =
    last && last.durationMs === undefined ? last : { startMs: offset(store) }
  if (last !== attempt) attempts.push(attempt)
  attempt.provider = traceLabel(provider)
  attempt.model = traceLabel(model)
  attempt.protocol = endpoint
  attempt.transport = transport
  const credential = store.upstreamCredentials?.get(provider)
  if (credential) attempt.account = getCredentialSlotId(credential)
}

export function endTraceAttempt(
  result: Pick<TraceAttempt, "status" | "retry" | "failure" | "cooldownMs">,
) {
  const store = requestContext.getStore()
  const attempt = store?.trace?.attempts.at(-1)
  if (!store || !attempt) return
  // The outer model loop may decide to switch providers after a key pool fails.
  if (attempt.durationMs === undefined) {
    attempt.durationMs = Math.max(0, offset(store) - attempt.startMs)
    attempt.status = result.status
    attempt.failure =
      result.failure
      ?? (result.status && result.status >= 400 ?
        failure("error", result.status, false)
      : undefined)
  }
  if (result.retry) attempt.retry = result.retry
  if (result.cooldownMs !== undefined) attempt.cooldownMs ??= result.cooldownMs
}

function failure(
  outcome: PersistedTrace["outcome"],
  status: number,
  stream: boolean,
) {
  if (outcome === "cancelled") return "cancelled"
  if (outcome !== "error") return
  if (status === 429) return "rate_limit"
  if (status === 402) return "quota_exhausted"
  if (status === 408 || status === 504) return "timeout"
  if (status === 401 || status === 403) return "auth"
  if (status >= 400) return "http_error"
  return stream ? "stream_error" : "unknown"
}

export async function saveTrace(
  store: RequestContext,
  mode: "all" | "errors" | undefined,
  startedAt: number,
  model: string | null,
  status: number,
  parentTrace?: TraceDetail,
) {
  const { trace, requestTiming: timing } = store
  if (!trace || !timing?.outcome || timing.durationMs === null || !mode) return
  if (
    mode === "errors"
    && timing.outcome === "completed"
    && !trace.safeguardRequestId
    && !trace.attempts.some((a) => a.retry || a.failure)
  ) {
    // In errors mode a successful reviewer has no independently readable row.
    if (parentTrace?.safeguardRequestId === timing.id)
      delete parentTrace.safeguardRequestId
    return
  }
  const last = trace.attempts.at(-1)
  const reason = failure(timing.outcome, status, trace.stream)
  if (last && last.durationMs === undefined) {
    last.durationMs = Math.max(0, timing.durationMs - last.startMs)
    last.status = status || undefined
    last.failure = reason
  }
  const detail: TraceDetail = {
    ...trace,
    attempts: trace.attempts.map((a) => ({ ...a })),
    safeguardMs: timing.safeguardDurationMs ?? undefined,
    failure: last?.failure ?? reason,
  }
  const row: PersistedTrace = {
    request_id: timing.id,
    trace_id: store.traceId,
    api_key_id: store.apiKey?.id ?? null,
    created_at_ms: startedAt,
    requested_model: model ? traceLabel(model) : null,
    actual_model: last?.model ?? null,
    provider_name: last?.provider ?? null,
    status: status || null,
    outcome: timing.outcome,
    duration_ms: timing.durationMs,
    first_token_ms: timing.firstTokenMs,
    attempt_count: trace.attempts.length,
    detail,
  }
  try {
    await getUsageWorker().execute("writeRequestTrace", row)
  } catch {
    consola.warn("Failed to save request trace")
  }
}
