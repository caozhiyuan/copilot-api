import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { Hono } from "hono"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { apiKeyPolicyMiddleware } from "~/lib/auth/api-key-policy"
import type { GatewayApiKeyConfig } from "@copilot-api/core/types/api-key"
import { invalidateConfigCache } from "@copilot-api/runtime/config/config-store"
import { forwardError } from "~/lib/http/error"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { requestContext } from "~/lib/http/request-context"
import { openSqliteDatabase } from "~/lib/storage/sqlite"
import { traceIdMiddleware } from "~/lib/http/trace"
import { recordTokenUsageEvent } from "~/lib/token-usage"
import {
  closeUsageStore,
  getApiKeyQuotaUsage,
  initializeApiKeyQuotas,
} from "~/lib/token-usage/store"

let home: string
let originalPath: string
let originalDb: string | undefined
beforeEach(async () => {
  await closeUsageStore()
  originalPath = PATHS.CONFIG_PATH
  originalDb = process.env.COPILOT_API_SQLITE_DB_PATH
  home = fs.mkdtempSync(path.join(os.tmpdir(), "api-key-policy-"))
  PATHS.CONFIG_PATH = path.join(home, "config.json")
  process.env.COPILOT_API_SQLITE_DB_PATH = path.join(home, "usage.sqlite")
  fs.writeFileSync(
    PATHS.CONFIG_PATH,
    JSON.stringify({ auth: { apiKeyConfigs: [] } }),
  )
  invalidateConfigCache()
})
afterEach(async () => {
  await closeUsageStore().catch(() => {})
  PATHS.CONFIG_PATH = originalPath
  if (originalDb === undefined) delete process.env.COPILOT_API_SQLITE_DB_PATH
  else process.env.COPILOT_API_SQLITE_DB_PATH = originalDb
  invalidateConfigCache()
  fs.rmSync(home, { recursive: true, force: true })
})
function app(key?: GatewayApiKeyConfig) {
  const gateway = new Hono()
  gateway.onError((error, c) => forwardError(c, error))
  gateway.use("*", traceIdMiddleware)
  gateway.use("*", async (_c, next) => {
    const context = requestContext.getStore()
    if (context) context.apiKey = key
    await next()
  })
  gateway.use("*", apiKeyPolicyMiddleware)
  gateway.get("/models", (c) => {
    c.header("etag", '"original-catalog"')
    return c.json({
      data: [{ id: "custom/permitted" }, { id: "custom/denied" }],
      object: "list",
    })
  })
  gateway.get("/custom/v1/models", (c) => {
    c.header("etag", '"provider-catalog"')
    return c.json({ models: [{ slug: "permitted" }, { slug: "denied" }] })
  })
  gateway.post("/responses", (c) => {
    recordTokenUsageEvent({
      source: "provider",
      providerName: "custom",
      endpoint: "responses",
      model: "permitted",
      input_tokens: 1,
      pricing: { input: 1_000_000 },
      pricingCurrency: "USD",
      cost: 0,
    })
    return c.json({ ok: true })
  })
  return gateway
}
test("returns full model catalogs and their headers for a restricted key", async () => {
  const gateway = app({
    id: "one",
    key: "key",
    allowedModels: ["custom/permitted"],
  })
  const catalog = await gateway.request("/models")
  expect(catalog.status).toBe(200)
  expect(catalog.headers.get("etag")).toBe('"original-catalog"')
  expect(await catalog.json()).toEqual({
    data: [{ id: "custom/permitted" }, { id: "custom/denied" }],
    object: "list",
  })
  const providerCatalog = await gateway.request("/custom/v1/models")
  expect(providerCatalog.status).toBe(200)
  expect(providerCatalog.headers.get("etag")).toBe('"provider-catalog"')
  expect(await providerCatalog.json()).toEqual({
    models: [{ slug: "permitted" }, { slug: "denied" }],
  })
})
test("settles actual tokens before admitting a later request", async () => {
  const gateway = app({
    id: "one",
    key: "key",
    quota: { period: "lifetime", amount: 2 },
  })
  expect((await gateway.request("/responses", { method: "POST" })).status).toBe(
    200,
  )
  expect((await gateway.request("/responses", { method: "POST" })).status).toBe(
    200,
  )
  const exhausted = await gateway.request("/responses", { method: "POST" })
  expect(exhausted.status).toBe(429)
  expect(exhausted.headers.get("Retry-After")).toBeNull()
  expect((await gateway.request("/models")).status).toBe(200)
})
function recordCharge(key: GatewayApiKeyConfig, upstreamRequestId: string) {
  recordTokenUsageEvent({
    source: "provider",
    providerName: "custom",
    endpoint: "responses",
    model: "permitted",
    apiKey: key,
    upstreamRequestId,
    input_tokens: 1,
    pricing: { input: 1_000_000 },
    pricingCurrency: "USD",
  })
}

test("restores active quotas and reloads a past period if the clock moves back", async () => {
  const key: GatewayApiKeyConfig = {
    id: "one",
    key: "key",
    quota: { period: "day", amount: 2 },
  }
  const monthKey: GatewayApiKeyConfig = {
    ...key,
    quota: { period: "month", amount: 2 },
  }
  const january = new Date(2026, 0, 31, 12)
  const february = new Date(2026, 1, 1, 12)
  try {
    setSystemTime(january)
    recordCharge(key, "january")
    setSystemTime(february)
    recordCharge(key, "february")
    await closeUsageStore()

    expect((await getApiKeyQuotaUsage(key)).usedAmount).toBe(1)
    expect((await getApiKeyQuotaUsage(monthKey)).usedAmount).toBe(1)
    expect(
      (await getApiKeyQuotaUsage({ id: key.id, key: key.key })).usedAmount,
    ).toBe(2)
    setSystemTime(january)
    expect((await getApiKeyQuotaUsage(key)).usedAmount).toBe(1)
    expect((await getApiKeyQuotaUsage(monthKey)).usedAmount).toBe(1)
    setSystemTime(february)
    expect((await getApiKeyQuotaUsage(key)).usedAmount).toBe(1)
  } finally {
    setSystemTime()
  }
})

test("admits requests with available balance while a SQLite write is blocked", async () => {
  const previousInline = process.env.COPILOT_API_SQLITE_INLINE
  process.env.COPILOT_API_SQLITE_INLINE = "0"
  try {
    const roomy: GatewayApiKeyConfig = {
      id: "roomy",
      key: "roomy",
      quota: { period: "lifetime", amount: 5 },
    }
    const tight: GatewayApiKeyConfig = {
      id: "tight",
      key: "tight",
      quota: { period: "lifetime", amount: 1 },
    }
    await initializeApiKeyQuotas()
    const locker = await openSqliteDatabase(path.join(home, "usage.sqlite"))
    locker.exec("BEGIN IMMEDIATE")
    let locked = true
    const unlock = () => {
      if (!locked) return
      locker.exec("COMMIT")
      locked = false
    }

    recordCharge(roomy, "first")
    recordCharge(tight, "second")
    let tightSettled = false
    const tightResponse = Promise.resolve(
      app(tight).request("/responses", { method: "POST" }),
    ).then((response) => {
      tightSettled = true
      return response
    })
    const fallback = setTimeout(unlock, 1000)
    try {
      await Bun.sleep(30)
      const response = await app(roomy).request("/responses", {
        method: "POST",
      })
      expect(response.status).toBe(200)
      expect(locked).toBe(true)
      expect(tightSettled).toBe(false)
    } finally {
      clearTimeout(fallback)
      unlock()
      locker.close?.()
    }
    expect((await tightResponse).status).toBe(429)
    expect((await getApiKeyQuotaUsage(roomy)).usedAmount).toBe(2)
  } finally {
    await closeUsageStore()
    if (previousInline === undefined)
      delete process.env.COPILOT_API_SQLITE_INLINE
    else process.env.COPILOT_API_SQLITE_INLINE = previousInline
  }
})

test("checks the durable charge when a pending duplicate could exhaust a key", async () => {
  const key: GatewayApiKeyConfig = {
    id: "one",
    key: "key",
    quota: { period: "lifetime", amount: 2 },
  }
  recordCharge(key, "same-request")
  expect((await getApiKeyQuotaUsage(key)).usedAmount).toBe(1)
  recordCharge(key, "same-request")
  const gateway = app(key)
  expect((await gateway.request("/responses", { method: "POST" })).status).toBe(
    200,
  )
  expect((await gateway.request("/responses", { method: "POST" })).status).toBe(
    429,
  )
})

test("returns a reset delay for exhausted calendar quotas", async () => {
  const response = await app({
    id: "one",
    key: "key",
    quota: { period: "day", amount: 0 },
  }).request("/responses", { method: "POST" })
  expect(response.status).toBe(429)
  expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0)
})
test("requires quota persistence only for capped keys", async () => {
  process.env.COPILOT_API_SQLITE_DB_PATH = home
  const response = await app({
    id: "one",
    key: "key",
    quota: { period: "lifetime", amount: 1 },
  }).request("/responses", { method: "POST" })
  expect(response.status).toBe(503)
  const unlimited = await app({ id: "unlimited", key: "key" }).request(
    "/responses",
    { method: "POST" },
  )
  expect(unlimited.status).toBe(200)
})
test("preserves anonymous operation without key quotas", async () => {
  expect((await app().request("/responses", { method: "POST" })).status).toBe(
    200,
  )
})

test("enforces CNY, EUR, JPY and custom currency quotas using exchangeRates", async () => {
  fs.writeFileSync(
    PATHS.CONFIG_PATH,
    JSON.stringify({
      exchangeRates: { CNY: 7.2, GBP: 0.8 },
      auth: { apiKeyConfigs: [] },
    }),
  )
  invalidateConfigCache()

  const cnyKey: GatewayApiKeyConfig = {
    id: "cny-key",
    key: "key-cny",
    quota: { period: "lifetime", amount: 14.4, currency: "CNY" },
  }

  expect(await getApiKeyQuotaUsage(cnyKey)).toEqual({
    currency: "CNY",
    usedAmount: 0,
    remainingAmount: 14.4,
    resetsAt: null,
  })

  // Record a CNY-priced provider event (¥7.2 = $1 at 7.2 CNY/USD).
  recordTokenUsageEvent({
    apiKey: cnyKey,
    source: "provider",
    providerName: "deepseek",
    endpoint: "responses",
    model: "deepseek-chat",
    input_tokens: 1_000_000,
    pricingCurrency: "CNY",
    pricing: { input: 7.2, output: 0 },
  })

  const afterCnyCharge = await getApiKeyQuotaUsage(cnyKey)
  expect(afterCnyCharge.currency).toBe("CNY")
  expect(afterCnyCharge.usedAmount).toBeCloseTo(7.2, 6)
  expect(afterCnyCharge.remainingAmount).toBeCloseTo(7.2, 6)

  // Next request bills $1 USD (= ¥7.2 at 7.2 CNY/USD), exhausting ¥14.4.
  const gateway = app(cnyKey)
  expect((await gateway.request("/responses", { method: "POST" })).status).toBe(
    200,
  )
  const afterUsdCharge = await getApiKeyQuotaUsage(cnyKey)
  expect(afterUsdCharge.currency).toBe("CNY")
  expect(afterUsdCharge.usedAmount).toBeCloseTo(14.4, 6)
  expect(afterUsdCharge.remainingAmount).toBe(0)
  expect((await gateway.request("/responses", { method: "POST" })).status).toBe(
    429,
  )

  // Custom GBP key: £0.8 quota = $1 USD; 1 USD request exhausts it.
  const gbpKey: GatewayApiKeyConfig = {
    id: "gbp-key",
    key: "key-gbp",
    quota: { period: "lifetime", amount: 0.8, currency: "GBP" },
  }
  const gbpGateway = app(gbpKey)
  expect(
    (await gbpGateway.request("/responses", { method: "POST" })).status,
  ).toBe(200)
  expect(await getApiKeyQuotaUsage(gbpKey)).toEqual({
    currency: "GBP",
    usedAmount: 0.8,
    remainingAmount: 0,
    resetsAt: null,
  })
  expect(
    (await gbpGateway.request("/responses", { method: "POST" })).status,
  ).toBe(429)

  // Unconfigured currency fails closed with 503.
  const missingRateKey: GatewayApiKeyConfig = {
    id: "chf-key",
    key: "key-chf",
    quota: { period: "lifetime", amount: 10, currency: "CHF" },
  }
  expect(
    (await app(missingRateKey).request("/responses", { method: "POST" }))
      .status,
  ).toBe(503)
})

test("clamps overflowing non-USD usage conversion to a finite safe amount", async () => {
  fs.writeFileSync(
    PATHS.CONFIG_PATH,
    JSON.stringify({
      exchangeRates: { CNY: 10_000 },
      auth: { apiKeyConfigs: [] },
    }),
  )
  invalidateConfigCache()

  await initializeApiKeyQuotas()
  await closeUsageStore()

  const db = await openSqliteDatabase(process.env.COPILOT_API_SQLITE_DB_PATH!)
  try {
    db.prepare(
      "INSERT INTO api_key_quota_usage (api_key_id, period, period_start_ms, used_cost_nanos) VALUES (?, ?, ?, ?)",
    ).run("overflow-cny", "lifetime", 0, Number.MAX_SAFE_INTEGER)
  } finally {
    db.close?.()
  }

  const key: GatewayApiKeyConfig = {
    id: "overflow-cny",
    key: "key-overflow",
    quota: { period: "lifetime", amount: 100, currency: "CNY" },
  }
  const usage = await getApiKeyQuotaUsage(key)
  expect(usage.currency).toBe("CNY")
  expect(Number.isFinite(usage.usedAmount)).toBe(true)
  expect(usage.usedAmount).toBe(Number.MAX_SAFE_INTEGER / 1_000_000_000)
  expect(usage.remainingAmount).toBe(0)
})
