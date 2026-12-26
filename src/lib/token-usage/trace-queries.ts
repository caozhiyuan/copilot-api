import type {
  RequestTrace,
  TraceFilter,
  TracePage,
  TraceSummary,
  UsageQueryParameter,
  UsageQueryReader,
  UsageQueryRow,
} from "@copilot-api/core/types/token-usage"
import { usageEventFromRow } from "./queries"
import { getUsageDb } from "./db"
import { createSqliteUsageQueryReader } from "./query-reader"

const fields = `request_id, trace_id, created_at_ms, requested_model, actual_model,
  provider_name, outcome, status, duration_ms, first_token_ms, attempt_count`

function keyFilter(
  key: string | null | undefined,
  parameters: UsageQueryParameter[],
) {
  if (key === undefined) return ""
  if (key === null) return " AND api_key_id IS NULL"
  parameters.push(key)
  return " AND api_key_id = ?"
}

export async function listRequestTraces(
  filter: TraceFilter,
  reader?: UsageQueryReader,
): Promise<TracePage> {
  const db = (reader ?? createSqliteUsageQueryReader(await getUsageDb())).scope(
    { apiKeyId: filter.apiKeyId },
  )
  const args: UsageQueryParameter[] = [filter.startMs]
  let where = "created_at_ms >= ?" + keyFilter(filter.apiKeyId, args)
  if (filter.traceId) {
    where += " AND trace_id = ?"
    args.push(filter.traceId)
  }
  if (filter.outcome) {
    where += " AND outcome = ?"
    args.push(filter.outcome)
  }
  const from = `FROM ${db.traceTable ?? "request_traces"} WHERE ${where}`
  const [count] = await db.all(`SELECT COUNT(*) AS total ${from}`, ...args)
  const client =
    filter.includeUsageModels ? ", detail ->> 'client' AS client" : ""
  const rows = await db.all(
    `SELECT ${fields}${client} ${from}
    ORDER BY created_at_ms DESC, request_id DESC LIMIT ? OFFSET ?`,
    ...args,
    filter.pageSize,
    (filter.page - 1) * filter.pageSize,
  )
  const items = rows.map(summary)
  if (filter.includeUsageModels) {
    // Only expose models from visible usage events, never internal reviewer routes.
    const requests = new Map(
      items
        .filter((_, i) => rows[i].client !== "Safeguard")
        .map((item) => [item.request_id, item]),
    )
    if (requests.size) {
      const ids = [...requests.keys()]
      const models = await db.all(
        `SELECT request_id, model FROM ${db.table()}
         WHERE request_id IN (${ids.map(() => "?").join(", ")})
         GROUP BY request_id, model ORDER BY MIN(id)`,
        ...ids,
      )
      for (const event of models) {
        const item = requests.get(String(event.request_id))!
        ;(item.usage_models ??= []).push(String(event.model))
      }
    }
  }
  return { items, total: Number(count.total) }
}

function summary(row: UsageQueryRow): TraceSummary {
  return {
    request_id: String(row.request_id),
    trace_id: String(row.trace_id),
    created_at_ms: Number(row.created_at_ms),
    requested_model: row.requested_model as string | null,
    actual_model: row.actual_model as string | null,
    provider_name: row.provider_name as string | null,
    outcome: row.outcome as TraceSummary["outcome"],
    status: row.status as number | null,
    duration_ms: Number(row.duration_ms),
    first_token_ms: row.first_token_ms as number | null,
    attempt_count: Number(row.attempt_count),
  }
}

export async function getRequestTrace(
  id: string,
  apiKeyId?: string | null,
  reader?: UsageQueryReader,
): Promise<RequestTrace | null> {
  const db = (reader ?? createSqliteUsageQueryReader(await getUsageDb())).scope(
    { apiKeyId },
  )
  const args: UsageQueryParameter[] = [id]
  const key = keyFilter(apiKeyId, args)
  const [row] = await db.all(
    `SELECT ${fields}, CAST(detail AS TEXT) AS detail
    FROM ${db.traceTable ?? "request_traces"} WHERE request_id = ?${key}`,
    ...args,
  )
  if (!row) return null
  const events = await db.all(
    `SELECT model, input_tokens, output_tokens, total_tokens,
    cache_read_input_tokens, cache_creation_input_tokens, total_cost_nanos, cost_source, cost_currency,
    first_token_ms, request_outcome, duration_ms - first_token_ms - COALESCE(safeguard_duration_ms, 0) AS generation_ms,
    COUNT(*) OVER () AS usage_event_count FROM ${db.table()} WHERE request_id = ? ORDER BY id`,
    id,
  )
  const usage = events.map((event) => {
    const {
      model,
      input_tokens,
      output_tokens,
      total_tokens,
      cache_read_input_tokens,
      cache_creation_input_tokens,
      cost,
      output_tokens_per_second,
    } = usageEventFromRow(event)
    return {
      model,
      input_tokens,
      output_tokens,
      total_tokens,
      cache_read_input_tokens,
      cache_creation_input_tokens,
      cost,
      output_tokens_per_second,
    }
  })
  return {
    ...summary(row),
    detail: JSON.parse(String(row.detail)) as RequestTrace["detail"],
    usage,
  }
}
