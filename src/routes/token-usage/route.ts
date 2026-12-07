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
