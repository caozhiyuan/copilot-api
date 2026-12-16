import { afterEach, expect, test } from "bun:test"
import { Hono } from "hono"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { apiKeyPolicyMiddleware } from "~/lib/auth/api-key-policy"
import {
  createAuthMiddleware,
  getConfiguredAdminApiKeys,
  getConfiguredApiKeys,
} from "~/lib/auth/request-auth"
import {
  getConfig,
  invalidateConfigCache,
  removeConfiguredApiKey,
  resolveMappedModel,
  upsertConfiguredApiKey,
} from "@copilot-api/runtime/config"
import { forwardError } from "~/lib/http/error"
import {
  requestContext,
  setPluginRequestActualModel,
} from "~/lib/http/request-context"
import { traceIdMiddleware } from "~/lib/http/trace"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"
import { closeUsageStore, recordTokenUsageEvent } from "~/lib/token-usage"
import {
  getApiKeyQuotaUsage,
  pruneTokenUsageEvents,
} from "~/lib/token-usage/store"
import { tokenUsageRoute } from "~/routes/token-usage/route"

const originalPaths = { ...PATHS }
const originalDbPath = process.env.COPILOT_API_SQLITE_DB_PATH

afterEach(async () => {
  await closeUsageStore().catch(() => {})
  Object.assign(PATHS, originalPaths)
  if (originalDbPath === undefined)
    Reflect.deleteProperty(process.env, "COPILOT_API_SQLITE_DB_PATH")
  else process.env.COPILOT_API_SQLITE_DB_PATH = originalDbPath
  invalidateConfigCache()
})

test.each(["default", "explicit"] as const)(
  "managed key policies (%s)",
  async (source) => {
    const home = fs.mkdtempSync(
      path.join(os.tmpdir(), "copilot-key-management-"),
    )
    try {
      const config = {
        auth: {
          isolateApiKeyUsage: true,
          apiKeys: ["old-a", "legacy-only"],
          apiKeyConfigs: [
            {
              id: "a",
              key: "old-a",
              name: "Alice",
              allowedModels: ["codex/gpt-good"],
              quota: { period: "lifetime", amount: 10 },
            },
            {
              id: "b",
              key: "key-b",
              name: "Bob",
              quota: { period: "month", amount: 100 },
            },
            { id: "off", key: "disabled", enabled: false },
            {
              id: "expired",
              key: "expired",
              expiresAt: "2000-01-01T00:00:00Z",
            },
          ],
          adminApiKey: "admin",
        },
        providers: {
          codex: {
            type: "openai-responses",
            baseUrl: "https://example.com",
            apiKey: "unused",
            pricingCurrency: "USD",
            models: {
              "gpt-good": { pricing: { input: 1_000_000, output: 2 } },
            },
          },
        },
        modelMappings: { alias: "codex/gpt-good" },
      }
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config))
      await closeUsageStore()
      reconfigurePaths({ homeDir: home, oauthApp: "", enterpriseUrl: "" })
      process.env.COPILOT_API_SQLITE_DB_PATH = path.join(home, "usage.sqlite")
      invalidateConfigCache()

      const app = new Hono()
      app.onError((error, c) => forwardError(c, error))
      app.use("*", traceIdMiddleware)
      app.use(
        "*",
        createAuthMiddleware({
          ...(source === "explicit" ?
            { getApiKeys: getConfiguredApiKeys }
          : {}),
          allowUnauthenticatedPaths: [],
          shouldSkipPath: (requestPath) => requestPath.startsWith("/admin/"),
        }),
      )
      app.use(
        "/admin/*",
        createAuthMiddleware({
          getApiKeys: getConfiguredAdminApiKeys,
          allowWhenNoApiKeys: false,
          allowUnauthenticatedPaths: [],
        }),
      )
      app.use("*", apiKeyPolicyMiddleware)
      app.get("/models", (c) =>
        c.json({
          data: [{ id: "alias" }, { id: "codex/not-allowed" }],
          object: "list",
        }),
      )
      app.post("/responses", async (c) => {
        const payload = await c.req.json<{ model: string; tokens?: number }>()
        const target = resolveMappedModel(payload.model)
        const parts = target.split("/")
        setPluginRequestActualModel(parts.slice(1).join("/"), parts[0])
        const usage = {
          source: "provider" as const,
          providerName: "codex",
          endpoint: "responses" as const,
          model: parts.slice(1).join("/"),
          input_tokens: payload.tokens ?? 10,
          pricing: config.providers.codex.models["gpt-good"].pricing,
          upstreamRequestId: "up-" + requestContext.getStore()!.traceId,
        }
        recordTokenUsageEvent(usage)
        recordTokenUsageEvent(usage)
        return c.json({ ok: true })
      })
      app.route("/token-usage", tokenUsageRoute)
      app.route("/admin/token-usage", tokenUsageRoute)
      app.get("/usage/:provider", (c) => c.json({ available: true }))
      app.get("/usage", (c) => c.json({ available: true }))

      const call = (
        key: string,
        url: string,
        payload?: Record<string, unknown>,
      ) =>
        app.request(url, {
          headers: {
            "x-api-key": key,
            ...(payload ? { "content-type": "application/json" } : {}),
          },
          ...(payload ? { method: "POST", body: JSON.stringify(payload) } : {}),
        })

      expect([
        (await call("disabled", "/models")).status,
        (await call("expired", "/models")).status,
        (await call("legacy-only", "/models")).status,
      ]).toEqual([401, 401, 401])

      const forbidden = await call("old-a", "/responses", {
        model: "codex/not-allowed",
      })
      const forbiddenBody = (await forbidden.json()) as {
        error?: { code?: string }
      }
      expect({
        status: forbidden.status,
        code: forbiddenBody.error?.code,
      }).toEqual({
        status: 403,
        code: "model_not_allowed",
      })

      const models = (await (await call("old-a", "/models")).json()) as {
        data: Array<{ id: string }>
      }
      expect(models.data).toEqual([
        { id: "alias" },
        { id: "codex/not-allowed" },
      ])

      expect(
        (await call("key-b", "/responses", { model: "codex/no-price" })).status,
      ).toBe(403)
      expect([
        (await call("old-a", "/responses", { model: "alias" })).status,
        (await call("old-a", "/responses", { model: "alias" })).status,
        (
          await call("key-b", "/responses", {
            model: "codex/gpt-good",
            tokens: 5,
          })
        ).status,
      ]).toEqual([200, 429, 200])

      recordTokenUsageEvent({
        source: "provider",
        providerName: "codex",
        endpoint: "responses",
        model: "gpt-good",
        input_tokens: 2,
        traceId: "old-history",
      })

      const own = (await (
        await call("old-a", "/token-usage?period=lifetime&api_key_id=b")
      ).json()) as { totals: { total_tokens: number; request_count: number } }
      expect(own.totals.total_tokens).toBe(10)
      expect(own.totals.request_count).toBe(1)

      const events = (await (
        await call("old-a", "/token-usage/events?period=lifetime")
      ).json()) as {
        items: Array<{
          api_key_id: string
          api_key_name: string
          user_id: string
        }>
      }
      expect(events.items[0]).toMatchObject({
        api_key_id: "a",
        api_key_name: "Alice",
        user_id: "codex",
      })

      const daily = (await (
        await call("old-a", "/token-usage/daily?period=lifetime")
      ).json()) as { totals: { total_tokens: number } }
      expect(daily.totals.total_tokens).toBe(10)

      const sessions = (await (
        await call("old-a", "/token-usage/sessions?period=lifetime")
      ).json()) as { items: Array<{ total_tokens: number }> }
      expect(sessions.items[0]?.total_tokens).toBe(10)

      const global = (await (
        await call("admin", "/admin/token-usage?period=lifetime")
      ).json()) as { totals: { total_tokens: number } }
      expect(global.totals.total_tokens).toBe(17)

      const unattributed = (await (
        await call(
          "admin",
          "/admin/token-usage?period=lifetime&api_key_id=__unattributed__",
        )
      ).json()) as { totals: { total_tokens: number } }
      expect(unattributed.totals.total_tokens).toBe(2)

      const adminFiltered = (await (
        await call("admin", "/admin/token-usage?period=lifetime&api_key_id=b")
      ).json()) as { totals: { total_tokens: number } }
      expect(adminFiltered.totals.total_tokens).toBe(5)

      expect((await call("old-a", "/usage/codex")).status).toBe(403)
      expect((await call("old-a", "/usage")).status).toBe(403)
      expect(
        (await call("old-a", "/token-usage")).headers.get(
          "X-API-Key-Usage-Isolated",
        ),
      ).toBe("true")

      delete getConfig().auth!.isolateApiKeyUsage

      const shared = (await (
        await call("old-a", "/token-usage?period=lifetime&api_key_id=b")
      ).json()) as { totals: { total_tokens: number } }
      expect(shared.totals.total_tokens).toBe(17)

      const sharedDaily = (await (
        await call("old-a", "/token-usage/daily?period=lifetime")
      ).json()) as { totals: { total_tokens: number } }
      expect(sharedDaily.totals.total_tokens).toBe(17)

      const sharedEvents = (await (
        await call("old-a", "/token-usage/events?period=lifetime")
      ).json()) as { items: Array<{ api_key_id: string | null }> }
      expect(sharedEvents.items.map((item) => item.api_key_id).sort()).toEqual(
        ["a", "b", null].sort(),
      )

      const sharedSessions = (await (
        await call("old-a", "/token-usage/sessions?period=lifetime")
      ).json()) as { items: Array<{ total_tokens: number }> }
      expect(
        sharedSessions.items.reduce(
          (total, item) => total + item.total_tokens,
          0,
        ),
      ).toBe(17)

      expect((await call("old-a", "/usage/codex")).status).toBe(200)
      expect(
        (await call("old-a", "/token-usage")).headers.get(
          "X-API-Key-Usage-Isolated",
        ),
      ).toBe("false")

      getConfig().auth!.isolateApiKeyUsage = false
      const sharedExplicit = (await (
        await call("old-a", "/token-usage?period=lifetime")
      ).json()) as { totals: { total_tokens: number } }
      expect(sharedExplicit.totals.total_tokens).toBe(17)

      getConfig().auth!.isolateApiKeyUsage = true
      const key = getConfig().auth!.apiKeyConfigs!.find(
        (item) => item.id === "a",
      )!
      expect(await getApiKeyQuotaUsage(key)).toMatchObject({
        usedAmount: 10,
        remainingAmount: 0,
      })

      await closeUsageStore()
      expect((await getApiKeyQuotaUsage(key)).usedAmount).toBe(10)

      await pruneTokenUsageEvents({
        nowMs: Date.now() + 3 * 86_400_000,
        retentionDays: 1,
      })
      await closeUsageStore()
      expect((await getApiKeyQuotaUsage(key)).usedAmount).toBe(10)

      upsertConfiguredApiKey({ ...key, key: "rotated-a", name: "Renamed" })
      const rotatedOld = (await call("old-a", "/models")).status
      const rotatedNew = (await call("rotated-a", "/models")).status
      const rotatedQuota = await getApiKeyQuotaUsage({
        ...key,
        key: "rotated-a",
      })
      removeConfiguredApiKey("a")
      const deleted = (await call("rotated-a", "/models")).status
      const oldField = getConfig().auth!.apiKeys
      const legacyAfterDelete = (await call("old-a", "/models")).status

      expect([rotatedOld, rotatedNew, deleted, legacyAfterDelete]).toEqual([
        401, 200, 401, 401,
      ])
      expect(rotatedQuota.usedAmount).toBe(10)
      expect(oldField).toEqual(["old-a", "legacy-only"])
      await closeUsageStore()
    } finally {
      await closeUsageStore().catch(() => {})
      fs.rmSync(home, { recursive: true, force: true })
    }
  },
)
