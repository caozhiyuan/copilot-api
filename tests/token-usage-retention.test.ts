import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"

import { resolveTokenUsageRetentionDays } from "@copilot-api/runtime/config/config-store"
import {
  closeUsageStore,
  getTokenUsageEventsPage,
  pruneTokenUsageEvents,
  recordTokenUsageEvent,
} from "~/lib/token-usage"
import { getUsageWorker } from "~/lib/token-usage/runtime"

const DB_PATH_ENV = "COPILOT_API_SQLITE_DB_PATH"
const DAY_MS = 24 * 60 * 60 * 1000
const nowMs = Date.parse("2026-06-15T00:00:00.000Z")

beforeEach(async () => {
  process.env[DB_PATH_ENV] = ":memory:"
  await closeUsageStore()
})

afterEach(async () => {
  setSystemTime()
  await closeUsageStore()
  Reflect.deleteProperty(process.env, DB_PATH_ENV)
})

test("unset token usage retention keeps every row", async () => {
  expect(resolveTokenUsageRetentionDays(undefined)).toBeNull()
  expect(resolveTokenUsageRetentionDays(null)).toBeNull()
  expect(resolveTokenUsageRetentionDays("")).toBeNull()
  expect(resolveTokenUsageRetentionDays(0)).toBeNull()
  expect(resolveTokenUsageRetentionDays(-2)).toBeNull()
  expect(resolveTokenUsageRetentionDays(1.5)).toBeNull()
  expect(resolveTokenUsageRetentionDays(30)).toBe(30)

  recordAt(nowMs - 40 * DAY_MS, "old-model")
  recordAt(nowMs - DAY_MS, "recent-model")
  await saveAttachmentAt(nowMs - 40 * DAY_MS, "old-hash")
  await saveAttachmentAt(nowMs - DAY_MS, "recent-hash")
  setSystemTime(new Date(nowMs))

  expect(await pruneTokenUsageEvents({ nowMs, retentionDays: null })).toBe(0)
  expect(await models()).toEqual(["old-model", "recent-model"])
  expect(await attachmentHashes(["old-hash", "recent-hash"])).toEqual([
    "old-hash",
    "recent-hash",
  ])
})

test("set token usage retention deletes old rows and keeps recent rows", async () => {
  recordAt(nowMs - 40 * DAY_MS, "old-model")
  recordAt(nowMs - DAY_MS, "recent-model")
  recordAt(nowMs - 30 * DAY_MS, "boundary-model")
  await saveAttachmentAt(nowMs - 40 * DAY_MS, "old-hash")
  await saveAttachmentAt(nowMs - DAY_MS, "recent-hash")
  await saveAttachmentAt(nowMs - 30 * DAY_MS, "boundary-hash")
  setSystemTime(new Date(nowMs))

  expect(await pruneTokenUsageEvents({ nowMs, retentionDays: 30 })).toBe(1)
  expect(await models()).toEqual(["boundary-model", "recent-model"])
  expect(
    await attachmentHashes(["old-hash", "boundary-hash", "recent-hash"]),
  ).toEqual(["boundary-hash", "recent-hash"])
})

function recordAt(createdAtMs: number, model: string): void {
  setSystemTime(new Date(createdAtMs))
  recordTokenUsageEvent({
    endpoint: "responses",
    input_tokens: 2,
    model,
    output_tokens: 1,
    source: "copilot",
  })
}

async function saveAttachmentAt(
  updatedAtMs: number,
  hash: string,
): Promise<void> {
  setSystemTime(new Date(updatedAtMs))
  await getUsageWorker().execute("saveCopilotChatAttachments", "account:1", [
    { hash, url: `https://github.com/github-copilot/chat/attachments/${hash}` },
  ])
}

async function attachmentHashes(hashes: Array<string>): Promise<Array<string>> {
  const rows = await getUsageWorker().execute(
    "readCopilotChatAttachments",
    "account:1",
    hashes,
  )
  return rows.map(({ hash }) => hash).sort()
}

async function models(): Promise<Array<string>> {
  const page = await getTokenUsageEventsPage({
    page: 1,
    pageSize: 10,
    period: "lifetime",
  })
  return page.items.map((item) => item.model).sort()
}
