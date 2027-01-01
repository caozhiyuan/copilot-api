import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { Hono } from "hono"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import * as codexOAuth from "@copilot-api/runtime/auth/oauth/codex"
import { invalidateCodexRuntime } from "@copilot-api/runtime/auth/token"
import { findEndpointModel } from "~/lib/catalog/models"
import { installModelsDevCatalog } from "@copilot-api/runtime/catalog/models-dev-cache"
import {
  invalidateConfigCache,
  writeConfigToDisk,
  type AppConfig,
} from "@copilot-api/runtime/config"
import { requestContext } from "~/lib/http/request-context"
import {
  getCopilotSessionAccount,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import {
  hashSessionCandidate,
  UpstreamCooldownTracker,
  upstreamClientKeyAffinity,
} from "@copilot-api/runtime/providers/upstream-cooldown"
import {
  oauthQuotaCredential,
  observeHttpQuota,
  readQuotaCooldowns,
  setRequestUpstreamQuotaTarget,
} from "~/lib/providers/upstream-quota-cooldown"
import { state, type State } from "@copilot-api/runtime/state"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"
import { recordTokenUsageEvent } from "~/lib/token-usage"
import { closeUsageStore } from "~/lib/token-usage/runtime"
import { getTokenUsageEventsPage } from "~/lib/token-usage/store"
import { getVideoUsageJob } from "~/lib/video-settlement"
import { alphaSearchRoutes } from "~/routes/alpha-search/route"
import * as grokBuild from "~/lib/providers/grok-build"
import { adminUsageRoute, usageRoute } from "~/routes/usage/route"
import { imageRoutes } from "~/routes/images/route"
import { messageRoutes } from "~/routes/messages/route"
import { modelRoutes } from "~/routes/models/route"
import { providerAlphaSearchRoutes } from "~/routes/provider/alpha-search/route"
import { providerImageRoutes } from "~/routes/provider/images/route"
import { providerMessageRoutes } from "~/routes/provider/messages/route"
import { providerModelRoutes } from "~/routes/provider/models/route"
import { videoRoutes } from "~/routes/videos/route"
import {
  buildCodexRequestHeaders,
  forwardCodexResponses,
  getCodexRequestAuth,
  prepareCodexResponsesWebSocketRequest,
} from "~/services/codex/create-responses"
import { createChatCompletions } from "~/services/copilot/create-chat-completions"
import { forwardProviderResponses } from "~/services/providers/provider-proxy"
import { executeWithModelTargetFailover } from "~/services/upstream-failover"
import { settlePendingVideoUsage } from "~/services/xai/video-usage-settlement"

import { modelsDevProviderCatalogFixture } from "@copilot-api/runtime/testing/models-dev-catalog"

const originalPaths = { ...PATHS }
const originalDbPath = process.env.COPILOT_API_SQLITE_DB_PATH
let originalState: State
let directory: string

function mockFetch(
  handler: (...args: Parameters<typeof fetch>) => Promise<Response>,
) {
  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(handler, { preconnect: fetch.preconnect }),
  )
}

const providers = {
  "github-copilot": { accountStrategy: "session-balanced" },
  codex: {
    type: "openai-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    authType: "oauth2",
    accountId: "1",
    accountStrategy: "session-balanced",
  },
  xai: {
    type: "openai-responses",
    baseUrl: "https://api.x.ai",
    authType: "oauth2",
    accountId: "1",
    accountStrategy: "session-balanced",
  },
} satisfies AppConfig["providers"]

function setProviders(config: AppConfig["providers"] = providers): void {
  writeConfigToDisk({ providers: config })
  invalidateConfigCache()
}

function saveOAuthFixtures(
  filePath: string,
  provider: string,
  ids: Array<string>,
  expiredAccountId?: string,
) {
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      accounts: ids.map((accountId) => ({
        accountId,
        accessToken: `${provider}-access-${accountId}`,
        refreshToken: `${provider}-refresh-${accountId}`,
        expiresAt: accountId === expiredAccountId ? 0 : Date.now() + 3_600_000,
      })),
    }),
  )
}

function saveCopilotFixtures(ids: Array<string>): void {
  fs.writeFileSync(
    `${PATHS.GITHUB_TOKEN_PATH}.accounts.json`,
    JSON.stringify({
      version: 1,
      activeAccountId: "1",
      accounts: ids.map((accountId) => ({
        accountId,
        login: `user-${accountId}`,
        token: `fixture-github-${accountId}`,
      })),
    }),
  )
}

function rootFor(accountId: string, ids = ["1", "2"]): string {
  for (let index = 0; index < 100; index++) {
    const root = `root-${index}`
    const score = hashSessionCandidate(root, accountId)
    if (
      ids.every(
        (id) =>
          id === accountId || score.compare(hashSessionCandidate(root, id)) > 0,
      )
    ) {
      return root
    }
  }
  throw new Error(`No test root for account ${accountId}`)
}

function gatewayKeyFor(accountId: string): string {
  const other = accountId === "1" ? "2" : "1"
  for (let index = 0; index < 100; index++) {
    const id = `gateway:${index}`
    const affinity = upstreamClientKeyAffinity(id, undefined)
    if (!affinity) throw new Error("Missing client key affinity")
    if (
      hashSessionCandidate(affinity, accountId).compare(
        hashSessionCandidate(affinity, other),
      ) > 0
    )
      return id
  }
  throw new Error(`No test gateway Key for account ${accountId}`)
}

function inSession<T>(
  fn: () => T,
  rootSessionId?: string,
  sessionAffinity?: string,
  apiKeyId = "gateway-key",
): T {
  return requestContext.run(
    {
      apiKey: { id: apiKeyId, key: "fixture-gateway-token" },
      traceId: "trace-fixture",
      startTime: Date.now(),
      userAgent: "fixture",
      rootSessionId,
      sessionAffinity,
      parentSessionId: undefined,
    },
    fn,
  )
}

beforeEach(() => {
  originalState = { ...state }
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-account-routing-"))
  reconfigurePaths({ homeDir: directory, oauthApp: "", enterpriseUrl: "" })
  process.env.COPILOT_API_SQLITE_DB_PATH = path.join(directory, "usage.sqlite")
  setProviders()
  saveOAuthFixtures(PATHS.CODEX_CREDENTIAL_PATH, "codex", ["1", "2"])
  saveOAuthFixtures(PATHS.XAI_CREDENTIAL_PATH, "xai", ["1", "2"])
})

afterEach(async () => {
  await closeUsageStore()
  mock.restore()
  invalidateCodexRuntime()
  for (const key of Object.keys(state)) Reflect.deleteProperty(state, key)
  Object.assign(state, originalState)
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  if (originalDbPath === undefined)
    delete process.env.COPILOT_API_SQLITE_DB_PATH
  else process.env.COPILOT_API_SQLITE_DB_PATH = originalDbPath
  fs.rmSync(directory, { recursive: true, force: true })
})

test("queries each saved subscription independently of the session and default account", async () => {
  saveCopilotFixtures(["1", "2"])
  state.githubToken = "default-token"
  spyOn(grokBuild, "getGrokBuildVersion").mockResolvedValue("1.0.0")
  const upstream = mockFetch(() =>
    Promise.resolve(Response.json({ plan_type: "plus" })),
  )
  const read = (provider: string, id: string) =>
    adminUsageRoute.request(`/${provider}/account?accountId=${id}`)
  await inSession(async () => {
    for (const id of ["2", "1"]) {
      expect((await read("codex", id)).status).toBe(200)
      const headers = new Headers(upstream.mock.calls.at(-1)?.[1]?.headers)
      expect(headers.get("chatgpt-account-id")).toBe(id)
      expect(headers.get("authorization")).toBe(`Bearer codex-access-${id}`)
    }
    expect((await read("xai", "2")).status).toBe(200)
    const xai = new Headers(upstream.mock.calls.at(-1)?.[1]?.headers)
    expect(xai.get("x-userid")).toBe("2")
    expect(xai.get("authorization")).toBe("Bearer xai-access-2")
    expect((await read("github-copilot", "2")).status).toBe(200)
    const github = new Headers(upstream.mock.calls.at(-1)?.[1]?.headers)
    expect(github.get("authorization")).toContain("fixture-github-2")
  }, rootFor("1"))
  expect(state.githubToken).toBe("default-token")
  expect(state.codexAccountId).toBeUndefined()
  for (const provider of ["codex", "xai", "github-copilot"]) {
    expect((await read(provider, "removed")).ok).toBe(false)
  }
  expect((await read("codex", "")).status).toBe(400)
  expect((await read("opencode-go", "2")).status).toBe(400)
  expect((await usageRoute.request("/codex/account?accountId=2")).status).toBe(
    404,
  )
  expect(upstream).toHaveBeenCalledTimes(4)
  expect((await adminUsageRoute.request("/codex")).status).toBe(200)
  expect(state.codexAccountId).toBe("1")
})

test("binds a root across child sessions and keeps it across SQLite reopen and account changes", async () => {
  const root = rootFor("2")
  saveOAuthFixtures(PATHS.CODEX_CREDENTIAL_PATH, "codex", ["1"])
  expect(
    await inSession(() => resolveProviderConfig("codex"), root),
  ).toHaveProperty("oauthAccountId", "1")
  await closeUsageStore()
  saveOAuthFixtures(PATHS.CODEX_CREDENTIAL_PATH, "codex", ["1", "2"])

  const select = (child: string, key?: string) =>
    inSession(() => resolveProviderConfig("codex"), root, child, key)
  const [main, child] = await Promise.all([select("main"), select("child")])
  expect([main?.oauthAccountId, child?.oauthAccountId]).toEqual(["1", "1"])
  expect((await select("child", "another-gateway-key"))?.oauthAccountId).toBe(
    "2",
  )
  expect(
    (await inSession(() => resolveProviderConfig("xai"), root))?.oauthAccountId,
  ).toBe("2")

  saveOAuthFixtures(PATHS.CODEX_CREDENTIAL_PATH, "codex", ["2"])
  const error = await select("child").catch((reason: unknown) => reason)
  expect(error).toHaveProperty("response.status", 401)
  expect(
    await inSession(
      () => resolveProviderConfig("codex"),
      root,
      "child",
      "another-gateway-key",
    ),
  ).toHaveProperty("apiKey", "codex-access-2")
})

test("refreshes a bound Codex account once without activating it", async () => {
  saveOAuthFixtures(PATHS.CODEX_CREDENTIAL_PATH, "codex", ["1", "2"], "2")
  const refresh = spyOn(
    codexOAuth,
    "refreshCodexCredentials",
  ).mockImplementation((credentials) =>
    Promise.resolve({
      ...credentials,
      accessToken: "rotated-codex-access",
      refreshToken: "rotated-codex-refresh",
      expiresAt: Date.now() + 3600_000,
    }),
  )
  const select = () =>
    inSession(() => resolveProviderConfig("codex"), rootFor("2"))
  const results = await Promise.all([select(), select()])
  expect(results.map((result) => result?.apiKey)).toEqual([
    "rotated-codex-access",
    "rotated-codex-access",
  ])
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(refresh.mock.calls[0]?.[0].accountId).toBe("2")
  expect(state.codexAccountId).toBeUndefined()
  expect(await resolveProviderConfig("codex")).toHaveProperty(
    "oauthAccountId",
    "1",
  )
})

test("reuses the preferred Codex account across roots, then skips its exhausted quota for new bindings", async () => {
  setProviders({
    ...providers,
    codex: { ...providers.codex, accountStrategy: "client-key-balanced" },
  })
  const gatewayKey = gatewayKeyFor("2")
  const selected = (root?: string, client = gatewayKey) =>
    inSession(() => resolveProviderConfig("codex"), root, undefined, client)
  expect(await selected("root-a")).toHaveProperty("oauthAccountId", "2")
  expect(await selected("root-b")).toHaveProperty("oauthAccountId", "2")
  expect(await selected()).toHaveProperty("oauthAccountId", "2")
  expect(await selected("root-a", gatewayKeyFor("1"))).toHaveProperty(
    "oauthAccountId",
    "1",
  )

  mockFetch(() =>
    Promise.resolve(
      Response.json(
        {
          error: { type: "usage_limit_reached", resets_in_seconds: 7200 },
        },
        { status: 429 },
      ),
    ),
  )
  const error = await inSession(
    () =>
      forwardCodexResponses(
        { model: "gpt-fixture", input: "test" },
        new Headers(),
        undefined,
        { transport: "http" },
      ),
    "root-a",
    undefined,
    gatewayKey,
  ).catch((reason: unknown) => reason)
  expect(error).toHaveProperty("response.status", 429)
  await closeUsageStore()

  expect(await selected("root-a")).toHaveProperty("oauthAccountId", "2")
  expect(await selected("root-c")).toHaveProperty("oauthAccountId", "1")
  await observeHttpQuota(
    oauthQuotaCredential("codex", "1"),
    Response.json(
      {
        error: { type: "usage_limit_reached", resets_in_seconds: 300 },
      },
      { status: 429 },
    ),
  )
  const allCooling = await selected("root-d").catch((reason: unknown) => reason)
  expect(allCooling).toHaveProperty("response.status", 429)
  expect(allCooling).toHaveProperty("response.headers")
  expect(
    Number(
      (allCooling as { response: Response }).response.headers.get(
        "Retry-After",
      ),
    ),
  ).toBeGreaterThan(295)
})

test("records Copilot and xAI quota responses against their selected OAuth accounts", async () => {
  setProviders({
    ...providers,
    "github-copilot": { accountStrategy: "client-key-balanced" },
    xai: { ...providers.xai, accountStrategy: "client-key-balanced" },
  })
  saveCopilotFixtures(["1", "2"])
  Object.assign(state, {
    githubToken: "fixture-github-1",
    githubTokenSource: "file",
    copilotToken: "fixture-copilot-1",
    userName: "user-1",
    copilotApiUrl: "https://copilot.invalid",
    models: { data: [], object: "list" },
  })
  mockFetch(() =>
    Promise.resolve(
      Response.json(
        {
          error: { code: "quota_exceeded" },
        },
        { status: 402 },
      ),
    ),
  )
  const key = gatewayKeyFor("1")
  const copilot = await inSession(
    () =>
      createChatCompletions(
        { model: "copilot-model", messages: [] },
        { requestId: "fixture" },
      ),
    "root-a",
    undefined,
    key,
  ).catch((reason: unknown) => reason)
  expect(copilot).toHaveProperty("response.status", 402)
  expect(
    await inSession(getCopilotSessionAccount, "root-b", undefined, key),
  ).toBe("2")

  const xai = await inSession(
    async () => {
      const config = await resolveProviderConfig("xai")
      if (!config) throw new Error("Missing fixture provider config")
      expect(config.oauthAccountId).toBe("1")
      return await forwardProviderResponses(
        config,
        { model: "xai-model", input: "test", prompt_cache_key: "root-a" },
        new Headers(),
      )
    },
    "root-a",
    undefined,
    key,
  )
  expect(xai.status).toBe(402)
  expect(
    await inSession(
      () => resolveProviderConfig("xai"),
      "root-b",
      undefined,
      key,
    ),
  ).toHaveProperty("oauthAccountId", "2")
})

test("skips a scoped OAuth quota only for a matching new request", async () => {
  setProviders({
    ...providers,
    codex: { ...providers.codex, accountStrategy: "client-key-balanced" },
  })
  const key = gatewayKeyFor("2")
  await observeHttpQuota(
    oauthQuotaCredential("codex", "2", {
      model: "limited-model",
      serviceTier: "priority",
    }),
    Response.json(
      {
        error: {
          type: "usage_limit_reached",
          model: "limited-model",
          param: "service_tier",
        },
      },
      { status: 429 },
    ),
  )
  const select = (root: string, model: string, tier?: string) =>
    inSession(
      () => {
        setRequestUpstreamQuotaTarget(model, tier)
        return resolveProviderConfig("codex")
      },
      root,
      undefined,
      key,
    )
  expect(await select("root-1", "limited-model", "fast")).toHaveProperty(
    "oauthAccountId",
    "1",
  )
  expect(await select("root-2", "limited-model")).toHaveProperty(
    "oauthAccountId",
    "2",
  )
  expect(await select("root-3", "other-model", "fast")).toHaveProperty(
    "oauthAccountId",
    "2",
  )
})

test("keeps local model catalogs and count_tokens available while all OAuth accounts are in quota cooldown", async () => {
  installModelsDevCatalog(modelsDevProviderCatalogFixture)
  setProviders({
    ...providers,
    codex: { ...providers.codex, accountStrategy: "client-key-balanced" },
    xai: { ...providers.xai, accountStrategy: "client-key-balanced" },
  })
  const key = gatewayKeyFor("2")
  for (const id of ["1", "2"]) {
    await observeHttpQuota(
      oauthQuotaCredential("codex", id),
      Response.json(
        { error: { type: "usage_limit_reached", resets_in_seconds: 3600 } },
        { status: 429 },
      ),
    )
    await observeHttpQuota(
      oauthQuotaCredential("xai", id),
      Response.json(
        { error: { code: "quota_exceeded", resets_in_seconds: 3600 } },
        { status: 402 },
      ),
    )
  }

  mockFetch((input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    if (url.pathname.endsWith("/codex/models")) {
      return Promise.resolve(
        Response.json({
          models: [
            {
              slug: "gpt-5.4",
              display_name: "GPT-5.4",
              description: "Codex fixture",
              visibility: "list",
              supported_in_api: true,
              priority: 1,
            },
          ],
        }),
      )
    }
    return Promise.resolve(Response.json({ data: [] }))
  })

  const app = new Hono()
    .route("/v1/models", modelRoutes)
    .route("/:provider/v1/models", providerModelRoutes)
    .route("/v1/messages", messageRoutes)
    .route("/:provider/v1/messages", providerMessageRoutes)

  const codexLocal = await inSession(
    () => app.request("/codex/v1/models"),
    undefined,
    undefined,
    key,
  )
  expect(codexLocal.status).toBe(200)

  const codexCatalog = await inSession(
    () =>
      app.request("/codex/v1/models", {
        headers: { "user-agent": "codex_cli_rs/0.100.0" },
      }),
    undefined,
    undefined,
    key,
  )
  expect(codexCatalog.status).toBe(200)

  const xaiModels = await inSession(
    () => app.request("/xai/v1/models"),
    undefined,
    undefined,
    key,
  )
  expect(xaiModels.status).toBe(200)

  const discovery = await inSession(
    () => app.request("/v1/models"),
    undefined,
    undefined,
    key,
  )
  expect(discovery.status).toBe(200)
  const discovered = (await discovery.json()) as {
    data: Array<{ id: string }>
  }
  expect(discovered.data.some((model) => model.id.startsWith("codex/"))).toBe(
    true,
  )

  const countBody = JSON.stringify({
    model: "codex/gpt-5.4",
    max_tokens: 100,
    messages: [{ role: "user", content: "hello" }],
  })
  const topLevelCount = await inSession(
    () =>
      app.request("/v1/messages/count_tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: countBody,
      }),
    "count-session",
    undefined,
    key,
  )
  expect(topLevelCount.status).toBe(200)
  expect(await topLevelCount.json()).toHaveProperty("input_tokens")

  const providerCount = await inSession(
    () =>
      app.request("/codex/v1/messages/count_tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.4",
          max_tokens: 100,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
    "count-session",
    undefined,
    key,
  )
  expect(providerCount.status).toBe(200)
})

test("honors model-scoped quota cooldowns and fallback priority on image and alpha-search routes", async () => {
  setProviders({
    ...providers,
    codex: { ...providers.codex, accountStrategy: "client-key-balanced" },
    xai: { ...providers.xai, accountStrategy: "client-key-balanced" },
    deepseek: {
      type: "openai-compatible",
      baseUrl: "https://api.deepseek.com",
      apiKey: "fixture-deepseek-key",
    },
  })
  const key = gatewayKeyFor("2")
  await observeHttpQuota(
    oauthQuotaCredential("codex", "2", { model: "gpt-image-2" }),
    Response.json(
      {
        error: {
          type: "usage_limit_reached",
          param: "model",
          resets_in_seconds: 3600,
        },
      },
      { status: 429 },
    ),
  )
  await observeHttpQuota(
    oauthQuotaCredential("codex", "2", { model: "gpt-6-luna" }),
    Response.json(
      {
        error: {
          type: "usage_limit_reached",
          param: "model",
          resets_in_seconds: 3600,
        },
      },
      { status: 429 },
    ),
  )

  const seen: Array<{ url: string; account: string | null }> = []
  mockFetch((input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    const headers = new Headers(init?.headers)
    seen.push({ url, account: headers.get("chatgpt-account-id") })
    if (url.includes("/codex/alpha/search")) {
      return Promise.resolve(
        Response.json(
          {
            error: {
              type: "usage_limit_reached",
              param: "model",
              resets_in_seconds: 3600,
            },
          },
          { status: 429, headers: { "x-codex-active-limit": "codex_search" } },
        ),
      )
    }
    if (url.includes("api.deepseek.com/alpha/search")) {
      return Promise.resolve(Response.json({ results: [] }))
    }
    return Promise.resolve(Response.json({ data: [{ b64_json: "AA==" }] }))
  })

  const app = new Hono()
    .route("/v1/images", imageRoutes)
    .route("/:provider/v1/images", providerImageRoutes)
    .route("/v1/alpha/search", alphaSearchRoutes)
    .route("/:provider/v1/alpha/search", providerAlphaSearchRoutes)

  const scopedImage = await inSession(
    () =>
      app.request("/codex/v1/images/generations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-image-2", prompt: "cat" }),
      }),
    "img-root-1",
    undefined,
    key,
  )
  expect(scopedImage.status).toBe(200)

  const defaultImage = await inSession(
    () =>
      app.request("/v1/images/generations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "cat" }),
      }),
    "img-root-2",
    undefined,
    key,
  )
  expect(defaultImage.status).toBe(200)

  await inSession(
    () =>
      app.request("/v1/alpha/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet", query: "hi" }),
      }),
    "search-root-1",
    undefined,
    key,
  )

  await inSession(
    () =>
      app.request("/codex/v1/alpha/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.4", query: "hi" }),
      }),
    "search-root-2",
    undefined,
    key,
  )

  expect(seen.map((entry) => entry.account)).toEqual(["1", "1", "1", "2"])
  expect(
    (await readQuotaCooldowns("codex", { model: "gpt-5.4" })).has("oauth:2"),
  ).toBe(true)

  for (const id of ["1", "2"]) {
    await observeHttpQuota(
      oauthQuotaCredential("codex", id),
      Response.json(
        { error: { type: "usage_limit_reached", resets_in_seconds: 1800 } },
        { status: 429 },
      ),
    )
  }

  const deepseekSearch = await inSession(
    () =>
      app.request("/v1/alpha/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "deepseek/deepseek-chat", query: "hi" }),
      }),
    "search-fallback",
    undefined,
    key,
  )
  expect(deepseekSearch.status).toBe(200)
  expect(seen.at(-1)?.url).toContain("api.deepseek.com/alpha/search")

  const xaiImage = await inSession(
    () =>
      app.request("/v1/images/generations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "cat" }),
      }),
    "img-fallback",
    undefined,
    key,
  )
  expect(xaiImage.status).toBe(200)
  expect(seen.at(-1)?.url).toContain("/v1/images/generations")
  expect(seen.at(-1)?.url).not.toContain("/codex/")

  for (const id of ["1", "2"]) {
    await observeHttpQuota(
      oauthQuotaCredential("xai", id),
      Response.json(
        { error: { code: "quota_exceeded", resets_in_seconds: 600 } },
        { status: 402 },
      ),
    )
  }
  const allDefaultImagesCooling = await inSession(
    () =>
      app.request("/v1/images/generations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "cat" }),
      }),
    "img-all-cooling",
    undefined,
    key,
  )
  expect(allDefaultImagesCooling.status).toBe(429)
  expect(
    Number(allDefaultImagesCooling.headers.get("Retry-After")),
  ).toBeLessThanOrEqual(600)
})

test("peeks OAuth accounts without caching across multi-model targets on the same provider", async () => {
  setProviders({
    ...providers,
    codex: { ...providers.codex, accountStrategy: "client-key-balanced" },
  })
  const key = gatewayKeyFor("2")
  await observeHttpQuota(
    oauthQuotaCredential("codex", "2", { model: "model-b" }),
    Response.json(
      {
        error: {
          type: "usage_limit_reached",
          param: "model",
          resets_in_seconds: 3600,
        },
      },
      { status: 429 },
    ),
  )

  const tracker = new UpstreamCooldownTracker()
  const first = await inSession(
    () =>
      executeWithModelTargetFailover({
        requestedModel: "dual",
        targets: ["codex/model-a", "codex/model-b"],
        tracker,
        execute: (target) =>
          Promise.resolve(
            target === "codex/model-a" ?
              new Response(null, { status: 503 })
            : new Response("ok"),
          ),
      }),
    "seed-root",
    undefined,
    key,
  )
  expect(first.targetModel).toBe("codex/model-b")

  let chosenAccount: string | undefined
  const second = await inSession(
    () =>
      executeWithModelTargetFailover({
        requestedModel: "dual",
        targets: ["codex/model-a", "codex/model-b"],
        tracker,
        execute: async (target) => {
          expect(target).toBe("codex/model-b")
          chosenAccount = (await resolveProviderConfig("codex"))?.oauthAccountId
          return new Response("ok")
        },
      }),
    "fresh-root",
    undefined,
    key,
  )
  expect(second.targetModel).toBe("codex/model-b")
  expect(chosenAccount).toBe("1")
})

test("re-evaluates model and tier cooldowns across fallback targets for sessionless requests while preserving bound sessions", async () => {
  setProviders({
    ...providers,
    "github-copilot": { accountStrategy: "client-key-balanced" },
    codex: { ...providers.codex, accountStrategy: "client-key-balanced" },
    xai: { ...providers.xai, accountStrategy: "client-key-balanced" },
  })
  fs.writeFileSync(
    `${PATHS.GITHUB_TOKEN_PATH}.accounts.json`,
    JSON.stringify({
      version: 1,
      activeAccountId: "1",
      accounts: ["1", "2"].map((accountId) => ({
        accountId,
        login: `fallback-user-${accountId}`,
        token: `fallback-github-${accountId}`,
      })),
    }),
  )
  state.githubToken = "fallback-github-1"
  state.githubTokenSource = "file"
  state.copilotToken = "fallback-copilot-1"
  state.vsCodeVersion = "1.99.0"
  state.macMachineId = "machine-id"
  state.vsCodeSessionId = "vscode-session"
  state.vsCodeDeviceId = "vscode-device"
  state.models = { object: "list", data: [] }

  const key = gatewayKeyFor("2")
  for (const [provider, target] of [
    ["codex", { model: "model-b" }],
    ["codex", { model: "model-a", serviceTier: "priority" }],
    ["xai", { model: "xai-model-b" }],
    ["github-copilot", { model: "copilot-model-b" }],
  ] as const) {
    await observeHttpQuota(
      oauthQuotaCredential(provider, "2", target),
      Response.json(
        {
          error: {
            type: "usage_limit_reached",
            model: target.model,
            ...("serviceTier" in target ? { param: "service_tier" } : {}),
            resets_in_seconds: 3600,
          },
        },
        { status: 429 },
      ),
    )
  }

  mockFetch((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const auth = new Headers(init?.headers).get("authorization") ?? ""
    const account = auth.includes("fallback-github-2") ? "2" : "1"
    if (url.pathname === "/user" || url.pathname === "/copilot_internal/user") {
      return Promise.resolve(
        Response.json({
          login: `fallback-user-${account}`,
          endpoints: { api: `https://copilot-${account}.example` },
        }),
      )
    }
    if (url.pathname === "/copilot_internal/v2/token") {
      return Promise.resolve(
        Response.json({
          token: `fallback-copilot-${account}`,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_in: 1800,
        }),
      )
    }
    if (url.pathname === "/models") {
      return Promise.resolve(Response.json({ data: [] }))
    }
    return Promise.resolve(new Response("ok"))
  })

  // Sessionless Codex fallback: model-a uses preferred account 2, model-b re-checks cooldown and switches to account 1.
  const codexSeen: Array<{
    target: string
    providerAccount?: string
    authAccount?: string
  }> = []
  await inSession(
    () =>
      executeWithModelTargetFailover({
        requestedModel: "dual-codex",
        targets: ["codex/model-a", "codex/model-b"],
        tracker: new UpstreamCooldownTracker(),
        execute: async (target) => {
          const config = await resolveProviderConfig("codex")
          const auth = await getCodexRequestAuth()
          codexSeen.push({
            target,
            providerAccount: config?.oauthAccountId,
            authAccount: auth.accountId,
          })
          return target === "codex/model-a" ?
              new Response(null, { status: 503 })
            : new Response("ok")
        },
      }),
    undefined,
    undefined,
    key,
  )
  expect(codexSeen).toEqual([
    { target: "codex/model-a", providerAccount: "2", authAccount: "2" },
    { target: "codex/model-b", providerAccount: "1", authAccount: "1" },
  ])

  // Sessionless tier change on the same model also re-checks cooldown.
  const tierAccounts = await inSession(
    async () => {
      setRequestUpstreamQuotaTarget("model-a")
      const standard = (await getCodexRequestAuth()).accountId
      setRequestUpstreamQuotaTarget("model-a", "fast")
      const priority = (await getCodexRequestAuth()).accountId
      return [standard, priority]
    },
    undefined,
    undefined,
    key,
  )
  expect(tierAccounts).toEqual(["2", "1"])

  // Sessionless xAI and Copilot fallbacks re-check cooldown too.
  const xaiAccounts: Array<string | undefined> = []
  await inSession(
    () =>
      executeWithModelTargetFailover({
        requestedModel: "dual-xai",
        targets: ["xai/xai-model-a", "xai/xai-model-b"],
        tracker: new UpstreamCooldownTracker(),
        execute: async (target) => {
          xaiAccounts.push((await resolveProviderConfig("xai"))?.oauthAccountId)
          return target === "xai/xai-model-a" ?
              new Response(null, { status: 503 })
            : new Response("ok")
        },
      }),
    undefined,
    undefined,
    key,
  )
  expect(xaiAccounts).toEqual(["2", "1"])

  const copilotTokens: Array<string | undefined> = []
  await inSession(
    () =>
      executeWithModelTargetFailover({
        requestedModel: "dual-copilot",
        targets: ["copilot-model-a", "copilot-model-b"],
        tracker: new UpstreamCooldownTracker(),
        execute: async (target) => {
          const runtime = await resolveCopilotRequestRuntime()
          copilotTokens.push(runtime.githubToken)
          return target === "copilot-model-a" ?
              new Response(null, { status: 503 })
            : new Response("ok")
        },
      }),
    undefined,
    undefined,
    key,
  )
  expect(copilotTokens).toEqual(["fallback-github-2", "fallback-github-1"])

  // Requests with a persistent session ID keep their bound account across model fallback.
  const boundAccounts: Array<string | undefined> = []
  await inSession(
    () =>
      executeWithModelTargetFailover({
        requestedModel: "dual-codex-bound",
        targets: ["codex/model-a", "codex/model-b"],
        tracker: new UpstreamCooldownTracker(),
        execute: async (target) => {
          boundAccounts.push((await getCodexRequestAuth()).accountId)
          return target === "codex/model-a" ?
              new Response(null, { status: 503 })
            : new Response("ok")
        },
      }),
    "bound-root-session",
    undefined,
    key,
  )
  expect(boundAccounts).toEqual(["2", "2"])
})

test("preserves selected accounts in default mode and for requests without a stable session", async () => {
  expect(await resolveProviderConfig("xai")).toHaveProperty(
    "apiKey",
    "xai-access-1",
  )
  expect(await inSession(() => resolveProviderConfig("codex"))).toHaveProperty(
    "apiKey",
    "codex-access-1",
  )
  const affinity = rootFor("2")
  expect(
    await inSession(() => resolveProviderConfig("xai"), undefined, affinity),
  ).toHaveProperty("apiKey", "xai-access-2")
  setProviders({
    ...providers,
    xai: { ...providers.xai, accountStrategy: "default" },
  })
  expect(
    await inSession(() => resolveProviderConfig("xai"), affinity),
  ).toHaveProperty("apiKey", "xai-access-1")
})

test("uses the root-bound Codex credentials for headers and isolates WebSocket pools", async () => {
  const payload = { model: "gpt", input: "test" }
  const headers = new Headers({ "session-id": "same-ws-session" })
  const resolve = (accountId: string) =>
    inSession(
      async () => {
        const config = await resolveProviderConfig("codex")
        const auth = await getCodexRequestAuth()
        const request = prepareCodexResponsesWebSocketRequest(
          payload,
          headers,
          config?.baseUrl,
          auth,
        )
        return {
          auth,
          http: buildCodexRequestHeaders(headers, auth),
          websocket: request,
        }
      },
      rootFor(accountId),
      rootFor(accountId === "1" ? "2" : "1"),
    )
  const [one, two] = await Promise.all([resolve("1"), resolve("2")])
  expect(one.auth.accountId).toBe("1")
  expect(two.http.get("authorization")).toBe("Bearer codex-access-2")
  expect(two.http.get("chatgpt-account-id")).toBe("2")
  expect(new Headers(two.websocket.headers).get("authorization")).toBe(
    "Bearer codex-access-2",
  )
  expect(two.websocket.poolKey).not.toBe(one.websocket.poolKey)
  expect(state.codexAccountId).toBeUndefined()
})

test("routes concurrent Copilot accounts through their own models, endpoint, credentials and usage", async () => {
  const ids = ["1", "2", "3"]
  saveCopilotFixtures(ids)
  Object.assign(state, {
    githubToken: "fixture-github-1",
    githubTokenSource: "file",
    copilotToken: "fixture-copilot-1",
    userName: "user-1",
    copilotApiUrl: "https://runtime-1.example",
    models: { object: "list", data: [] },
    vsCodeVersion: "1.0",
    vsCodeSessionId: "session",
    macMachineId: "machine",
  })
  const exchanges: Array<string> = []
  const fetchMock = mockFetch((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const auth = new Headers(init?.headers).get("authorization") ?? ""
    const id = auth.split("-").at(-1)
    if (url.pathname === "/copilot_internal/user") {
      return Promise.resolve(
        Response.json({
          login: `user-${id}`,
          endpoints: { api: `https://identity-${id}.example` },
        }),
      )
    }
    if (url.pathname === "/copilot_internal/v2/token") {
      exchanges.push(id ?? "")
      return Promise.resolve(
        Response.json({
          token: `fixture-copilot-${id}`,
          endpoints: { api: `https://runtime-${id}.example` },
          refresh_in: 1800,
        }),
      )
    }
    expect(url.hostname).toBe(`runtime-${id}.example`)
    expect(auth).toBe(`Bearer fixture-copilot-${id}`)
    if (url.pathname === "/models") {
      return Promise.resolve(
        Response.json({
          object: "list",
          data: [{ id: `model-${id}`, model_picker_enabled: true }],
        }),
      )
    }
    expect(url.pathname).toBe("/chat/completions")
    return Promise.resolve(Response.json({ choices: [] }))
  })
  const chat = (id: string, child: string) =>
    inSession(
      async () => {
        const runtime = await resolveCopilotRequestRuntime()
        const model = `model-${id}`
        expect(findEndpointModel(model)?.id).toBe(model)
        expect(
          await createChatCompletions(
            { model, messages: [] },
            { requestId: child },
          ),
        ).toHaveProperty("choices")
        recordTokenUsageEvent({
          source: "copilot",
          endpoint: "chat_completions",
          model,
          input_tokens: 1,
        })
        return runtime.userName
      },
      rootFor(id, ids),
      child,
    )
  expect(
    await Promise.all([
      chat("2", "agent-1"),
      chat("3", "agent-2"),
      chat("2", "agent-3"),
    ]),
  ).toEqual(["user-2", "user-3", "user-2"])
  expect(exchanges.sort()).toEqual(["2", "3"])
  expect(state.copilotToken).toBe("fixture-copilot-1")
  expect(state.models?.data).toHaveLength(0)

  const usage = await getTokenUsageEventsPage({
    period: "lifetime",
    page: 1,
    pageSize: 10,
  })
  expect(usage.items).toHaveLength(3)
  for (const event of usage.items) {
    const accountId = event.model.at(-1) ?? ""
    expect(event.root_session_id).toBe(rootFor(accountId, ids))
    expect(event.session_id).toMatch(/^agent-/u)
    expect(event.user_id).toBe(`user-${accountId}`)
    expect(event.upstream_credential).toBe(`github:user-${accountId}`)
  }

  saveCopilotFixtures(["1", "3"])
  const accountError = await inSession(
    resolveCopilotRequestRuntime,
    rootFor("2", ids),
  ).catch((reason: unknown) => reason)
  expect(accountError).toHaveProperty("response.status", 401)

  fetchMock.mockClear()
  state.githubTokenSource = "env"
  expect(await inSession(resolveCopilotRequestRuntime, rootFor("2", ids))).toBe(
    state,
  )
  expect(fetchMock).not.toHaveBeenCalled()
})

test("keeps a Copilot route cooldown scoped to the session's account", async () => {
  saveCopilotFixtures(["1", "2"])
  state.githubToken = "fixture-github-1"
  state.githubTokenSource = "file"
  const tracker = new UpstreamCooldownTracker()
  const execute = (accountId: string) =>
    inSession(
      () =>
        executeWithModelTargetFailover({
          requestedModel: "mapping",
          targets: ["copilot-model", "xai/alternative"],
          tracker,
          execute: (target) =>
            Promise.resolve(
              target === "copilot-model" && accountId === "2" ?
                new Response(null, { status: 429 })
              : new Response("ok"),
            ),
        }),
      rootFor(accountId),
    )
  expect((await execute("2")).targetModel).toBe("xai/alternative")
  expect((await execute("1")).targetModel).toBe("copilot-model")
  expect((await execute("2")).targetModel).toBe("xai/alternative")
})

test("settles xAI videos through the account that accepted the job and records the original root", async () => {
  const app = new Hono().route("/v1/videos", videoRoutes)
  const auths: Array<string | null> = []
  let jobsCreated = 0
  mockFetch((_input, init) => {
    auths.push(new Headers(init?.headers).get("authorization"))
    return Promise.resolve(
      init?.method === "POST" ?
        Response.json({ request_id: `video-fixture-${++jobsCreated}` })
      : Response.json({
          status: "done",
          usage: { cost_in_usd_ticks: 1_000_000 },
        }),
    )
  })
  const root = rootFor("2")
  const created = await inSession(
    () =>
      app.request("/v1/videos/generations", {
        method: "POST",
        body: JSON.stringify({
          model: "xai/grok-imagine-video-1.5",
          prompt: "test",
        }),
      }),
    root,
  )
  expect(created.status).toBe(200)
  expect(await getVideoUsageJob("xai", "video-fixture-1")).toMatchObject({
    oauth_account_id: "2",
    root_session_id: root,
  })

  const clientPoll = await inSession(
    () => app.request("/v1/videos/video-fixture-1"),
    rootFor("1"),
  )
  expect(clientPoll.status).toBe(200)
  expect(auths).toEqual(["Bearer xai-access-2", "Bearer xai-access-2"])
  const usage = await getTokenUsageEventsPage({
    period: "lifetime",
    page: 1,
    pageSize: 10,
  })
  expect(usage.items[0]).toMatchObject({
    root_session_id: root,
    upstream_credential: "2",
  })

  await inSession(
    () =>
      app.request("/v1/videos/generations", {
        method: "POST",
        body: JSON.stringify({
          model: "xai/grok-imagine-video-1.5",
          prompt: "test",
        }),
      }),
    root,
  )
  await settlePendingVideoUsage(
    new AbortController().signal,
    Date.now() + 10_000,
  )
  expect(auths).toEqual(Array.from({ length: 4 }, () => "Bearer xai-access-2"))
  expect(await getVideoUsageJob("xai", "video-fixture-2")).toHaveProperty(
    "settled",
    1,
  )
})
