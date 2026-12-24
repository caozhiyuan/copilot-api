import consola from "consola"
import {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "@copilot-api/runtime/http/http-error"
import {
  classifyUpstreamError,
  classifyUpstreamResponse,
  type FailoverCandidate,
  type UpstreamCooldownTracker,
} from "@copilot-api/runtime/providers/upstream-cooldown"
import {
  currentAttempt,
  withCredentialContext,
  withModelContext,
} from "~/lib/http/attempt"
import { requestContext } from "~/lib/http/request-context"
import { beginTraceAttempt, endTraceAttempt } from "~/lib/http/request-trace"
import { debugExecution } from "~/lib/logger"
import {
  observeHttpQuota,
  type UpstreamQuotaCredential,
} from "~/lib/providers/upstream-quota-cooldown"

export const DEFAULT_MAX_FAILOVER_ATTEMPTS = 3

type Candidate = FailoverCandidate<string>

interface AttemptOptions {
  ordered: Candidate[]
  scope?: string
  sessionId?: string
  tracker?: UpstreamCooldownTracker
  clientSignal?: AbortSignal
  maxAttempts?: number
  credential?: (candidate: Candidate) => UpstreamQuotaCredential
  execute: (candidate: Candidate) => Promise<Response>
}

async function tryAttempt(
  execute: () => Promise<Response>,
  signal?: AbortSignal,
) {
  try {
    const response = await execute()
    return {
      ok: true as const,
      response,
      failure: classifyUpstreamResponse(response),
    }
  } catch (error) {
    const cause = error instanceof TypeError ? error.cause : error
    return {
      ok: false as const,
      error,
      response: cause instanceof HTTPError ? cause.response : undefined,
      failure: classifyUpstreamError(error, signal),
    }
  }
}

function traceFailure(result: Awaited<ReturnType<typeof tryAttempt>>) {
  if (
    !result.ok
    && (result.error instanceof UpstreamHeadersTimeoutError
      || result.error instanceof UpstreamStreamInactivityTimeoutError)
  )
    return "timeout"
  const status = result.response?.status
  if (status === 408 || status === 504) return "timeout"
  if (status === 402) return "quota_exhausted"
  if (!status && result.failure?.kind === "transient") return "network_error"
  return result.failure?.kind
}

// Model and credential failover share classification, cancellation, cleanup
// and the same request budget, while keeping independent cooldown scopes.
export async function runAttempts(options: AttemptOptions) {
  const { ordered, clientSignal, tracker, scope, sessionId } = options
  const parent = options.credential ? currentAttempt.getStore() : undefined
  const requestedLimit =
    options.maxAttempts === undefined ?
      undefined
    : Math.max(1, options.maxAttempts)
  const budget = parent?.budget ?? {
    used: 0,
    limit: requestedLimit ?? DEFAULT_MAX_FAILOVER_ATTEMPTS,
  }
  const limit = Math.min(budget.limit, requestedLimit ?? budget.limit)
  const count = Math.min(ordered.length, limit)

  for (let index = 0; index < count; index++) {
    const candidate = ordered[index]
    const credential = options.credential?.(candidate)
    if (!parent || index > 0) budget.used++
    const attempt = {
      budget,
      number: budget.used,
      reserveBackup: !credential && index + 1 < count,
    }
    const attemptNumber = attempt.number
    const start = performance.now()
    beginTraceAttempt(candidate.id, Boolean(credential), index)
    const execute = () => options.execute(candidate)
    const result = await currentAttempt.run(attempt, () =>
      tryAttempt(
        () =>
          credential ?
            withCredentialContext(credential.provider, execute)
          : withModelContext(execute),
        clientSignal,
      ),
    )
    const { response, failure } = result
    let cooldownMs: number | undefined
    if (tracker && scope) {
      if (result.ok && response?.ok) {
        tracker.recordSuccess(scope, candidate.id, sessionId)
      } else if (failure) {
        const retryAt =
          credential && response ?
            await observeHttpQuota(credential, response)
          : undefined
        cooldownMs =
          retryAt === undefined ?
            tracker.recordFailure(scope, candidate.id, failure)
          : retryAt - Date.now()
      }
    }
    // Reserve one slot for the next model when a key pool could exhaust it.
    const remaining = budget.limit - budget.used
    const retry =
      failure
      && !clientSignal?.aborted
      && index + 1 < count
      && remaining > (parent?.reserveBackup ? 1 : 0)
    endTraceAttempt({
      status: response?.status,
      failure: traceFailure(result),
      retry:
        retry ?
          credential ? "credential"
          : "model"
        : undefined,
      cooldownMs,
    })
    debugExecution("execution.attempt", {
      traceId: requestContext.getStore()?.traceId,
      attempt: attemptNumber,
      kind: credential ? "credential" : "model",
      target: credential?.provider ?? candidate.id,
      durationMs: Math.round(performance.now() - start),
      status: response?.status,
      failure: failure?.kind,
      retry: Boolean(retry),
      remaining,
    })
    if (!retry) {
      if (parent) parent.number = attempt.number
      if (!result.ok) throw result.error
      return { response: result.response, candidate }
    }
    void response?.body?.cancel().catch(() => undefined)
    consola.warn("Upstream attempt failed, retrying", {
      target: credential?.provider ?? candidate.id,
      kind: failure.kind,
      status: failure.status,
      cooldownMs,
    })
  }
  throw new Error("No upstream candidates available")
}
