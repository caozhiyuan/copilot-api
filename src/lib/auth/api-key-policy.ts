import type { Context, MiddlewareHandler } from "hono"

import { forwardError } from "../http/error"
import { requestContext } from "../http/request-context"
import { getIsolatedApiKeyId } from "./request-auth"
import { getApiKeyQuotaAdmission } from "./api-key-quota-runtime"
import {
  acquireApiKeyRateLimit,
  isRateLimitedRequest,
  type ApiKeyRateLimitHeaders,
  type ApiKeyRateLimitLease,
} from "./api-key-rate-limit"
import type { GatewayApiKeyConfig } from "../types/api-key"

function applyRateLimitHeaders(
  c: Context,
  headers: ApiKeyRateLimitHeaders,
): void {
  if (headers.limitRequests !== undefined) {
    c.header("X-RateLimit-Limit-Requests", String(headers.limitRequests))
  }
  if (headers.remainingRequests !== undefined) {
    c.header(
      "X-RateLimit-Remaining-Requests",
      String(headers.remainingRequests),
    )
  }
  if (headers.resetRequestsSec !== undefined) {
    c.header("X-RateLimit-Reset-Requests", `${headers.resetRequestsSec}s`)
  }
  if (headers.limitTokens !== undefined) {
    c.header("X-RateLimit-Limit-Tokens", String(headers.limitTokens))
  }
  if (headers.remainingTokens !== undefined) {
    c.header("X-RateLimit-Remaining-Tokens", String(headers.remainingTokens))
  }
  if (headers.resetTokensSec !== undefined) {
    c.header("X-RateLimit-Reset-Tokens", `${headers.resetTokensSec}s`)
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
  const finish = () => {
    cleanup()
    lease.release()
  }
  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read()
        if (result.done) {
          finish()
          controller.close()
          reader.releaseLock()
          return
        }
        controller.enqueue(result.value)
      } catch (error) {
        finish()
        controller.error(error)
        reader.releaseLock()
      }
    },
    async cancel(reason) {
      finish()
      try {
        await reader.cancel(reason)
      } finally {
        reader.releaseLock()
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
    const decision = acquireApiKeyRateLimit(key)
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
      lease?.release({ refundRequest: true })
      if (store) store.rateLimitLease = undefined
      return rejection
    }
  }

  if (rateLimitHeaders) {
    applyRateLimitHeaders(c, rateLimitHeaders)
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
  const signal = c.req.raw.signal
  const onAbort = () => activeLease.release()
  signal.addEventListener("abort", onAbort, { once: true })
  if (signal.aborted) activeLease.release()

  try {
    await next()
    deferredToStream = attachStreamRelease(c, activeLease, () => {
      signal.removeEventListener("abort", onAbort)
    })
  } catch (error) {
    return await forwardError(c, error)
  } finally {
    if (!deferredToStream) {
      signal.removeEventListener("abort", onAbort)
      activeLease.release()
    }
  }
}
