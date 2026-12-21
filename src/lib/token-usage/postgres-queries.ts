import type postgres from "postgres"
import {
  createPostgresUsageQueryReader as createReader,
  makePostgresUsageQueries as makeQueries,
  type PostgresUsageQueryOptions,
} from "@copilot-api/cluster/usage/postgres-queries"

import { tokenUsageProviderColumn } from "./db"
import {
  queryTokenUsageDailySummary,
  queryTokenUsageEventsPage,
  queryTokenUsageSessionsPage,
  queryTokenUsageSummary,
} from "./queries"

export const postgresUsageQueryOptions: PostgresUsageQueryOptions = {
  tokenUsageProviderColumn,
  queryTokenUsageDailySummary,
  queryTokenUsageEventsPage,
  queryTokenUsageSessionsPage,
  queryTokenUsageSummary,
}

export function createPostgresUsageQueryReader(
  sql: Pick<postgres.Sql, "unsafe">,
) {
  return createReader(sql, tokenUsageProviderColumn)
}

export function makePostgresUsageQueries(sql: postgres.Sql) {
  return makeQueries(sql, postgresUsageQueryOptions)
}
