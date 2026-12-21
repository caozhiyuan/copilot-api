import type { UsageQueryReader } from "@copilot-api/core/types/token-usage"
import type { SqliteDatabase } from "~/lib/storage/sqlite"

import { tokenUsageTable } from "./db"

export type {
  ScopedUsageQueryReader,
  UsageQueryParameter,
  UsageQueryReader,
  UsageQueryRow,
} from "@copilot-api/core/types/token-usage"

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
