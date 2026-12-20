import type { TokenUsageFilter } from "@copilot-api/core/types/token-usage"
import type { SqliteDatabase, SqliteRow } from "~/lib/storage/sqlite"

import { tokenUsageTable } from "./db"

export type UsageQueryParameter = string | number | null
export type UsageQueryRow = SqliteRow

export interface ScopedUsageQueryReader {
  table: (alias?: string) => string
  all: (
    statement: string,
    ...parameters: Array<UsageQueryParameter>
  ) => Array<UsageQueryRow> | Promise<Array<UsageQueryRow>>
}

export interface UsageQueryReader {
  dayTuple: string
  scope: (filter: TokenUsageFilter) => ScopedUsageQueryReader
}

export function createSqliteUsageQueryReader(
  db: SqliteDatabase,
): UsageQueryReader {
  return {
    dayTuple: "(?, ?, ?)",
    scope: (filter) => ({
      table: (alias) => tokenUsageTable(filter) + (alias ? " AS " + alias : ""),
      all: (statement, ...parameters) =>
        db.prepare(statement).all(...parameters),
    }),
  }
}
