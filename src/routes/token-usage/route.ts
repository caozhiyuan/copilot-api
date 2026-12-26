import { getPeriodRange } from "~/lib/token-usage/period"
import {
  getUsageWorker,
  isTokenUsageStorageEnabled,
} from "~/lib/token-usage/runtime"
import { requestContext } from "~/lib/http/request-context"
import { readOnlySummary, readOnlyTrace } from "./read-only-trace"
import { exportTrace } from "./export-trace"
import { getIsolatedApiKeyId } from "~/lib/auth/request-auth"
import { Hono, type Context } from "hono"
import type { TokenUsageQuery } from "@copilot-api/core/types/token-usage"

import {
  getTokenUsageDailySummary,
  getTokenUsageEventsPage,
  getTokenUsageSessionsPage,
  getTokenUsageSummary,
  type TokenUsagePeriod,
} from "~/lib/token-usage"

export const tokenUsageRoute = new Hono()

const periods = new Set<TokenUsagePeriod>([
  "today",
  "this_week",
  "last_7_days",
  "this_month",
  "last_30_days",
  "lifetime",
])
const DEFAULT_EVENTS_PAGE_SIZE = 20

const legacyPeriods: Record<string, TokenUsagePeriod> = {
  day: "today",
  week: "last_7_days",
  month: "last_30_days",
}

function parsePeriod(value: string | undefined): TokenUsagePeriod {
  if (periods.has(value as TokenUsagePeriod)) {
    return value as TokenUsagePeriod
  }

  return (value ? legacyPeriods[value] : undefined) ?? "today"
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

tokenUsageRoute.get("/", async (c) => {
  const period = parsePeriod(c.req.query("period"))
  const summary = await getTokenUsageSummary(period, usageQuery(c))
  return c.json(summary)
})

tokenUsageRoute.get("/daily", async (c) => {
  const period = parsePeriod(c.req.query("period"))
  const summary = await getTokenUsageDailySummary(period, usageQuery(c))
  return c.json(summary)
})

function parsePageQuery(c: Context) {
  return {
    ...usageQuery(c),
    period: parsePeriod(c.req.query("period")),
    page: parsePositiveInt(c.req.query("page"), 1),
    pageSize: parsePositiveInt(
      c.req.query("page_size"),
      DEFAULT_EVENTS_PAGE_SIZE,
    ),
  }
}

tokenUsageRoute.get("/events", async (c) =>
  c.json(await getTokenUsageEventsPage(parsePageQuery(c))),
)

tokenUsageRoute.get("/sessions", async (c) =>
  c.json(await getTokenUsageSessionsPage(parsePageQuery(c))),
)

function usageQuery(c: Context): TokenUsageQuery {
  const isolatedKeyId = getIsolatedApiKeyId()
  if (!c.req.path.startsWith("/admin/")) {
    return { apiKeyId: isolatedKeyId, includeUpstreamCredentials: false }
  }

  const id = c.req.query("api_key_id")
  const provider = c.req.query("upstream_provider")
  const credential = c.req.query("upstream_credential")
  return {
    apiKeyId: isolatedKeyId ?? (id === "__unattributed__" ? null : id),
    includeUpstreamCredentials: true,
    ...((
      provider
      && credential
      && !provider.includes("\0")
      && !credential.includes("\0")
    ) ?
      { upstreamCredential: { provider, credential } }
    : {}),
  }
}

// Use the same key filter as events, but never allow anonymous traces or client exports.
function traceScope(c: Context) {
  const readOnly = !c.req.path.startsWith("/admin/")
  if (
    readOnly
    && (!requestContext.getStore()?.apiKey?.id
      || c.req.query("export") !== undefined)
  )
    return
  return { apiKeyId: usageQuery(c).apiKeyId, readOnly }
}

export const requestTraceRoute = new Hono()
requestTraceRoute.get("/", async (c) => {
  c.header("Cache-Control", "no-store")
  const scope = traceScope(c)
  if (!scope) return c.notFound()
  const { page, pageSize, period } = parsePageQuery(c)
  const outcome = c.req.query("outcome")
  const traceId = c.req.query("trace_id")?.trim()
  if (traceId && !/^\w[\w.-]{0,63}$/u.test(traceId))
    return c.json({ error: "Invalid trace ID" }, 400)
  if (!isTokenUsageStorageEnabled()) return c.json({ items: [], total: 0 })
  const result = await getUsageWorker().execute("listRequestTraces", {
    apiKeyId: scope.apiKeyId,
    includeUsageModels: scope.readOnly,
    page: Math.min(1_000_000, page),
    pageSize: Math.min(100, pageSize),
    traceId,
    startMs: period === "lifetime" ? 0 : getPeriodRange(period).startMs,
    outcome:
      (
        outcome === "error"
        || outcome === "completed"
        || outcome === "cancelled"
      ) ?
        outcome
      : undefined,
  })
  return c.json(
    scope.readOnly ?
      { items: result.items.map(readOnlySummary), total: result.total }
    : result,
  )
})

requestTraceRoute.get("/:id", async (c) => {
  c.header("Cache-Control", "no-store")
  const scope = traceScope(c)
  if (!scope) return c.notFound()
  const id = c.req.param("id")
  if (!isTokenUsageStorageEnabled() || !/^[\da-f-]{36}$/iu.test(id))
    return c.notFound()
  const trace = await getUsageWorker().execute(
    "getRequestTrace",
    id,
    scope.apiKeyId,
  )
  if (!trace) return c.notFound()
  if (scope.readOnly) return c.json(readOnlyTrace(trace))
  return c.json(c.req.query("export") === "1" ? exportTrace(trace) : trace)
})
