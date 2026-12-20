import type { MiddlewareHandler } from "hono"

import { isRateLimitedRequest } from "~/lib/auth/api-key-rate-limit"
import { requestContext } from "~/lib/http/request-context"

import { getUsageWorker } from "./runtime"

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
