import type postgres from "postgres"

import type {
  UsageQueryParameter,
  UsageQueryReader,
  UsageQueryRow,
  UsageStore,
  RequestTrace,
  TracePage,
  TraceFilter,
  TokenUsagePeriod,
  TokenUsageQuery,
  TokenUsagePageInput,
  TokenUsageSummary,
  TokenUsageDailySummary,
  TokenUsageEventsPage,
  TokenUsageSessionsPage,
} from "@copilot-api/core/types/token-usage"

export function createPostgresUsageQueryReader(
  sql: Pick<postgres.Sql, "unsafe">,
  tokenUsageProviderColumn: string,
): UsageQueryReader {
  return {
    dayTuple: "(?::text, ?::bigint, ?::bigint)",
    scope: ({ apiKeyId, upstreamCredential }) => {
      const predicates: Array<string> = ["NOT deleted"]
      const values = new Map<string, UsageQueryParameter>()
      if (apiKeyId === null) {
        predicates.push("api_key_id IS NULL")
      } else if (apiKeyId !== undefined) {
        predicates.push("api_key_id = :usage_key")
        values.set(":usage_key", apiKeyId)
      }
      if (upstreamCredential) {
        predicates.push(
          `(${tokenUsageProviderColumn}) = :usage_provider`,
          "upstream_credential = :usage_credential",
        )
        values.set(":usage_provider", upstreamCredential.provider)
        values.set(":usage_credential", upstreamCredential.credential)
      }
      return {
        traceTable:
          "(SELECT * FROM request_traces WHERE NOT deleted) AS traces",
        table: (alias = "token_usage_events") =>
          `(SELECT * FROM token_usage_events WHERE ${predicates.join(" AND ")}) AS ${alias}`,
        all: async (statement, ...parameters) => {
          const bound: Array<UsageQueryParameter> = []
          let parameterIndex = 0
          // Query templates are internal. Filter values and positional arguments
          // both become bound parameters (including repeated scoped subqueries).
          const query = statement.replace(
            /\?|:usage_(?:key|provider|credential)/gu,
            (placeholder) => {
              const value =
                placeholder === "?" ?
                  parameters[parameterIndex++]
                : values.get(placeholder)
              if (value === undefined) {
                throw new Error("Missing PostgreSQL usage query parameter")
              }
              bound.push(value)
              return `$${bound.length}`
            },
          )
          if (parameterIndex !== parameters.length) {
            throw new Error("Unexpected PostgreSQL usage query parameter")
          }
          const rows = await sql.unsafe<Array<UsageQueryRow>>(query, bound)
          // PostgreSQL bigint/numeric values are returned as strings by default;
          // convert only numeric columns to preserve the existing number API.
          for (const column of rows.columns) {
            if (column.type === 20 || column.type === 1700) {
              for (const row of rows) {
                const value = row[column.name]
                if (value !== null) row[column.name] = Number(value)
              }
            }
          }
          return rows
        },
      }
    },
  }
}

export interface PostgresUsageQueryOptions {
  getRequestTrace: (
    id: string,
    apiKeyId: string | null | undefined,
    reader: UsageQueryReader,
  ) => Promise<RequestTrace | null>
  listRequestTraces: (
    filter: TraceFilter,
    reader: UsageQueryReader,
  ) => Promise<TracePage>
  tokenUsageProviderColumn: string
  queryTokenUsageSummary: (
    period: TokenUsagePeriod,
    nowMs: number,
    query: TokenUsageQuery | undefined,
    reader: UsageQueryReader,
  ) => Promise<TokenUsageSummary>
  queryTokenUsageDailySummary: (
    period: TokenUsagePeriod,
    nowMs: number,
    query: TokenUsageQuery | undefined,
    reader: UsageQueryReader,
  ) => Promise<TokenUsageDailySummary>
  queryTokenUsageEventsPage: (
    input: TokenUsagePageInput,
    nowMs: number,
    reader: UsageQueryReader,
  ) => Promise<TokenUsageEventsPage>
  queryTokenUsageSessionsPage: (
    input: TokenUsagePageInput,
    nowMs: number,
    reader: UsageQueryReader,
  ) => Promise<TokenUsageSessionsPage>
}

export function makePostgresUsageQueries(
  sql: postgres.Sql,
  options: PostgresUsageQueryOptions,
) {
  const {
    queryTokenUsageSummary,
    queryTokenUsageDailySummary,
    queryTokenUsageEventsPage,
    queryTokenUsageSessionsPage,
  } = options
  // Each response combines several reads. Hold one snapshot across them so a
  // write from another gateway cannot make totals disagree with their items.
  const snapshot = <T>(read: (reader: UsageQueryReader) => Promise<T>) =>
    sql.begin("isolation level repeatable read read only", (transaction) =>
      read(
        createPostgresUsageQueryReader(
          transaction,
          options.tokenUsageProviderColumn,
        ),
      ),
    )

  return {
    getRequestTrace: (id: string, apiKeyId?: string | null) =>
      snapshot((reader) => options.getRequestTrace(id, apiKeyId, reader)),
    listRequestTraces: (filter: TraceFilter) =>
      snapshot((reader) => options.listRequestTraces(filter, reader)),
    getTokenUsageSummary: (
      ...[period, nowMs, query]: Parameters<UsageStore["getTokenUsageSummary"]>
    ) =>
      snapshot((reader) =>
        queryTokenUsageSummary(period, nowMs, query, reader),
      ),
    getTokenUsageDailySummary: (
      ...[period, nowMs, query]: Parameters<
        UsageStore["getTokenUsageDailySummary"]
      >
    ) =>
      snapshot((reader) =>
        queryTokenUsageDailySummary(period, nowMs, query, reader),
      ),
    getTokenUsageEventsPage: (
      ...[input, nowMs]: Parameters<UsageStore["getTokenUsageEventsPage"]>
    ) => snapshot((reader) => queryTokenUsageEventsPage(input, nowMs, reader)),
    getTokenUsageSessionsPage: (
      ...[input, nowMs]: Parameters<UsageStore["getTokenUsageSessionsPage"]>
    ) =>
      snapshot((reader) => queryTokenUsageSessionsPage(input, nowMs, reader)),
  }
}
