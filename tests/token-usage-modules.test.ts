import { afterEach, describe, expect, test } from "bun:test"

import {
  flushApiKeyQuotas,
  persistApiKeyQuotas,
  readQuotaBuckets,
} from "~/lib/auth/api-key-quota-runtime"
import { readApiKeyQuotaLedger } from "~/lib/auth/api-key-quota-store"
import { openSqliteDatabase, type SqliteDatabase } from "~/lib/storage/sqlite"
import {
  closeUsageDatabase,
  getUsageDb,
  initializeTokenUsageDb,
  tokenUsageTable,
} from "~/lib/token-usage/db"
import {
  deleteExpiredUsageEvents,
  writeTokenUsageEvent,
  writeTokenUsageTiming,
} from "~/lib/token-usage/events-db"
import {
  addTotals,
  createCost,
  createDailyIntervals,
  createEmptyDailySummary,
  createEmptyEventsPage,
  createEmptySummary,
  createEmptyTotals,
  getPeriodRange,
  getPeriodRangeFromDb,
  rangePayload,
} from "~/lib/token-usage/period"
import {
  queryTokenUsageDailySummary,
  queryTokenUsageEventsPage,
  queryTokenUsageSessionsPage,
  queryTokenUsageSummary,
} from "~/lib/token-usage/queries"
import {
  pruneTokenUsageEvents,
  startTokenUsageRetention,
} from "~/lib/token-usage/retention"
import {
  closeUsageStore,
  getUsageWorker,
  isUsageWorkerFailed,
  usageRuntimeDependencies,
} from "~/lib/token-usage/runtime"
import { usageDatabaseOperations } from "~/lib/token-usage/operations"
import {
  InlineUsageWorker,
  UsageWorker,
  type UsageDatabaseHandlers,
} from "~/lib/token-usage/worker-client"
import type {
  PersistedTokenUsageEvent,
  TokenUsagePeriod,
} from "@copilot-api/core/types/token-usage"
import {
  clearVideoUsageJobPollRow,
  initializeVideoUsageJobs,
  queryDueVideoUsageJobRows,
  readVideoUsageJob,
  updateVideoUsageJobPollRow,
  writeVideoUsageJobRow,
} from "~/lib/video-settlement/db"

const DB_PATH_ENV = "COPILOT_API_SQLITE_DB_PATH"
const openDatabases: Array<SqliteDatabase> = []

afterEach(async () => {
  for (const db of openDatabases.splice(0)) {
    db.close?.()
  }
  await closeUsageStore()
  Reflect.deleteProperty(process.env, DB_PATH_ENV)
})

async function createMemoryUsageDb(): Promise<SqliteDatabase> {
  const db = await openSqliteDatabase(":memory:")
  openDatabases.push(db)
  initializeTokenUsageDb(db)
  return db
}

function makeEvent(
  overrides: Partial<PersistedTokenUsageEvent> = {},
): PersistedTokenUsageEvent {
  const createdAtMs =
    overrides.created_at_ms ?? Date.parse("2026-06-15T12:00:00.000Z")
  return {
    api_key_cost_nanos: null,
    api_key_id: null,
    api_key_name: null,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    cost_currency: "USD",
    cost_source: "pricing",
    created_at_ms: createdAtMs,
    created_at_utc: new Date(createdAtMs).toISOString(),
    duration_ms: 1200,
    safeguard_duration_ms: null,
    endpoint: "responses",
    first_token_ms: 200,
    input_tokens: 100,
    model: "gpt-5.6",
    output_tokens: 50,
    provider_name: "codex",
    request_id: "req-1",
    request_outcome: "completed",
    session_id: "sess-1",
    source: "provider",
    total_cost_nanos: 1_500_000,
    total_nano_aiu: null,
    total_tokens: 150,
    trace_id: "trace-1",
    upstream_request_id: null,
    user_agent: "test-agent/1.0",
    user_id: "user-1",
    ...overrides,
  }
}

describe("token usage db module", () => {
  test("reads the usage table schema once per initialization", async () => {
    const db = await openSqliteDatabase(":memory:")
    openDatabases.push(db)
    let reads = 0
    const tracked: SqliteDatabase = {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        if (sql === "PRAGMA table_info(token_usage_events)") reads++
        return db.prepare(sql)
      },
    }
    initializeTokenUsageDb(tracked)
    expect(reads).toBe(1)
    initializeTokenUsageDb(tracked)
    expect(reads).toBe(2)
  })

  test("initializes and migrates legacy token_usage_events schema", async () => {
    const db = await openSqliteDatabase(":memory:")
    openDatabases.push(db)
    db.exec(`
      CREATE TABLE token_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at_ms INTEGER NOT NULL,
        created_at_utc TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        provider_name TEXT,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0
      )
    `)
    db.exec(`
      CREATE TABLE api_key_video_jobs (
        provider_name TEXT NOT NULL,
        request_id TEXT NOT NULL,
        api_key_id TEXT NOT NULL,
        api_key_name TEXT,
        model TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        settled INTEGER NOT NULL DEFAULT 0,
        next_poll_at_ms INTEGER,
        PRIMARY KEY (provider_name, request_id)
      );
      INSERT INTO api_key_video_jobs (provider_name, request_id, api_key_id, model, trace_id, session_id)
      VALUES ('xai', 'legacy', 'key', 'video', 'trace', 'session');
      INSERT INTO token_usage_events (created_at_ms, created_at_utc, trace_id, source, endpoint, model)
      VALUES (1, '1970-01-01T00:00:00.001Z', 'trace', 'provider', 'responses', 'model');
    `)

    initializeTokenUsageDb(db)
    const columns = db
      .prepare("PRAGMA table_info(token_usage_events)")
      .all()
      .map((row) => String(row.name))

    expect(columns).toContain("api_key_id")
    expect(columns).toContain("api_key_cost_nanos")
    expect(columns).toContain("request_id")
    expect(columns).toContain("upstream_request_id")
    expect(columns).toContain("upstream_credential")
    expect(columns).toContain("root_session_id")
    expect(
      db.prepare("SELECT root_session_id FROM token_usage_events").get()
        ?.root_session_id,
    ).toBeNull()
    expect(
      db.prepare("SELECT upstream_credential FROM token_usage_events").get()
        ?.upstream_credential,
    ).toBeNull()
    expect(
      readVideoUsageJob(db, "xai", "legacy")?.upstream_credential,
    ).toBeNull()
    expect(readVideoUsageJob(db, "xai", "legacy")).toMatchObject({
      oauth_account_id: null,
      root_session_id: null,
    })
    expect(columns).toContain("first_token_ms")
    expect(columns).toContain("duration_ms")
    expect(columns).toContain("safeguard_duration_ms")
    expect(columns).toContain("request_outcome")
    expect(columns).toContain("user_agent")
  })

  test("builds scoped usage table SQL and guards worker-only getUsageDb", async () => {
    expect(tokenUsageTable()).toBe("token_usage_events")
    expect(tokenUsageTable({ apiKeyId: null })).toBe(
      "(SELECT * FROM token_usage_events WHERE api_key_id IS NULL)",
    )
    expect(tokenUsageTable({ apiKeyId: "key'1" })).toBe(
      "(SELECT * FROM token_usage_events WHERE api_key_id = 'key''1')",
    )

    await closeUsageDatabase()
    let workerError: unknown
    try {
      await getUsageDb()
    } catch (error) {
      workerError = error
    }
    expect(workerError).toBeInstanceOf(Error)
    expect((workerError as Error).message).toBe(
      "SQLite usage database requires a worker",
    )
    // Clear the cached rejected promise on tokenUsageDbStore.
    try {
      await closeUsageDatabase()
    } catch {
      // Expected because getDb cached the non-worker rejection.
    }
  })
})

describe("token usage period helpers", () => {
  test("computes ranges, daily intervals, empty payloads and merged totals", async () => {
    const now = new Date(2026, 5, 17, 14, 30, 0, 0)
    const nowMs = now.getTime()

    expect(getPeriodRange("lifetime", now)).toEqual({
      endMs: nowMs + 1,
      startMs: nowMs + 1,
    })
    expect(getPeriodRange("today", now).startMs).toBe(
      new Date(2026, 5, 17, 0, 0, 0, 0).getTime(),
    )
    expect(getPeriodRange("this_week", now).startMs).toBe(
      new Date(2026, 5, 15, 0, 0, 0, 0).getTime(),
    )
    expect(getPeriodRange("last_7_days", now).startMs).toBe(
      new Date(2026, 5, 11, 0, 0, 0, 0).getTime(),
    )
    expect(getPeriodRange("this_month", now).startMs).toBe(
      new Date(2026, 5, 1, 0, 0, 0, 0).getTime(),
    )
    expect(getPeriodRange("last_30_days", now).startMs).toBe(
      new Date(2026, 4, 19, 0, 0, 0, 0).getTime(),
    )
    expect(getPeriodRange("unexpected" as TokenUsagePeriod, now).startMs).toBe(
      new Date(2026, 5, 17, 0, 0, 0, 0).getTime(),
    )

    const db = await createMemoryUsageDb()
    expect(getPeriodRangeFromDb(db, "lifetime", now)).toEqual({
      apiKeyId: undefined,
      endMs: nowMs + 1,
      startMs: nowMs + 1,
    })
    expect(
      getPeriodRangeFromDb(db, "today", now, { apiKeyId: "k1" }).apiKeyId,
    ).toBe("k1")

    const earliestMs = new Date(2026, 5, 15, 8, 0, 0, 0).getTime()
    await writeTokenUsageEvent(
      makeEvent({ api_key_id: "k1", created_at_ms: earliestMs }),
      db,
    )
    expect(
      getPeriodRangeFromDb(db, "lifetime", now, { apiKeyId: "k1" }),
    ).toEqual({
      apiKeyId: "k1",
      endMs: nowMs + 1,
      startMs: earliestMs,
    })

    const intervals = createDailyIntervals({
      endMs: nowMs + 1,
      startMs: earliestMs,
    })
    expect(intervals.map((i) => i.date)).toEqual([
      "2026-06-15",
      "2026-06-16",
      "2026-06-17",
    ])
    expect(createDailyIntervals({ endMs: nowMs, startMs: nowMs })).toEqual([])

    const target = createEmptyTotals()
    addTotals(target, {
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 2,
      costs: [createCost("USD", 1_000_000_000)],
      input_tokens: 10,
      output_tokens: 5,
      request_count: 1,
      total_nano_aiu: null,
      total_tokens: 15,
    })
    addTotals(target, {
      cache_creation_input_tokens: 3,
      cache_read_input_tokens: 4,
      costs: [createCost("CNY", 2_000_000_000), createCost("USD", 500_000_000)],
      input_tokens: 20,
      output_tokens: 10,
      request_count: 2,
      total_nano_aiu: 500,
      total_tokens: 30,
    })
    addTotals(target, {
      ...createEmptyTotals(),
      total_nano_aiu: 250,
    })
    addTotals(target, {
      ...createEmptyTotals(),
      total_nano_aiu: null,
    })
    expect(target.total_nano_aiu).toBe(750)
    expect(target.costs.map((c) => [c.currency, c.amount])).toEqual([
      ["CNY", 2],
      ["USD", 1.5],
    ])

    const payload = rangePayload({ endMs: nowMs + 1, startMs: earliestMs })
    expect(payload.start_ms).toBe(earliestMs)
    expect(createEmptySummary("today").byModel).toEqual([])
    expect(createEmptyDailySummary("last_7_days").days.length).toBe(7)
    expect(
      createEmptyEventsPage({ page: 0, pageSize: 500, period: "today" }),
    ).toMatchObject({
      items: [],
      page: 1,
      page_size: 100,
      total: 0,
      total_pages: 1,
    })
  })
})

describe("token usage events-db and video-settlement db", () => {
  test("writes events, updates timing, settles video jobs, rolls back failures and prunes expired events", async () => {
    const db = await createMemoryUsageDb()
    const baseMs = Date.parse("2026-06-15T10:00:00.000Z")

    writeVideoUsageJobRow(db, {
      api_key_id: "key-1",
      api_key_name: "Key 1",
      model: "grok-imagine-video-1.5",
      provider_name: "xai",
      request_id: "vid-1",
      session_id: "sess-v",
      trace_id: "trace-v",
    })
    // Duplicate job insert is ignored.
    writeVideoUsageJobRow(db, {
      api_key_id: "key-1",
      api_key_name: "Key 1",
      model: "grok-imagine-video-1.5",
      provider_name: "xai",
      request_id: "vid-1",
      session_id: "sess-v",
      trace_id: "trace-v",
    })

    const job = readVideoUsageJob(db, "xai", "vid-1")
    expect(job).toBeDefined()
    expect(readVideoUsageJob(db, "xai", "missing")).toBeUndefined()

    const due = queryDueVideoUsageJobRows(db, "xai", Date.now() + 60_000, 10)
    expect(due).toHaveLength(1)
    expect(
      updateVideoUsageJobPollRow(db, due[0], due[0].next_poll_at_ms! + 5000),
    ).toBe(true)
    expect(
      updateVideoUsageJobPollRow(db, due[0], due[0].next_poll_at_ms! + 10_000),
    ).toBe(false)

    // Settle video job via writeTokenUsageEvent.
    const videoEvent = makeEvent({
      api_key_cost_nanos: 5_000_000,
      api_key_id: "key-1",
      api_key_name: "Key 1",
      created_at_ms: baseMs,
      endpoint: "videos_generations",
      input_tokens: 0,
      model: "grok-imagine-video-1.5",
      output_tokens: 0,
      provider_name: "xai",
      request_id: "req-vid-1",
      total_cost_nanos: 5_000_000,
      total_tokens: 0,
      upstream_request_id: "vid-1",
    })
    expect(await writeTokenUsageEvent(videoEvent, db)).toBe(true)
    expect(readVideoUsageJob(db, "xai", "vid-1")?.settled).toBe(1)
    // Duplicate settlement is skipped.
    expect(await writeTokenUsageEvent(videoEvent, db)).toBe(false)

    clearVideoUsageJobPollRow(db, due[0])
    expect(readVideoUsageJob(db, "xai", "vid-1")?.next_poll_at_ms).toBeNull()

    // Rollback path when video job settlement fails mid-transaction.
    const failingDb: SqliteDatabase = {
      exec: (sql) => db.exec(sql),
      prepare: <Row>(sql: string) => {
        const statement = db.prepare<Row>(sql)
        if (sql.includes("UPDATE api_key_video_jobs SET settled = 1")) {
          return {
            all: (...values) => statement.all(...values),
            get: (...values) => statement.get(...values),
            run: () => {
              throw new Error("simulated sqlite failure")
            },
          }
        }
        return statement
      },
    }
    writeVideoUsageJobRow(db, {
      api_key_id: "key-1",
      api_key_name: "Key 1",
      model: "grok-imagine-video-1.5",
      provider_name: "xai",
      request_id: "vid-fail",
      session_id: "sess-v",
      trace_id: "trace-v",
    })
    let rollbackError: unknown
    try {
      await writeTokenUsageEvent(
        makeEvent({
          endpoint: "videos_generations",
          provider_name: "xai",
          upstream_request_id: "vid-fail",
        }),
        failingDb,
      )
    } catch (error) {
      rollbackError = error
    }
    expect(rollbackError).toBeInstanceOf(Error)
    expect((rollbackError as Error).message).toBe("simulated sqlite failure")
    expect(readVideoUsageJob(db, "xai", "vid-fail")?.settled).toBe(0)

    // Timing update and retention pruning preserve quota ledger.
    await writeTokenUsageEvent(
      makeEvent({
        api_key_cost_nanos: 2_000_000,
        api_key_id: "key-1",
        created_at_ms: baseMs - 10_000,
        first_token_ms: null,
        duration_ms: null,
        request_id: "req-timing",
        request_outcome: null,
      }),
      db,
    )
    await writeTokenUsageTiming(
      {
        durationMs: 900,
        safeguardDurationMs: null,
        firstTokenMs: 150,
        id: "req-timing",
        outcome: "completed",
      },
      db,
    )
    const deleted = await deleteExpiredUsageEvents(baseMs - 5_000, db)
    expect(deleted).toBe(1)
    expect(readApiKeyQuotaLedger(db).used("key-1", "lifetime")).toBe(7_000_000)

    // Backfill legacy pending:* video rows.
    await writeTokenUsageEvent(
      makeEvent({
        api_key_id: "key-1",
        endpoint: "videos_generations",
        provider_name: "xai",
        total_cost_nanos: 0,
        upstream_request_id: "pending:legacy-1",
      }),
      db,
    )
    initializeVideoUsageJobs(db)
    expect(readVideoUsageJob(db, "xai", "legacy-1")?.settled).toBe(0)
  })
})

describe("token usage queries module", () => {
  test("builds period totals from model queries without extra totals queries", async () => {
    const db = await createMemoryUsageDb()
    const now = Date.parse("2026-06-15T13:00:00Z")
    let queries = 0
    const tracked: SqliteDatabase = {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        queries++
        return db.prepare(sql)
      },
    }
    const summary = await queryTokenUsageSummary(
      "last_7_days",
      now,
      {},
      tracked,
    )
    expect(summary.totals).toEqual(createEmptyTotals())
    expect(queries).toBe(3)

    await writeTokenUsageEvent(makeEvent({ created_at_ms: now }), db)
    queries = 0
    const daily = await queryTokenUsageDailySummary(
      "last_7_days",
      now,
      {},
      tracked,
    )
    expect(daily.days.at(-1)?.totals).toEqual(daily.totals)
    expect(daily.totals.request_count).toBe(1)
    expect(queries).toBe(6)
  })

  test("aggregates summary, daily buckets, events page and sessions page across edge cases", async () => {
    const db = await createMemoryUsageDb()
    const day1 = new Date(2026, 5, 15, 10, 0, 0, 0).getTime()
    const day2 = new Date(2026, 5, 16, 11, 0, 0, 0).getTime()
    const nowMs = new Date(2026, 5, 16, 18, 0, 0, 0).getTime()

    // Empty lifetime daily summary exercises zero-interval fast paths.
    const emptyDaily = await queryTokenUsageDailySummary(
      "lifetime",
      nowMs,
      undefined,
      db,
    )
    expect(emptyDaily.days).toEqual([])
    expect(emptyDaily.byModel).toEqual([])

    // Single-row completed request with valid timing + cost.
    await writeTokenUsageEvent(
      makeEvent({
        api_key_id: "key-a",
        api_key_name: "Key A",
        cost_currency: "USD",
        cost_source: "pricing",
        created_at_ms: day1,
        duration_ms: 1200,
        first_token_ms: 200,
        input_tokens: 100,
        model: "gpt-5.6",
        output_tokens: 50,
        request_id: "req-single",
        request_outcome: "completed",
        session_id: "sess-a",
        total_cost_nanos: 1_000_000,
        total_nano_aiu: 100,
        total_tokens: 150,
      }),
      db,
    )

    // Multi-row same-model request + alternate currency.
    await writeTokenUsageEvent(
      makeEvent({
        api_key_id: "key-a",
        api_key_name: "Key A",
        cost_currency: "CNY",
        cost_source: "reported",
        created_at_ms: day2,
        duration_ms: 2200,
        first_token_ms: 200,
        input_tokens: 60,
        model: "gpt-5.6",
        output_tokens: 40,
        request_id: "req-multi",
        request_outcome: "completed",
        session_id: "sess-a",
        total_cost_nanos: 2_000_000,
        total_tokens: 100,
      }),
      db,
    )
    await writeTokenUsageEvent(
      makeEvent({
        api_key_id: "key-a",
        api_key_name: "Key A",
        cost_currency: null,
        cost_source: null,
        created_at_ms: day2 + 1000,
        duration_ms: 2200,
        first_token_ms: 200,
        input_tokens: 20,
        model: "gpt-5.6",
        output_tokens: 20,
        request_id: "req-multi",
        request_outcome: "completed",
        session_id: "sess-a",
        total_cost_nanos: null,
        total_tokens: 40,
      }),
      db,
    )

    // Anonymous / other model with cancelled outcome (excluded from timing).
    await writeTokenUsageEvent(
      makeEvent({
        api_key_id: null,
        api_key_name: null,
        cost_currency: "USD",
        cost_source: "pricing",
        created_at_ms: day2 + 2000,
        duration_ms: 500,
        first_token_ms: 100,
        input_tokens: 30,
        model: "claude-sonnet",
        output_tokens: 10,
        request_id: "req-cancel",
        request_outcome: "cancelled",
        session_id: "sess-b",
        total_cost_nanos: 500_000,
        total_tokens: 40,
      }),
      db,
    )

    const summary = await queryTokenUsageSummary(
      "lifetime",
      nowMs,
      undefined,
      db,
    )
    expect(summary.totals.request_count).toBe(4)
    expect(summary.totals.total_tokens).toBe(330)
    expect(summary.totals.total_nano_aiu).toBe(100)
    expect(summary.totals.costs).toEqual([
      createCost("CNY", 2_000_000),
      createCost("USD", 1_500_000),
    ])
    expect(summary.byModel.map((m) => m.model)).toEqual([
      "gpt-5.6",
      "claude-sonnet",
    ])
    expect(summary.byModel[0].average_first_token_ms).toBe(200)
    expect(summary.byModel[0].output_tokens_per_second).toBeGreaterThan(0)
    expect(summary.byModel[1].output_tokens_per_second).toBeNull()

    const scopedSummary = await queryTokenUsageSummary(
      "lifetime",
      nowMs,
      { apiKeyId: "key-a" },
      db,
    )
    expect(scopedSummary.totals.request_count).toBe(3)
    expect(scopedSummary.totals.costs).toEqual([
      createCost("CNY", 2_000_000),
      createCost("USD", 1_000_000),
    ])

    const daily = await queryTokenUsageDailySummary(
      "lifetime",
      nowMs,
      undefined,
      db,
    )
    expect(daily.days).toHaveLength(2)
    expect(daily.totals).toEqual(summary.totals)
    expect(daily.days[0].totals.total_tokens).toBe(150)
    expect(daily.days[1].totals.total_tokens).toBe(180)

    const eventsPage = await queryTokenUsageEventsPage(
      { page: 1, pageSize: 10, period: "lifetime" },
      nowMs,
      db,
    )
    expect(eventsPage.total).toBe(4)
    const singleEvent = eventsPage.items.find(
      (item) => item.request_id === "req-single",
    )
    const multiEvent = eventsPage.items.find(
      (item) => item.request_id === "req-multi",
    )
    const cancelledEvent = eventsPage.items.find(
      (item) => item.request_id === "req-cancel",
    )
    expect(singleEvent?.output_tokens_per_second).toBe(50)
    expect(multiEvent?.output_tokens_per_second).toBeNull()
    expect(cancelledEvent?.output_tokens_per_second).toBeNull()

    const sessionsPage = await queryTokenUsageSessionsPage(
      { page: 1, pageSize: 10, period: "lifetime" },
      nowMs,
      db,
    )
    expect(sessionsPage.total).toBe(2)
    expect(sessionsPage.items.map((item) => item.session_id)).toEqual([
      "sess-a",
      "sess-b",
    ])
  })
})

describe("api-key-quota-runtime and retention lifecycle", () => {
  test("persists and filters quota buckets by day/month/lifetime windows", async () => {
    const db = await createMemoryUsageDb()
    const oldMs = new Date(2026, 3, 10, 12, 0, 0, 0).getTime()
    const recentMs = new Date(2026, 5, 15, 12, 0, 0, 0).getTime()

    await writeTokenUsageEvent(
      makeEvent({
        api_key_cost_nanos: 1_000_000,
        api_key_id: "key-q",
        created_at_ms: oldMs,
      }),
      db,
    )
    await writeTokenUsageEvent(
      makeEvent({
        api_key_cost_nanos: 2_500_000,
        api_key_id: "key-q",
        created_at_ms: recentMs,
      }),
      db,
    )

    await persistApiKeyQuotas(db)
    const dayStartMs = new Date(2026, 5, 15, 0, 0, 0, 0).getTime()
    const monthStartMs = new Date(2026, 5, 1, 0, 0, 0, 0).getTime()
    const buckets = await readQuotaBuckets(dayStartMs, monthStartMs, db)

    expect(
      buckets.some(
        (b) => b.period === "lifetime" && b.used_cost_nanos === 3_500_000,
      ),
    ).toBe(true)
    expect(
      buckets.some(
        (b) => b.period === "month" && b.period_start_ms === monthStartMs,
      ),
    ).toBe(true)
    expect(
      buckets.some(
        (b) => b.period === "day" && b.period_start_ms === dayStartMs,
      ),
    ).toBe(true)
    expect(
      buckets.some((b) => b.period === "day" && b.period_start_ms < dayStartMs),
    ).toBe(false)
  })

  test("starts retention idempotently, flushes quotas via worker, and stops cleanly on close", async () => {
    process.env[DB_PATH_ENV] = ":memory:"
    await closeUsageStore()

    await startTokenUsageRetention()
    // Second call is an idempotent no-op.
    await startTokenUsageRetention()
    await flushApiKeyQuotas()
    expect(await pruneTokenUsageEvents()).toBe(0)

    await closeUsageStore()
  })

  test("serializes InlineUsageWorker operations, propagates errors, drains idle, and rejects after terminate", async () => {
    const order: Array<string> = []
    let terminated = false
    const gate = Promise.withResolvers<void>()

    const handlers = {
      ...usageDatabaseOperations,
      flushApiKeyQuotas: async () => {
        order.push("first-start")
        await gate.promise
        order.push("first-end")
      },
      pruneTokenUsageEvents: () => {
        order.push("second-error")
        return Promise.reject(new Error("prune boom"))
      },
      closeUsageDatabase: () => {
        order.push("third-after-error")
        return Promise.resolve()
      },
    } satisfies UsageDatabaseHandlers

    const inlineWorker = new InlineUsageWorker({
      handlers,
      onTerminate: () => {
        terminated = true
      },
    })

    expect(inlineWorker.failed).toBe(false)
    const first = inlineWorker.execute("flushApiKeyQuotas")
    const second = inlineWorker.execute("pruneTokenUsageEvents", 0)
    const third = inlineWorker.execute("closeUsageDatabase")
    const idlePromise = inlineWorker.waitForIdle()

    gate.resolve()
    await first
    let secondError: unknown
    try {
      await second
    } catch (error) {
      secondError = error
    }
    expect(secondError).toBeInstanceOf(Error)
    expect((secondError as Error).message).toBe("prune boom")
    await third
    await idlePromise
    expect(order).toEqual([
      "first-start",
      "first-end",
      "second-error",
      "third-after-error",
    ])
    expect(inlineWorker.failed).toBe(false)

    await inlineWorker.terminate()
    expect(terminated).toBe(true)
    expect(inlineWorker.failed).toBe(true)

    let afterTerminateError: unknown
    try {
      await inlineWorker.execute("flushApiKeyQuotas")
    } catch (error) {
      afterTerminateError = error
    }
    expect(afterTerminateError).toBeInstanceOf(Error)
    expect((afterTerminateError as Error).message).toBe(
      "SQLite inline usage worker terminated",
    )
  })

  test("switches between inline and real worker transports cleanly via runtime env", async () => {
    const previousInline = process.env.COPILOT_API_SQLITE_INLINE
    try {
      process.env[DB_PATH_ENV] = ":memory:"
      process.env.COPILOT_API_SQLITE_INLINE = "1"
      await closeUsageStore()

      const inline = getUsageWorker()
      expect(inline).toBeInstanceOf(InlineUsageWorker)
      expect(isUsageWorkerFailed()).toBe(false)
      await inline.execute("flushApiKeyQuotas")
      expect(await inline.execute("readQuotaBuckets", 0, 0)).toEqual([])
      await closeUsageStore()

      // Closing clears the inline DB path so worker-only getUsageDb stays guarded.
      let guardedError: unknown
      try {
        await getUsageDb()
      } catch (error) {
        guardedError = error
      }
      expect(guardedError).toBeInstanceOf(Error)
      try {
        await closeUsageDatabase()
      } catch {
        // Clear cached rejection on tokenUsageDbStore.
      }

      process.env.COPILOT_API_SQLITE_INLINE = "0"
      const realWorker = getUsageWorker()
      expect(realWorker).not.toBeInstanceOf(InlineUsageWorker)
      expect(await realWorker.execute("readQuotaBuckets", 0, 0)).toEqual([])
      await closeUsageStore()
    } finally {
      await closeUsageStore()
      if (previousInline === undefined)
        Reflect.deleteProperty(process.env, "COPILOT_API_SQLITE_INLINE")
      else process.env.COPILOT_API_SQLITE_INLINE = previousInline
    }
  })

  test("restarts a failed usage worker with crash-loop backoff and resets after healthy uptime", async () => {
    const previousInline = process.env.COPILOT_API_SQLITE_INLINE
    const previousNow = usageRuntimeDependencies.now
    let now = 100_000
    usageRuntimeDependencies.now = () => now

    try {
      process.env[DB_PATH_ENV] = ":memory:"
      process.env.COPILOT_API_SQLITE_INLINE = "1"
      await closeUsageStore()

      const first = getUsageWorker()
      expect(isUsageWorkerFailed()).toBe(false)

      // First failure restarts immediately.
      await first.terminate()
      expect(isUsageWorkerFailed()).toBe(true)

      now += 100
      const second = getUsageWorker()
      expect(second).not.toBe(first)
      expect(isUsageWorkerFailed()).toBe(false)
      expect(await second.execute("readQuotaBuckets", 0, 0)).toEqual([])

      // Second rapid failure stays in 1s backoff window without respawning.
      await second.terminate()
      now += 500
      expect(getUsageWorker()).toBe(second)
      expect(isUsageWorkerFailed()).toBe(true)

      // Once backoff elapses, a third worker spawns and backoff doubles to 2s.
      now += 500
      const third = getUsageWorker()
      expect(third).not.toBe(second)
      expect(isUsageWorkerFailed()).toBe(false)

      await third.terminate()
      now += 1_500
      expect(getUsageWorker()).toBe(third)

      now += 500
      const fourth = getUsageWorker()
      expect(fourth).not.toBe(third)

      // After surviving past the 30s healthy window, backoff resets to 1s.
      now += 35_000
      await fourth.terminate()
      const fifth = getUsageWorker()
      expect(fifth).not.toBe(fourth)
      expect(await fifth.execute("readQuotaBuckets", 0, 0)).toEqual([])

      // Closing an already-failed worker cleans up cleanly without rejecting.
      await fifth.terminate()
      await closeUsageStore()
      expect(isUsageWorkerFailed()).toBe(false)
    } finally {
      usageRuntimeDependencies.now = previousNow
      await closeUsageStore()
      if (previousInline === undefined)
        Reflect.deleteProperty(process.env, "COPILOT_API_SQLITE_INLINE")
      else process.env.COPILOT_API_SQLITE_INLINE = previousInline
    }
  })

  test("normalizes Error and non-Error worker error events in UsageWorker", async () => {
    const stringWorker = new UsageWorker(":memory:")
    const errorWorker = new UsageWorker(":memory:")
    try {
      const stringEmitter = (
        stringWorker as unknown as {
          worker: { emit: (event: string, value: unknown) => boolean }
        }
      ).worker
      stringEmitter.emit("error", "worker exploded")
      expect(stringWorker.failed).toBe(true)
      let stringErr: unknown
      try {
        await stringWorker.execute("flushApiKeyQuotas")
      } catch (error) {
        stringErr = error
      }
      expect(stringErr).toBeInstanceOf(Error)
      expect((stringErr as Error).message).toBe("worker exploded")

      const realError = new Error("native crash")
      const errorEmitter = (
        errorWorker as unknown as {
          worker: { emit: (event: string, value: unknown) => boolean }
        }
      ).worker
      errorEmitter.emit("error", realError)
      expect(errorWorker.failed).toBe(true)
      let caughtRealError: unknown
      try {
        await errorWorker.execute("flushApiKeyQuotas")
      } catch (error) {
        caughtRealError = error
      }
      expect(caughtRealError).toBe(realError)
    } finally {
      await stringWorker.terminate()
      await errorWorker.terminate()
    }
  })
})

test("PG reports and failed writes do not block unrelated operations or idle cleanup", async () => {
  const report = Promise.withResolvers<void>()
  const charge = Promise.withResolvers<boolean>()
  const calls: Array<string> = []
  const worker = new InlineUsageWorker({
    postgres: true,
    handlers: {
      ...usageDatabaseOperations,
      getTokenUsageSummary: async () => {
        calls.push("summary")
        await report.promise
        return createEmptySummary("today")
      },
      writeTokenUsageEvent: () => charge.promise,
      readQuotaBuckets: (_day, _month, id) => {
        calls.push(Array.isArray(id) ? id.join(",") : (id ?? "all"))
        return Promise.resolve([])
      },
      checkUsageDatabase: () => {
        calls.push("health")
        return Promise.resolve()
      },
    },
  })
  const summary = worker.execute("getTokenUsageSummary", "today", Date.now())
  const write = worker.execute(
    "writeTokenUsageEvent",
    makeEvent({ api_key_id: "one" }),
  )
  const same = worker.execute("readQuotaBuckets", 0, 0, "one")
  const all = worker.execute("readQuotaBuckets", 0, 0)
  const subset = worker.execute("readQuotaBuckets", 0, 0, ["one", "two"])
  await worker.execute("readQuotaBuckets", 0, 0, ["two", "three"])
  await worker.execute("readQuotaBuckets", 0, 0, "two")
  await worker.execute("checkUsageDatabase")
  expect(calls).toEqual(["summary", "two,three", "two", "health"])
  const idle = worker.waitForIdle().then(() => calls.push("idle"))
  charge.reject(new Error("lock timeout"))
  await expect(write).rejects.toThrow("lock timeout")
  await Promise.all([same, all, subset])
  expect(calls).toEqual([
    "summary",
    "two,three",
    "two",
    "health",
    "one",
    "all",
    "one,two",
  ])
  report.resolve()
  await Promise.all([summary, idle])
  expect(calls.at(-1)).toBe("idle")
})

test("PG keeps video settlement behind job creation and lets other jobs proceed", async () => {
  const gate = Promise.withResolvers<void>()
  const calls: Array<string> = []
  const worker = new InlineUsageWorker({
    postgres: true,
    handlers: {
      ...usageDatabaseOperations,
      saveVideoUsageJob: () => gate.promise,
      writeTokenUsageEvent: () => {
        calls.push("settle")
        return Promise.resolve(true)
      },
      getVideoUsageJob: (_, id) => {
        calls.push(id)
        return Promise.resolve(undefined)
      },
      getDueVideoUsageJobs: () => {
        calls.push("poll")
        return Promise.resolve([])
      },
    },
  })
  const saved = worker.execute("saveVideoUsageJob", {
    provider_name: "xai",
    request_id: "first",
    api_key_id: "key",
    api_key_name: null,
    model: "video",
    trace_id: "trace",
    session_id: "",
  })
  const settled = worker.execute(
    "writeTokenUsageEvent",
    makeEvent({
      endpoint: "videos_generations",
      provider_name: "xai",
      upstream_request_id: "first",
    }),
  )
  const first = worker.execute("getVideoUsageJob", "xai", "first")
  const due = worker.execute("getDueVideoUsageJobs", "xai", Date.now(), 5)
  await worker.execute("getVideoUsageJob", "xai", "other")
  expect(calls).toEqual(["other"])
  gate.resolve()
  await Promise.all([saved, settled, first, due])
  expect(calls).toEqual(["other", "settle", "first", "poll"])
})

test("PG orders overlapping attachment batches without blocking other images or routing", async () => {
  const gate = Promise.withResolvers<void>()
  const calls: string[] = []
  const worker = new InlineUsageWorker({
    postgres: true,
    handlers: {
      ...usageDatabaseOperations,
      saveCopilotChatAttachments: () => gate.promise,
      deleteCopilotChatAttachments: () => {
        calls.push("delete")
        return Promise.resolve()
      },
      readCopilotChatAttachments: (account, hashes) => {
        calls.push(account + hashes.join())
        return Promise.resolve([])
      },
      readUpstreamQuotaCooldowns: () => Promise.resolve([]),
      resolveOAuthSessionAccount: () => Promise.resolve({ accountId: "ok" }),
    },
  })
  const image = (hash: string) => ({ hash, url: "https://fixture.invalid" })
  const saved = worker.execute("saveCopilotChatAttachments", "a", [
    image("1"),
    image("2"),
  ])
  const deleted = worker.execute("deleteCopilotChatAttachments", "a", [
    image("2"),
    image("3"),
  ])
  const read = (account: string, hash: string) =>
    worker.execute("readCopilotChatAttachments", account, [hash])
  const overlapping = read("a", "3")
  await Promise.all([
    read("a", "4"),
    read("b", "2"),
    worker.execute("readUpstreamQuotaCooldowns", "p", {}, 0),
    worker.execute("resolveOAuthSessionAccount", "p", "k", "s", ["ok"], {}, 0),
  ])
  expect(calls).toEqual(["a4", "b2"])
  gate.resolve()
  await Promise.all([saved, deleted, overlapping])
  expect(calls).toEqual(["a4", "b2", "delete", "a3"])
})

test("PG routes after provider cooldown writes and orders only matching sessions", async () => {
  const cooldown = Promise.withResolvers<void>()
  const binding = Promise.withResolvers<{ accountId: string }>()
  const calls: string[] = []
  const worker = new InlineUsageWorker({
    postgres: true,
    handlers: {
      ...usageDatabaseOperations,
      writeUpstreamQuotaCooldown: () => cooldown.promise,
      readUpstreamQuotaCooldowns: (provider) => {
        calls.push(provider)
        return Promise.resolve([])
      },
      resolveOAuthSessionAccount: (_provider, _key, _session, [id]) => {
        calls.push(id)
        return id === "first" ?
            binding.promise
          : Promise.resolve({ accountId: id })
      },
    },
  })
  const resolve = (key: string, session: string | undefined, id: string) =>
    worker.execute("resolveOAuthSessionAccount", "p", key, session, [id], {}, 0)
  const write = worker.execute(
    "writeUpstreamQuotaCooldown",
    "p",
    "cred",
    {},
    100,
    0,
  )
  const read = worker.execute(
    "readUpstreamQuotaCooldowns",
    "p",
    { model: "m" },
    0,
  )
  const first = resolve("key", "s", "first")
  const next = resolve("key", "s", "next")
  await worker.execute("readUpstreamQuotaCooldowns", "other", {}, 0)
  expect(calls).toEqual(["other"])
  cooldown.resolve()
  await Promise.all([
    write,
    read,
    resolve("key", "t", "second"),
    resolve("key2", "s", "third"),
    resolve("key", undefined, "unbound"),
  ])
  expect(calls).toContain("first")
  expect(calls).toContain("p")
  expect(calls).not.toContain("next")
  binding.reject(new Error("failed binding"))
  await expect(first).rejects.toThrow("failed binding")
  await next
  expect(calls.at(-1)).toBe("next")
})
