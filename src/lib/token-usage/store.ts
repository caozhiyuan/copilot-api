import consola from "consola"

import { trackApiKeyUsageWrite } from "~/lib/auth/api-key-quota-runtime"
import type {
  PersistedTokenUsageEvent,
  RequestTiming,
  TokenUsagePageInput,
  TokenUsagePeriod,
  TokenUsageQuery,
} from "@copilot-api/core/types/token-usage"

import {
  createEmptyDailySummary,
  createEmptyEventsPage,
  createEmptySummary,
} from "./period"
import {
  getUsageWorker,
  isTokenUsageStorageEnabled,
  markLedgerWriteFailed,
} from "./runtime"

export { usageDatabaseOperations } from "./operations"

export {
  flushApiKeyQuotas,
  getApiKeyQuotaAdmission,
  getApiKeyQuotaUsage,
  initializeApiKeyQuotas,
} from "~/lib/auth/api-key-quota-runtime"
export {
  deferVideoUsageJob,
  getDueVideoUsageJobs,
  getVideoUsageJob,
  saveVideoUsageJob,
  startVideoUsageSettlement,
  stopPollingVideoUsageJob,
} from "~/lib/video-settlement"
export {
  hasAnyToken,
  normalizeOptionalToken,
  normalizeToken,
  resolveTotalTokens,
} from "./normalize"
export { pruneTokenUsageEvents, startTokenUsageRetention } from "./retention"
export { closeUsageStore, isTokenUsageStorageEnabled } from "./runtime"

export type {
  ImageTokenDetails,
  PersistedTokenUsageEvent,
  TokenUsageCost,
  TokenUsageDailyBucket,
  TokenUsageDailySummary,
  TokenUsageEndpoint,
  TokenUsageEventCost,
  TokenUsageEventRecord,
  TokenUsageEventsPage,
  TokenUsageModelSummary,
  TokenUsagePeriod,
  TokenUsageSessionSummary,
  TokenUsageSessionsPage,
  TokenUsageSource,
  TokenUsageSummary,
  TokenUsageTiming,
  TokenUsageTotals,
  UsageTokens,
  VideoUsageJob,
} from "@copilot-api/core/types/token-usage"

export function enqueueTokenUsageWrite(event: PersistedTokenUsageEvent): void {
  if (!isTokenUsageStorageEnabled()) return

  trackApiKeyUsageWrite({
    apiKeyId: event.api_key_id,
    costNanos: event.api_key_cost_nanos,
    at: event.created_at_ms,
    write: () => getUsageWorker().execute("writeTokenUsageEvent", event),
  })
}

export function enqueueTokenUsageTiming(timing: RequestTiming): void {
  if (!isTokenUsageStorageEnabled()) return
  const { id, firstTokenMs, durationMs, safeguardDurationMs, outcome } = timing
  void (async () => {
    try {
      await getUsageWorker().execute("writeTokenUsageTiming", {
        id,
        firstTokenMs,
        durationMs,
        safeguardDurationMs,
        outcome,
      })
    } catch (error) {
      markLedgerWriteFailed()
      consola.warn("Failed to record token usage timing", error)
    }
  })()
}

export async function getTokenUsageSummary(
  period: TokenUsagePeriod,
  query?: TokenUsageQuery,
) {
  if (!isTokenUsageStorageEnabled()) return createEmptySummary(period)
  return getUsageWorker().execute(
    "getTokenUsageSummary",
    period,
    Date.now(),
    query,
  )
}

export async function getTokenUsageDailySummary(
  period: TokenUsagePeriod,
  query?: TokenUsageQuery,
) {
  if (!isTokenUsageStorageEnabled()) return createEmptyDailySummary(period)
  return getUsageWorker().execute(
    "getTokenUsageDailySummary",
    period,
    Date.now(),
    query,
  )
}

export async function getTokenUsageEventsPage(input: TokenUsagePageInput) {
  if (!isTokenUsageStorageEnabled()) return createEmptyEventsPage(input)
  return getUsageWorker().execute("getTokenUsageEventsPage", input, Date.now())
}

export async function getTokenUsageSessionsPage(input: TokenUsagePageInput) {
  if (!isTokenUsageStorageEnabled()) {
    return { ...createEmptyEventsPage(input), items: [] }
  }
  return getUsageWorker().execute(
    "getTokenUsageSessionsPage",
    input,
    Date.now(),
  )
}
