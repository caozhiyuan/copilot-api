import * as pgConfig from "@copilot-api/runtime/config/postgres-config-store"
import {
  startSharedConfig,
  stopSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import consola from "consola"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { withCredentialFileLock } from "@copilot-api/runtime/auth/credential-store"
import { readProviderOAuthRevision } from "@copilot-api/runtime/auth/provider-oauth-revision"
import {
  buildProviderModelOptions,
  loadProviderModelOptions,
} from "@copilot-api/runtime/catalog/provider-model-options"
import {
  invalidateConfigCache,
  reloadConfig,
} from "@copilot-api/runtime/config"
import * as copilotRuntime from "~/services/copilot/runtime"
import type { ProviderManagementConfig } from "@copilot-api/core/types/provider-management"
import {
  appendGatewayLog,
  attachConsolaLogBuffer,
  clearGatewayLogs,
  getGatewayLogs,
  MAX_GATEWAY_LOG_ENTRIES,
  resetGatewayLogsForTest,
} from "~/lib/logs/server-log-buffer"
import { state } from "@copilot-api/runtime/state"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { getUsageWorker } from "~/lib/token-usage/runtime"
import { getApiKeyQuotaAdmission } from "~/lib/auth/api-key-quota-runtime"
import { closeUsageStore } from "~/lib/token-usage/store"
import { createServer } from "~/server"

const originalPaths = {
  APP_DIR: PATHS.APP_DIR,
  CONFIG_PATH: PATHS.CONFIG_PATH,
  GITHUB_TOKEN_PATH: PATHS.GITHUB_TOKEN_PATH,
}
const originalGitHubToken = state.githubToken
const originalModels = state.models
const originalConsolaLevel = consola.level
const originalSqliteDbPath = process.env.COPILOT_API_SQLITE_DB_PATH

let tempDir = ""

function writeConfig(config: Record<string, unknown>): void {
  fs.writeFileSync(PATHS.CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`)
  invalidateConfigCache()
  reloadConfig()
}

beforeEach(async () => {
  await closeUsageStore().catch(() => {})
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-admin-console-"))
  PATHS.APP_DIR = tempDir
  PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
  PATHS.GITHUB_TOKEN_PATH = path.join(tempDir, "github_token")
  process.env.COPILOT_API_SQLITE_DB_PATH = path.join(tempDir, "usage.sqlite")
  state.githubToken = undefined
  state.models = undefined
  resetGatewayLogsForTest()
})

afterEach(async () => {
  await closeUsageStore().catch(() => {})
  PATHS.APP_DIR = originalPaths.APP_DIR
  PATHS.CONFIG_PATH = originalPaths.CONFIG_PATH
  PATHS.GITHUB_TOKEN_PATH = originalPaths.GITHUB_TOKEN_PATH
  if (originalSqliteDbPath === undefined) {
    delete process.env.COPILOT_API_SQLITE_DB_PATH
  } else {
    process.env.COPILOT_API_SQLITE_DB_PATH = originalSqliteDbPath
  }
  consola.level = originalConsolaLevel
  state.githubToken = originalGitHubToken
  state.models = originalModels
  invalidateConfigCache()
  resetGatewayLogsForTest()
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true })
    tempDir = ""
  }
})

describe("admin console APIs", () => {
  test("reads PG quotas once per admin request and scopes single-key admission", async () => {
    const first = {
      id: "one",
      key: "first",
      quota: { period: "lifetime", amount: 5 },
    } as const
    const config = { auth: { adminApiKey: "admin-key" } }
    const listClientKeys = mock(() =>
      Promise.resolve([first, { id: "two", key: "second" }]),
    )
    const unexpected = () => {
      throw new Error("unexpected shared config operation")
    }
    const store = spyOn(pgConfig, "createPostgresConfigStore").mockReturnValue({
      read: unexpected,
      readIfChanged: () => Promise.resolve({ config, revision: 1 }),
      listClientKeys,
      listClientKeyOptions: mock(() =>
        Promise.resolve({ items: [], hasMore: false }),
      ),
      listClientKeysPage: mock(() =>
        Promise.resolve({ items: [], total: 0, usedCurrencies: [] }),
      ),
      listClientKeysByIds: mock((ids: Array<string>) =>
        Promise.resolve(ids.includes(first.id) ? [first] : []),
      ),
      fingerprintClientKey: unexpected,
      lookupClientKey: unexpected,
      findActiveClientKey: unexpected,
      hasClientKeys: unexpected,
      upsertClientKey: unexpected,
      deleteClientKey: unexpected,
      writeWithClientKeys: unexpected,
      provision: unexpected,
      write: unexpected,
      close: () => Promise.resolve(),
    })
    const previous = process.env.COPILOT_API_POSTGRES_URL
    process.env.COPILOT_API_POSTGRES_URL = "postgres://localhost/unused"
    const read = spyOn(getUsageWorker(), "execute")
    try {
      await startSharedConfig()
      const buckets = [
        {
          api_key_id: "one",
          period: "lifetime",
          period_start_ms: 0,
          used_cost_nanos: 2_000_000_000,
        },
        {
          api_key_id: "two",
          period: "lifetime",
          period_start_ms: 0,
          used_cost_nanos: 1_000_000_000,
        },
      ] as const
      read
        .mockResolvedValueOnce([...buckets])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
      const app = createServer()
      const rotation = await app.request("/admin/api-keys/admin-key-rotation", {
        headers: { "x-api-key": "admin-key" },
      })
      expect(rotation.status).toBe(204)
      expect(rotation.headers.get("cache-control")).toBe("no-store")
      const settings = await app.request("/admin/api-keys/server-keys", {
        headers: { "x-api-key": "admin-key" },
      })
      expect(await settings.json()).toMatchObject({ apiKeys: [] })
      const options = await app.request("/admin/api-keys/options", {
        headers: { "x-api-key": "admin-key" },
      })
      expect(await options.json()).toEqual({ items: [], hasMore: false })
      expect(listClientKeys).not.toHaveBeenCalled()
      const request = () =>
        app.request("/admin/api-keys/usage", {
          headers: { "x-api-key": "admin-key" },
        })
      expect(await (await request()).json()).toMatchObject([
        { id: "one", usedAmount: 2, remainingAmount: 3 },
        { id: "two", usedAmount: 1, remainingAmount: null },
      ])
      expect(read).toHaveBeenCalledTimes(1)
      expect(listClientKeys).toHaveBeenCalledTimes(1)
      expect(read.mock.calls[0][3]).toBeUndefined()
      expect(await (await request()).json()).toMatchObject([
        { id: "one", usedAmount: 0, remainingAmount: 5 },
        { id: "two", usedAmount: 0 },
      ])
      await getApiKeyQuotaAdmission(first)
      expect(read).toHaveBeenCalledTimes(3)
      expect(listClientKeys).toHaveBeenCalledTimes(2)
      expect(read.mock.calls[2][3]).toBe("one")
      read.mockResolvedValueOnce([buckets[0]])
      const pageUsage = await app.request("/admin/api-keys/usage", {
        method: "POST",
        headers: {
          "x-api-key": "admin-key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ids: ["one", "one"] }),
      })
      expect(await pageUsage.json()).toMatchObject([
        { id: "one", usedAmount: 2 },
      ])
      expect(listClientKeys).toHaveBeenCalledTimes(2)
      expect(read.mock.calls[3][3]).toEqual(["one"])
    } finally {
      read.mockRestore()
      await stopSharedConfig()
      store.mockRestore()
      if (previous === undefined)
        Reflect.deleteProperty(process.env, "COPILOT_API_POSTGRES_URL")
      else process.env.COPILOT_API_POSTGRES_URL = previous
    }
  })

  test("fails closed on /admin/status without admin key and succeeds with valid key", async () => {
    writeConfig({
      auth: {
        apiKeyConfigs: [{ id: "client-1", key: "sk-client-1", enabled: true }],
      },
    })
    const app = createServer({ port: 4242, networkExposed: true })

    // No adminApiKey configured -> fail closed even if client key is supplied.
    const noAdminRes = await app.request("/admin/status", {
      headers: { "x-api-key": "sk-client-1" },
    })
    expect(noAdminRes.status).toBe(401)

    writeConfig({
      auth: {
        adminApiKey: "admin-secret",
        apiKeyConfigs: [{ id: "client-1", key: "sk-client-1", enabled: true }],
      },
    })

    const missingKeyRes = await app.request("/admin/status")
    expect(missingKeyRes.status).toBe(401)

    const wrongKeyRes = await app.request("/admin/status", {
      headers: { "x-api-key": "wrong-secret" },
    })
    expect(wrongKeyRes.status).toBe(401)

    const okRes = await app.request("/admin/status", {
      headers: { "x-api-key": "admin-secret" },
    })
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("cache-control")).toBe("no-store")
    expect(await okRes.json()).toEqual({
      ok: true,
      running: true,
      port: 4242,
      networkExposed: true,
      auth: {
        enabled: true,
        headerName: "x-api-key",
        headerValue: "sk-client-1",
      },
    })

    // Also verifies disabled auth state when no active client API keys exist.
    writeConfig({
      auth: {
        adminApiKey: "admin-secret",
        apiKeyConfigs: [],
      },
    })
    const noClientKeyRes = await app.request("/admin/status", {
      headers: { "x-api-key": "admin-secret" },
    })
    expect(noClientKeyRes.status).toBe(200)
    expect(((await noClientKeyRes.json()) as { auth: unknown }).auth).toEqual({
      enabled: false,
    })
  })

  test("pages and searches client key names without exposing unrelated credentials", async () => {
    const keys = Array.from({ length: 23 }, (_, i) => ({
      id: "team-" + String(i).padStart(2, "0"),
      name: i < 22 ? "Weekend%_" : "Special",
      key: "fixture-bearer-" + String(i).padStart(2, "0"),
      ...(i === 22 ?
        { quota: { period: "day", amount: 5, currency: "EUR" } }
      : {}),
    })).reverse()
    writeConfig({
      auth: { adminApiKey: "admin-secret", apiKeyConfigs: keys },
      exchangeRates: { EUR: 0.95 },
    })
    const app = createServer()
    const headers = {
      "x-api-key": "admin-secret",
      "content-type": "application/json",
    }
    const list = "/admin/api-keys"
    const get = (url: string) => app.request(list + url, { headers })
    const post = (ids: unknown) =>
      app.request(list + "/usage", {
        method: "POST",
        headers,
        body: JSON.stringify({ ids }),
      })
    expect((await app.request(list + "/options")).status).toBe(401)
    expect(await (await get("/options")).json()).toEqual({
      items: [...keys]
        .reverse()
        .slice(0, 20)
        .map(({ id, name }) => ({ id, name })),
      hasMore: true,
    })
    expect(
      await (
        await get(
          "/options?after=team-19&name=WEEKEND%25_&limit=2&activeOnly=true",
        )
      ).json(),
    ).toEqual({
      items: [
        { id: "team-20", name: "Weekend%_" },
        { id: "team-21", name: "Weekend%_" },
      ],
      hasMore: false,
    })
    for (const invalid of [
      "limit=101",
      "limit=0",
      "limit=1.5",
      "after=!!",
      "activeOnly=no",
    ]) {
      expect((await get("/options?" + invalid)).status).toBe(400)
    }
    expect((await app.request(list + "/page")).status).toBe(401)
    const response = await get("/page")
    expect(response.status).toBe(200)
    const first = (await response.json()) as {
      total: number
      items: Array<{ id: string }>
      usedCurrencies: string[]
    }
    expect(first.total).toBe(23)
    expect(first.items).toHaveLength(20)
    expect(first.items[0]?.id).toBe("team-00")
    expect(first.items[0]).not.toHaveProperty("key")
    expect(first.usedCurrencies).toContain("EUR")
    const filtered = await (
      await get("/page?page=2&pageSize=20&name=WEEKEND%25_")
    ).json()
    expect(filtered).toMatchObject({
      total: 22,
      items: [{ id: "team-20" }, { id: "team-21" }],
      usedCurrencies: ["EUR"],
    })
    expect(await (await get("/page?page=10")).json()).toMatchObject({
      total: 23,
      items: [],
    })
    expect(await (await get("/page?name=fixture-bearer")).json()).toMatchObject(
      { total: 0, items: [] },
    )
    for (const query of [
      "page=0",
      "page=2.5",
      "pageSize=10000",
      "name=" + "a".repeat(513),
    ]) {
      expect((await get("/page?" + query)).status).toBe(400)
    }
    expect((await get("/page?pageSize=50")).status).toBe(200)
    expect((await get("/page?pageSize=100")).status).toBe(200)
    expect((await app.request(list + "/item/team-02")).status).toBe(401)
    const reveal = await get("/item/team-02")
    expect(reveal.headers.get("Cache-Control")).toBe("no-store")
    expect(await reveal.json()).toMatchObject({ key: "fixture-bearer-02" })
    expect((await get("/item/missing")).status).toBe(404)
    expect(
      await (await post(["team-01", "unknown", "team-01"])).json(),
    ).toMatchObject([{ id: "team-01" }])
    expect(await (await post([])).json()).toEqual([])
    expect((await post(Array<string>(101).fill("id"))).status).toBe(400)
    expect((await post(["bad id"])).status).toBe(400)
    const minimal = { ...headers, Prefer: "return=minimal" }
    expect(
      await (
        await app.request(list, {
          method: "PUT",
          headers: minimal,
          body: JSON.stringify({
            id: "added",
            key: "fixture-new",
            name: "extra",
          }),
        })
      ).json(),
    ).toEqual([])
    expect(await (await get("/item/added")).json()).toMatchObject({
      name: "extra",
    })
    expect(
      await (
        await app.request(list + "/added", {
          method: "DELETE",
          headers: minimal,
        })
      ).json(),
    ).toEqual([])
    expect((await get("/item/added")).status).toBe(404)
    expect(await (await get("")).json()).toHaveLength(23)
  })

  test("manages API keys and server keys via /admin/api-keys", async () => {
    writeConfig({
      auth: {
        adminApiKey: "admin-secret",
        apiKeyConfigs: [],
      },
    })
    const app = createServer()
    const headers = {
      "x-api-key": "admin-secret",
      "content-type": "application/json",
    }

    const rotation = "/admin/api-keys/admin-key-rotation"
    expect((await app.request(rotation)).status).toBe(401)
    const probe = await app.request(rotation, { headers })
    expect(probe.status).toBe(200)
    expect(await probe.json()).toEqual({ supported: false })
    expect(probe.headers.get("cache-control")).toBe("no-store")
    const sharedOnly = await app.request(rotation, {
      method: "POST",
      headers: { ...headers, Origin: "http://localhost" },
      body: JSON.stringify({ currentKey: "admin-secret", newKey: "unused" }),
    })
    expect(sharedOnly.status).toBe(404)

    const listEmpty = await app.request("/admin/api-keys", { headers })
    expect(listEmpty.status).toBe(200)
    expect(await listEmpty.json()).toEqual([])

    const invalidJson = await app.request("/admin/api-keys", {
      method: "PUT",
      headers,
      body: "{bad-json",
    })
    expect(invalidJson.status).toBe(400)

    const invalidBody = await app.request("/admin/api-keys", {
      method: "PUT",
      headers,
      body: JSON.stringify({ id: "bad id!", key: "" }),
    })
    expect(invalidBody.status).toBe(400)

    const createRes = await app.request("/admin/api-keys", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        id: "team-a",
        key: "sk-team-a",
        name: "Team A",
        enabled: true,
        quota: { period: "month", amount: 25 },
      }),
    })
    expect(createRes.status).toBe(200)
    const created = (await createRes.json()) as Array<{
      id: string
      key: string
      name?: string
    }>
    expect(created).toHaveLength(1)
    expect(created[0]?.id).toBe("team-a")

    const usageRes = await app.request("/admin/api-keys/usage", { headers })
    expect(usageRes.status).toBe(200)
    expect(await usageRes.json()).toHaveLength(1)

    const serverKeysGet = await app.request("/admin/api-keys/server-keys", {
      headers,
    })
    expect(serverKeysGet.status).toBe(200)
    expect(await serverKeysGet.json()).toEqual({
      apiKeys: ["sk-team-a"],
      adminApiKey: "admin-secret",
    })

    const badServerKeysJson = await app.request("/admin/api-keys/server-keys", {
      method: "PUT",
      headers,
      body: "not-json",
    })
    expect(badServerKeysJson.status).toBe(400)

    const badServerKeysSchema = await app.request(
      "/admin/api-keys/server-keys",
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ isolateApiKeyUsage: "yes" }),
      },
    )
    expect(badServerKeysSchema.status).toBe(400)

    const updateServerKeys = await app.request("/admin/api-keys/server-keys", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        isolateApiKeyUsage: true,
        apiKeys: [" sk-team-a ", "sk-team-b", "sk-team-a"],
        adminApiKey: "admin-secret-2",
        exchangeRates: { CNY: 7.2, GBP: 0.79 },
      }),
    })
    expect(updateServerKeys.status).toBe(200)
    expect(await updateServerKeys.json()).toEqual({
      apiKeys: ["sk-team-a", "sk-team-b"],
      adminApiKey: "admin-secret-2",
      isolateApiKeyUsage: true,
      exchangeRates: { CNY: 7.2, GBP: 0.79 },
    })

    const nextHeaders = {
      "x-api-key": "admin-secret-2",
      "content-type": "application/json",
    }
    const retained = await app.request("/admin/api-keys/item/team-a", {
      headers: nextHeaders,
    })
    expect(await retained.json()).toMatchObject({
      key: "sk-team-a",
      name: "Team A",
      quota: { period: "month", amount: 25 },
    })

    const badRateRes = await app.request("/admin/api-keys/server-keys", {
      method: "PUT",
      headers: nextHeaders,
      body: JSON.stringify({ exchangeRates: { CNY: 0 } }),
    })
    expect(badRateRes.status).toBe(400)

    const unconfiguredKeyRes = await app.request("/admin/api-keys", {
      method: "PUT",
      headers: nextHeaders,
      body: JSON.stringify({
        id: "team-chf",
        key: "sk-team-chf",
        quota: { period: "month", amount: 50, currency: "CHF" },
      }),
    })
    expect(unconfiguredKeyRes.status).toBe(400)

    const configuredKeyRes = await app.request("/admin/api-keys", {
      method: "PUT",
      headers: nextHeaders,
      body: JSON.stringify({
        id: "team-gbp",
        key: "sk-team-gbp",
        quota: { period: "month", amount: 50, currency: "GBP" },
      }),
    })
    expect(configuredKeyRes.status).toBe(200)

    // Removing a currency still referenced by a key's spending limit returns 400.
    const removeInUseRateRes = await app.request(
      "/admin/api-keys/server-keys",
      {
        method: "PUT",
        headers: nextHeaders,
        body: JSON.stringify({ exchangeRates: null }),
      },
    )
    expect(removeInUseRateRes.status).toBe(400)

    await app.request("/admin/api-keys/team-gbp", {
      method: "DELETE",
      headers: nextHeaders,
    })

    const clearRateRes = await app.request("/admin/api-keys/server-keys", {
      method: "PUT",
      headers: nextHeaders,
      body: JSON.stringify({ exchangeRates: null }),
    })
    expect(clearRateRes.status).toBe(200)
    expect(await clearRateRes.json()).toEqual({
      apiKeys: ["sk-team-a", "sk-team-b"],
      adminApiKey: "admin-secret-2",
      isolateApiKeyUsage: true,
    })

    const deleteRes = await app.request("/admin/api-keys/team-a", {
      method: "DELETE",
      headers: nextHeaders,
    })
    expect(deleteRes.status).toBe(200)
    const remaining = (await deleteRes.json()) as Array<{ id: string }>
    expect(remaining.some((item) => item.id === "team-a")).toBe(false)

    // Clearing adminApiKey via null triggers reloadConfig() to rotate/regenerate a new key.
    const clearAdminRes = await app.request("/admin/api-keys/server-keys", {
      method: "PUT",
      headers: nextHeaders,
      body: JSON.stringify({ adminApiKey: null }),
    })
    expect(clearAdminRes.status).toBe(200)
    expect(clearAdminRes.headers.get("cache-control")).toBe("no-store")
    const rotatedKey = ((await clearAdminRes.json()) as { adminApiKey: string })
      .adminApiKey
    expect(rotatedKey).toMatch(/^[a-f0-9]{64}$/)
    expect(rotatedKey).not.toBe("admin-secret-2")

    // Duplicate key value under a different id returns 400.
    const dupRes = await app.request("/admin/api-keys", {
      method: "PUT",
      headers: {
        "x-api-key": rotatedKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "dup-id", key: "sk-team-b" }),
    })
    expect(dupRes.status).toBe(400)
  })

  test("reads, updates providers and fetches provider model options", async () => {
    writeConfig({
      auth: { adminApiKey: "admin-secret" },
      providers: {
        dashscope: {
          type: "openai-compatible",
          enabled: true,
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode",
          apiKey: "sk-dash",
          models: { "qwen-plus": {} },
        },
      },
    })
    const app = createServer()
    const headers = {
      "x-api-key": "admin-secret",
      "content-type": "application/json",
    }

    // Without GitHub token, github-copilot is omitted.
    const getWithoutCopilot = await app.request("/admin/providers", { headers })
    expect(getWithoutCopilot.status).toBe(200)
    const listWithoutCopilot =
      (await getWithoutCopilot.json()) as ProviderManagementConfig
    expect(listWithoutCopilot.providers.map((p) => p.name)).toEqual([
      "dashscope",
    ])
    expect(listWithoutCopilot.providers[0]?.apiKeyStrategy).toBe("failover")

    // With GitHub token, github-copilot is included.
    state.githubToken = "gho_test"
    const getWithCopilot = await app.request("/admin/providers", { headers })
    expect(getWithCopilot.status).toBe(200)
    const listWithCopilot =
      (await getWithCopilot.json()) as ProviderManagementConfig
    expect(listWithCopilot.providers.map((p) => p.name)).toContain(
      "github-copilot",
    )
    expect(
      listWithCopilot.providers.find((p) => p.name === "github-copilot")
        ?.accountStrategy,
    ).toBe("default")

    const invalidJson = await app.request("/admin/providers", {
      method: "PUT",
      headers,
      body: "{bad",
    })
    expect(invalidJson.status).toBe(400)

    const unknownProvider = await app.request("/admin/providers", {
      method: "PUT",
      headers,
      body: JSON.stringify({ providers: { nonexistent: { enabled: true } } }),
    })
    expect(unknownProvider.status).toBe(400)

    const updateRes = await app.request("/admin/providers", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        providers: {
          "github-copilot": {
            enabled: false,
            accountStrategy: "session-balanced",
          },
          dashscope: {
            enabled: false,
            agentsModels: ["qwen-plus"],
            apiKeyStrategy: "session-balanced",
          },
        },
      }),
    })
    expect(updateRes.status).toBe(200)
    const updated = (await updateRes.json()) as ProviderManagementConfig
    const copilot = updated.providers.find((p) => p.name === "github-copilot")
    expect(copilot?.enabled).toBe(false)
    expect(copilot?.accountStrategy).toBe("session-balanced")
    const dash = updated.providers.find((p) => p.name === "dashscope")
    expect(dash?.enabled).toBe(false)
    expect(dash?.agentsModels).toEqual(["qwen-plus"])
    expect(dash?.apiKeyStrategy).toBe("session-balanced")
    expect(JSON.stringify(updated)).not.toContain("sk-dash")

    const optionsRes = await app.request("/admin/providers/model-options", {
      headers,
    })
    expect(optionsRes.status).toBe(200)
    const modelOptions = (await optionsRes.json()) as Record<
      string,
      Array<string>
    >
    expect(modelOptions.dashscope).toContain("qwen-plus")

    const directOptions = buildProviderModelOptions({
      providers: {
        dashscope: {
          type: "openai-compatible",
          models: { "qwen-max": {} },
        },
      },
    })
    expect(directOptions.dashscope).toContain("qwen-max")
    expect(await loadProviderModelOptions()).toHaveProperty("dashscope")
  })

  test("deletes disabled providers via DELETE /admin/providers/:name and enforces guards", async () => {
    writeConfig({
      auth: { adminApiKey: "admin-secret" },
      providers: {
        "github-copilot": { enabled: false },
        dashscope: {
          type: "openai-compatible",
          enabled: true,
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode",
          apiKey: "sk-dash",
        },
        deepseek: {
          type: "anthropic",
          enabled: false,
          baseUrl: "https://api.deepseek.com/anthropic",
          apiKey: "sk-ds",
        },
      },
    })
    const app = createServer()
    const headers = { "x-api-key": "admin-secret" }

    // Externally managed CLI token marks github-copilot as non-removable.
    state.githubToken = "gho_cli"
    state.githubTokenSource = "cli"
    const getWithCli = await app.request("/admin/providers", { headers })
    expect(getWithCli.status).toBe(200)
    const cliList = (await getWithCli.json()) as ProviderManagementConfig
    expect(
      cliList.providers.find((p) => p.name === "github-copilot")?.removable,
    ).toBe(false)

    const deleteCliCopilot = await app.request(
      "/admin/providers/github-copilot",
      { method: "DELETE", headers },
    )
    expect(deleteCliCopilot.status).toBe(400)

    // File-backed github-copilot can be deleted while disabled if other providers remain.
    state.githubToken = "gho_file"
    state.githubTokenSource = "file"
    fs.writeFileSync(PATHS.GITHUB_TOKEN_PATH, "gho_file")

    // Enabled provider cannot be deleted.
    const deleteEnabled = await app.request("/admin/providers/dashscope", {
      method: "DELETE",
      headers,
    })
    expect(deleteEnabled.status).toBe(400)

    // Disabled deepseek can be deleted.
    const deleteDeepseek = await app.request("/admin/providers/deepseek", {
      method: "DELETE",
      headers,
    })
    expect(deleteDeepseek.status).toBe(200)
    const afterDeepseek =
      (await deleteDeepseek.json()) as ProviderManagementConfig
    expect(afterDeepseek.providers.map((p) => p.name)).toEqual([
      "github-copilot",
      "dashscope",
    ])

    // Disabled file-backed github-copilot can be deleted while dashscope remains.
    const deleteCopilot = await app.request("/admin/providers/github-copilot", {
      method: "DELETE",
      headers,
    })
    expect(deleteCopilot.status).toBe(200)
    const afterCopilot =
      (await deleteCopilot.json()) as ProviderManagementConfig
    expect(afterCopilot.providers.map((p) => p.name)).toEqual(["dashscope"])
    expect(state.githubToken).toBeUndefined()

    // Last remaining provider cannot be deleted even after disabling it.
    writeConfig({
      auth: { adminApiKey: "admin-secret" },
      providers: {
        dashscope: {
          type: "openai-compatible",
          enabled: false,
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode",
          apiKey: "sk-dash",
        },
      },
    })
    const deleteLast = await app.request("/admin/providers/dashscope", {
      method: "DELETE",
      headers,
    })
    expect(deleteLast.status).toBe(400)
  })

  test("rejects stale provider saves and deletes before cleaning credentials", async () => {
    writeConfig({
      auth: { adminApiKey: "admin-secret" },
      providers: {
        "github-copilot": { enabled: false },
        codex: { enabled: false, authType: "oauth2" },
        deepseek: {
          type: "anthropic",
          baseUrl: "https://api.deepseek.com/anthropic",
          apiKey: "sk-ds",
        },
      },
    })
    const app = createServer()
    const headers = {
      "x-api-key": "admin-secret",
      "content-type": "application/json",
    }
    const { revision } = (await (
      await app.request("/admin/providers", { headers })
    ).json()) as ProviderManagementConfig
    expect(revision).toMatch(/^[a-f0-9]{64}$/)
    const update = (agentsModels: Array<string>) =>
      app.request("/admin/providers", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          revision,
          providers: { deepseek: { agentsModels } },
        }),
      })

    expect((await update(["model-a"])).status).toBe(200)
    expect((await update(["model-b"])).status).toBe(409)
    expect(
      (
        await app.request(`/admin/providers/codex?revision=${revision}`, {
          method: "DELETE",
          headers,
        })
      ).status,
    ).toBe(409)
    expect(
      (
        await app.request("/admin/providers/codex?revision=invalid", {
          method: "DELETE",
          headers,
        })
      ).status,
    ).toBe(400)
    expect(readProviderOAuthRevision("codex")).toBeNull()

    const current = (await (
      await app.request("/admin/providers", { headers })
    ).json()) as ProviderManagementConfig
    expect(current.revision).not.toBe(revision)
    expect(
      current.providers.find(({ name }) => name === "deepseek")?.agentsModels,
    ).toEqual(["model-a"])
    expect(current.providers.some(({ name }) => name === "codex")).toBe(true)
    expect(
      (
        await app.request(
          `/admin/providers/codex?revision=${current.revision}`,
          {
            method: "DELETE",
            headers,
          },
        )
      ).status,
    ).toBe(200)
  })

  test("serializes provider saves with deletion while credentials are being cleared", async () => {
    writeConfig({
      auth: { adminApiKey: "admin-secret" },
      providers: {
        "github-copilot": { enabled: false },
        codex: { enabled: false, authType: "oauth2" },
        deepseek: {
          type: "anthropic",
          baseUrl: "https://api.deepseek.com/anthropic",
          apiKey: "sk-ds",
        },
      },
    })
    const app = createServer()
    const headers = {
      "x-api-key": "admin-secret",
      "content-type": "application/json",
    }
    const locked = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const heldLock = withCredentialFileLock(
      `${PATHS.CODEX_CREDENTIAL_PATH}.accounts`,
      async () => {
        locked.resolve()
        await release.promise
      },
    )
    await locked.promise

    const removal = app.request("/admin/providers/codex", {
      method: "DELETE",
      headers,
    })
    let update: Promise<Response> | undefined
    let keysUpdate: Promise<Response> | undefined
    try {
      for (
        let attempt = 0;
        attempt < 100 && !readProviderOAuthRevision("codex");
        attempt++
      ) {
        await Bun.sleep(10)
      }
      expect(readProviderOAuthRevision("codex")).toBeTruthy()
      const updateRequest = Promise.resolve(
        app.request("/admin/providers", {
          method: "PUT",
          headers,
          body: JSON.stringify({
            providers: { deepseek: { agentsModels: ["model-b"] } },
          }),
        }),
      )
      update = updateRequest
      const keysRequest = Promise.resolve(
        app.request("/admin/api-keys/server-keys", {
          method: "PUT",
          headers,
          body: JSON.stringify({ isolateApiKeyUsage: true }),
        }),
      )
      keysUpdate = keysRequest
      expect(
        await Promise.race([
          updateRequest.then(() => "saved"),
          keysRequest.then(() => "saved"),
          Bun.sleep(40).then(() => "waiting"),
        ]),
      ).toBe("waiting")
    } finally {
      release.resolve()
      await Promise.all([heldLock, removal, update, keysUpdate])
    }

    expect((await removal).status).toBe(200)
    expect((await update)?.status).toBe(200)
    expect((await keysUpdate)?.status).toBe(200)
    const keys = await app.request("/admin/api-keys/server-keys", { headers })
    expect(await keys.json()).toMatchObject({ isolateApiKeyUsage: true })
    const current = (await (
      await app.request("/admin/providers", { headers })
    ).json()) as ProviderManagementConfig
    expect(current.providers.some(({ name }) => name === "codex")).toBe(false)
    expect(
      current.providers.find(({ name }) => name === "deepseek")?.agentsModels,
    ).toEqual(["model-b"])
  })

  test("re-enabling disabled github-copilot via PUT /admin/providers restarts Copilot runtime", async () => {
    writeConfig({
      auth: { adminApiKey: "admin-secret" },
      providers: {
        "github-copilot": { enabled: false },
      },
    })
    state.githubToken = "gho_test"
    state.githubTokenSource = "cli"
    state.copilotToken = "existing-copilot-token"
    state.models = { object: "list", data: [] }

    const setupSpy = spyOn(
      copilotRuntime,
      "setupCopilotRuntime",
    ).mockResolvedValue(undefined)
    try {
      const app = createServer()
      const res = await app.request("/admin/providers", {
        method: "PUT",
        headers: {
          "x-api-key": "admin-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          providers: { "github-copilot": { enabled: true } },
        }),
      })
      expect(res.status).toBe(200)
      expect(setupSpy).toHaveBeenCalledTimes(1)
    } finally {
      setupSpy.mockRestore()
    }
  })

  test("reads, reloads, maps, saves, validates conflicts, and applies config documents", async () => {
    writeConfig({
      auth: { adminApiKey: "admin-secret" },
      useMessagesApi: true,
    })
    const app = createServer()
    const headers = {
      "x-api-key": "admin-secret",
      "content-type": "application/json",
    }

    const reloadRes = await app.request("/admin/config/reload", {
      method: "POST",
      headers,
    })
    expect(reloadRes.status).toBe(200)
    expect(await reloadRes.json()).toMatchObject({ reloaded: true })

    const getMappingsRes = await app.request("/admin/config/model-mappings", {
      headers,
    })
    expect(getMappingsRes.status).toBe(200)

    const badMappingsRes = await app.request("/admin/config/model-mappings", {
      method: "POST",
      headers,
      body: JSON.stringify({ modelMappings: "invalid" }),
    })
    expect(badMappingsRes.status).toBe(400)

    const saveMappingsRes = await app.request("/admin/config/model-mappings", {
      method: "POST",
      headers,
      body: JSON.stringify({ modelMappings: { "alias-a": "gpt-4o" } }),
    })
    expect(saveMappingsRes.status).toBe(200)
    expect(
      (
        (await saveMappingsRes.json()) as {
          modelMappings: Record<string, string>
        }
      ).modelMappings["alias-a"],
    ).toBe("gpt-4o")

    const getDocRes = await app.request("/admin/config/document", { headers })
    expect(getDocRes.status).toBe(200)
    const doc = (await getDocRes.json()) as {
      content: string
      revision: string
      defaultContent: string
    }
    expect(doc.revision).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.parse(doc.content)).toMatchObject({ useMessagesApi: true })

    // Invalid JSON body yields typed validation error.
    const badJsonRes = await app.request("/admin/config/document", {
      method: "POST",
      headers,
      body: "{bad",
    })
    expect(badJsonRes.status).toBe(200)
    expect(await badJsonRes.json()).toEqual({
      error: { code: "validation", message: "Invalid config update." },
    })

    // Valid save updates file and returns new revision.
    const nextContent = JSON.stringify(
      {
        auth: { adminApiKey: "admin-secret" },
        useMessagesApi: false,
      },
      null,
      2,
    )
    const saveRes = await app.request("/admin/config/document", {
      method: "POST",
      headers,
      body: JSON.stringify({ content: nextContent, revision: doc.revision }),
    })
    expect(saveRes.status).toBe(200)
    const saved = (await saveRes.json()) as {
      saved: boolean
      applied: boolean
      revision: string
      content: string
    }
    expect(saved.saved).toBe(true)
    expect(saved.applied).toBe(true)
    expect(saved.revision).not.toBe(doc.revision)

    // Saving again with stale revision produces typed conflict error.
    const conflictRes = await app.request("/admin/config/document", {
      method: "POST",
      headers,
      body: JSON.stringify({ content: nextContent, revision: doc.revision }),
    })
    expect(await conflictRes.json()).toEqual({
      error: { code: "conflict" },
    })

    // Apply with valid revision succeeds; invalid revision or invalid JSON returns validation error.
    const applyOk = await app.request("/admin/config/document/apply", {
      method: "POST",
      headers,
      body: JSON.stringify({ revision: saved.revision }),
    })
    expect(((await applyOk.json()) as { applied: boolean }).applied).toBe(true)

    const applyInvalid = await app.request("/admin/config/document/apply", {
      method: "POST",
      headers,
      body: JSON.stringify({ revision: "bad" }),
    })
    expect(await applyInvalid.json()).toEqual({
      error: { code: "validation", message: "Invalid config revision." },
    })

    const applyBadJson = await app.request("/admin/config/document/apply", {
      method: "POST",
      headers,
      body: "{bad",
    })
    expect(await applyBadJson.json()).toEqual({
      error: { code: "validation", message: "Invalid config revision." },
    })
  })

  test("serves gateway logs and supports incremental polling and clearing", async () => {
    writeConfig({ auth: { adminApiKey: "admin-secret" } })
    const app = createServer()
    const headers = { "x-api-key": "admin-secret" }

    expect(appendGatewayLog("   ")).toBeNull()
    const first = appendGatewayLog("server started")
    const second = appendGatewayLog("request completed\n")
    expect(first?.sequence).toBe(1)
    expect(second?.sequence).toBe(2)

    // Issue a non-logs request to verify Hono access logs are forwarded without self-logging /admin/logs.
    await app.request("/admin/status", { headers })

    const allRes = await app.request("/admin/logs", { headers })
    expect(allRes.status).toBe(200)
    expect(allRes.headers.get("cache-control")).toBe("no-store")
    const instanceId = allRes.headers.get("x-gateway-instance-id")
    expect(instanceId).toBeTruthy()
    const allLogs = (await allRes.json()) as Array<{
      sequence: number
      text: string
    }>
    expect(allLogs.some((entry) => entry.text === "server started\n")).toBe(
      true,
    )
    expect(allLogs.some((entry) => entry.text === "request completed\n")).toBe(
      true,
    )
    expect(
      allLogs.some((entry) => entry.text.includes("GET /admin/status")),
    ).toBe(true)
    expect(allLogs.some((entry) => entry.text.includes("/admin/logs"))).toBe(
      false,
    )

    const sinceRes = await app.request("/admin/logs?since=1", { headers })
    expect(sinceRes.status).toBe(200)
    expect(sinceRes.headers.get("x-gateway-instance-id")).toBe(instanceId)
    const sinceLogs = (await sinceRes.json()) as Array<{ sequence: number }>
    expect(sinceLogs.every((entry) => entry.sequence > 1)).toBe(true)

    const clearRes = await app.request("/admin/logs", {
      method: "DELETE",
      headers,
    })
    expect(clearRes.status).toBe(200)
    expect(clearRes.headers.get("x-gateway-instance-id")).toBe(instanceId)
    const cleared = (await clearRes.json()) as { watermark: number }
    expect(cleared.watermark).toBeGreaterThanOrEqual(2)
    expect(getGatewayLogs()).toEqual([])

    // Verify buffer cap drops older entries.
    for (let i = 0; i < MAX_GATEWAY_LOG_ENTRIES + 5; i += 1) {
      appendGatewayLog(`line-${i}`)
    }
    expect(getGatewayLogs()).toHaveLength(MAX_GATEWAY_LOG_ENTRIES)
    expect(clearGatewayLogs()).toBeGreaterThan(MAX_GATEWAY_LOG_ENTRIES)

    // Consola reporter forwards messages into the buffer.
    consola.level = 3
    attachConsolaLogBuffer()
    attachConsolaLogBuffer()
    const circular: Record<string, unknown> = {}
    circular.self = circular
    consola.info(
      "hello console buffer",
      { ok: true },
      new Error("boom"),
      circular,
    )
    expect(
      getGatewayLogs().some(
        (entry) =>
          entry.text.includes("hello console buffer")
          && entry.text.includes("boom"),
      ),
    ).toBe(true)

    resetGatewayLogsForTest()
    const restarted = await app.request("/admin/logs", { headers })
    expect(restarted.headers.get("x-gateway-instance-id")).not.toBe(instanceId)
    expect(await restarted.json()).toEqual([])
  })

  test("allows /admin/models with Admin Key even when client keys are enabled", async () => {
    writeConfig({
      auth: {
        adminApiKey: "admin-secret",
        apiKeyConfigs: [{ id: "client-1", key: "sk-client-1", enabled: true }],
      },
    })
    state.models = {
      object: "list",
      data: [
        {
          id: "gpt-4o",
          name: "GPT-4o",
          vendor: "Azure OpenAI",
          version: "gpt-4o",
          model_picker_enabled: true,
          preview: false,
          object: "model",
          policy: { state: "enabled", terms: "" },
          capabilities: {
            family: "gpt-4o",
            limits: {},
            object: "model_capabilities",
            supports: {},
            tokenizer: "o200k_base",
            type: "chat",
          },
        },
      ],
    }
    const app = createServer()

    const unauth = await app.request("/admin/models")
    expect(unauth.status).toBe(401)

    const ok = await app.request("/admin/models", {
      headers: { "x-api-key": "admin-secret" },
    })
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { data: Array<{ id: string }> }
    expect(body.data.some((m) => m.id === "gpt-4o")).toBe(true)
  })
})
