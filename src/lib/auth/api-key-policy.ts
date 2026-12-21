import type { Context, MiddlewareHandler } from "hono"

import { forwardError } from "../http/error"
import { requestContext } from "../http/request-context"
import { getUsageWorker } from "~/lib/token-usage/runtime"
import { getIsolatedApiKeyId } from "./request-auth"
import { getApiKeyQuotaAdmission } from "./api-key-quota-runtime"
import {
  acquireApiKeyRateLimit,
  isRateLimitedRequest,
  type ApiKeyRateLimitDecision,
  type ApiKeyRateLimitHeaders,
  type ApiKeyRateLimitLease,
} from "./api-key-rate-limit"
import type { GatewayApiKeyConfig } from "@copilot-api/core/types/api-key"

function rateLimitHeaderEntries(
  values: ApiKeyRateLimitHeaders,
): Array<[string, string]> {
  const entries: Array<[string, string]> = []
  if (values.limitRequests !== undefined) {
    entries.push(["X-RateLimit-Limit-Requests", String(values.limitRequests)])
  }
  if (values.remainingRequests !== undefined) {
    entries.push([
      "X-RateLimit-Remaining-Requests",
      String(values.remainingRequests),
    ])
  }
  if (values.resetRequestsSec !== undefined) {
    entries.push(["X-RateLimit-Reset-Requests", `${values.resetRequestsSec}s`])
  }
  if (values.limitTokens !== undefined) {
    entries.push(["X-RateLimit-Limit-Tokens", String(values.limitTokens)])
  }
  if (values.remainingTokens !== undefined) {
    entries.push([
      "X-RateLimit-Remaining-Tokens",
      String(values.remainingTokens),
    ])
  }
  if (values.resetTokensSec !== undefined) {
    entries.push(["X-RateLimit-Reset-Tokens", `${values.resetTokensSec}s`])
  }
  return entries
}

function applyRateLimitHeaders(
  c: Context,
  headers: ApiKeyRateLimitHeaders,
): void {
  for (const [name, value] of rateLimitHeaderEntries(headers)) {
    c.header(name, value)
  }
}

function attachStreamRelease(
  c: Context,
  lease: ApiKeyRateLimitLease,
  cleanup: () => void,
): boolean {
  const response = c.res
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
  if (!contentType.includes("text/event-stream") || !response.body) {
    return false
  }
  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  const onLost = () => {
    // Let upstream abort listeners close the body first, then cancel even an
    // upstream implementation that ignored the signal.
    queueMicrotask(() => {
      void reader.cancel(lease.lost?.reason).catch(() => {})
    })
  }
  lease.lost?.addEventListener("abort", onLost, { once: true })
  if (lease.lost?.aborted) onLost()
  const finish = () => {
    lease.lost?.removeEventListener("abort", onLost)
    cleanup()
    return lease.release()
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read()
        if (result.done) {
          await finish()
          controller.close()
          reader.releaseLock()
          return
        }
        controller.enqueue(result.value)
      } catch (error) {
        await finish()
        controller.error(error)
        reader.releaseLock()
      }
    },
    async cancel(reason) {
      const released = finish()
      try {
        await reader.cancel(reason)
      } finally {
        reader.releaseLock()
        await released
      }
    },
  })
  c.res = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
  return true
}

async function checkApiKeyQuota(
  c: Context,
  key: GatewayApiKeyConfig,
): Promise<Response | undefined> {
  try {
    const { remainingCostNanos, endMs } = await getApiKeyQuotaAdmission(key)
    if (remainingCostNanos !== 0) return undefined

    if (endMs) {
      const retryAfter = Math.max(1, Math.ceil((endMs - Date.now()) / 1000))
      c.header("Retry-After", String(retryAfter))
    }
    return c.json(
      {
        error: {
          message: "API key spending limit exhausted",
          type: "rate_limit_error",
          code: "api_key_quota_exceeded",
        },
      },
      429,
    )
  } catch (error) {
    return c.json(
      {
        error: {
          message:
            error instanceof Error ?
              error.message
            : "API key quota unavailable",
          type: "service_unavailable",
        },
      },
      503,
    )
  }
}

function unavailableRateLimitResponse(c: Context): Response {
  return c.json(
    {
      error: {
        type: "service_unavailable",
        code: "api_key_rate_limit_unavailable",
        message: "API key rate limit store is unavailable",
      },
    },
    503,
  )
}

// Keys with a spending limit read their authoritative PG balance in the
// existing quota middleware. Other metered requests still require a live ledger.
export const postgresUsageAdmission: MiddlewareHandler = async (c, next) => {
  if (
    !requestContext.getStore()?.apiKey?.quota
    && isRateLimitedRequest(c.req.method, c.req.path)
  ) {
    try {
      await getUsageWorker().execute("checkUsageDatabase")
    } catch {
      c.header("Retry-After", "1")
      return c.json(
        {
          error: {
            type: "service_unavailable",
            message: "PostgreSQL usage accounting unavailable",
          },
        },
        503,
      )
    }
  }
  await next()
}

export const apiKeyPolicyMiddleware: MiddlewareHandler = async (c, next) => {
  const store = requestContext.getStore()
  const key = store?.apiKey
  if (
    /^\/usage(?:\/|$)/.test(c.req.path)
    && getIsolatedApiKeyId() !== undefined
  ) {
    return c.json(
      {
        error: {
          message: "Subscription usage is unavailable for isolated API keys",
          type: "permission_error",
        },
      },
      403,
    )
  }

  let lease: ApiKeyRateLimitLease | undefined
  let rateLimitHeaders: ApiKeyRateLimitHeaders | undefined
  if (key?.rateLimit && isRateLimitedRequest(c.req.method, c.req.path)) {
    let decision: ApiKeyRateLimitDecision | null
    try {
      decision = await acquireApiKeyRateLimit(key)
    } catch {
      return unavailableRateLimitResponse(c)
    }
    if (decision) {
      if (!decision.allowed) {
        applyRateLimitHeaders(c, decision.headers)
        c.header("Retry-After", String(decision.retryAfterSec))
        c.header("X-RateLimit-Source", "gateway")
        return c.json(
          {
            error: {
              message: decision.message,
              type: "rate_limit_error",
              code: decision.code,
            },
          },
          429,
        )
      }
      lease = decision.lease
      rateLimitHeaders = decision.headers
      if (store) store.rateLimitLease = lease
    }
  }

  if (key?.quota && c.req.method === "POST") {
    const rejection = await checkApiKeyQuota(c, key)
    if (rejection) {
      await lease?.release({ refundRequest: true })
      if (store) store.rateLimitLease = undefined
      return rejection
    }
  }

  if (!lease) {
    try {
      await next()
    } catch (error) {
      return await forwardError(c, error)
    }
    return
  }

  const activeLease = lease
  let deferredToStream = false
  if (activeLease.lost?.aborted) {
    await activeLease.release()
    return unavailableRateLimitResponse(c)
  }
  if (activeLease.lost) {
    // Provider HTTP fetches and upstream WebSocket streams both use this signal.
    c.req.raw = new Request(c.req.raw, {
      signal: AbortSignal.any([c.req.raw.signal, activeLease.lost]),
    })
  }
  const signal = c.req.raw.signal
  // AbortSignal.any keeps the first reason, even if both sources later abort.
  const isLeaseAbort = (status: number) =>
    status === 499
    && activeLease.lost?.aborted
    && signal.reason === activeLease.lost.reason
  const onAbort = () => activeLease.release()
  signal.addEventListener("abort", onAbort, { once: true })
  if (signal.aborted) void activeLease.release()

  try {
    await next()
    if (isLeaseAbort(c.res.status)) c.res = unavailableRateLimitResponse(c)
    if (rateLimitHeaders && c.res.status !== 429) {
      applyRateLimitHeaders(c, rateLimitHeaders)
    }
    deferredToStream = attachStreamRelease(c, activeLease, () => {
      signal.removeEventListener("abort", onAbort)
    })
  } catch (error) {
    const response = await forwardError(c, error)
    if (isLeaseAbort(response.status)) return unavailableRateLimitResponse(c)
    if (rateLimitHeaders && response.status !== 429) {
      for (const [name, value] of rateLimitHeaderEntries(rateLimitHeaders)) {
        response.headers.set(name, value)
      }
    }
    return response
  } finally {
    if (!deferredToStream) {
      signal.removeEventListener("abort", onAbort)
      await activeLease.release()
    }
  }
  return
}
