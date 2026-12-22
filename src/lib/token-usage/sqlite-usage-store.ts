import {
  persistApiKeyQuotaLedger,
  readApiKeyQuotaLedger,
} from "~/lib/auth/api-key-quota-store"
import {
  clearVideoUsageJobPollRow,
  queryDueVideoUsageJobRows,
  readVideoUsageJob,
  updateVideoUsageJobPollRow,
  writeVideoUsageJobRow,
} from "~/lib/video-settlement/db"

import { getUsageDb } from "./db"
import {
  deleteExpiredUsageEvents,
  writeTokenUsageEvent,
  writeTokenUsageTiming,
} from "./events-db"
import {
  queryTokenUsageDailySummary,
  queryTokenUsageEventsPage,
  queryTokenUsageSessionsPage,
  queryTokenUsageSummary,
} from "./queries"
import type { UsageStore } from "./usage-store"

export const sqliteUsageStore: UsageStore = {
  writeTokenUsageEvent,
  writeTokenUsageTiming,
  getTokenUsageSummary: queryTokenUsageSummary,
  getTokenUsageDailySummary: queryTokenUsageDailySummary,
  getTokenUsageEventsPage: queryTokenUsageEventsPage,
  getTokenUsageSessionsPage: queryTokenUsageSessionsPage,
  pruneTokenUsageEvents: deleteExpiredUsageEvents,
  flushApiKeyQuotas: async () => {
    persistApiKeyQuotaLedger(await getUsageDb())
  },
  readQuotaBuckets: async (dayStartMs, monthStartMs, apiKeyId) => {
    const ids = Array.isArray(apiKeyId) ? new Set(apiKeyId) : undefined
    const ledger = readApiKeyQuotaLedger(await getUsageDb())
    return ledger
      .snapshot()
      .filter(
        (bucket) =>
          (apiKeyId === undefined
            || (ids ?
              ids.has(bucket.api_key_id)
            : bucket.api_key_id === apiKeyId))
          && (bucket.period === "lifetime"
            || bucket.period_start_ms
              >= (bucket.period === "day" ? dayStartMs : monthStartMs)),
      )
  },
  getVideoUsageJob: async (provider, requestId) =>
    readVideoUsageJob(await getUsageDb(), provider, requestId),
  saveVideoUsageJob: async (job) =>
    writeVideoUsageJobRow(await getUsageDb(), job),
  getDueVideoUsageJobs: async (provider, now, limit) =>
    queryDueVideoUsageJobRows(await getUsageDb(), provider, now, limit),
  deferVideoUsageJob: async (job, nextPollAt) =>
    updateVideoUsageJobPollRow(await getUsageDb(), job, nextPollAt),
  stopPollingVideoUsageJob: async (job) =>
    clearVideoUsageJobPollRow(await getUsageDb(), job),
}
