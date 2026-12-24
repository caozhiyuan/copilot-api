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
import { getRequestTrace, listRequestTraces } from "./trace-queries"
import type { UsageStore } from "./usage-store"

export const sqliteUsageStore: UsageStore = {
  getRequestTrace,
  listRequestTraces,
  async writeRequestTrace(t) {
    const db = await getUsageDb()
    db.prepare(
      `INSERT INTO request_traces (request_id, trace_id, created_at_ms, api_key_id,
      requested_model, actual_model, provider_name, outcome, status, duration_ms, first_token_ms, attempt_count, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING`,
    ).run(
      t.request_id,
      t.trace_id,
      t.created_at_ms,
      t.api_key_id,
      t.requested_model,
      t.actual_model,
      t.provider_name,
      t.outcome,
      t.status,
      t.duration_ms,
      t.first_token_ms,
      t.attempt_count,
      JSON.stringify(t.detail),
    )
  },
  async pruneRequestTraces(cutoffMs) {
    const db = await getUsageDb()
    db.prepare("DELETE FROM request_traces WHERE created_at_ms < ?").run(
      cutoffMs,
    )
  },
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
