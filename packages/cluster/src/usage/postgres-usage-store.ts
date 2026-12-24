import postgres from "postgres"

import type { ApiKeyQuotaBucket } from "@copilot-api/core/types/api-key"
import type {
  PersistedTokenUsageEvent,
  VideoUsageJob,
  UsageStore,
  UsageDatabaseOperations,
} from "@copilot-api/core/types/token-usage"

import { makePostgresAttachmentOperations } from "./postgres-attachments"
import { makePostgresSessionResolver } from "./postgres-sessions"
import {
  makePostgresUsageQueries,
  type PostgresUsageQueryOptions,
} from "./postgres-queries"

type PgUsageStore = UsageStore
  & ReturnType<typeof makePostgresAttachmentOperations> & {
    close(): Promise<void>
    ready(): Promise<void>
    sessionResolver(
      read: UsageDatabaseOperations["readUpstreamQuotaCooldowns"],
    ): UsageDatabaseOperations["resolveOAuthSessionAccount"]
  }

export interface PostgresUsageOptions extends PostgresUsageQueryOptions {
  quotaBuckets: (
    id: string,
    costNanos: number,
    at: number,
  ) => Array<ApiKeyQuotaBucket>
  videoUsagePollIntervalMs: number
}

async function insertEvent(
  tx: postgres.TransactionSql,
  event: PersistedTokenUsageEvent,
  quotaBuckets: PostgresUsageOptions["quotaBuckets"],
) {
  const rows = await tx`INSERT INTO token_usage_events ${tx({ ...event })}
    ON CONFLICT DO NOTHING RETURNING id`
  if (!rows.length) return false
  if (event.api_key_id && event.api_key_cost_nanos != null) {
    const buckets = quotaBuckets(
      event.api_key_id,
      event.api_key_cost_nanos,
      event.created_at_ms,
    )
    if (buckets.length) {
      const written =
        await tx`INSERT INTO api_key_quota_usage ${tx(buckets.map((bucket) => ({ ...bucket })))}
        ON CONFLICT(api_key_id, period, period_start_ms) DO UPDATE SET
          used_cost_nanos = api_key_quota_usage.used_cost_nanos + excluded.used_cost_nanos,
          updated_at = clock_timestamp(), updated_by = 'system'
        WHERE NOT api_key_quota_usage.deleted`
      if (written.count !== buckets.length)
        throw new Error("PostgreSQL usage quota bucket was deleted")
    }
  }
  return true
}

export function createPostgresUsageStore(
  url: string,
  options: PostgresUsageOptions,
): PgUsageStore {
  const sql = postgres(url, {
    max: 64,
    connect_timeout: 5,
    idle_timeout: 30,
    connection: {
      search_path: "copilot_usage,pg_catalog",
      application_name: "copilot-api-usage",
      statement_timeout: 30_000,
      lock_timeout: 5_000,
    },
    transform: {
      undefined: null,
      value: {
        from: (value: unknown, column) =>
          column.type === 20 && value !== null ? Number(value) : value,
      },
    },
    onnotice: () => {},
  })
  return {
    ...makePostgresUsageQueries(sql, options),
    ...makePostgresAttachmentOperations(sql),
    sessionResolver: (read) => makePostgresSessionResolver(sql, read),
    async ready() {
      const versions = await sql<
        Array<{ version: number; writable: boolean }>
      >`SELECT version, current_setting('transaction_read_only') = 'off'
          AND NOT EXISTS (
            SELECT 1 FROM (VALUES ('copilot_usage.token_usage_events'),
                                  ('copilot_usage.api_key_quota_usage')) AS ledger(name)
            CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE')) AS required(privilege)
            WHERE NOT has_table_privilege(ledger.name, required.privilege)
          ) AS writable
        FROM copilot_usage.schema_migrations ORDER BY version`
      if (versions.length !== 1 || versions[0]?.version !== 4)
        throw new Error(
          "Unsupported PostgreSQL usage schema; run the matching cluster migration",
        )
      if (!versions[0]?.writable)
        throw new Error(
          "PostgreSQL usage accounting requires a writable primary and ledger table grants",
        )
    },
    async writeTokenUsageEvent(event) {
      return sql.begin(async (tx) => {
        const id = event.upstream_request_id
        if (
          event.source !== "provider"
          || event.endpoint !== "videos_generations"
          || !event.provider_name
          || !id
        ) {
          return insertEvent(tx, event, options.quotaBuckets)
        }
        const [job] = await tx<
          Array<{ settled: number; deleted: boolean }>
        >`SELECT settled, deleted FROM api_key_video_jobs
          WHERE provider_name = ${event.provider_name} AND request_id = ${id} FOR UPDATE`
        if (job?.settled || job?.deleted) return false
        const inserted = await insertEvent(tx, event, options.quotaBuckets)
        if (job)
          await tx`UPDATE api_key_video_jobs SET settled = 1, next_poll_at_ms = NULL,
            updated_at = clock_timestamp(), updated_by = 'system'
          WHERE provider_name = ${event.provider_name} AND request_id = ${id} AND NOT deleted`
        return inserted
      })
    },
    async writeRequestTrace(trace) {
      const row = { ...trace, detail: sql.json(trace.detail) }
      await sql`INSERT INTO request_traces ${sql(row)} ON CONFLICT(request_id) DO NOTHING`
    },
    async pruneRequestTraces(cutoffMs) {
      await sql`DELETE FROM request_traces WHERE created_at_ms < ${cutoffMs}`
    },
    async writeTokenUsageTiming(timing) {
      await sql`UPDATE token_usage_events SET first_token_ms = ${timing.firstTokenMs},
        duration_ms = ${timing.durationMs}, safeguard_duration_ms = ${timing.safeguardDurationMs}, request_outcome = ${timing.outcome},
        updated_at = clock_timestamp(), updated_by = 'system'
        WHERE request_id = ${timing.id} AND NOT deleted`
    },
    async pruneTokenUsageEvents(cutoffMs) {
      return sql.begin(async (tx) => {
        await tx`UPDATE copilot_chat_attachments
          SET deleted = true, updated_at = clock_timestamp(), updated_by = 'system'
          WHERE NOT deleted AND updated_at_ms < ${cutoffMs}`
        return (
          await tx`UPDATE token_usage_events
            SET deleted = true, updated_at = clock_timestamp(), updated_by = 'system'
            WHERE NOT deleted AND created_at_ms < ${cutoffMs}`
        ).count
      })
    },
    // The PG ledger is already durable in the event transaction.
    flushApiKeyQuotas: () => Promise.resolve(),
    readQuotaBuckets: async (day, month, apiKeyId) => {
      const rows = await sql<
        Array<ApiKeyQuotaBucket & { deleted: boolean }>
      >`SELECT api_key_id, period, period_start_ms, used_cost_nanos, deleted
        FROM api_key_quota_usage WHERE ${
          apiKeyId === undefined ? sql`TRUE`
          : Array.isArray(apiKeyId) ?
            sql`api_key_id = ANY(${sql.array(apiKeyId)}::text[])`
          : sql`api_key_id = ${apiKeyId}`
        } AND (period = 'lifetime'
        OR period_start_ms >= CASE period WHEN 'day' THEN ${day}::bigint ELSE ${month}::bigint END)`
      // Hiding a tombstoned authoritative ledger would silently reset spending.
      if (rows.some((row) => row.deleted))
        throw new Error("PostgreSQL usage quota bucket was deleted")
      return rows.map(({ deleted: _deleted, ...bucket }) => bucket)
    },
    getVideoUsageJob: async (provider, id) =>
      (
        await sql<
          Array<VideoUsageJob>
        >`SELECT provider_name, request_id, api_key_id, api_key_name, upstream_credential, oauth_account_id, model, trace_id, root_session_id, session_id, settled, next_poll_at_ms
          FROM api_key_video_jobs WHERE provider_name = ${provider} AND request_id = ${id} AND NOT deleted`
      )[0],
    async saveVideoUsageJob(job) {
      const row = {
        ...job,
        next_poll_at_ms:
          job.api_key_id ? Date.now() + options.videoUsagePollIntervalMs : null,
      }
      await sql`INSERT INTO api_key_video_jobs ${sql(row)} ON CONFLICT(provider_name, request_id) DO NOTHING`
    },
    getDueVideoUsageJobs: async (provider, now, limit) => sql<
      Array<VideoUsageJob>
    >`SELECT provider_name, request_id, api_key_id, api_key_name, upstream_credential, oauth_account_id, model, trace_id, root_session_id, session_id, settled, next_poll_at_ms FROM api_key_video_jobs
      WHERE provider_name = ${provider} AND NOT deleted AND next_poll_at_ms <= ${now} ORDER BY next_poll_at_ms, request_id LIMIT ${limit}`,
    deferVideoUsageJob: async (job, at) =>
      (
        await sql`UPDATE api_key_video_jobs SET next_poll_at_ms = ${at}, updated_at = clock_timestamp(), updated_by = 'system'
        WHERE provider_name = ${job.provider_name}
        AND request_id = ${job.request_id} AND next_poll_at_ms = ${job.next_poll_at_ms} AND NOT deleted`
      ).count > 0,
    async stopPollingVideoUsageJob(job) {
      await sql`UPDATE api_key_video_jobs SET next_poll_at_ms = NULL, updated_at = clock_timestamp(), updated_by = 'system'
        WHERE provider_name = ${job.provider_name}
        AND request_id = ${job.request_id} AND NOT deleted`
    },
    close: () => sql.end({ timeout: 5 }),
  }
}
