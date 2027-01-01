import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import { Hono } from "hono"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { ResolvedProviderConfig } from "@copilot-api/runtime/config"
import { fromClaudeDiscoveryModelId } from "~/lib/catalog/claude-models"
import { CODEX_MODEL_CATALOG_MAX_BYTES } from "~/lib/catalog/codex-model-catalog"
import { builtinProviderModelRegistry } from "@copilot-api/runtime/catalog/builtin-provider-models"
import { installModelsDevCatalog } from "@copilot-api/runtime/catalog/models-dev-cache"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import {
  defaultConfig,
  invalidateConfigCache,
} from "@copilot-api/runtime/config/config-store"
import type { ModelsResponse } from "@copilot-api/core/types/models"
import type { CodexModelsResponse } from "~/lib/types/codex-models"
import { isOpencodeUserAgent } from "~/lib/cli/user-agent"
import { type OpencodeModel } from "~/routes/models/opencode-models"
import bundledCodexCatalogJson from "~/routes/models/models.json"

import {
  modelsDevReleaseModelsFixture,
  modelsDevCatalogFixture,
  modelsDevProviderCatalogFixture,
} from "@copilot-api/runtime/testing/models-dev-catalog"

const actualConfigModule = await import("@copilot-api/runtime/config")
const actualTokenModule = await import("@copilot-api/runtime/auth/token")

let enabledProviders: Array<string> = []
let providerConfigs: Record<
  string,
  (ResolvedProviderConfig & { enabled?: boolean }) | null
> = {}
let codexSetupError: Error | null = null
let codexCatalogMetadata: Record<string, unknown> = {}
let modelMappings: Record<string, string | Array<string>> = {}
const originalConfigPath = PATHS.CONFIG_PATH
let catalogConfigDir: string | undefined

function setRouteConfig(config: Record<string, unknown>) {
  if (!catalogConfigDir) {
    const tempRoot = path.join(os.tmpdir(), "opencode")
    fs.mkdirSync(tempRoot, { recursive: true })
    catalogConfigDir = fs.mkdtempSync(path.join(tempRoot, "catalog-route-"))
  }
  PATHS.CONFIG_PATH = path.join(catalogConfigDir, "config.json")
  fs.writeFileSync(PATHS.CONFIG_PATH, JSON.stringify(config))
  invalidateConfigCache()
}

function setCatalogLimit(maxModels: number) {
  setRouteConfig({ codexModelCatalog: { maxModels } })
}

function enableCodexCatalog() {
  enabledProviders = ["codex"]
  providerConfigs.codex = {
    name: "codex",
    type: "openai-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    apiKey: "codex-token",
    authType: "oauth2",
  }
  state.codexAccessToken = "codex-access-token"
  state.codexAccountId = "account-123"
}

await mock.module("@copilot-api/runtime/config", () => ({
  ...actualConfigModule,
  getProviderConfig: (provider: string) => providerConfigs[provider] ?? null,
  getRawProviderConfig: (provider: string) => providerConfigs[provider] ?? null,
  getModelMappings: () => modelMappings,
  listEnabledProviders: () => enabledProviders,
}))

await mock.module("@copilot-api/runtime/auth/token", () => ({
  ...actualTokenModule,
  setupCodexToken: () => {
    if (codexSetupError) return Promise.reject(codexSetupError)
    return Promise.resolve()
  },
}))

const { state } = await import("@copilot-api/runtime/state")
const { googleRoutes } = await import("~/routes/google/route")
const { modelRoutes } = await import("~/routes/models/route")
const { getModelMetadata } = await import("~/routes/models/model-metadata")
const { providerModelRoutes } = await import("~/routes/provider/models/route")

const originalFetch = globalThis.fetch
const originalCopilotTokens = {
  githubToken: state.githubToken,
  copilotToken: state.copilotToken,
}

const createProviderConfig = (
  name: string,
  baseUrl: string,
): ResolvedProviderConfig => ({
  apiKey: `${name}-key`,
  authType: "authorization",
  baseUrl,
  name,
  type: "openai-compatible",
})

const createCopilotModels = (ids: Array<string>): ModelsResponse => ({
  object: "list",
  data: ids.map((id) => ({
    capabilities: {
      family: "gpt",
      limits: {
        max_context_window_tokens: 200_000,
      },
      object: "model_capabilities",
      supports: {},
      tokenizer: "o200k_base",
      type: "chat",
    },
    id,
    model_picker_enabled: true,
    name: id,
    object: "model",
    preview: false,
    vendor: "openai",
    version: "test",
  })),
})

const createDefaultCodexCatalogModels = () => [
  {
    slug: "gpt-native",
    display_name: "GPT Native",
    base_instructions: "Native instructions",
    available_in_plans: ["pro"],
  },
]

const bundledCodexModels = (bundledCodexCatalogJson as CodexModelsResponse)
  .models
const bundledCodexSlugs = bundledCodexModels
  .toSorted((a, b) => a.priority - b.priority)
  .map((model) => model.slug)
const CODEX_CATALOG_ETAG = 'W/"catalog-1"'

let codexCatalogModels: Array<Record<string, unknown>> =
  createDefaultCodexCatalogModels()

const fetchModels = (url: string | URL | Request, _init?: RequestInit) => {
  const requestUrl =
    typeof url === "string" ? url
    : url instanceof URL ? url.toString()
    : url.url

  if (requestUrl.startsWith("https://chatgpt.com/backend-api/codex/models")) {
    return Promise.resolve(
      Response.json(
        { ...codexCatalogMetadata, models: codexCatalogModels },
        { headers: { ETag: CODEX_CATALOG_ETAG } },
      ),
    )
  }

  if (requestUrl === "https://bad.example/v1/models") {
    return Promise.resolve(new Response("upstream failed", { status: 502 }))
  }

  if (requestUrl === "https://kimi.example/v1/models") {
    return Promise.resolve(
      Response.json({
        object: "list",
        data: [
          {
            id: "kimi-k2.5",
            input_modalities: ["text"],
            name: "Kimi K2.5",
            object: "model",
          },
        ],
      }),
    )
  }

  if (requestUrl === "https://deepseek.example/v1/models") {
    return Promise.resolve(
      Response.json({
        object: "list",
        data: [
          {
            id: "deepseek-v4-pro",
            context_window: 128_000,
            input_modalities: ["text", "image"],
            max_output_tokens: 8_000,
            name: "DeepSeek V4 Pro",
            object: "model",
          },
        ],
      }),
    )
  }

  if (requestUrl === "https://openrouter.example/v1/models") {
    return Promise.resolve(
      Response.json({
        data: [
          {
            architecture: {
              input_modalities: ["file", "image", "text"],
              modality: "text+image+file->text",
              output_modalities: ["text"],
            },
            canonical_slug: "openai/gpt-5.1-codex-20251113",
            context_length: 400_000,
            description: "Codex-optimized GPT model.",
            id: "openai/gpt-5.1-codex",
            name: "OpenAI: GPT-5.1-Codex",
            supported_parameters: ["include_reasoning", "reasoning", "tools"],
            top_provider: {
              context_length: 400_000,
              max_completion_tokens: 128_000,
            },
          },
        ],
      }),
    )
  }

  if (requestUrl === "https://opencode.example/v1/models") {
    return Promise.resolve(
      Response.json({
        object: "list",
        data: [
          { id: "gpt-5.6-luna", name: "GPT-5.6 Luna" },
          { id: "gpt-provider-only", name: "GPT Provider Only" },
          { id: "grok-4.5", name: "Grok 4.5" },
          { id: "qwen3-coder", name: "Qwen3 Coder" },
        ],
      }),
    )
  }

  if (requestUrl === "https://reject.example/v1/models") {
    return Promise.reject(new Error("connection refused"))
  }

  if (requestUrl === "https://invalid.example/v1/models") {
    return Promise.resolve(Response.json({ models: [] }))
  }

  const providerModelIds: Record<string, string> = {
    "first.example": "first-model",
    "second.example": "second-model",
  }
  const providerModelId =
    providerModelIds[new URL(requestUrl).host] ?? "qwen-plus"

  return Promise.resolve(
    Response.json({
      object: "list",
      data: [
        {
          id: providerModelId,
          name: providerModelId,
          object: "model",
        },
        {
          id: "",
          object: "model",
        },
      ],
    }),
  )
}
const fetchMock = mock(fetchModels)

function createApp(fullCatalog = true) {
  const app = new Hono()
  // Translation tests inspect every model; quota tests opt into ordinary requests.
  if (fullCatalog)
    app.use("*", async (c, next) => {
      if (c.req.header("user-agent")?.startsWith("codex")) {
        c.req.raw.headers.set("x-full-model-catalog", "true")
      }
      await next()
    })
  app.route("/models", modelRoutes)
  app.route("/v1/models", modelRoutes)
  app.route("/:provider/v1/models", providerModelRoutes)
  return app
}

async function getDiscoveredModelIds(endpoint: string, userAgent: string) {
  const response = await createApp().request(endpoint, {
    headers: { "user-agent": userAgent },
  })
  expect(response.status).toBe(200)
  if (userAgent.startsWith("codex")) {
    const body = (await response.json()) as CodexModelsResponse
    return body.models.map((model) => model.slug)
  }
  const body = (await response.json()) as { data: Array<{ id: string }> }
  return body.data.map((model) =>
    userAgent.includes("claude") ?
      fromClaudeDiscoveryModelId(model.id)
    : model.id,
  )
}

beforeEach(() => {
  state.githubToken = undefined
  state.copilotToken = undefined
  setRouteConfig({})
  installModelsDevCatalog(modelsDevProviderCatalogFixture)
  enabledProviders = []
  providerConfigs = {}
  codexSetupError = null
  codexCatalogMetadata = {}
  modelMappings = { ...defaultConfig.modelMappings }
  codexCatalogModels = createDefaultCodexCatalogModels()
  state.models = undefined
  fetchMock.mockReset()
  fetchMock.mockImplementation(fetchModels)
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
    fetchMock as unknown as typeof fetch
})

afterEach(() => {
  Object.assign(state, originalCopilotTokens)
  PATHS.CONFIG_PATH = originalConfigPath
  invalidateConfigCache()
  if (catalogConfigDir)
    fs.rmSync(catalogConfigDir, { recursive: true, force: true })
  catalogConfigDir = undefined
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  state.models = undefined
  state.codexAccessToken = undefined
  state.codexAccountId = undefined
})

describe("model routes", () => {
  test.each(["/models", "/v1/models", "/codex/v1/models"])(
    "serves the native Codex directory for a branded client at %s without forwarding the marker",
    async (endpoint) => {
      enableCodexCatalog()
      const userAgent = "T3Code/0.180.0"
      const response = await createApp(false).request(
        endpoint + "?client_version=0.180.0",
        {
          headers: {
            "user-agent": userAgent,
            "X-Codex-Client": "codex",
            originator: "T3Code",
          },
        },
      )
      expect(response.status).toBe(200)
      const body = (await response.json()) as CodexModelsResponse
      expect(body.models.map((model) => model.slug)).toContain("gpt-native")
      expect(body).not.toHaveProperty("data")
      expect(body.models[0]).not.toHaveProperty("base_instructions")
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const forwarded = new Headers(fetchMock.mock.calls[0]?.[1]?.headers)
      expect(forwarded.get("user-agent")).toBe(userAgent)
      expect(forwarded.get("originator")).toBe("T3Code")
      expect(forwarded.has("x-codex-client")).toBe(false)
    },
  )

  test.each([
    [{ "user-agent": "copilot-remote/0.180.0" }, true],
    [{ "user-agent": "opencode/1.0", "x-codex-client": "codex" }, true],
    [{ "user-agent": "T3Code/1.0", "x-codex-client": "other" }, false],
    [{ "user-agent": "T3Code/1.0" }, false],
  ] satisfies Array<[Record<string, string>, boolean]>)(
    "selects Codex catalog only from the marker or known legacy UA (%j)",
    async (headers, codex) => {
      enableCodexCatalog()
      const response = await createApp(false).request("/v1/models", { headers })
      expect(response.status).toBe(200)
      const body: unknown = await response.json()
      expect(body).toHaveProperty(codex ? "models" : "data")
      expect(body).not.toHaveProperty(codex ? "data" : "models")
    },
  )

  test("filters Gemini discovery using Copilot's upstream and client model IDs", async () => {
    state.models = createCopilotModels([
      "claude-haiku-8.5",
      "claude-sonnet-8.6",
      "enterprise/chat",
      "gpt-unselected",
    ])
    providerConfigs["github-copilot"] = {
      ...createProviderConfig("github-copilot", "https://unused.test"),
      agentsModels: [
        "claude-haiku-8.5",
        "claude-sonnet-8-6",
        "enterprise/chat",
      ],
    }
    const app = new Hono().route("/v1beta/models", googleRoutes)
    const response = await app.request("/v1beta/models")
    expect(response.status).toBe(200)
    const { models } = (await response.json()) as {
      models: Array<{ name: string }>
    }
    expect(models.map(({ name }) => name)).toEqual([
      "models/claude-haiku-8-5",
      "models/claude-sonnet-8-6",
      "models/enterprise/chat",
    ])
    expect(await getDiscoveredModelIds("/v1/models", "curl/8.0")).toContain(
      "gpt-unselected",
    )
  })

  test.each(["curl/8.0", "opencode/2.0"])(
    "adds the missing Copilot image model for %s without querying upstream",
    async (userAgent) => {
      state.githubToken = "test-github-token"
      state.copilotToken = "test-copilot-token"
      state.models = createCopilotModels(["gpt-test"])
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": userAgent },
      })
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data.map((model) => model.id)).toEqual([
        "gpt-test",
        "github-copilot/gpt-image-2.5-flare",
      ])
      expect(data[1]).toMatchObject({
        id: "github-copilot/gpt-image-2.5-flare",
        type: "image",
      })
      if (userAgent.startsWith("opencode")) {
        expect(data[1]).toMatchObject({
          package: "@opencode/ai/providers/openai/images",
          capabilities: {
            tools: false,
            input: ["text", "image"],
            output: ["image"],
          },
          family: "gpt-image",
        })
      }
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test("applies Copilot availability and client selections to the builtin image model", async () => {
    const image = "gpt-image-2.5-flare"
    const alias = `github-copilot/${image}`
    state.githubToken = "test-github-token"
    state.copilotToken = "test-copilot-token"
    providerConfigs["github-copilot"] = createProviderConfig(
      "github-copilot",
      "https://unused.test",
    )
    const config = providerConfigs["github-copilot"]
    config.agentsModels = []
    expect(await getDiscoveredModelIds("/v1/models", "opencode/2.0")).toEqual(
      [],
    )
    expect(await getDiscoveredModelIds("/v1/models", "curl/8.0")).toEqual([
      alias,
    ])
    config.agentsModels = ["gpt-test"]
    expect(await getDiscoveredModelIds("/v1/models", "opencode/2.0")).toEqual(
      [],
    )
    config.agentsModels = [image]
    expect(await getDiscoveredModelIds("/v1/models", "opencode/2.0")).toEqual([
      alias,
    ])
    for (const userAgent of ["codex/1.0", "claude-cli/2.1", "deepseek/1.0"]) {
      expect(await getDiscoveredModelIds("/v1/models", userAgent)).toEqual([])
    }
    state.githubToken = undefined
    expect(await getDiscoveredModelIds("/v1/models", "opencode/2.0")).toEqual(
      [],
    )
    expect(await getDiscoveredModelIds("/v1/models", "curl/8.0")).toEqual([])
    state.githubToken = "test-github-token"
    setRouteConfig({ providers: { "github-copilot": { enabled: false } } })
    expect(await getDiscoveredModelIds("/v1/models", "opencode/2.0")).toEqual(
      [],
    )
    expect(await getDiscoveredModelIds("/v1/models", "curl/8.0")).toEqual([])
  })

  test("deduplicates cached Copilot image models and keeps their metadata", async () => {
    state.githubToken = "test-github-token"
    state.copilotToken = "test-copilot-token"
    state.models = createCopilotModels(["gpt-image-2.5-flare"])
    state.models.data[0].name = "Account Image Model"
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode/2.0" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data).toHaveLength(1)
    expect(data[0]).toMatchObject({
      id: "github-copilot/gpt-image-2.5-flare",
      name: "Account Image Model (github-copilot)",
      type: "image",
    })
  })

  test.each(
    ["dashscope", "alibaba"].flatMap((provider) =>
      [
        [`/${provider}/v1/models`, "curl/8.0"],
        ["/models", "curl/8.0"],
        ["/v1/models", "curl/8.0"],
        ["/v1/models", "opencode/2.0"],
        ["/v1/models", "claude-cli/2.1"],
        ["/v1/models", "codex/1.0"],
      ].map(([endpoint, userAgent]) => ({ provider, endpoint, userAgent })),
    ),
  )(
    "filters old $provider releases on $endpoint for $userAgent including explicit selections",
    async ({ provider, endpoint, userAgent }) => {
      installModelsDevCatalog({
        ...modelsDevProviderCatalogFixture,
        "alibaba-cn": {
          models: {
            ...modelsDevReleaseModelsFixture,
            deprecated: {
              id: "deprecated",
              status: "deprecated",
              release_date: "2026-05-02",
            },
          },
        },
      })
      enabledProviders = [provider]
      providerConfigs[provider] = {
        ...createProviderConfig(provider, "https://gateway.example"),
        modelsDevProviderId: provider === "alibaba" ? "alibaba-cn" : undefined,
        agentsModels: [
          ...Object.keys(modelsDevReleaseModelsFixture),
          "deprecated",
        ],
        models: { "before-cutoff": {}, "qwen-plus": {} },
      }
      fetchMock.mockImplementation(() =>
        Promise.resolve(
          Response.json({
            data: [
              { id: "upstream-only-model" },
              { id: "before-cutoff" },
              { id: "after-cutoff" },
            ],
          }),
        ),
      )
      const response = await createApp().request(endpoint, {
        headers: { "user-agent": userAgent },
      })
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        data?: Array<{ id: string }>
        models?: Array<{ slug: string }>
      }
      const ids =
        body.models?.map((model) => model.slug)
        ?? body.data?.map((model) => model.id)
        ?? []
      const providerIds =
        endpoint.startsWith(`/${provider}/`) ? ids : (
          ids
            .filter((id) => id.startsWith(`${provider}/`))
            .map((id) => id.slice(`${provider}/`.length))
        )
      const visibleIds = [
        "after-cutoff",
        "invalid-date",
        "on-cutoff",
        "unknown-date",
      ]
      expect(providerIds.sort()).toEqual(
        userAgent.startsWith("claude") ?
          visibleIds.map((id) => `my-claude-${id}[1m]`)
        : visibleIds,
      )
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each<[string, Array<string>]>([
    ["xai", ["grok-4.7", "grok-catalog-only"]],
    ["openrouter", ["openai/gpt-5.1-codex"]],
    ["deepseek", ["deepseek-flash", "deepseek-v4-pro"]],
    ["kimi", ["k3", "k3-256k"]],
    [
      "dashscope",
      [
        "deepseek-v4.1-flash",
        "glm-5.3",
        "kimi-k3",
        "qwen3.7-plus",
        "qwen3.8-flash",
        "qwen3.8-max",
      ],
    ],
  ])(
    "serves cached %s models on both endpoints without provider requests",
    async (provider, ids) => {
      enabledProviders = [provider]
      providerConfigs[provider] = createProviderConfig(
        provider,
        "https://reject.example",
      )
      const app = createApp()
      const raw = await app.request(`/${provider}/v1/models`)
      expect(raw.status).toBe(200)
      const rawBody = (await raw.json()) as { data: Array<{ id: string }> }
      expect(rawBody.data.map((model) => model.id)).toEqual(ids)
      const aggregated = await app.request("/v1/models")
      const body = (await aggregated.json()) as { data: Array<{ id: string }> }
      const expectedIds = ids.map((id) => `${provider}/${id}`)
      if (provider === "xai") expectedIds.push("xai/grok-imagine-image-2.0")
      expect(body.data.map((model) => model.id)).toEqual(expectedIds)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each(["xai", "openrouter", "deepseek", "kimi", "dashscope", "alibaba"])(
    "preserves scoped errors for missing %s records without remote fallback",
    async (provider) => {
      installModelsDevCatalog(modelsDevCatalogFixture)
      enabledProviders = [provider]
      providerConfigs[provider] = {
        ...createProviderConfig(provider, "https://reject.example"),
        modelsDevProviderId: provider === "alibaba" ? "alibaba-cn" : undefined,
      }
      const raw = await createApp().request(`/${provider}/v1/models`)
      expect(raw.status).toBe(503)
      expect(await raw.json()).toMatchObject({
        error: { type: "service_unavailable" },
      })
      const aggregated = await createApp().request("/v1/models")
      const body = (await aggregated.json()) as { data: Array<{ id: string }> }
      expect(body.data.map((model) => model.id)).toEqual(
        provider === "xai" ? ["xai/grok-imagine-image-2.0"] : [],
      )
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each(["kimi", "alibaba", "custom"])(
    "honors explicit models.dev mappings for %s while keeping the gateway provider name",
    async (provider) => {
      enabledProviders = [provider]
      providerConfigs[provider] = {
        ...createProviderConfig(provider, "https://reject.example"),
        modelsDevProviderId: "openrouter",
      }
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data[0]).toMatchObject({
        id: `${provider}/openai/gpt-5.1-codex`,
        limit: { context: 400_000, output: 128_000 },
      })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test("keeps Codex catalog discovery remote and Copilot records intact while other providers stay local", async () => {
    enableCodexCatalog()
    enabledProviders.push("xai", "openrouter", "deepseek", "kimi", "dashscope")
    for (const provider of enabledProviders.filter((name) => name !== "codex"))
      providerConfigs[provider] = createProviderConfig(
        provider,
        "https://reject.example",
      )
    state.models = createCopilotModels(["claude-sonnet-4.6"])
    state.models.data[0].supported_endpoints = ["/v1/messages"]
    const original = structuredClone(state.models)
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex/1.0" },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    const slugs = body.models.map((model) => model.slug)
    for (const slug of [
      "gpt-native",
      "claude-sonnet-4-6",
      "xai/grok-catalog-only",
      "openrouter/openai/gpt-5.1-codex",
      "deepseek/deepseek-flash",
      "kimi/k3",
      "dashscope/qwen3.8-max",
    ])
      expect(slugs).toContain(slug)
    expect(state.models).toEqual(original)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toStartWith(
      "https://chatgpt.com/backend-api/codex/models",
    )
  })

  test.each([
    { selection: undefined, visible: true },
    { selection: ["deepseek-v4.1-flash-1214"], visible: true },
    { selection: ["qwen3.8-max"], visible: false },
    { selection: [], visible: false },
  ])(
    "discovers custom DashScope models with selection $selection",
    async ({ selection, visible }) => {
      const modelId = "deepseek-v4.1-flash-1214"
      enabledProviders = ["dashscope"]
      providerConfigs.dashscope = {
        ...createProviderConfig("dashscope", "https://reject.example"),
        agentsModels: selection ? [...selection] : undefined,
        models: {
          [modelId]: {
            inputModalities: ["text", "image"],
            reasoningEfforts: ["max"],
            contextWindow: 1_000_000,
          },
        },
      }
      const app = createApp()
      const raw = await app.request("/dashscope/v1/models")
      expect(raw.status).toBe(200)
      const rawBody = (await raw.json()) as { data: Array<{ id: string }> }
      const rawCustom = rawBody.data.filter(({ id }) => id === modelId)
      expect(rawCustom).toHaveLength(1)
      expect(rawCustom[0]).toMatchObject({ context_window: 1_000_000 })
      const response = await app.request("/v1/models", {
        headers: { "user-agent": "opencode/2.0" },
      })
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      const custom = data.filter(({ id }) => id === `dashscope/${modelId}`)
      expect(custom).toHaveLength(visible ? 1 : 0)
      if (visible)
        expect(custom[0]).toMatchObject({
          capabilities: { input: ["text", "image"] },
          variants: [{ id: "max" }],
        })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each(["curl/8.0", "claude-cli/2.1", "opencode/2.0", "codex/1.0"])(
    "serves cached Alibaba CN discovery for %s without remote requests",
    async (userAgent) => {
      enabledProviders = ["dashscope"]
      providerConfigs.dashscope = createProviderConfig(
        "dashscope",
        "https://reject.example",
      )
      const raw = await createApp().request("/dashscope/v1/models")
      expect(raw.status).toBe(200)
      const rawBody = (await raw.json()) as { data: Array<{ id: string }> }
      expect(rawBody.data).toHaveLength(6)
      expect(rawBody.data.map((model) => model.id)).not.toContain(
        "ZHIPU/GLM-5.3-FlashX",
      )
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": userAgent },
      })
      expect(response.status).toBe(200)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each([
    "opencode/2.0.24",
    "custom-client (OpenCode2; Windows)",
    "codex-cli/1.0.0 (opencode integration)",
  ])(
    "returns v2 models when the user agent contains OpenCode: %s",
    async (userAgent) => {
      state.models = createCopilotModels(["gpt-test", "claude-sonnet-4.6"])
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": userAgent },
      })
      const body = (await response.json()) as {
        data: Array<OpencodeModel>
        has_more: boolean
      }
      expect(response.status).toBe(200)
      expect(response.headers.get("cache-control")).toBe("private, no-store")
      expect(response.headers.get("vary")).toBe("User-Agent")
      expect(body.has_more).toBe(false)
      expect(body.data.map((model) => model.modelID)).toEqual([
        "gpt-test",
        "claude-sonnet-4-6",
      ])
      expect(body.data[0]).toMatchObject({
        providerID: "local",
        package: "@opencode/ai/providers/openai/responses",
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 200_000, output: 32_000 },
        cost: [],
        status: "active",
      })
      expect(body.data[1].id).not.toContain("[1m]")
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test("does not treat a missing or unrelated user agent as OpenCode", () => {
    expect(isOpencodeUserAgent(undefined)).toBe(false)
    expect(isOpencodeUserAgent("claude-cli/2.1.258")).toBe(false)
  })

  test("discovers Codex and xAI image models from the gateway with image packages", async () => {
    enableCodexCatalog()
    enabledProviders.push("xai")
    providerConfigs.xai = createProviderConfig("xai", "https://unused.example")
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    const images = data.filter((model) => model.type === "image")
    expect(images.map((model) => model.id)).toEqual([
      "codex/gpt-image-2",
      "xai/grok-imagine-image-2.0",
    ])
    for (const image of images) {
      expect(image).toMatchObject({
        modelID: image.id,
        providerID: "local",
        package: "@opencode/ai/providers/openai/images",
        capabilities: {
          tools: false,
          input: ["text", "image"],
          output: ["image"],
        },
        variants: [],
        cost: [],
        limit: { context: 0, output: 0 },
        enabled: true,
      })
    }
    expect(images[0].family).toBe("gpt-image")
    expect(images[1].family).toBe("grok-imagine")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test.each([
    { provider: "codex", id: "gpt-image-2", chat: "gpt-6-luna" },
    { provider: "xai", id: "grok-imagine-image-2.0", chat: "grok-4.7" },
  ])(
    "applies model selections and provider availability to $provider image models",
    async ({ provider, id, chat }) => {
      enableCodexCatalog()
      enabledProviders = [provider]
      providerConfigs.xai = createProviderConfig(
        "xai",
        "https://unused.example",
      )
      const config = providerConfigs[provider]!
      const request = async () => {
        const response = await createApp().request("/v1/models", {
          headers: { "user-agent": "opencode" },
        })
        expect(response.status).toBe(200)
        return ((await response.json()) as { data: Array<OpencodeModel> }).data
      }
      config.agentsModels = [id]
      expect((await request()).map((model) => model.id)).toEqual([
        `${provider}/${id}`,
      ])
      config.agentsModels = [chat]
      expect((await request()).map((model) => model.id)).toEqual([
        `${provider}/${chat}`,
      ])
      config.agentsModels = []
      expect(await request()).toEqual([])
      delete config.agentsModels
      config.enabled = false
      enabledProviders = []
      expect(await request()).toEqual([])
      enabledProviders = [provider]
      providerConfigs[provider] = null
      expect(await request()).toEqual([])
    },
  )

  test("merges a listed xAI image model without duplicates and preserves catalog metadata", async () => {
    const id = "grok-imagine-image-2.0"
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      xai: {
        models: {
          [id]: {
            id,
            name: "Catalog Imagine",
            release_date: "2026-10-01",
            modalities: { input: ["text"], output: ["image"] },
            cost: { input: 1, output: 2 },
          },
        },
      },
    })
    enabledProviders = ["xai"]
    providerConfigs.xai = createProviderConfig("xai", "https://unused.example")
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data).toHaveLength(1)
    expect(data[0]).toMatchObject({
      id: `xai/${id}`,
      name: "Catalog Imagine (xai)",
      type: "image",
      package: "@opencode/ai/providers/openai/images",
      capabilities: { tools: false, input: ["text"], output: ["image"] },
      cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }],
      time: { released: Date.parse("2026-10-01") },
    })
  })

  test("uses image output metadata for additional catalog models while keeping mixed output on Responses", async () => {
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      images: {
        models: {
          image: {
            id: "image",
            modalities: { input: ["text", "image"], output: ["image"] },
            reasoning_options: [{ type: "effort", values: ["high"] }],
          },
          mixed: {
            id: "mixed",
            modalities: { input: ["text"], output: ["text", "image"] },
          },
        },
      },
    })
    enabledProviders = ["custom"]
    providerConfigs.custom = {
      ...createProviderConfig("custom", "https://unused.example"),
      modelsDevProviderId: "images",
    }
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data[0]).toMatchObject({
      id: "custom/image",
      type: "image",
      package: "@opencode/ai/providers/openai/images",
      capabilities: { tools: false, output: ["image"] },
      variants: [],
      limit: { context: 0, output: 0 },
    })
    expect(data[1]).toMatchObject({
      id: "custom/mixed",
      package: "@opencode/ai/providers/openai/responses",
      capabilities: { output: ["text", "image"] },
    })
    expect(data[1].type).toBeUndefined()
  })

  test.each([{ type: "image" }, { output_modalities: ["image"] }])(
    "recognizes upstream image metadata %j without a catalog entry",
    async (metadata) => {
      enabledProviders = ["custom"]
      providerConfigs.custom = createProviderConfig(
        "custom",
        "https://custom.example",
      )
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(
          Response.json({
            data: [
              {
                id: "upstream-image",
                input_modalities: ["text", "image"],
                reasoning_efforts: ["high"],
                ...metadata,
              },
            ],
          }),
        ),
      )
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data).toHaveLength(1)
      expect(data[0]).toMatchObject({
        id: "custom/upstream-image",
        type: "image",
        package: "@opencode/ai/providers/openai/images",
        capabilities: {
          tools: false,
          input: ["text", "image"],
          output: ["image"],
        },
        variants: [],
        cost: [],
      })
    },
  )

  test.each(
    ["/models", "/v1/models"].flatMap((endpoint) =>
      ["claude-cli/2.1", "codex/1.0", "DeepSeek-Harness"].flatMap((userAgent) =>
        [false, true].map((selected) => ({ endpoint, userAgent, selected })),
      ),
    ),
  )(
    "excludes built-in image models on $endpoint for $userAgent with selected=$selected",
    async ({ endpoint, userAgent, selected }) => {
      enableCodexCatalog()
      enabledProviders.push("xai")
      providerConfigs.xai = createProviderConfig(
        "xai",
        "https://unused.example",
      )
      if (selected) {
        providerConfigs.codex!.agentsModels = ["gpt-native", "gpt-image-2"]
        providerConfigs.xai.agentsModels = [
          "grok-4.7",
          "grok-imagine-image-2.0",
        ]
        providerConfigs.xai.models = { "grok-imagine-image-2.0": {} }
      }
      const ids = await getDiscoveredModelIds(endpoint, userAgent)
      expect(ids).toContain("xai/grok-4.7")
      expect(ids).not.toContain("codex/gpt-image-2")
      expect(ids).not.toContain("xai/grok-imagine-image-2.0")
    },
  )

  test.each(
    ["/models", "/v1/models"].flatMap((endpoint) =>
      [
        "claude-cli/2.1",
        "codex/1.0",
        "DeepSeek-Harness",
        "curl/8.0",
        "opencode",
      ].map((userAgent) => ({ endpoint, userAgent })),
    ),
  )(
    "filters catalog image models while preserving vision and mixed output on $endpoint for $userAgent",
    async ({ endpoint, userAgent }) => {
      const models = {
        "catalog-image": {
          id: "catalog-image",
          modalities: { input: ["text", "image"], output: ["image"] },
        },
        "vision-chat": {
          id: "vision-chat",
          modalities: { input: ["text", "image"], output: ["text"] },
        },
        "mixed-output": {
          id: "mixed-output",
          modalities: { input: ["text"], output: ["text", "image"] },
        },
      }
      installModelsDevCatalog({
        ...modelsDevCatalogFixture,
        "image-catalog": { models },
      })
      enabledProviders = ["custom"]
      providerConfigs.custom = {
        ...createProviderConfig("custom", "https://unused.example"),
        modelsDevProviderId: "image-catalog",
        models: { "catalog-image": {} },
        agentsModels: Object.keys(models),
      }
      const ids = await getDiscoveredModelIds(endpoint, userAgent)
      expect(ids).toContain("custom/vision-chat")
      expect(ids).toContain("custom/mixed-output")
      expect(ids.includes("custom/catalog-image")).toBe(
        userAgent === "curl/8.0" || userAgent === "opencode",
      )
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each([
    "claude-cli/2.1",
    "codex/1.0",
    "DeepSeek-Harness",
    "curl/8.0",
    "opencode",
  ])(
    "filters upstream image metadata while preserving chat models for %s",
    async (userAgent) => {
      const models = [
        { id: "typed-image", type: "image" },
        { id: "output-image", output_modalities: ["image"] },
        { id: "capabilities-image", capabilities: { type: "image" } },
        {
          id: "architecture-image",
          architecture: { output_modalities: ["image"] },
        },
        { id: "vision-chat", input_modalities: ["text", "image"] },
        { id: "mixed-output", output_modalities: ["text", "image"] },
      ]
      enabledProviders = ["custom"]
      providerConfigs.custom = {
        ...createProviderConfig("custom", "https://custom.example"),
        agentsModels: models.map((model) => model.id),
      }
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(Response.json({ data: models })),
      )
      const ids = await getDiscoveredModelIds("/v1/models", userAgent)
      expect(ids).toContain("custom/vision-chat")
      expect(ids).toContain("custom/mixed-output")
      for (const model of models.slice(0, 4)) {
        expect(ids.includes(`custom/${model.id}`)).toBe(
          userAgent === "curl/8.0" || userAgent === "opencode",
        )
      }
    },
  )

  test.each(["claude-cli/2.1", "codex/1.0", "DeepSeek-Harness"])(
    "excludes Copilot image capabilities while keeping vision chat for %s",
    async (userAgent) => {
      state.models = createCopilotModels(["copilot-image", "vision-chat"])
      state.models.data[0].capabilities.type = "image"
      for (const model of state.models.data) {
        model.supported_endpoints = ["/chat/completions"]
        model.capabilities.supports.vision = true
      }
      const originalModels = structuredClone(state.models)
      const ids = await getDiscoveredModelIds("/v1/models", userAgent)
      expect(ids).not.toContain("copilot-image")
      expect(ids).toContain("vision-chat")
      expect(state.models).toEqual(originalModels)
    },
  )

  test.each(["/v1/models", "/codex/v1/models"])(
    "excludes native Codex image catalog entries and aliases at %s",
    async (endpoint) => {
      enableCodexCatalog()
      codexCatalogModels.push(
        { slug: "gpt-image-2" },
        { slug: "typed-image", type: "image" },
        { slug: "output-image", output_modalities: ["image"] },
        { slug: "mixed-output", output_modalities: ["text", "image"] },
      )
      providerConfigs.codex!.agentsModels = codexCatalogModels.map(
        (model) => model.slug as string,
      )
      const ids = await getDiscoveredModelIds(endpoint, "codex/1.0")
      expect(ids).toContain("gpt-native")
      expect(ids).toContain("mixed-output")
      for (const id of ["gpt-image-2", "typed-image", "output-image"]) {
        expect(ids).not.toContain(id)
        expect(ids).not.toContain(`codex/${id}`)
      }
    },
  )

  test.each(["/models", "/v1/models"])(
    "includes built-in image models in the default catalog at %s",
    async (endpoint) => {
      enableCodexCatalog()
      enabledProviders.push("xai")
      providerConfigs.codex!.agentsModels = ["gpt-6-luna"]
      providerConfigs.xai = {
        ...createProviderConfig("xai", "https://unused.example"),
        agentsModels: [],
      }
      const response = await createApp().request(endpoint)
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as {
        data: Array<Record<string, unknown> & { id: string }>
      }
      expect(data.map((model) => model.id)).toContain("codex/gpt-6-luna")
      expect(data.map((model) => model.id)).toContain("xai/grok-4.7")
      const images = data.filter((model) => model.type === "image")
      expect(images.map((model) => model.id)).toEqual([
        "codex/gpt-image-2",
        "xai/grok-imagine-image-2.0",
      ])
      for (const image of images) {
        expect(image).toMatchObject({
          object: "model",
          input_modalities: ["text", "image"],
          output_modalities: ["image"],
        })
        expect(image).not.toHaveProperty("package")
      }
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test("skips unavailable providers in the default image-inclusive catalog", async () => {
    enableCodexCatalog()
    enabledProviders.push("xai")
    providerConfigs.codex = null
    const unavailable = await createApp().request("/models")
    expect(await unavailable.json()).toMatchObject({ data: [] })
  })

  test("preserves chat selections and excludes selected images for DeepSeek", async () => {
    enableCodexCatalog()
    providerConfigs.codex!.agentsModels = ["gpt-6-luna"]
    const request = () =>
      createApp().request("/models", {
        headers: { "user-agent": "DeepSeek-Harness" },
      })
    const chat = await request()
    expect(await chat.text()).not.toContain("gpt-image-2")
    providerConfigs.codex!.agentsModels = ["gpt-image-2"]
    const image = await request()
    expect(await image.json()).toMatchObject({ data: [] })
  })

  test.each<{
    name: string
    configured?: unknown
    context: number
    input?: number
    expectedContext: number
    expectedInput?: number
  }>([
    {
      name: "both limits above the default",
      context: 1_000_000,
      input: 900_000,
      expectedContext: 400_000,
      expectedInput: 400_000,
    },
    {
      name: "only context above the default",
      context: 500_000,
      input: 250_000,
      expectedContext: 400_000,
      expectedInput: 250_000,
    },
    {
      name: "both limits below the default",
      context: 200_000,
      input: 180_000,
      expectedContext: 200_000,
      expectedInput: 180_000,
    },
    {
      name: "both limits equal to the default",
      context: 400_000,
      input: 400_000,
      expectedContext: 400_000,
      expectedInput: 400_000,
    },
    {
      name: "limits between the old and new defaults",
      context: 350_000,
      input: 320_000,
      expectedContext: 350_000,
      expectedInput: 320_000,
    },
    {
      name: "missing input stays omitted",
      context: 1_000_000,
      expectedContext: 400_000,
    },
    {
      name: "input still cannot exceed the original context",
      context: 200_000,
      input: 400_000,
      expectedContext: 200_000,
      expectedInput: 200_000,
    },
    {
      name: "a lower configured ceiling",
      configured: 150_000,
      context: 400_000,
      input: 250_000,
      expectedContext: 150_000,
      expectedInput: 150_000,
    },
    {
      name: "an explicitly configured old default",
      configured: 300_000,
      context: 1_000_000,
      input: 900_000,
      expectedContext: 300_000,
      expectedInput: 300_000,
    },
    {
      name: "a higher configured ceiling",
      configured: 750_000,
      context: 1_000_000,
      input: 900_000,
      expectedContext: 750_000,
      expectedInput: 750_000,
    },
    {
      name: "a higher ceiling never expands limits",
      configured: 1_000_000,
      context: 400_000,
      input: 250_000,
      expectedContext: 400_000,
      expectedInput: 250_000,
    },
    {
      name: "output is unaffected by a low ceiling",
      configured: 10_000,
      context: 400_000,
      input: 250_000,
      expectedContext: 10_000,
      expectedInput: 10_000,
    },
    {
      name: "fractional configuration is rounded down",
      configured: 150_000.9,
      context: 400_000,
      input: 250_000,
      expectedContext: 150_000,
      expectedInput: 150_000,
    },
    ...[0, -1, 0.5, null, "600000"].map((configured) => ({
      name: `invalid ceiling ${JSON.stringify(configured)} uses the default`,
      configured,
      context: 1_000_000,
      input: 900_000,
      expectedContext: 400_000,
      expectedInput: 400_000,
    })),
  ])(
    "applies the OpenCode context window ceiling: $name",
    async ({ configured, context, input, expectedContext, expectedInput }) => {
      setRouteConfig({ opencodeModelContextWindow: configured })
      state.models = createCopilotModels(["gpt-test"])
      state.models.data[0].capabilities.limits = {
        max_context_window_tokens: context,
        ...(input !== undefined && { max_prompt_tokens: input }),
        max_output_tokens: 32_000,
      }
      const original = structuredClone(state.models)
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode/2.0.24" },
      })
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data[0].limit).toEqual({
        context: expectedContext,
        ...(expectedInput !== undefined && { input: expectedInput }),
        output: 32_000,
      })
      expect(state.models).toEqual(original)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test("caps models.dev limits and per-model overrides without mutating their metadata", async () => {
    setRouteConfig({ opencodeModelContextWindow: 150_000 })
    const catalogModel = {
      id: "catalog-model",
      limit: { context: 1_000_000, input: 900_000, output: 64_000 },
    }
    const originalCatalog = structuredClone(catalogModel)
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      catalog: { models: { "catalog-model": catalogModel } },
    })
    enabledProviders = ["custom"]
    providerConfigs.custom = {
      ...createProviderConfig("custom", "https://custom.example"),
      modelsDevProviderId: "catalog",
      models: {
        "catalog-model": { contextWindow: 800_000, maxOutputTokens: 128_000 },
      },
    }
    const originalConfig = structuredClone(providerConfigs.custom)
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(Response.json({ data: [{ id: "catalog-model" }] })),
    )
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    expect(response.status).toBe(200)
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data[0].limit).toEqual({
      context: 150_000,
      input: 150_000,
      output: 128_000,
    })
    expect(catalogModel).toEqual(originalCatalog)
    expect(providerConfigs.custom).toEqual(originalConfig)
  })

  test("uses the new ceiling after the gateway config cache is refreshed", async () => {
    state.models = createCopilotModels(["gpt-test"])
    state.models.data[0].capabilities.limits = {
      max_context_window_tokens: 1_000_000,
      max_prompt_tokens: 900_000,
      max_output_tokens: 128_000,
    }
    for (const ceiling of [150_000, 600_000]) {
      setRouteConfig({ opencodeModelContextWindow: ceiling })
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data[0].limit).toEqual({
        context: ceiling,
        input: ceiling,
        output: 128_000,
      })
    }
  })

  test.each(["curl/8.0", "claude-cli/2.1.258"])(
    "leaves non-OpenCode model limits unchanged for %s",
    async (userAgent) => {
      setRouteConfig({ opencodeModelContextWindow: 64_000 })
      state.models = createCopilotModels(["gpt-test"])
      const limits = {
        max_context_window_tokens: 1_000_000,
        max_prompt_tokens: 900_000,
        max_output_tokens: 128_000,
      }
      state.models.data[0].capabilities.limits = limits
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": userAgent },
      })
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as ModelsResponse
      expect(data[0].capabilities.limits).toEqual(limits)
    },
  )

  test("reuses models.dev capabilities, limits and all price tiers over Responses", async () => {
    const catalogModel = {
      id: "catalog-model",
      name: "Catalog Model",
      family: "gpt",
      release_date: "2026-09-01",
      status: "beta",
      tool_call: false,
      modalities: { input: ["text", "image"], output: ["text"] },
      limit: { context: 150_000, input: 120_000, output: 40_000 },
      reasoning_options: [{ type: "effort", values: ["none", "high", "high"] }],
      cost: {
        input: 1,
        output: 3,
        cache_read: 0.1,
        cache_write: 1.25,
        tiers: [
          {
            input: 2,
            output: 6,
            cache_read: 0.2,
            cache_write: 2.5,
            tier: { type: "context", size: 100_000 },
          },
        ],
      },
      provider: {
        npm: "@ai-sdk/openai",
        api: "https://catalog.example/responses",
        headers: { authorization: "upstream-only" },
      },
    }
    const original = structuredClone(catalogModel)
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      catalog: { models: { "catalog-model": catalogModel } },
    })
    enabledProviders = ["custom"]
    providerConfigs.custom = {
      ...createProviderConfig("custom", "https://custom.example"),
      modelsDevProviderId: "catalog",
      models: { "catalog-model": { supportPdf: true } },
    }
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(Response.json({ data: [{ id: "catalog-model" }] })),
    )
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode/2.0.24" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data[0]).toMatchObject({
      id: "custom/catalog-model",
      modelID: "custom/catalog-model",
      package: "@opencode/ai/providers/openai/responses",
      family: "gpt",
      capabilities: {
        tools: false,
        input: ["text", "image", "pdf"],
        output: ["text"],
      },
      limit: catalogModel.limit,
      time: { released: Date.parse(catalogModel.release_date) },
      status: "beta",
      variants: [
        {
          id: "none",
          body: { reasoning: { effort: "none" } },
        },
        { id: "high", body: { reasoning: { effort: "high" } } },
      ],
      cost: [
        { input: 1, output: 3, cache: { read: 0.1, write: 1.25 } },
        {
          input: 2,
          output: 6,
          cache: { read: 0.2, write: 2.5 },
          tier: { type: "context", size: 100_000 },
        },
      ],
    })
    expect(data[0]).not.toHaveProperty("headers")
    expect(data[0]).not.toHaveProperty("settings")
    expect(catalogModel).toEqual(original)
  })

  test("uses Copilot's live limits and looks up catalog prices using its original Claude ID", async () => {
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      "github-copilot": {
        models: {
          "claude-sonnet-4.6": {
            id: "claude-sonnet-4.6",
            limit: { context: 1_000_000, output: 64_000 },
            cost: {
              input: 3,
              output: 15,
              context_over_200k: { input: 6, output: 22.5 },
            },
          },
        },
      },
    })
    state.models = createCopilotModels(["claude-sonnet-4.6"])
    state.models.data[0].preview = true
    state.models.data[0].capabilities.limits = {
      max_context_window_tokens: 200_000,
      max_prompt_tokens: 180_000,
      max_output_tokens: 16_000,
    }
    state.models.data[0].capabilities.supports = {
      tool_calls: false,
      vision: true,
      reasoning_effort: ["low", "high"],
    }
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data[0]).toMatchObject({
      id: "claude-sonnet-4-6",
      limit: { context: 200_000, input: 180_000, output: 16_000 },
      capabilities: { tools: false, input: ["text", "image"] },
      status: "beta",
      cost: [
        { input: 3, output: 15, cache: { read: 0, write: 0 } },
        {
          input: 6,
          output: 22.5,
          cache: { read: 0, write: 0 },
          tier: { type: "context", size: 200_001 },
        },
      ],
    })
  })

  test("applies agent model selections and discovers configured models absent from upstream", async () => {
    enabledProviders = ["custom"]
    providerConfigs["github-copilot"] = {
      ...createProviderConfig("github-copilot", "https://copilot.example"),
      agentsModels: ["claude-sonnet-4-6"],
    }
    providerConfigs.custom = {
      ...createProviderConfig("custom", "https://custom.example"),
      pricingCurrency: "USD",
      agentsModels: ["configured"],
      models: {
        configured: {
          contextWindow: 80_000,
          maxOutputTokens: 12_000,
          inputModalities: ["text", "image"],
          reasoningEfforts: ["high"],
          pricing: { input: 0.5, output: 1, cachedInput: 0.05 },
        },
      },
    }
    state.models = createCopilotModels(["gpt-hidden", "claude-sonnet-4.6"])
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(Response.json({ data: [{ id: "hidden" }] })),
    )
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data.map((model) => model.id)).toEqual([
      "claude-sonnet-4-6",
      "custom/configured",
    ])
    expect(data[1]).toMatchObject({
      limit: { context: 80_000, output: 12_000 },
      capabilities: { input: ["text", "image"] },
      variants: [{ id: "high" }],
      cost: [{ input: 0.5, output: 1, cache: { read: 0.05, write: 0 } }],
    })
  })

  test.each(
    ["/models", "/v1/models"].flatMap((endpoint) =>
      [
        { userAgent: "deepseek/1.0", selected: true },
        { userAgent: "DeepSeek-Code/1.0", selected: true },
        { userAgent: "curl/8.0", selected: false },
        { userAgent: "client-deepseek/1.0", selected: false },
        { userAgent: undefined, selected: false },
      ].map((client) => ({ endpoint, ...client })),
    ),
  )(
    "filters default model discovery for DeepSeek prefixes on $endpoint with userAgent=$userAgent",
    async ({ endpoint, userAgent, selected }) => {
      state.models = createCopilotModels(["copilot-visible", "copilot-hidden"])
      enabledProviders = ["alibaba", "hidden"]
      providerConfigs = {
        "github-copilot": {
          ...createProviderConfig("github-copilot", "https://copilot.example"),
          agentsModels: ["copilot-visible"],
        },
        alibaba: {
          ...createProviderConfig("alibaba", "https://reject.example"),
          modelsDevProviderId: "alibaba-cn",
          agentsModels: ["deepseek-v4.1-flash-1017", "deepseek-v4.1-flash"],
        },
        hidden: {
          ...createProviderConfig("hidden", "https://reject.example"),
          modelsDevProviderId: "alibaba-cn",
          agentsModels: [],
        },
      }
      const cachedIds = [
        "deepseek-v4.1-flash",
        "glm-5.3",
        "kimi-k3",
        "qwen3.7-plus",
        "qwen3.8-flash",
        "qwen3.8-max",
      ]

      const response = await createApp().request(endpoint, {
        headers: userAgent === undefined ? {} : { "user-agent": userAgent },
      })

      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        object: string
        data: Array<{ id: string; object: string }>
        has_more: boolean
      }
      expect(body.object).toBe("list")
      expect(body.has_more).toBe(false)
      expect(body.data.every((model) => model.object === "model")).toBe(true)
      expect(body.data.map((model) => model.id)).toEqual(
        selected ?
          [
            "copilot-visible",
            "alibaba/deepseek-v4.1-flash-1017",
            "alibaba/deepseek-v4.1-flash",
          ]
        : [
            "copilot-visible",
            "copilot-hidden",
            ...cachedIds.map((id) => `alibaba/${id}`),
            ...cachedIds.map((id) => `hidden/${id}`),
          ],
      )
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each(
    ["/models", "/v1/models"].flatMap((endpoint) =>
      [false, true].map((fullCatalog) => ({ endpoint, fullCatalog })),
    ),
  )(
    "includes manually selected models absent from models.dev on $endpoint with fullCatalog=$fullCatalog",
    async ({ endpoint, fullCatalog }) => {
      setCatalogLimit(1)
      enabledProviders = ["alibaba"]
      providerConfigs.alibaba = {
        ...createProviderConfig("alibaba", "https://reject.example"),
        modelsDevProviderId: "alibaba-cn",
        agentsModels: ["deepseek-v4.1-flash-1017", "deepseek-v4.1-flash"],
      }

      const response = await createApp(fullCatalog).request(endpoint, {
        headers: { "user-agent": "codex-cli/0.160.0" },
      })

      expect(response.status).toBe(200)
      const body = (await response.json()) as CodexModelsResponse
      const models = body.models.filter((model) =>
        model.slug.startsWith("alibaba/"),
      )
      expect(models.map((model) => model.slug).sort()).toEqual([
        "alibaba/deepseek-v4.1-flash",
        "alibaba/deepseek-v4.1-flash-1017",
      ])
      expect(
        models.find(
          (model) => model.slug === "alibaba/deepseek-v4.1-flash-1017",
        ),
      ).toMatchObject({
        display_name: "deepseek-v4.1-flash-1017 (alibaba)",
        supported_in_api: true,
        visibility: "list",
        use_responses_lite: true,
      })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each(["USD", "CNY"])(
    "converts %s pricing overrides to USD",
    async (pricingCurrency) => {
      enabledProviders = ["opencode-go"]
      providerConfigs["opencode-go"] = {
        ...createProviderConfig("opencode-go", "https://unused.example"),
        agentsModels: ["gpt-6-luna"],
        pricingCurrency,
        models: {
          "gpt-6-luna": {
            contextWindow: 10_000,
            maxOutputTokens: 20_000,
            inputModalities: ["text"],
            pricing: {
              input: 1,
              cachedInput: 0.1,
              tiers: [
                { input: 2, output: 8 },
                { input: 1, output: 4, maxInputTokens: 5_000 },
              ],
            },
          },
        },
      }
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data[0].limit).toEqual({ context: 10_000, output: 10_000 })
      expect(data[0].capabilities.input).toEqual(["text", "pdf"])
      // CNY prices are divided by the fixed 6.7 rate and rounded to 6 decimals.
      expect(data[0].cost).toEqual(
        pricingCurrency === "USD" ?
          [
            { input: 1, output: 4, cache: { read: 0.1, write: 0 } },
            {
              input: 2,
              output: 8,
              cache: { read: 0.1, write: 0 },
              tier: { type: "context", size: 5_001 },
            },
          ]
        : [
            {
              input: 0.149254,
              output: 0.597015,
              cache: { read: 0.014925, write: 0 },
            },
            {
              input: 0.298507,
              output: 1.19403,
              cache: { read: 0.014925, write: 0 },
              tier: { type: "context", size: 5_001 },
            },
          ],
      )
    },
  )

  test("reads Alibaba CN prices in USD for OpenCode", async () => {
    enabledProviders = ["dashscope"]
    providerConfigs.dashscope = createProviderConfig(
      "dashscope",
      "https://dashscope.example",
    )
    providerConfigs.dashscope.agentsModels = ["deepseek-v4.1-flash"]
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data[0].cost).toEqual([
      {
        input: 0.15,
        output: 0.6,
        cache: { read: 0.003, write: 0 },
      },
    ])
  })

  test("converts CNY and custom currency provider pricing using configured exchangeRates for OpenCode", async () => {
    setRouteConfig({ exchangeRates: { CNY: 7.2, GBP: 0.8 } })
    enabledProviders = ["custom"]
    providerConfigs.custom = {
      ...createProviderConfig("custom", "https://custom.example"),
      pricingCurrency: "CNY",
      agentsModels: ["model-cny"],
      models: {
        "model-cny": {
          pricing: { input: 7.2, output: 14.4, cachedInput: 0.72 },
        },
      },
    }
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data[0].cost).toEqual([
      {
        input: 1,
        output: 2,
        cache: { read: 0.1, write: 0 },
      },
    ])

    providerConfigs.custom = {
      ...createProviderConfig("custom", "https://custom.example"),
      pricingCurrency: "GBP",
      agentsModels: ["model-gbp"],
      models: {
        "model-gbp": {
          pricing: { input: 0.8, output: 1.6 },
        },
      },
    }
    const gbpResponse = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data: gbpData } = (await gbpResponse.json()) as {
      data: Array<OpencodeModel>
    }
    expect(gbpData[0].cost).toEqual([
      {
        input: 1,
        output: 2,
        cache: { read: 0, write: 0 },
      },
    ])
  })

  test("tolerates malformed models.dev metadata and unsupported efforts", async () => {
    enabledProviders = ["custom"]
    providerConfigs.custom = createProviderConfig(
      "custom",
      "https://custom.example",
    )
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      custom: {
        models: {
          "broken-pricing": {
            id: "broken-pricing",
            cost: { input: 1, output: 2, tiers: {} },
          },
          "odd-efforts": {
            id: "odd-efforts",
            reasoning_options: [
              null,
              { type: "effort", values: ["high", "minimal", "default", "low"] },
            ],
          },
        },
      },
    })
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json({
          data: [{ id: "broken-pricing" }, { id: "odd-efforts" }],
        }),
      ),
    )
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    expect(response.status).toBe(200)
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data[0].variants).toEqual([])
    expect(data[0].cost).toEqual([
      { input: 1, output: 2, cache: { read: 0, write: 0 } },
    ])
    expect(data[1].variants).toEqual([
      { id: "high", body: { reasoning: { effort: "high" } } },
      { id: "minimal", body: { reasoning: { effort: "minimal" } } },
      { id: "low", body: { reasoning: { effort: "low" } } },
    ])
    expect(data[1].cost).toEqual([])
  })

  test("keeps unknown pricing empty and preserves published zero prices", async () => {
    enabledProviders = ["custom"]
    providerConfigs.custom = createProviderConfig(
      "custom",
      "https://custom.example",
    )
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      custom: {
        models: {
          free: { id: "free", cost: { input: 0, output: 0 } },
          unknown: { id: "unknown" },
        },
      },
    })
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json({
          data: [{ id: "free" }, { id: "unknown" }, { id: "unknown" }],
        }),
      ),
    )
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data).toHaveLength(2)
    expect(data[0].cost).toEqual([
      { input: 0, output: 0, cache: { read: 0, write: 0 } },
    ])
    expect(data[1].cost).toEqual([])
    expect(data[1].limit).toEqual({ context: 256_000, output: 32_000 })
  })

  test("discovers OpenRouter modalities and limits from models.dev", async () => {
    enabledProviders = ["openrouter"]
    providerConfigs.openrouter = createProviderConfig(
      "openrouter",
      "https://openrouter.example",
    )
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data[0]).toMatchObject({
      id: "openrouter/openai/gpt-5.1-codex",
      modelID: "openrouter/openai/gpt-5.1-codex",
      capabilities: { input: ["text", "image"] },
      limit: { context: 400_000, output: 128_000 },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("uses built-in Codex prices and skips unavailable providers for OpenCode", async () => {
    enableCodexCatalog()
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data.find((model) => model.id === "codex/gpt-6-luna")).toMatchObject(
      {
        capabilities: { input: ["text", "image", "pdf"] },
        limit: { context: 400_000, input: 400_000, output: 128_000 },
        cost: [
          { input: 0.1, output: 0.5, cache: { read: 0.01, write: 0.125 } },
        ],
      },
    )
    expect(fetchMock).not.toHaveBeenCalled()
    codexSetupError = new Error("codex unavailable")
    const failed = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    expect(
      ((await failed.json()) as { data: Array<OpencodeModel> }).data,
    ).toEqual([])
  })

  test.each<{
    vision: ModelsResponse["data"][number]["capabilities"]["limits"]["vision"]
    expectedPdf: boolean
  }>([
    {
      vision: {
        supported_media_types: [
          "image/jpeg",
          "image/png",
          "image/webp",
          "image/gif",
          "application/pdf",
        ],
      },
      expectedPdf: true,
    },
    {
      vision: { supported_media_types: ["image/jpeg", "image/png"] },
      expectedPdf: false,
    },
    {
      vision: { supported_media_types: ["application/pdf", "application/pdf"] },
      expectedPdf: true,
    },
    { vision: { supported_media_types: [] }, expectedPdf: false },
    { vision: {}, expectedPdf: false },
    { vision: undefined, expectedPdf: false },
  ])(
    "derives Copilot PDF input from live supported media types: %j",
    async ({ vision, expectedPdf }) => {
      const catalogModel = {
        id: "gpt-test",
        modalities: { input: ["text", "image"], output: ["text"] },
      }
      const originalCatalogModel = structuredClone(catalogModel)
      installModelsDevCatalog({
        ...modelsDevCatalogFixture,
        "github-copilot": { models: { "gpt-test": catalogModel } },
      })
      state.models = createCopilotModels(["gpt-test"])
      state.models.data[0].capabilities.supports.vision = true
      state.models.data[0].capabilities.limits.vision = vision
      const originalModels = structuredClone(state.models)
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })

      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data).toHaveLength(1)
      expect(data[0].capabilities.input).toEqual(
        expectedPdf ? ["text", "image", "pdf"] : ["text", "image"],
      )
      expect(state.models).toEqual(originalModels)
      expect(catalogModel).toEqual(originalCatalogModel)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each([
    {
      mediaTypes: ["application/pdf"],
      supportPdf: undefined,
      expectedPdf: true,
    },
    { mediaTypes: ["application/pdf"], supportPdf: false, expectedPdf: false },
    { mediaTypes: ["application/pdf"], supportPdf: true, expectedPdf: true },
    { mediaTypes: ["image/png"], supportPdf: undefined, expectedPdf: false },
    { mediaTypes: ["image/png"], supportPdf: true, expectedPdf: true },
    { mediaTypes: ["image/png"], supportPdf: false, expectedPdf: false },
  ])(
    "lets Copilot model supportPdf override live metadata independently of image support: %j",
    async ({ mediaTypes, supportPdf, expectedPdf }) => {
      state.models = createCopilotModels(["claude-sonnet-4.6"])
      state.models.data[0].capabilities.supports.vision = false
      state.models.data[0].capabilities.limits.vision = {
        supported_media_types: [...mediaTypes],
      }
      providerConfigs["github-copilot"] = {
        ...createProviderConfig("github-copilot", "https://copilot.example"),
        models: { "claude-sonnet-4.6": { supportPdf } },
      }
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })

      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data).toHaveLength(1)
      expect(data[0].modelID).toBe("claude-sonnet-4-6")
      expect(data[0].capabilities.input).toEqual(
        expectedPdf ? ["text", "pdf"] : ["text"],
      )
    },
  )

  test.each([false, true])(
    "lets supportPdf=%s override a conflicting built-in model default",
    (supportPdf) => {
      const defaults = spyOn(
        builtinProviderModelRegistry,
        "getModelConfig",
      ).mockReturnValue({ supportPdf: !supportPdf })
      try {
        const metadata = getModelMetadata(
          "custom",
          "pdf-test",
          {},
          {
            models: { "pdf-test": { supportPdf } },
          },
        )
        expect(metadata.supportPdf).toBe(supportPdf)
      } finally {
        defaults.mockRestore()
      }
    },
  )

  test("updates Copilot PDF discovery when its live model metadata changes", async () => {
    state.models = createCopilotModels(["gpt-test"])
    state.models.data[0].capabilities.supports.vision = true
    for (const mediaTypes of [["application/pdf"], ["image/png"]]) {
      state.models.data[0].capabilities.limits.vision = {
        supported_media_types: mediaTypes,
      }
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data[0].capabilities.input.includes("pdf")).toBe(
        mediaTypes.includes("application/pdf"),
      )
    }
  })

  test("does not infer other providers' PDF support from Copilot-shaped media metadata", async () => {
    enabledProviders = ["custom"]
    providerConfigs.custom = createProviderConfig(
      "custom",
      "https://custom.example",
    )
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json({
          data: [
            {
              id: "custom-model",
              capabilities: {
                supports: { vision: true },
                limits: {
                  vision: { supported_media_types: ["application/pdf"] },
                },
              },
            },
          ],
        }),
      ),
    )
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    expect(response.status).toBe(200)
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data[0].capabilities.input).toEqual(["text", "image"])
  })

  test.each(["codex", "xai"])(
    "advertises known PDF input for the %s provider",
    async (provider) => {
      if (provider === "codex") {
        enableCodexCatalog()
      } else {
        enabledProviders = ["xai"]
        providerConfigs.xai = {
          ...createProviderConfig("xai", "https://xai.example"),
          type: "openai-responses",
        }
        fetchMock.mockImplementationOnce(() =>
          Promise.resolve(
            Response.json({
              data: [{ id: "grok-4.7", input_modalities: ["text", "image"] }],
            }),
          ),
        )
      }
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data.length).toBeGreaterThan(0)
      expect(
        data.find(
          (model) =>
            model.id
            === (provider === "codex" ? "codex/gpt-6-luna" : "xai/grok-4.7"),
        )?.capabilities.input,
      ).toContain("pdf")
      if (provider === "xai")
        expect(
          data.find((model) => model.id === "xai/grok-catalog-only")
            ?.capabilities.input,
        ).not.toContain("pdf")
    },
  )

  test.each(["codex", "xai"])(
    "lets supportPdf=false disable the %s provider PDF default",
    async (provider) => {
      const modelId = provider === "codex" ? "gpt-6-luna" : "grok-4.7"
      if (provider === "codex") {
        enableCodexCatalog()
        providerConfigs.codex!.agentsModels = [modelId]
      } else {
        enabledProviders = ["xai"]
        providerConfigs.xai = {
          ...createProviderConfig("xai", "https://xai.example"),
          type: "openai-responses",
        }
        fetchMock.mockImplementationOnce(() =>
          Promise.resolve(
            Response.json({
              data: [
                { id: modelId, input_modalities: ["text", "image", "pdf"] },
              ],
            }),
          ),
        )
      }
      providerConfigs[provider]!.models = { [modelId]: { supportPdf: false } }
      providerConfigs[provider]!.agentsModels = [modelId]
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data).toHaveLength(1)
      expect(data[0].capabilities.input).toEqual(["text", "image"])
    },
  )

  test.each(
    [
      { provider: "custom", modelsDevProviderId: "catalog" },
      { provider: "catalog", modelsDevProviderId: undefined },
    ].flatMap((providerConfig) =>
      [undefined, false, true].map((supportPdf) => ({
        ...providerConfig,
        supportPdf,
      })),
    ),
  )(
    "uses models.dev PDF input for $provider with supportPdf=$supportPdf",
    async ({ provider, modelsDevProviderId, supportPdf }) => {
      const catalogModel = {
        id: "gpt-custom",
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
      }
      const originalCatalogModel = structuredClone(catalogModel)
      installModelsDevCatalog({
        ...modelsDevCatalogFixture,
        catalog: { models: { "gpt-custom": catalogModel } },
      })
      enabledProviders = [provider]
      providerConfigs[provider] = {
        ...createProviderConfig(provider, "https://custom.example"),
        modelsDevProviderId,
        models: { "gpt-custom": { supportPdf } },
      }
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(
          Response.json({
            data: [{ id: "gpt-custom", input_modalities: ["text", "image"] }],
          }),
        ),
      )
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data[0].modelID).toBe(`${provider}/gpt-custom`)
      expect(data[0].capabilities.input).toEqual(
        supportPdf !== false ? ["text", "image", "pdf"] : ["text", "image"],
      )
      expect(catalogModel).toEqual(originalCatalogModel)
    },
  )

  test.each([undefined, false, true])(
    "uses Copilot's original Claude ID for catalog PDF metadata with supportPdf=%j",
    async (supportPdf) => {
      installModelsDevCatalog({
        ...modelsDevCatalogFixture,
        "github-copilot": {
          models: {
            "claude-sonnet-4.6": {
              id: "claude-sonnet-4.6",
              modalities: { input: ["text", "image", "pdf"], output: ["text"] },
            },
          },
        },
      })
      state.models = createCopilotModels(["claude-sonnet-4.6"])
      state.models.data[0].capabilities.supports.vision = true
      state.models.data[0].capabilities.limits.vision = {
        supported_media_types: ["image/png"],
      }
      providerConfigs["github-copilot"] = {
        ...createProviderConfig("github-copilot", "https://copilot.example"),
        models: { "claude-sonnet-4.6": { supportPdf } },
      }
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })

      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data[0].modelID).toBe("claude-sonnet-4-6")
      expect(data[0].capabilities.input).toEqual(
        supportPdf !== false ? ["text", "image", "pdf"] : ["text", "image"],
      )
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each([
    { modalities: undefined, expectedPdf: false },
    { modalities: { input: ["text"], output: ["pdf"] }, expectedPdf: false },
    { modalities: { input: [], output: ["text"] }, expectedPdf: false },
    { modalities: { input: ["text"], output: ["text"] }, expectedPdf: false },
    {
      modalities: { input: ["text", "pdf"], output: ["text"] },
      expectedPdf: true,
    },
    {
      modalities: { input: ["text", "pdf", "pdf"], output: ["text"] },
      expectedPdf: true,
    },
  ])(
    "only infers PDF from models.dev input modalities: %j",
    async ({ modalities, expectedPdf }) => {
      const catalogModel = { id: "catalog-model", modalities }
      installModelsDevCatalog({
        ...modelsDevCatalogFixture,
        custom: { models: { "catalog-model": catalogModel } },
      })
      enabledProviders = ["custom"]
      providerConfigs.custom = {
        ...createProviderConfig("custom", "https://custom.example"),
        models: { "catalog-model": { inputModalities: ["text"] } },
      }
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(Response.json({ data: [{ id: "catalog-model" }] })),
      )
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })
      expect(response.status).toBe(200)
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data[0].capabilities.input).toEqual(
        expectedPdf ? ["text", "pdf"] : ["text"],
      )
    },
  )

  test.each([
    { modelId: "qwen3.7-plus", efforts: ["low", "medium", "xhigh"] },
    { modelId: "qwen3.8-max", efforts: ["low", "medium", "xhigh"] },
    { modelId: "qwen3.8-flash", efforts: ["low", "medium", "xhigh"] },
    { modelId: "deepseek-v4.1-flash", efforts: ["low", "high", "max"] },
    { modelId: "kimi-k3", efforts: ["max"] },
  ])(
    "uses cached DashScope reasoning variants for $modelId",
    async ({ modelId, efforts }) => {
      enabledProviders = ["dashscope"]
      providerConfigs.dashscope = createProviderConfig(
        "dashscope",
        "https://dashscope.example",
      )
      providerConfigs.dashscope.agentsModels = [modelId]
      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode" },
      })
      const { data } = (await response.json()) as { data: Array<OpencodeModel> }
      expect(data[0].id).toBe(`dashscope/${modelId}`)
      expect(data[0].variants.map((variant) => variant.id)).toEqual([
        ...efforts,
      ])
      expect(data[0].variants.at(-1)?.body).toEqual({
        reasoning: { effort: efforts.at(-1) },
      })
    },
  )

  test("allows user-configured reasoning levels to override DashScope defaults", async () => {
    enabledProviders = ["dashscope"]
    providerConfigs.dashscope = {
      ...createProviderConfig("dashscope", "https://dashscope.example"),
      agentsModels: ["qwen3.8-max"],
      models: { "qwen3.8-max": { reasoningEfforts: ["medium"] } },
    }
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json({
          data: [{ id: "qwen3.8-max", reasoning_efforts: ["low", "high"] }],
        }),
      ),
    )
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode" },
    })
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    expect(data[0].variants).toEqual([
      { id: "medium", body: { reasoning: { effort: "medium" } } },
    ])
  })

  test.each([
    { path: "/v1/models", userAgent: "curl/8.0" },
    { path: "/v1/models", userAgent: "claude-cli/2.1.258" },
    { path: "/custom/v1/models", userAgent: "curl/8.0" },
    { path: "/custom/v1/models", userAgent: "claude-cli/2.1.258" },
  ])(
    "adds provider names to display_name on $path for $userAgent",
    async ({ path, userAgent }) => {
      enabledProviders = ["custom"]
      providerConfigs.custom = createProviderConfig(
        "custom",
        "https://custom.example",
      )
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(
          Response.json(
            {
              object: "list",
              data: [
                { id: "named-model", name: "Readable model" },
                { id: "id-only" },
                {
                  id: "labeled-model",
                  name: "Other name",
                  display_name: "Upstream label",
                },
                { id: "empty-label", name: "Other name", display_name: "" },
                { id: "null-label", name: "Other name", display_name: null },
              ],
              has_more: false,
            },
            {
              headers: {
                "x-provider-meta": "kept",
                etag: 'W/"upstream-models"',
              },
            },
          ),
        ),
      )
      const response = await createApp().request(path, {
        headers: { "user-agent": userAgent },
      })
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        data: Array<{ display_name: unknown }>
      }
      expect(body.data.map((model) => model.display_name)).toEqual([
        "Readable model (custom)",
        "id-only (custom)",
        "Upstream label (custom)",
        "",
        null,
      ])
      if (path.startsWith("/custom/")) {
        expect(response.headers.get("x-provider-meta")).toBe("kept")
        expect(response.headers.has("etag")).toBe(false)
      }
    },
  )

  test("identifies Copilot in both generated and upstream display names", async () => {
    state.models = createCopilotModels(["gpt-labeled", "gpt-unlabeled"])
    Object.assign(state.models.data[0], {
      display_name: "Existing Copilot label",
    })
    state.models.data[1].name = "Readable Copilot name"
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "claude-cli/2.1.258" },
    })
    const body = (await response.json()) as {
      data: Array<{ display_name: string }>
    }
    expect(body.data.map((model) => model.display_name)).toEqual([
      "Existing Copilot label (github-copilot)",
      "Readable Copilot name (github-copilot)",
    ])
    expect(state.models.data[1]).not.toHaveProperty("display_name")
  })

  test("preserves the upstream body and cache validators when display names already identify the provider", async () => {
    providerConfigs.custom = createProviderConfig(
      "custom",
      "https://custom.example",
    )
    const body =
      '{ "data": [{"id":"model","display_name":"Already labeled (custom)"}] }'
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        new Response(body, {
          headers: {
            "content-type": "application/json",
            etag: 'W/"upstream-models"',
          },
        }),
      ),
    )
    const response = await createApp().request("/custom/v1/models")
    expect(await response.text()).toBe(body)
    expect(response.headers.get("etag")).toBe('W/"upstream-models"')
  })

  test("does not apply the Codex 1 MiB limit to Claude discovery", async () => {
    state.models = createCopilotModels(["glm-5.3-flash"])
    state.models.data[0].name = "a".repeat(1024 * 1024)
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "claude-cli/2.1.258" },
    })
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('"id":"my-claude-glm-5.3-flash[1m]"')
    expect(Buffer.byteLength(body)).toBeGreaterThan(1024 * 1024)
  })

  test.each([
    { body: "upstream error", status: 502 },
    { body: "invalid json", status: 200 },
    { body: '{"models":[]}', status: 200 },
  ])(
    "preserves provider model errors and unrecognized responses: %j",
    async ({ body, status }) => {
      providerConfigs.custom = createProviderConfig(
        "custom",
        "https://custom.example",
      )
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(new Response(body, { status })),
      )
      const response = await createApp().request("/custom/v1/models")
      expect(response.status).toBe(status)
      expect(await response.text()).toBe(body)
    },
  )

  test.each([
    {
      userAgent: "claude-cli/2.1.258 (external, cli)",
      contextWindow: 200_000,
    },
    {
      userAgent: "vscode_claude_code/2.1.258 (external, sdk-ts)",
      contextWindow: 1_000_000,
    },
    { userAgent: "Claude-Code/2.1.258", contextWindow: undefined },
  ])(
    "adapts discovery IDs only for Claude user agent $userAgent with context $contextWindow",
    async ({ userAgent, contextWindow }) => {
      state.models = createCopilotModels(["gpt-6-luna", "claude-opus-4.8"])
      for (const model of state.models.data) {
        model.capabilities.limits.max_context_window_tokens = contextWindow
      }
      enabledProviders = ["opencode-go"]
      providerConfigs["opencode-go"] = createProviderConfig(
        "opencode-go",
        "https://unused.example",
      )

      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": userAgent },
      })
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        data: Array<{ id: string; claude_model_id?: string; type: string }>
        has_more: boolean
      }
      expect(body.has_more).toBe(false)
      expect(body.data[0]).toMatchObject({
        id: "my-claude-gpt-6-luna[1m]",
        claude_model_id: "my-claude-gpt-6-luna[1m]",
        type: "model",
      })
      expect(body.data[1]).toMatchObject({
        id: "claude-opus-4-8[1m]",
        claude_model_id: "claude-opus-4-8[1m]",
      })
      expect(body.data.every((model) => model.id.endsWith("[1m]"))).toBe(true)
      expect(body.data.map((model) => model.id)).toContain(
        "opencode-go/my-claude-glm-5.3-flash[1m]",
      )
      expect(
        body.data.find(
          (model) => model.id === "opencode-go/my-claude-glm-5.3-flash[1m]",
        ),
      ).toMatchObject({ display_name: "GLM-5.3-Flash (opencode-go)" })
      expect(state.models.data.map((model) => model.id)).toEqual([
        "gpt-6-luna",
        "claude-opus-4.8",
      ])
      expect(fetchMock).not.toHaveBeenCalled()

      const ordinaryResponse = await createApp().request("/v1/models", {
        headers: { "user-agent": "opencode/1.0" },
      })
      const ordinary = (await ordinaryResponse.json()) as {
        data: Array<{ id: string }>
      }
      expect(ordinary.data[0].id).toBe("gpt-6-luna")
      expect(ordinary.data.map((model) => model.id)).toContain(
        "opencode-go/glm-5.3-flash",
      )
    },
  )

  test("applies provider selections to Claude discovery using raw model IDs", async () => {
    state.models = createCopilotModels([
      "claude-opus-4.8",
      "claude-sonnet-4.6",
      "gpt-6-luna",
    ])
    enabledProviders = ["opencode-go", "custom", "hidden"]
    providerConfigs = {
      "github-copilot": {
        ...createProviderConfig("github-copilot", "https://unused.example"),
        agentsModels: ["claude-opus-4-8", "gpt-6-luna"],
      },
      "opencode-go": {
        ...createProviderConfig("opencode-go", "https://unused.example"),
        agentsModels: ["glm-5.3-flash"],
      },
      custom: {
        ...createProviderConfig("custom", "https://custom.example"),
        agentsModels: ["qwen-plus", "anthropic/claude-opus-4.8", "new-model"],
      },
      hidden: {
        ...createProviderConfig("hidden", "https://hidden.example"),
        agentsModels: [],
      },
    }

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "Claude-Code/2.1.258" },
    })
    const body = (await response.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((model) => model.id)).toEqual([
      "claude-opus-4-8[1m]",
      "my-claude-gpt-6-luna[1m]",
      "opencode-go/my-claude-glm-5.3-flash[1m]",
      "custom/my-claude-qwen-plus[1m]",
      "custom/anthropic/claude-opus-4.8[1m]",
      "custom/my-claude-new-model[1m]",
    ])

    const ordinaryResponse = await createApp().request("/v1/models")
    const ordinary = (await ordinaryResponse.json()) as {
      data: Array<{ id: string }>
    }
    expect(ordinary.data.map((model) => model.id)).toContain("hidden/qwen-plus")
    expect(ordinary.data.map((model) => model.id)).toContain(
      "claude-sonnet-4-6",
    )
  })

  test("preserves raw Copilot selections and Codex provider IDs for Claude discovery", async () => {
    enableCodexCatalog()
    state.models = createCopilotModels(["claude-opus-4.8", "gpt-6-luna"])
    providerConfigs["github-copilot"] = {
      ...createProviderConfig("github-copilot", "https://unused.example"),
      agentsModels: ["claude-opus-4.8"],
    }
    providerConfigs.codex!.agentsModels = ["gpt-6-luna"]

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "claude-cli/2.1.258" },
    })
    const body = (await response.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((model) => model.id)).toEqual([
      "claude-opus-4-8[1m]",
      "codex/my-claude-gpt-6-luna[1m]",
    ])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("serves an empty Claude discovery list when every source is hidden", async () => {
    state.models = createCopilotModels(["gpt-6-luna"])
    providerConfigs["github-copilot"] = {
      ...createProviderConfig("github-copilot", "https://unused.example"),
      agentsModels: [],
    }
    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "claude-cli/2.1.258" },
    })
    expect(await response.json()).toEqual({
      object: "list",
      data: [],
      has_more: false,
    })
  })

  test("ignores legacy count limits and strips full-export headers from all upstreams", async () => {
    enableCodexCatalog()
    enabledProviders.push("opencode-go")
    providerConfigs["opencode-go"] = createProviderConfig(
      "opencode-go",
      "https://opencode.example",
    )
    setCatalogLimit(1)
    const response = await createApp(false).request(
      "/models?client_version=0.160.0",
      {
        headers: {
          "user-agent": "codex-tui/0.160.0",
          "X-Full-Model-Catalog": "false",
        },
      },
    )
    const body = (await response.json()) as CodexModelsResponse
    expect(body.models.length).toBeGreaterThan(1)
    expect(body.models[0]).not.toHaveProperty("base_instructions")
    expect(body.models[0].model_messages.instructions_template).toBe(
      "Native instructions",
    )
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    for (const call of fetchMock.mock.calls) {
      expect(new Headers(call[1]?.headers).has("x-full-model-catalog")).toBe(
        false,
      )
    }
  })
  test("full export preserves configured selections despite the default exclusions and quotas", async () => {
    enabledProviders = ["custom"]
    providerConfigs = {
      codex: {
        ...createProviderConfig("codex", "https://unused.example"),
        enabled: false,
      },
      custom: {
        ...createProviderConfig("custom", "https://bad.example"),
        agentsModels: ["gpt-5.5", "chosen"],
        models: { "gpt-5.5": {}, chosen: {}, hidden: {} },
      },
    }
    setCatalogLimit(1)
    state.models = createCopilotModels(
      Array.from({ length: 25 }, (_, i) => `auto-${i}`),
    )
    for (const record of state.models.data)
      record.supported_endpoints = ["/v1/messages"]
    const response = await createApp(false).request(
      "/models?client_version=0.160.0",
      {
        headers: {
          "user-agent": "codex-tui/0.160.0",
          "x-full-model-catalog": "true",
        },
      },
    )
    const body = (await response.json()) as CodexModelsResponse
    const slugs = body.models.map((model) => model.slug)
    expect(slugs).toContain("custom/gpt-5.5")
    expect(slugs).toContain("custom/chosen")
    expect(slugs).not.toContain("custom/hidden")
    expect(slugs).not.toContain("codex/gpt-native")
    expect(body.models.length).toBeGreaterThan(20)
    const ordinary = await createApp(false).request(
      "/models?client_version=0.160.0",
      { headers: { "user-agent": "codex-tui/0.160.0" } },
    )
    const limited = (await ordinary.json()) as CodexModelsResponse
    expect(limited.models.length).toBeGreaterThan(1)
    expect(limited.models.map((model) => model.slug)).toContain(
      "custom/gpt-5.5",
    )
    expect(Buffer.byteLength(JSON.stringify(limited))).toBeLessThanOrEqual(
      1024 * 1024,
    )
    providerConfigs.custom!.baseUrl = "https://ordinary.example"
    const normal = await createApp(false).request("/v1/models")
    const normalBody = (await normal.json()) as { data: Array<{ id: string }> }
    expect(normalBody.data.map((model) => model.id)).toContain(
      "custom/qwen-plus",
    )
  })
  test.each([
    {
      source: "gpt-native",
      target: undefined,
      expectedSlugs: ["gpt-native", "codex/gpt-native"],
    },
    {
      source: "gpt-native",
      target: "codex/gpt-native",
      expectedSlugs: ["gpt-native"],
    },
    {
      source: "gpt-native",
      target: "gpt-native",
      expectedSlugs: ["gpt-native", "codex/gpt-native"],
    },
    {
      source: "gpt-native",
      target: "custom/gpt-native",
      expectedSlugs: ["gpt-native", "codex/gpt-native"],
    },
    {
      source: "gpt-native",
      target: "codex/other-model",
      expectedSlugs: ["gpt-native", "codex/gpt-native"],
    },
    {
      source: "other-name",
      target: "codex/gpt-native",
      expectedSlugs: ["gpt-native", "codex/gpt-native", "other-name"],
    },
    {
      source: "gpt-native",
      target: ["custom/gpt-native", "codex/gpt-native"],
      expectedSlugs: ["gpt-native", "codex/gpt-native"],
    },
    {
      source: "gpt-native",
      target: ["codex/gpt-native", "custom/gpt-native"],
      expectedSlugs: ["gpt-native", "codex/gpt-native"],
    },
    {
      source: "gpt-native",
      target: ["codex/gpt-native"],
      expectedSlugs: ["gpt-native"],
    },
  ])(
    "omits a Codex alias only when its bare name maps to that same model: %j",
    async ({ source, target, expectedSlugs }) => {
      enableCodexCatalog()
      if (target !== undefined) {
        modelMappings[source] =
          typeof target === "string" ? target : [...target]
        setRouteConfig({ listedModelMappings: [source] })
      }
      for (const fullCatalog of [false, true]) {
        const response = await createApp(false).request("/models", {
          headers: {
            "user-agent": "codex-tui/0.160.0",
            ...(fullCatalog ? { "x-full-model-catalog": "true" } : {}),
          },
        })
        expect(response.status).toBe(200)
        const body = (await response.json()) as CodexModelsResponse
        expect(body.models.map((model) => model.slug)).toEqual([
          ...expectedSlugs,
        ])
        expect(body.models[0]).toMatchObject({
          display_name: "GPT Native",
          model_messages: { instructions_template: "Native instructions" },
        })
      }
    },
  )
  test("advertises Fast and access programs only for their actual catalog targets", async () => {
    enableCodexCatalog()
    const paidCapabilities = {
      default_service_tier: "priority",
      service_tiers: [
        { id: "priority", name: "Fast", description: "Priority" },
      ],
      additional_speed_tiers: ["fast"],
      available_access_programs: {
        cyber: ["standard"],
        daybreak_availability: "unavailable_for_model",
      },
    }
    Object.assign(codexCatalogModels[0], paidCapabilities)
    // A native catalog slug can also be explicitly routed back to Codex.
    codexCatalogModels.push({ ...codexCatalogModels[0], slug: "gpt-mapped" })
    modelMappings["gpt-mapped"] = "codex/gpt-mapped"
    const syntheticIds = ["gemini-4-neon", "grok-4.7", "mai-code-2"]
    state.models = createCopilotModels(["gpt-native", ...syntheticIds])
    for (const model of state.models.data)
      model.supported_endpoints = ["/responses"]
    modelMappings["via-codex"] = ["codex/gpt-native", "gpt-native"]
    modelMappings["via-copilot"] = ["gpt-native", "codex/gpt-native"]
    setRouteConfig({ listedModelMappings: ["via-codex", "via-copilot"] })

    const app = createApp()
    const headers = { "user-agent": "codex-cli/0.180.0" }
    const getCatalog = async (route: string) => {
      const response = await app.request(route, { headers })
      expect(response.status).toBe(200)
      return ((await response.json()) as CodexModelsResponse).models
    }
    const models = await getCatalog("/v1/models")
    for (const slug of ["gpt-native", "via-copilot", ...syntheticIds]) {
      const model = models.find((entry) => entry.slug === slug)
      expect(model).toBeDefined()
      expect(model).toMatchObject({
        default_service_tier: null,
        service_tiers: [],
        additional_speed_tiers: [],
      })
      expect(model).not.toHaveProperty("available_access_programs")
    }
    for (const slug of ["codex/gpt-native", "via-codex", "gpt-mapped"]) {
      expect(models.find((entry) => entry.slug === slug)).toMatchObject(
        paidCapabilities,
      )
    }
    expect((await getCatalog("/codex/v1/models"))[0]).toMatchObject(
      paidCapabilities,
    )
  })

  test("omits default review and reserve aliases while retaining their bare catalog entries", async () => {
    enableCodexCatalog()
    codexCatalogModels = ["codex-auto-review", "gpt-reserve"].map((slug) => ({
      ...createDefaultCodexCatalogModels()[0],
      slug,
    }))
    const response = await createApp(false).request("/models", {
      headers: { "user-agent": "codex-tui/0.160.0" },
    })
    const body = (await response.json()) as CodexModelsResponse
    expect(body.models.map((model) => model.slug)).toEqual([
      "codex-auto-review",
      "gpt-reserve",
    ])
  })
  test.each(["codex-auto-review", "gpt-reserve"])(
    "retains the Codex alias when the default %s mapping is overridden",
    async (slug) => {
      enableCodexCatalog()
      modelMappings[slug] = slug
      codexCatalogModels = [{ ...createDefaultCodexCatalogModels()[0], slug }]
      const response = await createApp(false).request("/models", {
        headers: { "user-agent": "codex-tui/0.160.0" },
      })
      const body = (await response.json()) as CodexModelsResponse
      expect(body.models.map((model) => model.slug)).toEqual([
        slug,
        `codex/${slug}`,
      ])
    },
  )
  test("filters Codex native models and aliases without discarding the synthesis template", async () => {
    enableCodexCatalog()
    providerConfigs.codex!.agentsModels = ["gpt-native"]
    codexCatalogModels.push({ ...codexCatalogModels[0], slug: "hidden-native" })
    const response = await createApp(false).request(
      "/models?client_version=0.160.0",
      {
        headers: {
          "user-agent": "codex-tui/0.160.0",
          "x-full-model-catalog": "true",
        },
      },
    )
    const body = (await response.json()) as CodexModelsResponse
    expect(body.models.map((model) => model.slug)).toEqual([
      "gpt-native",
      "codex/gpt-native",
    ])
    providerConfigs.codex!.agentsModels = []
    const empty = await createApp(false).request("/models", {
      headers: { "user-agent": "codex-tui/0.160.0" },
    })
    expect(((await empty.json()) as CodexModelsResponse).models).toEqual([])
  })
  test("reads the Copilot model selection once per merged catalog request", async () => {
    state.models = createCopilotModels(["gpt-first", "gpt-second"])
    for (const model of state.models.data) {
      model.supported_endpoints = ["/responses"]
    }
    let reads = 0
    let selection = [" gpt-first ", "gpt-first"]
    providerConfigs["github-copilot"] = {
      ...createProviderConfig(
        "github-copilot",
        "https://api.githubcopilot.com",
      ),
      get agentsModels() {
        reads++
        return selection
      },
    }
    const list = () => getDiscoveredModelIds("/v1/models", "codex-cli/1.0.0")
    expect(await list()).toEqual(["gpt-first"])
    expect(reads).toBe(1)
    selection = []
    expect(await list()).toEqual([])
    expect(reads).toBe(2)
  })

  test.each(["claude-sonnet-4.6", "claude-sonnet-4-6"])(
    "keeps the Copilot Claude model selected as %s",
    async (selectedId) => {
      const copilotModels = createCopilotModels(["claude-sonnet-4.6"])
      copilotModels.data[0].supported_endpoints = ["/v1/messages"]
      state.models = copilotModels
      providerConfigs["github-copilot"] = {
        ...createProviderConfig(
          "github-copilot",
          "https://api.githubcopilot.com",
        ),
        agentsModels: [selectedId],
      }

      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "codex-cli/1.0.0" },
      })
      expect(response.status).toBe(200)
      const body = (await response.json()) as CodexModelsResponse
      expect(body.models.map((model) => model.slug)).toEqual([
        "claude-sonnet-4-6",
      ])
    },
  )

  test("returns a small 502 when catalog metadata alone exceeds the byte budget", async () => {
    enableCodexCatalog()
    codexCatalogMetadata = { huge: "x".repeat(1024 * 1024) }
    const response = await createApp(false).request("/models", {
      headers: { "user-agent": "codex-tui/0.160.0" },
    })
    expect(response.status).toBe(502)
    expect((await response.text()).length).toBeLessThan(200)
  })
  test.each(["/models", "/codex/v1/models"])(
    "%s limits oversized catalogs according to the client version",
    async (endpoint) => {
      enableCodexCatalog()
      const model = createDefaultCodexCatalogModels()[0]
      codexCatalogModels = ["gpt-first", "gpt-last"].map((slug, priority) => ({
        ...model,
        slug,
        priority,
        base_instructions: "x".repeat(550_000),
      }))

      const app = createApp(false)
      for (const { version, supportsLargeCatalog } of [
        { version: "0.165.0", supportsLargeCatalog: false },
        { version: "0.166.0", supportsLargeCatalog: true },
      ]) {
        const response = await app.request(
          `${endpoint}?client_version=${version}`,
          { headers: { "user-agent": "codex-tui" } },
        )
        expect(response.status).toBe(200)
        const body = await response.text()
        expect(Buffer.byteLength(body) > CODEX_MODEL_CATALOG_MAX_BYTES).toBe(
          supportsLargeCatalog,
        )
        const { models } = JSON.parse(body) as CodexModelsResponse
        const slugs = models.map((entry) => entry.slug)
        expect(slugs).toContain("gpt-first")
        expect(slugs.includes("gpt-last")).toBe(supportsLargeCatalog)
      }
    },
  )
  test("applies the same policy to provider-scoped Codex catalogs", async () => {
    enableCodexCatalog()
    providerConfigs.codex!.agentsModels = ["gpt-native"]
    codexCatalogModels.push({ ...codexCatalogModels[0], slug: "hidden-native" })
    const response = await createApp(false).request(
      "/codex/v1/models?client_version=0.160.0",
      {
        headers: {
          "user-agent": "codex-tui/0.160.0",
          "X-Full-Model-Catalog": "true",
        },
      },
    )
    const body = (await response.json()) as CodexModelsResponse
    expect(body.models.map((model) => model.slug)).toEqual(["gpt-native"])
    expect(body.models[0]).not.toHaveProperty("base_instructions")
    expect(
      new Headers(fetchMock.mock.calls[0]?.[1]?.headers).has(
        "x-full-model-catalog",
      ),
    ).toBe(false)
  })
  test("aggregates Copilot and provider models without mutating state.models", async () => {
    state.models = createCopilotModels(["gpt-5-mini"])
    enabledProviders = ["dash"]
    providerConfigs = {
      dash: createProviderConfig("dash", "https://dash.example"),
    }

    const response = await createApp().request("/v1/models")

    expect(response.status).toBe(200)
    const body = (await response.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((model) => model.id)).toEqual([
      "gpt-5-mini",
      "dash/qwen-plus",
    ])
    expect(state.models.data.map((model) => model.id)).toEqual(["gpt-5-mini"])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://dash.example/v1/models")
  })

  test.each([
    {
      userAgent: "curl/8.0",
      copilotId: "claude-opus-4-8",
      providerId: "custom/shared-model",
      providerDisplayName: "First provider model (custom)",
    },
    {
      userAgent: "claude-cli/2.1.258",
      copilotId: "claude-opus-4-8[1m]",
      providerId: "custom/my-claude-shared-model[1m]",
      providerDisplayName: "First provider model (custom)",
    },
    {
      userAgent: "codex-tui/0.160.0 claude",
      copilotId: "claude-opus-4-8",
      providerId: "custom/shared-model",
      providerDisplayName: "Last provider model (custom)",
    },
  ])(
    "deduplicates normalized IDs and ignores malformed provider records for $userAgent",
    async ({ userAgent, copilotId, providerId, providerDisplayName }) => {
      state.models = createCopilotModels(["claude-opus-4.8", "claude-opus-4-8"])
      state.models.data[0].name = "First Copilot model"
      state.models.data[1].name = "Last Copilot model"
      for (const model of state.models.data) {
        model.supported_endpoints = ["/v1/messages"]
      }
      const originalModels = JSON.stringify(state.models)
      enabledProviders = ["custom"]
      providerConfigs.custom = createProviderConfig(
        "custom",
        "https://custom.example",
      )
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(
          Response.json({
            data: [
              null,
              false,
              [],
              {},
              { id: 42 },
              { id: "" },
              { id: " " },
              { id: "shared-model", name: "First provider model" },
              { id: "shared-model", name: "Last provider model" },
            ],
          }),
        ),
      )

      const response = await createApp().request("/v1/models", {
        headers: {
          "user-agent": userAgent,
          "x-full-model-catalog": "true",
        },
      })
      expect(response.status).toBe(200)
      if (userAgent.startsWith("codex")) {
        const body = (await response.json()) as CodexModelsResponse
        const models = body.models.filter(
          (model) =>
            model.slug === copilotId || model.slug.startsWith("custom/"),
        )
        expect(models.map((model) => model.slug)).toEqual([
          copilotId,
          providerId,
        ])
        expect(models[0].display_name).toBe("First Copilot model")
        expect(models[1].display_name).toBe(providerDisplayName)
      } else {
        const body = (await response.json()) as {
          data: Array<{ id: string; display_name: string }>
        }
        expect(body.data.map((model) => model.id)).toEqual([
          copilotId,
          providerId,
        ])
        expect(body.data[0].display_name).toBe(
          "First Copilot model (github-copilot)",
        )
        expect(body.data[1].display_name).toBe(providerDisplayName)
      }
      expect(JSON.stringify(state.models)).toBe(originalModels)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(
        new Headers(fetchMock.mock.calls[0]?.[1]?.headers).has(
          "x-full-model-catalog",
        ),
      ).toBe(false)
    },
  )

  test("keeps Copilot models first and provider models in provider order", async () => {
    state.models = createCopilotModels(["gpt-5-mini", "gpt-5"])
    enabledProviders = ["second", "first"]
    providerConfigs = {
      first: createProviderConfig("first", "https://first.example"),
      second: createProviderConfig("second", "https://second.example"),
    }

    const response = await createApp().request("/v1/models")

    expect(response.status).toBe(200)
    const body = (await response.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((model) => model.id)).toEqual([
      "gpt-5-mini",
      "gpt-5",
      "second/second-model",
      "first/first-model",
    ])
  })

  test("returns provider models in provider-only mode and skips failed providers", async () => {
    enabledProviders = ["bad", "dash"]
    providerConfigs = {
      bad: createProviderConfig("bad", "https://bad.example"),
      dash: createProviderConfig("dash", "https://dash.example"),
    }

    const response = await createApp().request("/v1/models")

    expect(response.status).toBe(200)
    const body = (await response.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((model) => model.id)).toEqual(["dash/qwen-plus"])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  test("uses the models.dev catalog even when provider models endpoints are unavailable", async () => {
    enabledProviders = ["deepseek", "kimi", "opencode-go"]
    providerConfigs = {
      deepseek: createProviderConfig("deepseek", "https://bad.example"),
      kimi: createProviderConfig("kimi", "https://reject.example"),
      "opencode-go": createProviderConfig(
        "opencode-go",
        "https://invalid.example",
      ),
    }

    const response = await createApp().request("/v1/models")

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      data: Array<Record<string, unknown> & { id: string }>
    }
    const modelIds = body.data.map((model) => model.id)
    expect(modelIds).toContain("deepseek/deepseek-flash")
    expect(modelIds).toContain("deepseek/deepseek-v4-pro")
    expect(modelIds).toContain("kimi/k3")
    expect(modelIds).toContain("kimi/k3-256k")
    expect(modelIds).toContain("opencode-go/gpt-6-luna")
    expect(modelIds).not.toContain("opencode-go/grok-4.5")
    expect(
      body.data.find((model) => model.id === "deepseek/deepseek-flash"),
    ).toMatchObject({
      display_name: "DeepSeek V4.1 Flash (deepseek)",
      object: "model",
      owned_by: "deepseek",
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("serves OpenCode Go provider models from models.dev without upstream fetch", async () => {
    providerConfigs = {
      "opencode-go": createProviderConfig(
        "opencode-go",
        "https://opencode.example",
      ),
    }

    const response = await createApp().request("/opencode-go/v1/models")

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      object: string
      data: Array<Record<string, unknown> & { id: string }>
    }
    expect(body.object).toBe("list")
    const modelIds = body.data.map((model) => model.id)
    expect(modelIds).toEqual([...modelIds].sort())
    expect(
      body.data.find((model) => model.id === "glm-5.3-flash"),
    ).toMatchObject({
      name: "GLM-5.3-Flash",
      display_name: "GLM-5.3-Flash (opencode-go)",
      context_window: 1_000_000,
      max_output_tokens: 131_072,
      input_modalities: ["text", "image"],
      reasoning_efforts: ["low", "high", "max"],
    })
    expect(body.data.map((model) => model.id)).not.toContain("grok-4.5")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("ignores providers whose models fetch rejects when merging the Codex catalog", async () => {
    const copilotModels = createCopilotModels(["claude-sonnet-4.6"])
    copilotModels.data[0].supported_endpoints = ["/v1/messages"]
    copilotModels.data[0].capabilities.supports.tool_calls = true
    state.models = copilotModels
    enabledProviders = ["reject"]
    providerConfigs = {
      reject: createProviderConfig("reject", "https://reject.example"),
    }

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("etag")).toBeNull()
    const body = (await response.json()) as CodexModelsResponse
    expect(body.models.map((model) => model.slug)).toEqual([
      "claude-sonnet-4-6",
    ])
  })

  test("uses models.dev provider records in the Codex catalog without provider discovery", async () => {
    enabledProviders = ["deepseek", "kimi", "opencode-go"]
    providerConfigs = {
      deepseek: createProviderConfig("deepseek", "https://bad.example"),
      kimi: createProviderConfig("kimi", "https://reject.example"),
      "opencode-go": createProviderConfig(
        "opencode-go",
        "https://invalid.example",
      ),
    }

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    const modelSlugs = body.models.map((model) => model.slug)
    expect(modelSlugs).toContain("deepseek/deepseek-flash")
    expect(modelSlugs).toContain("kimi/k3")
    expect(modelSlugs).toContain("opencode-go/qwen3.7-plus")
    expect(
      body.models.find((model) => model.slug === "deepseek/deepseek-flash"),
    ).toMatchObject({
      context_window: 1_000_000,
      input_modalities: ["text", "image"],
      max_output_tokens: 393_216,
      shell_type: "shell_command",
      tool_mode: "code_mode_only",
      use_responses_lite: true,
    })
    expect(body.models.find((model) => model.slug === "kimi/k3")).toMatchObject(
      {
        context_window: 1_048_576,
        input_modalities: ["text", "image"],
        max_output_tokens: 64_000,
      },
    )
    expect(
      body.models.find((model) => model.slug === "opencode-go/qwen3.7-plus"),
    ).toMatchObject({
      context_window: 1_000_000,
      input_modalities: ["text", "image"],
      max_output_tokens: 64_000,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("prefers user model config over upstream and built-in defaults", async () => {
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      deepseek: {
        models: { "deepseek-v4-pro": { limit: { output: 48_000 } } },
      },
    })
    enabledProviders = ["deepseek"]
    providerConfigs = {
      deepseek: {
        ...createProviderConfig("deepseek", "https://deepseek.example"),
        models: {
          "deepseek-v4-pro": {
            contextWindow: 123_456,
            inputModalities: ["text"],
            maxOutputTokens: 4_096,
          },
        },
      },
    }

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    expect(
      body.models.find((model) => model.slug === "deepseek/deepseek-v4-pro"),
    ).toMatchObject({
      context_window: 123_456,
      input_modalities: ["text"],
      max_output_tokens: 4_096,
    })
  })

  test("prefers models.dev capabilities over built-in catalog defaults", async () => {
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      deepseek: {
        models: {
          "deepseek-v4-pro": {
            id: "deepseek-v4-pro",
            limit: { context: 128_000, output: 48_000 },
            modalities: { input: ["text", "image"], output: ["text"] },
          },
        },
      },
    })
    enabledProviders = ["deepseek"]
    providerConfigs = {
      deepseek: createProviderConfig("deepseek", "https://deepseek.example"),
    }

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    expect(
      body.models.find((model) => model.slug === "deepseek/deepseek-v4-pro"),
    ).toMatchObject({
      context_window: 128_000,
      input_modalities: ["text", "image"],
      max_output_tokens: 48_000,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("uses models.dev output limits before built-in defaults in the Codex catalog", async () => {
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      "kimi-code-plan-cn": {
        models: {
          "kimi-k2.5": { id: "kimi-k2.5", limit: { output: 131_072 } },
        },
      },
    })
    enabledProviders = ["kimi"]
    providerConfigs.kimi = createProviderConfig("kimi", "https://kimi.example")

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex-cli/0.160.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    expect(
      body.models.find((model) => model.slug === "kimi/kimi-k2.5")
        ?.max_output_tokens,
    ).toBe(131_072)
  })

  test.each([undefined, "catalog-provider", "openrouter"])(
    "uses models.dev mapping %j for namespaced model output limits",
    async (modelsDevProviderId) => {
      installModelsDevCatalog({
        ...modelsDevCatalogFixture,
        [modelsDevProviderId ?? "custom"]: {
          models: {
            "org/claude-model": {
              id: "org/claude-model",
              limit: { output: 65_536 },
            },
          },
        },
      })
      enabledProviders = ["custom"]
      providerConfigs.custom = {
        ...createProviderConfig("custom", "https://custom.example"),
        modelsDevProviderId,
        models: { "org/claude-model": {} },
      }

      const response = await createApp().request("/v1/models", {
        headers: { "user-agent": "codex-cli/0.160.0" },
      })

      expect(response.status).toBe(200)
      const body = (await response.json()) as CodexModelsResponse
      expect(
        body.models.find((model) => model.slug === "custom/org/claude-model")
          ?.max_output_tokens,
      ).toBe(65_536)
      const upstreamModel = body.models.find(
        (model) => model.slug === "custom/qwen-plus",
      )
      if (modelsDevProviderId) {
        expect(upstreamModel).toBeUndefined()
        expect(fetchMock).not.toHaveBeenCalled()
      } else {
        expect(upstreamModel?.max_output_tokens).toBe(32_000)
        expect(fetchMock).toHaveBeenCalledTimes(1)
      }
    },
  )

  test("maps the OpenRouter image modality into Codex candidates", async () => {
    enabledProviders = ["openrouter"]
    providerConfigs = {
      openrouter: {
        apiKey: "openrouter-key",
        authType: "authorization",
        baseUrl: "https://openrouter.example",
        name: "openrouter",
        type: "anthropic",
      },
    }

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    expect(
      body.models.find(
        (model) => model.slug === "openrouter/openai/gpt-5.1-codex",
      ),
    ).toMatchObject({
      input_modalities: ["text", "image"],
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("adds built-in Codex models on both model routes without calling upstream", async () => {
    enabledProviders = ["codex"]
    providerConfigs = {
      codex: {
        apiKey: "codex-token",
        authType: "oauth2",
        baseUrl: "https://chatgpt.com/backend-api",
        name: "codex",
        type: "openai-responses",
      },
    }

    for (const path of ["/models", "/v1/models"]) {
      const response = await createApp().request(path)

      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        data: Array<{
          capabilities: {
            limits: Record<string, number>
            supports: Record<string, unknown>
          }
          id: string
          name: string
        }>
      }
      expect(body.data.map((model) => model.id)).toContain("codex/gpt-6-astra")
      expect(body.data.map((model) => model.id)).toContain(
        "codex/codex-auto-review",
      )
      expect(body.data.map((model) => model.id)).toContain("codex/gpt-reserve")
      expect(body.data.map((model) => model.id)).toContain("codex/gpt-5.6-sol")
      for (const [version, name] of [
        ["6.2", "Sol"],
        ["6.2", "Astra"],
        ["6.3", "Astra"],
      ]) {
        const id = `codex/gpt-${version}-${name.toLowerCase()}`
        expect(body.data.find((model) => model.id === id)).toMatchObject({
          capabilities: {
            limits: {
              max_context_window_tokens: 872_000,
              max_output_tokens: 128_000,
              max_prompt_tokens: 872_000,
            },
            supports: {
              reasoning_effort: ["low", "medium", "high", "xhigh", "max"],
              vision: true,
            },
          },
          id,
          name: `GPT-${version} ${name}`,
        })
      }
      expect(
        body.data.find((model) => model.id === "codex/gpt-6.1-sol"),
      ).toMatchObject({
        capabilities: {
          limits: {
            max_context_window_tokens: 872_000,
            max_output_tokens: 128_000,
            max_prompt_tokens: 872_000,
          },
          supports: {
            reasoning_effort: ["low", "medium", "high", "xhigh", "max"],
            vision: true,
          },
        },
        id: "codex/gpt-6.1-sol",
        name: "GPT-6.1 Sol",
      })
      expect(
        body.data.find((model) => model.id === "codex/gpt-6.1-terra"),
      ).toMatchObject({
        capabilities: {
          limits: {
            max_context_window_tokens: 872_000,
            max_output_tokens: 128_000,
            max_prompt_tokens: 872_000,
          },
          supports: {
            reasoning_effort: ["none", "low", "medium", "high", "xhigh", "max"],
            vision: true,
          },
        },
        id: "codex/gpt-6.1-terra",
        name: "GPT-6.1 Terra",
      })
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("does not use pricing models when Codex credential setup fails", async () => {
    enabledProviders = ["codex"]
    providerConfigs = {
      codex: {
        apiKey: "codex-token",
        authType: "oauth2",
        baseUrl: "https://chatgpt.com/backend-api",
        name: "codex",
        type: "openai-responses",
      },
    }
    codexSetupError = new Error("refresh failed")

    const response = await createApp().request("/v1/models")

    expect(response.status).toBe(200)
    const body = (await response.json()) as { data: Array<{ id: string }> }
    expect(body.data).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("forwards Codex clients to the fixed Codex models endpoint", async () => {
    enabledProviders = ["codex"]
    providerConfigs = {
      codex: {
        apiKey: "codex-token",
        authType: "oauth2",
        baseUrl: "https://ignored.example/backend-api",
        name: "codex",
        type: "openai-responses",
      },
    }
    state.codexAccessToken = "codex-access-token"
    state.codexAccountId = "account-123"

    const response = await createApp().request("/v1/models?client=codex", {
      headers: {
        accept: "*/*",
        "user-agent": "codex-tui/0.144.1",
      },
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("etag")).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://chatgpt.com/backend-api/codex/models?client=codex",
    )
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers)
    expect(headers.get("authorization")).toBe("Bearer codex-access-token")
    expect(headers.get("chatgpt-account-id")).toBe("account-123")
    expect(headers.get("accept")).toBe("*/*")
  })

  test.each([undefined, false, true, null, "true", 1, {}, []])(
    "applies Codex Multi-Agent V1 setting %j consistently without changing other fields",
    async (configured) => {
      enableCodexCatalog()
      codexCatalogModels = [
        { ...createDefaultCodexCatalogModels()[0], multi_agent_version: "v2" },
        { slug: "gpt-v1", multi_agent_version: "v1" },
        { slug: "gpt-disabled", multi_agent_version: null },
        { slug: "gpt-unspecified" },
      ]
      const upstream = structuredClone(codexCatalogModels)
      codexCatalogMetadata = { custom_metadata: { preserved: true } }
      const copilotModels = createCopilotModels(["claude-sonnet-4.6"])
      copilotModels.data[0].supported_endpoints = ["/v1/messages"]
      state.models = copilotModels
      enabledProviders.push("custom")
      providerConfigs.custom = {
        ...createProviderConfig("custom", "https://custom.example"),
        models: { "gpt-native": {} },
      }
      const app = createApp()
      const headers = { "user-agent": "codex-cli/0.165.0" }
      const baselineResponse = await app.request("/models", { headers })
      expect(baselineResponse.status).toBe(200)
      const baseline = (await baselineResponse.json()) as CodexModelsResponse
      for (const slug of [
        "gpt-native",
        "codex/gpt-native",
        "custom/gpt-native",
        "claude-sonnet-4-6",
        "custom/qwen-plus",
      ]) {
        expect(baseline.models.map((model) => model.slug)).toContain(slug)
      }
      expect(
        baseline.models.find((model) => model.slug === "claude-sonnet-4-6")
          ?.multi_agent_version,
      ).toBe("v2")

      setRouteConfig({ codexMultiAgentV1: configured })
      for (const endpoint of ["/models", "/v1/models", "/codex/v1/models"]) {
        const response = await app.request(endpoint, { headers })
        expect(response.status).toBe(200)
        const actual = (await response.json()) as CodexModelsResponse
        const expected = {
          ...baseline,
          models: baseline.models
            .filter((model) =>
              endpoint.startsWith("/codex/") ?
                upstream.some((item) => item.slug === model.slug)
              : true,
            )
            .map((model) => ({
              ...model,
              ...(configured === true && model.multi_agent_version === "v2" ?
                { multi_agent_version: "v1" as const }
              : {}),
            })),
        }
        expect(actual).toEqual(expected)
      }
      expect(codexCatalogModels).toEqual(upstream)
    },
  )

  test("merges Messages-backed models into the Codex response_lite catalog", async () => {
    const copilotModels = createCopilotModels(["claude-sonnet-4.6"])
    copilotModels.data[0].supported_endpoints = ["/v1/messages"]
    copilotModels.data[0].capabilities.supports.tool_calls = true
    state.models = copilotModels
    enabledProviders = ["codex"]
    providerConfigs = {
      codex: {
        apiKey: "codex-token",
        authType: "oauth2",
        baseUrl: "https://chatgpt.com/backend-api",
        name: "codex",
        type: "openai-responses",
      },
    }
    state.codexAccessToken = "codex-access-token"
    state.codexAccountId = "account-123"

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("etag")).toBeNull()
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    expect(body.models.map((model) => model.slug)).toEqual([
      "gpt-native",
      "codex/gpt-native",
      "claude-sonnet-4-6",
    ])
    expect(
      body.models.find((model) => model.slug === "claude-sonnet-4-6"),
    ).toMatchObject({
      use_responses_lite: true,
      prefer_websockets: false,
      apply_patch_tool_type: "freeform",
      supports_search_tool: true,
      supports_parallel_tool_calls: true,
      tool_mode: "code_mode_only",
      multi_agent_version: "v2",
      default_reasoning_level: "max",
    })
  })

  test.each([false, true])(
    "enables deferred tools on synthesized models while preserving catalog aliases (full catalog=%j)",
    async (fullCatalog) => {
      enableCodexCatalog()
      codexCatalogModels[0].supports_reasoning_effort_updates = true
      codexCatalogModels[0].supports_search_tool = false
      const copilotModels = createCopilotModels(["claude-sonnet-4.6"])
      copilotModels.data[0].supported_endpoints = ["/v1/messages"]
      state.models = copilotModels
      enabledProviders.push("custom")
      providerConfigs.custom = {
        ...createProviderConfig("custom", "https://custom.example"),
        type: "openai-responses",
        models: { "gpt-native": {} },
      }

      const response = await createApp().request(
        "/v1/models?client_version=0.165.0",
        {
          headers: {
            "user-agent": "codex-cli/0.165.0",
            ...(fullCatalog ? { "x-full-model-catalog": "true" } : {}),
          },
        },
      )

      expect(response.status).toBe(200)
      const body = (await response.json()) as CodexModelsResponse
      for (const slug of [
        "gpt-native",
        "codex/gpt-native",
        "custom/gpt-native",
      ]) {
        expect(body.models.find((model) => model.slug === slug)).toMatchObject({
          supports_reasoning_effort_updates: true,
          supports_search_tool: false,
        })
      }
      expect(
        body.models.find((model) => model.slug === "claude-sonnet-4-6"),
      ).toMatchObject({
        supports_reasoning_effort_updates: false,
        supports_search_tool: true,
        tool_mode: "code_mode_only",
      })
    },
  )

  test("merges Responses-backed Copilot models into the Codex catalog", async () => {
    const copilotModels = createCopilotModels([
      "gpt-responses-http",
      "gpt-responses-websocket",
    ])
    copilotModels.data[0].supported_endpoints = ["/responses"]
    copilotModels.data[1].supported_endpoints = ["ws:/responses"]
    for (const model of copilotModels.data) {
      model.capabilities.supports.tool_calls = true
    }
    state.models = copilotModels

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    expect(body.models.map((model) => model.slug)).toEqual([
      "gpt-responses-http",
      "gpt-responses-websocket",
    ])
    expect(
      body.models.find((model) => model.slug === "gpt-responses-http")
        ?.description,
    ).toBe("gpt-responses-http")
    expect(
      body.models.find((model) => model.slug === "gpt-responses-websocket")
        ?.description,
    ).toBe("gpt-responses-websocket")
  })

  test("discovers native Google models in both the regular list and Codex Messages catalog", async () => {
    enabledProviders = ["google"]
    providerConfigs.google = {
      name: "google",
      type: "google",
      baseUrl: "https://google.example/v1beta",
      apiKey: "google-key",
      authType: "x-goog-api-key",
    }
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        Response.json({
          models: [
            {
              name: "models/gemini-3.8-flash",
              displayName: "Gemini Flash",
              inputTokenLimit: 1048576,
              outputTokenLimit: 65536,
              supportedGenerationMethods: ["generateContent"],
            },
          ],
        }),
      ),
    )
    const app = createApp()
    const regular = await app.request("/v1/models")
    expect(await regular.json()).toHaveProperty(
      "data",
      expect.arrayContaining([
        expect.objectContaining({ id: "google/gemini-3.8-flash" }),
      ]),
    )
    const response = await app.request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    expect(
      body.models.find((model) => model.slug === "google/gemini-3.8-flash"),
    ).toMatchObject({
      description: "Gemini Flash",
      use_responses_lite: true,
      context_window: 1048576,
    })
  })

  test.each(
    [
      ["gpt-6.2-astra", "gpt-6.3-astra"],
      ["gpt-6.2-astra"],
      ["gpt-6.3-astra"],
      [],
    ].map((slugs) => ({ slugs })),
  )(
    "lists only eligible advertised Copilot models from the bundled catalog ($slugs)",
    async ({ slugs }) => {
      const copilot = createCopilotModels([...slugs, "gpt-5.5"])
      for (const model of copilot.data) {
        model.supported_endpoints = ["/responses"]
        model.capabilities.supports.tool_calls = model.id !== "gpt-5.5"
        model.capabilities.limits.max_prompt_tokens = 120_000
      }
      state.models = copilot

      const response = await createApp().request(
        "/v1/models?client_version=0.180.0",
        { headers: { "x-codex-client": "codex" } },
      )
      expect(response.status).toBe(200)
      const body = (await response.json()) as CodexModelsResponse
      expect(body.models.map((model) => model.slug)).toEqual(
        bundledCodexSlugs.filter((slug) => slugs.includes(slug)),
      )
      for (const slug of slugs) {
        const bundled = bundledCodexModels.find((model) => model.slug === slug)
        const model = body.models.find((entry) => entry.slug === slug)
        expect(bundled).toBeDefined()
        expect(model).toBeDefined()
        expect(model?.context_window).toBe(120_000)
        expect(model?.supported_reasoning_levels).toEqual(
          bundled?.supported_reasoning_levels,
        )
        expect(
          model?.model_messages.instructions_template
            === bundled?.model_messages.instructions_template,
        ).toBe(true)
        expect(model?.service_tiers).toEqual([])
      }
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test("returns an empty catalog without discovery data or configured providers", async () => {
    state.models = undefined
    const response = await createApp().request(
      "/models?client_version=0.180.0",
      { headers: { "x-codex-client": "codex" } },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ models: [] })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("does not advertise stale Copilot models when Copilot is disabled", async () => {
    setRouteConfig({ providers: { "github-copilot": { enabled: false } } })
    const copilot = createCopilotModels(["gpt-6.3-astra"])
    copilot.data[0].supported_endpoints = ["/responses"]
    copilot.data[0].capabilities.supports.tool_calls = true
    state.models = copilot

    const response = await createApp().request(
      "/v1/models?client_version=0.180.0",
      { headers: { "x-codex-client": "codex" } },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ models: [] })
  })

  test.each([true, false])(
    "honors Copilot Agents Models for both bundled Astra versions (disabled Codex config: %s)",
    async (disabledCodexConfig) => {
      if (disabledCodexConfig) {
        providerConfigs.codex = {
          ...createProviderConfig("codex", "https://unused.example"),
          enabled: false,
        }
      }
      providerConfigs["github-copilot"] = {
        ...createProviderConfig("github-copilot", "https://unused.example"),
        agentsModels: ["gpt-6.2-astra", "gpt-6.2-sol"],
      }
      const copilot = createCopilotModels(["gpt-6.2-astra", "gpt-6.3-astra"])
      for (const model of copilot.data) {
        model.supported_endpoints = ["/responses"]
        model.capabilities.supports.tool_calls = true
      }
      state.models = copilot

      const response = await createApp().request(
        "/models?client_version=0.180.0",
        { headers: { "x-codex-client": "codex" } },
      )
      expect(response.status).toBe(200)
      const body = (await response.json()) as CodexModelsResponse
      expect(body.models.map((model) => model.slug)).toEqual(["gpt-6.2-astra"])
    },
  )

  test("uses model names for Copilot model descriptions", async () => {
    const copilotModels = createCopilotModels([
      "claude-sonnet-4.6",
      "gemini-3-pro",
    ])
    copilotModels.data[0].supported_endpoints = ["/responses", "/v1/messages"]
    copilotModels.data[1].supported_endpoints = ["/responses"]
    for (const model of copilotModels.data) {
      model.capabilities.supports.tool_calls = true
    }
    state.models = copilotModels

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    expect(
      body.models.find((model) => model.slug === "claude-sonnet-4-6")
        ?.description,
    ).toBe("claude-sonnet-4.6")
    expect(
      body.models.find((model) => model.slug === "gemini-3-pro")?.description,
    ).toBe("gemini-3-pro")
  })

  test("uses the bundled catalog only as metadata when another provider is active", async () => {
    enabledProviders = ["custom"]
    providerConfigs.custom = {
      ...createProviderConfig("custom", "https://custom.example"),
      type: "openai-responses",
      models: { "gpt-6.3-astra": {} },
    }
    modelMappings = {
      "my-astra": "custom/gpt-6.3-astra",
      "gpt-6.2-astra": "custom/gpt-6.3-astra",
      "missing-bundled-alias": "gpt-6.2-sol",
      "missing-codex-alias": "codex/gpt-6.3-astra",
    }
    setRouteConfig({ listedModelMappings: Object.keys(modelMappings) })
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(Response.json({ data: [{ id: "gpt-6.3-astra" }] })),
    )

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    expect(body.models.map((model) => model.slug)).toEqual([
      "custom/gpt-6.3-astra",
      "my-astra",
      "gpt-6.2-astra",
    ])
    const catalogEntry = bundledCodexModels.find(
      (model) => model.slug === "gpt-6.3-astra",
    )
    if (!catalogEntry) throw new Error("Bundled catalog entry missing")
    for (const model of body.models) {
      expect(
        model.model_messages.instructions_template
          === catalogEntry.model_messages.instructions_template,
      ).toBe(true)
      expect(model.context_window).toBe(catalogEntry.context_window)
    }
  })

  test("uses the bundled Sol template for synthetic models without advertising Sol", async () => {
    const copilotModels = createCopilotModels(["claude-sonnet-4.6"])
    copilotModels.data[0].supported_endpoints = ["/v1/messages"]
    copilotModels.data[0].capabilities.supports.tool_calls = true
    state.models = copilotModels

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    expect(body.models.map((model) => model.slug)).toEqual([
      "claude-sonnet-4-6",
    ])
    const [synthetic] = body.models
    const template = bundledCodexModels.find(
      (model) => model.slug === "gpt-6.2-sol",
    )
    expect(template).toBeDefined()
    expect(synthetic).toMatchObject({
      display_name: "claude-sonnet-4.6",
      shell_type: template?.shell_type,
      available_in_plans: template?.available_in_plans,
    })
    expect(
      synthetic.model_messages.instructions_template
        === template?.model_messages.instructions_template,
    ).toBe(true)
  })

  test("uses Copilot discovery context limits for bundled models without Codex", async () => {
    const copilotModels = createCopilotModels(["gpt-6.3-astra"])
    const [copilotAstra] = copilotModels.data
    copilotAstra.supported_endpoints = ["/responses"]
    copilotAstra.capabilities.supports.tool_calls = true
    copilotAstra.capabilities.limits.max_prompt_tokens = 1_050_000
    copilotAstra.capabilities.limits.max_context_window_tokens = 1_050_000
    state.models = copilotModels

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    const catalogEntry = bundledCodexModels.find(
      (model) => model.slug === "gpt-6.3-astra",
    )
    const astra = body.models.find((model) => model.slug === "gpt-6.3-astra")
    expect(astra).toMatchObject({
      context_window: 1_050_000,
      max_context_window: 1_050_000,
    })
    expect(
      astra?.model_messages.instructions_template
        === catalogEntry?.model_messages.instructions_template,
    ).toBe(true)
  })

  test("keeps bundled context limits when Copilot discovery omits them", async () => {
    const copilotModels = createCopilotModels(["gpt-6.3-astra"])
    const [copilotAstra] = copilotModels.data
    copilotAstra.supported_endpoints = ["/responses"]
    copilotAstra.capabilities.supports.tool_calls = true
    delete copilotAstra.capabilities.limits.max_prompt_tokens
    delete copilotAstra.capabilities.limits.max_context_window_tokens
    state.models = copilotModels

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    const catalogEntry = bundledCodexModels.find(
      (model) => model.slug === "gpt-6.3-astra",
    )
    const astra = body.models.find((model) => model.slug === "gpt-6.3-astra")
    expect(astra).toMatchObject({
      context_window: catalogEntry?.context_window,
      max_context_window: catalogEntry?.max_context_window,
    })
  })

  test("keeps the bundled Persistent level in the fallback catalog", async () => {
    const copilotModels = createCopilotModels(["gpt-6.3-astra", "gpt-test"])
    for (const model of copilotModels.data) {
      model.supported_endpoints = ["/responses"]
      model.capabilities.limits.max_prompt_tokens = 1_050_000
      model.capabilities.supports.reasoning_effort = [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]
      model.capabilities.supports.tool_calls = true
    }
    state.models = copilotModels

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    const catalogEntry = bundledCodexModels.find(
      (model) => model.slug === "gpt-6.3-astra",
    )
    const persistentLevel = catalogEntry?.supported_reasoning_levels.find(
      (level) => level.effort === "persistent",
    )
    if (!catalogEntry || !persistentLevel) {
      throw new Error("Bundled GPT-6.3 Astra entry has no persistent level")
    }
    const astra = body.models.find((model) => model.slug === "gpt-6.3-astra")
    expect(astra?.supported_reasoning_levels.at(-1)).toEqual(persistentLevel)
    expect(
      astra?.supported_reasoning_levels.map((level) => level.effort),
    ).toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])
    expect(astra?.context_window).toBe(1_050_000)
    expect(astra?.max_context_window).toBe(1_050_000)
    expect(astra?.model_messages.persistent_instructions).toBe(
      catalogEntry.model_messages.persistent_instructions,
    )
    expect(astra?.model_messages.persistent_turn_budget).toEqual(
      catalogEntry.model_messages.persistent_turn_budget,
    )

    const other = body.models.find((model) => model.slug === "gpt-test")
    expect(
      other?.supported_reasoning_levels.map((level) => level.effort),
    ).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"])
    expect(other?.model_messages.persistent_turn_budget).toBeUndefined()
  })

  test.each(["0.159.0", "0.180.0"])(
    "uses matching bundled instructions and keeps Copilot Persistent when the live Codex catalog omits a model (%s)",
    async (version) => {
      enableCodexCatalog()
      const copilotModels = createCopilotModels([
        "gpt-6.3-astra",
        "gpt-6-sol",
        "gpt-test",
      ])
      for (const model of copilotModels.data) {
        model.supported_endpoints = ["/responses"]
        model.capabilities.supports.tool_calls = true
        model.capabilities.limits.max_prompt_tokens = 120_000
        model.capabilities.limits.max_output_tokens = 32_000
      }
      copilotModels.data[0].capabilities.supports.reasoning_effort = [
        "low",
        "high",
        "max",
      ]
      state.models = copilotModels

      const response = await createApp().request(
        `/v1/models?client_version=${version}`,
        { headers: { "user-agent": `codex-cli/${version}` } },
      )
      expect(response.status).toBe(200)
      const body = (await response.json()) as CodexModelsResponse
      expect(body.models.map((entry) => entry.slug)).toEqual([
        "gpt-native",
        "codex/gpt-native",
        "gpt-6.3-astra",
        "gpt-6-sol",
        "gpt-test",
      ])
      for (const slug of ["gpt-6.3-astra", "gpt-6-sol"]) {
        const bundled = bundledCodexModels.find((entry) => entry.slug === slug)
        const model = body.models.find((entry) => entry.slug === slug)
        if (!bundled || !model) throw new Error("Missing expected model")
        expect(
          model.model_messages.instructions_template
            === bundled.model_messages.instructions_template,
        ).toBe(true)
        expect(model.model_messages.instructions_variables).toEqual(
          bundled.model_messages.instructions_variables,
        )
        if (version === "0.159.0") {
          expect(
            model.base_instructions
              === bundled.model_messages.instructions_template,
          ).toBe(true)
        } else {
          expect(model).not.toHaveProperty("base_instructions")
        }
        expect(model.context_window).toBe(120_000)
        expect(model.max_context_window).toBe(120_000)
        expect(model.max_output_tokens).toBe(32_000)
        expect(model.input_modalities).toEqual(["text"])
      }

      const astra = body.models.find((entry) => entry.slug === "gpt-6.3-astra")
      const bundled = bundledCodexModels.find(
        (entry) => entry.slug === "gpt-6.3-astra",
      )
      expect(
        astra?.supported_reasoning_levels.map((level) => level.effort),
      ).toEqual(["low", "high", "max", "ultra", "persistent"])
      expect(astra?.model_messages.persistent_instructions).toBe(
        bundled?.model_messages.persistent_instructions,
      )
      expect(astra?.model_messages.persistent_turn_budget).toEqual(
        bundled?.model_messages.persistent_turn_budget,
      )
      const sol = body.models.find((entry) => entry.slug === "gpt-6-sol")
      expect(
        sol?.supported_reasoning_levels.map((level) => level.effort),
      ).not.toContain("persistent")
      expect(sol?.model_messages.persistent_turn_budget).toBeUndefined()
      const generic = body.models.find((entry) => entry.slug === "gpt-test")
      expect(
        version === "0.159.0" ?
          generic?.base_instructions
        : generic?.model_messages.instructions_template,
      ).toBe("Native instructions")
    },
  )

  test("prefers matching live Codex instructions to bundled instructions", async () => {
    enableCodexCatalog()
    codexCatalogModels = [
      { ...createDefaultCodexCatalogModels()[0], slug: "gpt-6-sol" },
    ]
    const copilot = createCopilotModels(["gpt-6-sol"])
    copilot.data[0].supported_endpoints = ["/responses"]
    copilot.data[0].capabilities.supports.tool_calls = true
    state.models = copilot

    const response = await createApp().request(
      "/v1/models?client_version=0.180.0",
      { headers: { "x-codex-client": "codex" } },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    expect(body.models.map((entry) => entry.slug)).toEqual([
      "gpt-6-sol",
      "codex/gpt-6-sol",
    ])
    for (const model of body.models) {
      expect(model.model_messages.instructions_template).toBe(
        "Native instructions",
      )
    }
  })

  test("does not add the persistent level to other providers' models with the same ID", async () => {
    enableCodexCatalog()
    enabledProviders.push("custom")
    providerConfigs.custom = createProviderConfig(
      "custom",
      "https://custom.example",
    )
    fetchMock.mockImplementation((url, init) => {
      const requestUrl = url instanceof Request ? url.url : url.toString()
      if (!requestUrl.startsWith("https://custom.example")) {
        return fetchModels(url, init)
      }
      return Promise.resolve(
        Response.json({
          data: [
            { id: "gpt-6.3-astra", reasoning_efforts: ["low", "high", "max"] },
          ],
        }),
      )
    })

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    const providerModel = body.models.find(
      (model) => model.slug === "custom/gpt-6.3-astra",
    )
    expect(
      providerModel?.supported_reasoning_levels.map((level) => level.effort),
    ).toEqual(["low", "high", "max", "ultra"])
    expect(providerModel?.model_messages.persistent_turn_budget).toBeUndefined()
  })

  test.each([
    ["/v1/models", "headers", undefined],
    ["/v1/models", "body", 4_500],
    ["/codex/v1/models", "headers", 3_500],
    ["/codex/v1/models", "body", undefined],
  ])(
    "%s falls back to the bundled Codex catalog when %s time out",
    async (endpoint, phase, codexCatalogTimeoutMs) => {
      enableCodexCatalog()
      setRouteConfig({ upstreamTransport: { codexCatalogTimeoutMs } })
      state.codexAccountId = "cold-catalog-account"
      const copilotModels = createCopilotModels(["claude-sonnet-4.6"])
      copilotModels.data[0].supported_endpoints = ["/v1/messages"]
      copilotModels.data[0].capabilities.supports.tool_calls = true
      state.models = copilotModels

      let receivedHeaders = false
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => {
          if (phase === "headers") return new Promise<Response>(() => {})
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"models":['))
              },
            }),
            { headers: { "Content-Type": "application/json" } },
          )
        },
      })
      const timeout = new AbortController()
      const timeoutError = Object.assign(new Error("Catalog timed out"), {
        name: "TimeoutError",
      })
      const timeoutSpy = spyOn(AbortSignal, "timeout").mockReturnValue(
        timeout.signal,
      )
      fetchMock.mockImplementationOnce(async (_url, init) => {
        const pending = originalFetch(server.url, init)
        if (phase === "headers") timeout.abort(timeoutError)
        const response = await pending
        receivedHeaders = true
        timeout.abort(timeoutError)
        return response
      })

      try {
        const response = await createApp().request(
          `${endpoint}?client_version=0.160.0`,
          { headers: { "user-agent": "codex-tui/0.160.0" } },
        )

        expect(response.status).toBe(200)
        expect(receivedHeaders).toBe(phase === "body")
        expect(timeoutSpy).toHaveBeenCalledWith(codexCatalogTimeoutMs ?? 4_000)
        expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
        const body = (await response.json()) as CodexModelsResponse
        const slugs = body.models.map((model) => model.slug)
        if (endpoint === "/codex/v1/models") {
          expect(slugs).toEqual(bundledCodexModels.map((model) => model.slug))
        } else {
          for (const slug of bundledCodexSlugs) expect(slugs).toContain(slug)
          expect(slugs).toContain("codex/gpt-6.1-sol")
          expect(slugs).toContain("codex/gpt-6.1-terra")
          expect(slugs).toContain("claude-sonnet-4-6")
        }
        expect(slugs).not.toContain("gpt-native")
        expect(
          body.models.find((model) => model.slug === "gpt-6.1-sol")
            ?.model_messages,
        ).toEqual(
          bundledCodexModels.find((model) => model.slug === "gpt-6.1-sol")
            ?.model_messages,
        )
      } finally {
        timeoutSpy.mockRestore()
        await server.stop(true)
      }
    },
    5_000,
  )

  test("reuses the raw Codex catalog across routes on timeout for the same account and version", async () => {
    enableCodexCatalog()
    state.codexAccountId = "cached-catalog-account"
    const [model] = createDefaultCodexCatalogModels()
    codexCatalogModels = [
      { ...model, slug: "gpt-cached-visible" },
      { ...model, slug: "gpt-cached-hidden" },
    ]
    providerConfigs.codex!.agentsModels = ["gpt-cached-visible"]
    const options = { headers: { "user-agent": "codex-tui/0.160.0" } }
    const app = createApp(false)
    const catalogUrl =
      "/codex/v1/models?client=first&client_version=0.161.0&client_version=0.160.0"
    expect((await app.request(catalogUrl, options)).status).toBe(200)

    // Failed responses leave the last successful snapshot available.
    codexCatalogModels = [{ invalid: true }]
    expect((await app.request(catalogUrl, options)).status).toBe(502)
    codexCatalogModels = [model]
    codexCatalogMetadata = { huge: "x".repeat(1024 * 1024) }
    expect((await app.request(catalogUrl, options)).status).toBe(502)

    providerConfigs.codex!.agentsModels = ["gpt-cached-hidden"]
    fetchMock.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(
              Object.assign(new Error("catalog body timed out"), {
                name: "TimeoutError",
              }),
            )
          },
        }),
      ),
    )
    const fallback = await app.request(
      "/v1/models?client=second&client_version=0.160.0",
      options,
    )
    expect(fallback.status).toBe(200)
    const slugs = ((await fallback.json()) as CodexModelsResponse).models.map(
      ({ slug }) => slug,
    )
    expect(slugs).toContain("gpt-cached-hidden")
    expect(slugs).not.toContain("gpt-cached-visible")
  })

  test("keeps only the last successful Codex client version per account", async () => {
    enableCodexCatalog()
    const [model] = createDefaultCodexCatalogModels()
    codexCatalogModels = [{ ...model, slug: "gpt-cached-account" }]
    const app = createApp()
    const headers = { "user-agent": "codex-tui/0.161.0" }
    const getSlugs = async (
      query: string,
      accountId = "catalog-isolation-owner",
    ) => {
      state.codexAccountId = accountId
      const response = await app.request(`/codex/v1/models${query}`, {
        headers,
      })
      expect(response.status).toBe(200)
      const body = (await response.json()) as CodexModelsResponse
      return body.models.map(({ slug }) => slug)
    }
    const firstVersion = "?client_version=0.161.0"
    const nextVersion = "?client_version=0.162.0"
    expect(await getSlugs(firstVersion)).toEqual(["gpt-cached-account"])
    fetchMock.mockRejectedValue(
      Object.assign(new Error("catalog timed out"), { name: "TimeoutError" }),
    )
    expect(await getSlugs(firstVersion)).toEqual(["gpt-cached-account"])
    expect(await getSlugs(firstVersion, "other-account")).toContain(
      "gpt-6.1-sol",
    )
    expect(await getSlugs(nextVersion)).toContain("gpt-6.1-sol")
    expect(await getSlugs("")).toContain("gpt-6.1-sol")

    fetchMock.mockImplementationOnce(fetchModels)
    expect(await getSlugs(nextVersion)).toEqual(["gpt-cached-account"])
    expect(await getSlugs(firstVersion)).toContain("gpt-6.1-sol")
    expect(await getSlugs(nextVersion)).toEqual(["gpt-cached-account"])
  })

  test("copies matching Codex catalog models with provider suffixes", async () => {
    const solCatalogModel = {
      slug: "gpt-5.6-sol",
      display_name: "GPT-5.6 Sol",
      description: "Sol catalog description",
      base_instructions: "Sol catalog instructions",
      context_window: 372_000,
      default_reasoning_level: "max",
      priority: 11,
      supported_reasoning_levels: [
        { effort: "high", description: "High reasoning" },
        { effort: "xhigh", description: "Extra high reasoning" },
        { effort: "max", description: "Maximum reasoning" },
      ],
      use_responses_lite: false,
      custom_catalog_field: { source: "sol" },
    }
    const lunaCatalogModel = {
      slug: "gpt-5.6-luna",
      display_name: "GPT-5.6 Luna",
      description: "Luna catalog description",
      base_instructions: "Luna catalog instructions",
      context_window: 372_000,
      priority: 13,
      supported_reasoning_levels: [
        { effort: "max", description: "Maximum reasoning" },
      ],
      use_responses_lite: false,
      custom_catalog_field: { source: "luna" },
    }
    const remoteOnlyCatalogModel = {
      slug: "gpt-remote-only",
      display_name: "GPT Remote Only",
      description: "Only the remote catalog knows this model",
      priority: 17,
      use_responses_lite: false,
    }
    codexCatalogModels = [
      solCatalogModel,
      lunaCatalogModel,
      remoteOnlyCatalogModel,
    ]
    enabledProviders = ["codex", "opencode-go"]
    providerConfigs = {
      codex: {
        apiKey: "codex-token",
        authType: "oauth2",
        baseUrl: "https://chatgpt.com/backend-api",
        name: "codex",
        type: "openai-responses",
      },
      "opencode-go": {
        apiKey: "opencode-token",
        authType: "authorization",
        baseUrl: "https://opencode.example",
        name: "opencode-go",
        type: "openai-compatible",
      },
    }
    state.codexAccessToken = "codex-access-token"
    state.codexAccountId = "account-123"

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    const expectedSol: Record<string, unknown> & { slug: string } = {
      ...solCatalogModel,
      model_messages: {
        ...bundledCodexCatalogJson.models[0].model_messages,
        instructions_template: solCatalogModel.base_instructions,
      },
    }
    const expectedLuna: Record<string, unknown> & { slug: string } = {
      ...lunaCatalogModel,
      model_messages: {
        ...bundledCodexCatalogJson.models[0].model_messages,
        instructions_template: lunaCatalogModel.base_instructions,
      },
    }
    delete expectedSol.base_instructions
    delete expectedLuna.base_instructions
    expect(body.models.find((model) => model.slug === "gpt-5.6-sol")).toEqual(
      expectedSol,
    )
    expect(
      body.models.find((model) => model.slug === "codex/gpt-5.6-sol"),
    ).toEqual({
      ...expectedSol,
      slug: "codex/gpt-5.6-sol",
      display_name: "GPT-5.6 Sol (codex)",
      priority: 1_000,
    })
    expect(
      body.models.find((model) => model.slug === "opencode-go/gpt-5.6-luna"),
    ).toEqual({
      ...expectedLuna,
      slug: "opencode-go/gpt-5.6-luna",
      display_name: "GPT-5.6 Luna (opencode-go)",
      priority: expect.any(Number),
    })
    expect(
      body.models.find((model) => model.slug === "codex/gpt-remote-only"),
    ).toEqual({
      ...remoteOnlyCatalogModel,
      model_messages: bundledCodexCatalogJson.models[0].model_messages,
      slug: "codex/gpt-remote-only",
      display_name: "GPT Remote Only (codex)",
      priority: 1_002,
    })
    expect(
      body.models.find((model) => model.slug === "opencode-go/qwen3.7-plus"),
    ).toMatchObject({ display_name: "Qwen3.7 Plus (opencode-go)" })
    expect(
      body.models.find(
        (model) => model.slug === "opencode-go/gpt-provider-only",
      ),
    ).toMatchObject({ display_name: "GPT Provider Only (opencode-go)" })
  })

  test("orders merged Codex models as catalog, codex, copilot, opencode-go, then providers", async () => {
    const copilotModels = createCopilotModels(["claude-sonnet-4.6"])
    copilotModels.data[0].supported_endpoints = ["/v1/messages"]
    copilotModels.data[0].capabilities.supports.tool_calls = true
    state.models = copilotModels
    enabledProviders = ["codex", "kimi", "opencode-go"]
    providerConfigs = {
      codex: {
        apiKey: "codex-token",
        authType: "oauth2",
        baseUrl: "https://chatgpt.com/backend-api",
        name: "codex",
        type: "openai-responses",
      },
      kimi: createProviderConfig("kimi", "https://kimi.example"),
      "opencode-go": createProviderConfig(
        "opencode-go",
        "https://opencode.example",
      ),
    }
    state.codexAccessToken = "codex-access-token"
    state.codexAccountId = "account-123"

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    const slugs = body.models.map((model) => model.slug)
    expect(slugs.slice(0, 3)).toEqual([
      "gpt-native",
      "codex/gpt-native",
      "claude-sonnet-4-6",
    ])
    expect(slugs).toContain("opencode-go/grok-4.7")
    expect(slugs).toContain("opencode-go/qwen3.7-plus")
    expect(slugs).not.toContain("opencode-go/grok-4.5")
    const kimiIndex = slugs.indexOf("kimi/k3")
    expect(slugs.slice(kimiIndex)).toEqual(["kimi/k3", "kimi/k3-256k"])
    expect(
      slugs
        .slice(3, kimiIndex)
        .every((slug) => slug.startsWith("opencode-go/")),
    ).toBe(true)
    const priorities = body.models.map((model) =>
      typeof model.priority === "number" ? model.priority : 0,
    )
    expect(priorities).toEqual([...priorities].sort((a, b) => a - b))
  })

  test("uses bundled aliases when Codex catalog is malformed and skips malformed Copilot records", async () => {
    const copilotModels = createCopilotModels(["claude-sonnet-4.6"])
    copilotModels.data[0].supported_endpoints = ["/v1/messages"]
    copilotModels.data[0].capabilities.supports.tool_calls = true
    copilotModels.data.push({
      id: "broken-model",
    } as unknown as ModelsResponse["data"][number])
    state.models = copilotModels
    enabledProviders = ["codex"]
    providerConfigs = {
      codex: {
        apiKey: "codex-token",
        authType: "oauth2",
        baseUrl: "https://chatgpt.com/backend-api",
        name: "codex",
        type: "openai-responses",
      },
    }
    codexCatalogModels = [{ id: "invalid-model-without-slug" }]
    state.codexAccessToken = "codex-access-token"
    state.codexAccountId = "account-123"

    const response = await createApp().request("/v1/models?client=codex", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    const slugs = body.models.map((model) => model.slug)
    expect(slugs).toContain("gpt-6.1-sol")
    expect(slugs).toContain("codex/gpt-6.1-sol")
    expect(slugs).toContain("gpt-6.1-terra")
    expect(slugs).toContain("codex/gpt-6.1-terra")
    expect(slugs).toContain("claude-sonnet-4-6")
    expect(slugs).not.toContain("broken-model")
    expect(slugs.slice(0, 2)).toEqual(["gpt-6.2-sol", "gpt-6.3-astra"])
    expect(slugs).toContain("codex/gpt-6.3-astra")
    const astra = body.models.find((model) => model.slug === "gpt-6.3-astra")
    expect(astra).toMatchObject({
      context_window: 272_000,
      max_context_window: 872_000,
      minimal_client_version: "0.177.0",
      input_modalities: ["text", "image", "audio"],
      additional_speed_tiers: [],
    })
    expect(
      astra?.supported_reasoning_levels.map((level) => level.effort),
    ).toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])
  })

  test("defaults Codex models to max or the first supported reasoning effort", async () => {
    const copilotModels = createCopilotModels([
      "claude-sonnet-4.6",
      "claude-opus-4.1",
    ])
    for (const model of copilotModels.data) {
      model.supported_endpoints = ["/v1/messages"]
      model.capabilities.supports.tool_calls = true
    }
    copilotModels.data[0].capabilities.supports.reasoning_effort = [
      "minimal",
      "low",
      "medium",
      "max",
    ]
    copilotModels.data[1].capabilities.supports.reasoning_effort = [
      "low",
      "medium",
    ]
    state.models = copilotModels
    enabledProviders = ["opencode-go"]
    providerConfigs = {
      "opencode-go": createProviderConfig(
        "opencode-go",
        "https://opencode.example",
      ),
    }

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    expect(
      body.models.find((model) => model.slug === "claude-sonnet-4-6"),
    ).toMatchObject({ default_reasoning_level: "max" })
    expect(
      body.models.find((model) => model.slug === "claude-opus-4-1"),
    ).toMatchObject({ default_reasoning_level: "low" })
    expect(
      body.models.find((model) => model.slug === "opencode-go/hy3"),
    ).toMatchObject({ default_reasoning_level: "none" })
    expect(
      body.models.find((model) => model.slug === "opencode-go/grok-4.7"),
    ).toMatchObject({ default_reasoning_level: "low" })
  })

  test("defaults reasoning efforts to high, xhigh, max, and ultra for Codex models", async () => {
    const copilotModels = createCopilotModels(["claude-sonnet-4.6"])
    copilotModels.data[0].supported_endpoints = ["/v1/messages"]
    copilotModels.data[0].capabilities.supports.tool_calls = true
    state.models = copilotModels
    enabledProviders = ["chat"]
    providerConfigs = {
      chat: createProviderConfig("chat", "https://chat.example"),
    }

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    for (const slug of ["claude-sonnet-4-6", "chat/qwen-plus"]) {
      expect(body.models.find((model) => model.slug === slug)).toMatchObject({
        default_reasoning_level: "max",
        supported_reasoning_levels: [
          { effort: "high", description: "high reasoning effort" },
          { effort: "xhigh", description: "xhigh reasoning effort" },
          { effort: "max", description: "max reasoning effort" },
          { effort: "ultra", description: "ultra reasoning effort" },
        ],
      })
    }
  })

  test("adds ultra reasoning effort at the end when it is missing", async () => {
    const copilotModels = createCopilotModels(["gpt-reasoning-test"])
    copilotModels.data[0].supported_endpoints = ["/v1/messages"]
    copilotModels.data[0].capabilities.supports.tool_calls = true
    copilotModels.data[0].capabilities.supports.reasoning_effort = [
      "low",
      "medium",
      "high",
      "xhigh",
    ]
    state.models = copilotModels

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    expect(
      body.models.find((model) => model.slug === "gpt-reasoning-test"),
    ).toMatchObject({
      default_reasoning_level: "low",
      supported_reasoning_levels: [
        { effort: "low", description: "low reasoning effort" },
        { effort: "medium", description: "medium reasoning effort" },
        { effort: "high", description: "high reasoning effort" },
        { effort: "xhigh", description: "xhigh reasoning effort" },
        { effort: "ultra", description: "ultra reasoning effort" },
      ],
    })
  })

  test("merges Anthropic and OpenAI-compatible provider models for Codex", async () => {
    enabledProviders = ["anthropic", "chat"]
    providerConfigs = {
      anthropic: {
        apiKey: "anthropic-key",
        authType: "x-api-key",
        baseUrl: "https://anthropic.example",
        models: {
          "claude-provider": {
            contextWindow: 180_000,
            maxOutputTokens: 24_000,
            inputModalities: ["text", "image"],
            reasoningEfforts: ["low", "high"],
            defaultReasoningEffort: "high",
          },
        },
        name: "anthropic",
        type: "anthropic",
      },
      chat: {
        apiKey: "chat-key",
        authType: "authorization",
        baseUrl: "https://chat.example",
        models: { "chat-provider": {} },
        name: "chat",
        type: "openai-compatible",
      },
    }

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    const anthropicModel = body.models.find(
      (model) => model.slug === "anthropic/claude-provider",
    )
    expect(anthropicModel).toMatchObject({
      use_responses_lite: true,
      context_window: 180_000,
      max_output_tokens: 24_000,
      input_modalities: ["text", "image"],
      default_reasoning_level: "high",
      supports_parallel_tool_calls: true,
      supports_search_tool: true,
    })
    expect(body.models.map((model) => model.slug)).toContain(
      "chat/chat-provider",
    )
    expect(
      body.models.find((model) => model.slug === "chat/chat-provider"),
    ).toMatchObject({
      supports_search_tool: true,
      tool_mode: "code_mode_only",
      use_responses_lite: true,
    })
  })

  test("uses the cached input modalities for each Kimi Codex model", async () => {
    enabledProviders = ["kimi"]
    providerConfigs = {
      kimi: {
        apiKey: "kimi-key",
        authType: "authorization",
        baseUrl: "https://kimi.example",
        name: "kimi",
        type: "openai-compatible",
      },
    }

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "codex-cli/1.0.0" },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      models: Array<Record<string, unknown> & { slug: string }>
    }
    expect(
      body.models.find((model) => model.slug === "kimi/k3-256k"),
    ).toMatchObject({ input_modalities: ["text"] })
    expect(body.models.find((model) => model.slug === "kimi/k3")).toMatchObject(
      {
        input_modalities: ["text", "image"],
      },
    )
  })

  test("forwards Codex clients on the provider-scoped models route", async () => {
    providerConfigs = {
      codex: {
        apiKey: "codex-token",
        authType: "oauth2",
        baseUrl: "https://ignored.example/backend-api",
        name: "codex",
        type: "openai-responses",
      },
    }
    state.codexAccessToken = "codex-access-token"
    state.codexAccountId = "account-123"

    const response = await createApp().request(
      "/codex/v1/models?client=codex",
      {
        headers: {
          accept: "*/*",
          "user-agent": "codex-tui/0.144.1",
        },
      },
    )

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://chatgpt.com/backend-api/codex/models?client=codex",
    )
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers)
    expect(headers.get("authorization")).toBe("Bearer codex-access-token")
    expect(headers.get("chatgpt-account-id")).toBe("account-123")
  })

  test.each([401, 502])(
    "preserves upstream HTTP %s errors on the scoped Codex catalog route",
    async (status) => {
      enableCodexCatalog()
      const error = { error: { message: "upstream error" } }
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(Response.json(error, { status })),
      )

      const response = await createApp().request("/codex/v1/models", {
        headers: { "user-agent": "codex-tui/0.160.0" },
      })

      expect(response.status).toBe(status)
      expect(await response.json()).toEqual(error)
    },
  )

  test("rejects malformed JSON on the scoped Codex catalog route", async () => {
    enableCodexCatalog()
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(new Response("invalid JSON")),
    )

    const response = await createApp().request("/codex/v1/models", {
      headers: { "user-agent": "codex-tui/0.160.0" },
    })

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: { message: "Invalid Codex model catalog", type: "api_error" },
    })
  })

  test("preserves non-timeout failures on the scoped Codex catalog route", async () => {
    enableCodexCatalog()
    fetchMock.mockImplementationOnce(() =>
      Promise.reject(new Error("connection refused")),
    )

    const response = await createApp().request("/codex/v1/models", {
      headers: { "user-agent": "codex-tui/0.160.0" },
    })

    expect(response.status).toBe(500)
  })

  test("returns built-in Codex models on the provider route without Codex UA", async () => {
    providerConfigs = {
      codex: {
        apiKey: "codex-token",
        authType: "oauth2",
        baseUrl: "https://ignored.example/backend-api",
        name: "codex",
        type: "openai-responses",
      },
    }

    const response = await createApp().request("/codex/v1/models")

    expect(response.status).toBe(200)
    const body = (await response.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((model) => model.id)).toContain("gpt-6-astra")
    expect(body.data.map((model) => model.id)).toContain("gpt-5.6-sol")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("auto-discovers mapped models for OpenCode with inherited target metadata and filtering", async () => {
    installModelsDevCatalog(modelsDevCatalogFixture)
    state.githubToken = "test-github-token"
    state.copilotToken = "test-copilot-token"
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: {
              max_context_window_tokens: 200_000,
              max_output_tokens: 64_000,
              max_prompt_tokens: 180_000,
              vision: {
                supported_media_types: ["image/png", "application/pdf"],
              },
            },
            object: "model_capabilities",
            supports: {
              reasoning_effort: ["low", "medium", "high"],
              tool_calls: true,
              vision: true,
            },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-sonnet-4.6",
          model_picker_enabled: true,
          name: "Claude Sonnet 4.6",
          object: "model",
          preview: false,
          vendor: "anthropic",
          version: "test",
        },
        {
          capabilities: {
            family: "gpt",
            limits: { max_context_window_tokens: 128_000 },
            object: "model_capabilities",
            supports: {},
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "gpt-hidden",
          model_picker_enabled: true,
          name: "GPT Hidden",
          object: "model",
          preview: false,
          vendor: "openai",
          version: "test",
        },
      ],
    }
    enabledProviders = ["opencode-go"]
    providerConfigs = {
      "github-copilot": {
        ...createProviderConfig("github-copilot", "https://unused.test"),
        agentsModels: ["claude-sonnet-4.6", "gpt-image-2.5-flare"],
        pricingCurrency: "USD",
        models: {
          "claude-sonnet-4-6": {
            pricing: { input: 3, output: 15, cachedInput: 0.3 },
          },
        },
      },
      "opencode-go": {
        ...createProviderConfig("opencode-go", "https://opencode.example"),
        agentsModels: ["hy3"],
        models: {
          hy3: {
            supportPdf: true,
          },
        },
      },
    }
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json({
          object: "list",
          data: [
            { id: "hy3", name: "Hy3", object: "model" },
            { id: "qwen3-coder", name: "Qwen3 Coder", object: "model" },
          ],
        }),
      ),
    )
    modelMappings = {
      "my-sonnet": "claude-sonnet-4.6",
      "my-hy": "opencode-go/hy3",
      "my-image": "github-copilot/gpt-image-2.5-flare",
      "missing-target": "opencode-go/does-not-exist",
      "hidden-copilot": "gpt-hidden",
      "hidden-provider": "opencode-go/qwen3-coder",
      "disabled-provider": "offline/model-a",
      "claude-sonnet-4-6": "opencode-go/hy3",
    }
    setRouteConfig({ listedModelMappings: Object.keys(modelMappings) })
    modelMappings["unlisted-sonnet"] = "claude-sonnet-4.6"

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "opencode/2.0" },
    })
    expect(response.status).toBe(200)
    const { data } = (await response.json()) as { data: Array<OpencodeModel> }
    const ids = data.map((model) => model.id)
    expect(ids).toEqual([
      "claude-sonnet-4-6",
      "github-copilot/gpt-image-2.5-flare",
      "opencode-go/hy3",
      "my-sonnet",
      "my-hy",
      "my-image",
    ])

    const targetSonnet = data.find((model) => model.id === "claude-sonnet-4-6")!
    const mappedSonnet = data.find((model) => model.id === "my-sonnet")!
    expect(mappedSonnet).toEqual({
      ...targetSonnet,
      id: "my-sonnet",
      modelID: "my-sonnet",
      name: "my-sonnet",
    })
    expect(mappedSonnet.cost).toEqual([
      { input: 3, output: 15, cache: { read: 0.3, write: 0 } },
    ])
    expect(mappedSonnet.capabilities.input).toContain("pdf")
    expect(mappedSonnet.variants.map((variant) => variant.id)).toEqual([
      "low",
      "medium",
      "high",
    ])

    const targetHy = data.find((model) => model.id === "opencode-go/hy3")!
    const mappedHy = data.find((model) => model.id === "my-hy")!
    expect(mappedHy).toEqual({
      ...targetHy,
      id: "my-hy",
      modelID: "my-hy",
      name: "my-hy",
    })
    expect(mappedHy.family).toBe("Hy")
    expect(mappedHy.cost).toEqual([
      { input: 0.14, output: 0.58, cache: { read: 0.035, write: 0 } },
    ])
    expect(mappedHy.capabilities.input).toContain("pdf")
    expect(mappedHy.limit.output).toBe(64_000)

    const targetImage = data.find(
      (model) => model.id === "github-copilot/gpt-image-2.5-flare",
    )!
    const mappedImage = data.find((model) => model.id === "my-image")!
    expect(mappedImage).toEqual({
      ...targetImage,
      id: "my-image",
      modelID: "my-image",
      name: "my-image",
    })
  })

  test("auto-discovers mapped models for Claude Code, excludes image-only targets, and deduplicates discovery IDs", async () => {
    state.githubToken = "test-github-token"
    state.copilotToken = "test-copilot-token"
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: {
              max_context_window_tokens: 200_000,
              max_output_tokens: 32_000,
              max_prompt_tokens: 180_000,
            },
            object: "model_capabilities",
            supports: {
              reasoning_effort: ["low", "high"],
              vision: true,
            },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-sonnet-4.6",
          model_picker_enabled: true,
          name: "Claude Sonnet 4.6",
          object: "model",
          preview: false,
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    modelMappings = {
      "fast-code": "claude-sonnet-4.6",
      "claude-pro": "claude-sonnet-4.6",
      "team/fast": "claude-sonnet-4.6",
      "my-claude-pro": "claude-sonnet-4.6",
      "team/my-claude-fast": "claude-sonnet-4.6",
      "claude-sonnet-4-6[1m]": "claude-sonnet-4.6",
      "claude-fast[1m]": "claude-sonnet-4.6",
      "my-image": "github-copilot/gpt-image-2.5-flare",
      "missing-model": "unknown/model",
    }
    setRouteConfig({ listedModelMappings: Object.keys(modelMappings) })

    const response = await createApp().request("/v1/models", {
      headers: { "user-agent": "claude-cli/2.1.258 (external, cli)" },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      data: Array<Record<string, unknown>>
    }
    expect(body.data.map((model) => model.id)).toEqual([
      "claude-sonnet-4-6[1m]",
      "my-claude-fast-code[1m]",
      "claude-pro[1m]",
      "team/my-claude-fast[1m]",
    ])
    expect(
      body.data.map((model) => fromClaudeDiscoveryModelId(String(model.id))),
    ).toEqual(["claude-sonnet-4-6", "fast-code", "claude-pro", "team/fast"])
    const mappedFast = body.data.find(
      (model) => model.id === "my-claude-fast-code[1m]",
    )!
    expect(mappedFast).toMatchObject({
      id: "my-claude-fast-code[1m]",
      claude_model_id: "my-claude-fast-code[1m]",
      display_name: "fast-code",
      name: "fast-code",
      context_window: 200_000,
      max_output_tokens: 32_000,
      input_limit: 180_000,
      reasoning_efforts: ["low", "high"],
    })
  })

  test("auto-discovers mapped models for Default and DeepSeek endpoints with inherited metadata", async () => {
    state.githubToken = "test-github-token"
    state.copilotToken = "test-copilot-token"
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: {
              max_context_window_tokens: 200_000,
              max_output_tokens: 16_000,
              max_prompt_tokens: 190_000,
            },
            object: "model_capabilities",
            supports: {
              reasoning_effort: ["medium", "high"],
              vision: true,
            },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-sonnet-4.6",
          model_picker_enabled: true,
          name: "Claude Sonnet 4.6",
          object: "model",
          preview: false,
          vendor: "anthropic",
          version: "test",
        },
        {
          capabilities: {
            family: "gpt",
            limits: { max_context_window_tokens: 128_000 },
            object: "model_capabilities",
            supports: {},
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "gpt-unselected",
          model_picker_enabled: true,
          name: "GPT Unselected",
          object: "model",
          preview: false,
          vendor: "openai",
          version: "test",
        },
      ],
    }
    providerConfigs = {
      "github-copilot": {
        ...createProviderConfig("github-copilot", "https://unused.test"),
        agentsModels: ["claude-sonnet-4.6"],
      },
    }
    modelMappings = {
      "team-default": "claude-sonnet-4.6",
      "claude-fast[1m]": "claude-sonnet-4.6",
      "team-unselected": "gpt-unselected",
      "team-image": "github-copilot/gpt-image-2.5-flare",
    }

    for (const userAgent of ["curl/8.0", "DeepSeek-CLI/1.0"]) {
      const ids = await getDiscoveredModelIds("/v1/models", userAgent)
      expect(ids).toContain("claude-sonnet-4-6")
      expect(ids).not.toContain("team-default")
    }
    setRouteConfig({ listedModelMappings: Object.keys(modelMappings) })

    const defaultRes = await createApp().request("/v1/models", {
      headers: { "user-agent": "curl/8.0" },
    })
    expect(defaultRes.status).toBe(200)
    const defaultBody = (await defaultRes.json()) as {
      data: Array<Record<string, unknown>>
    }
    expect(defaultBody.data.map((model) => model.id)).toEqual([
      "claude-sonnet-4-6",
      "gpt-unselected",
      "github-copilot/gpt-image-2.5-flare",
      "team-default",
      "claude-fast[1m]",
      "team-unselected",
      "team-image",
    ])
    expect(defaultBody.data[0]).not.toHaveProperty("is_model_mapping")
    expect(
      defaultBody.data.find((model) => model.id === "team-default"),
    ).toMatchObject({
      id: "team-default",
      display_name: "team-default",
      is_model_mapping: true,
      name: "team-default",
      claude_model_id: "team-default[1m]",
      context_window: 200_000,
      max_output_tokens: 16_000,
      input_limit: 190_000,
      reasoning_efforts: ["medium", "high"],
      input_modalities: ["text", "image"],
    })
    expect(
      defaultBody.data.find((model) => model.id === "claude-fast[1m]"),
    ).toMatchObject({
      id: "claude-fast[1m]",
      claude_model_id: "claude-fast[1m]",
    })

    const deepseekRes = await createApp().request("/v1/models", {
      headers: { "user-agent": "DeepSeek-CLI/1.0" },
    })
    expect(deepseekRes.status).toBe(200)
    const deepseekBody = (await deepseekRes.json()) as {
      data: Array<{ id: string }>
    }
    expect(deepseekBody.data.map((model) => model.id)).toEqual([
      "claude-sonnet-4-6",
      "team-default",
      "claude-fast[1m]",
    ])
  })

  test("auto-discovers mapped models for Codex including omitted codex/* aliases, Copilot, and third-party targets", async () => {
    enableCodexCatalog()
    codexCatalogModels = [
      {
        slug: "gpt-native",
        display_name: "GPT Native",
        context_window: 400_000,
        max_output_tokens: 128_000,
        default_reasoning_level: "high",
        supported_reasoning_levels: [
          { effort: "low", description: "low" },
          { effort: "high", description: "high" },
        ],
        input_modalities: ["text", "image"],
        visibility: "list",
        base_instructions: "Native instructions",
        available_in_plans: ["pro"],
      },
      {
        slug: "codex-auto-review",
        display_name: "Codex Auto Review",
        context_window: 272_000,
        max_output_tokens: 64_000,
        default_reasoning_level: "medium",
        supported_reasoning_levels: [
          { effort: "medium", description: "medium" },
          { effort: "max", description: "max" },
        ],
        input_modalities: ["text", "image"],
        visibility: "hide",
        base_instructions: "Review instructions",
        available_in_plans: ["pro"],
      },
      {
        slug: "gpt-5-mini",
        display_name: "GPT-5 Mini",
        visibility: "list",
        base_instructions: "Excluded instructions",
      },
      ...Array.from({ length: 20 }, (_, index) => ({
        slug: `filler-model-${index}`,
        display_name: `Filler ${index}`,
        visibility: "list",
        base_instructions: "Filler instructions",
      })),
    ]
    state.models = {
      object: "list",
      data: [
        {
          ...createCopilotModels(["claude-sonnet-4.6"]).data[0],
          capabilities: {
            ...createCopilotModels(["claude-sonnet-4.6"]).data[0].capabilities,
            limits: {
              max_context_window_tokens: 200_000,
              max_prompt_tokens: 200_000,
              max_output_tokens: 32_000,
            },
          },
          supported_endpoints: ["/v1/messages"],
        },
      ],
    }
    enabledProviders.push("custom")
    providerConfigs.custom = createProviderConfig(
      "custom",
      "https://ordinary.example",
    )
    modelMappings = {
      ...defaultConfig.modelMappings,
      "my-native": "gpt-native",
      "my-codex-alias": "codex/gpt-native",
      "my-review": "codex/codex-auto-review",
      "my-sonnet": "claude-sonnet-4.6",
      "my-custom": "custom/qwen-plus",
      "gpt-5.3-codex": "gpt-native",
      "missing-codex": "codex/does-not-exist",
      "gpt-native": "custom/qwen-plus",
    }

    const defaultIds = await getDiscoveredModelIds(
      "/v1/models",
      "codex-tui/0.166.0",
    )
    expect(defaultIds).toContain("gpt-native")
    expect(defaultIds).not.toContain("my-review")
    setRouteConfig({ listedModelMappings: Object.keys(modelMappings) })

    const response = await createApp(false).request(
      "/models?client_version=0.166.0",
      {
        headers: { "user-agent": "codex-tui/0.166.0" },
      },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as CodexModelsResponse
    const bySlug = new Map(body.models.map((model) => [model.slug, model]))

    expect(bySlug.has("codex/codex-auto-review")).toBe(false)
    expect(bySlug.has("missing-codex")).toBe(false)
    expect(bySlug.has("gpt-5-mini")).toBe(false)
    expect(bySlug.get("gpt-native")?.display_name).toBe("GPT Native")

    // Mapped models inherit full Codex metadata and remain listed even when
    // the target had visibility: "hide" or the alias matches a default exclusion.
    expect(bySlug.get("my-native")).toMatchObject({
      slug: "my-native",
      display_name: "my-native",
      visibility: "list",
      context_window: 400_000,
      max_output_tokens: 128_000,
      default_reasoning_level: "high",
      supported_reasoning_levels: [
        { effort: "low", description: "low" },
        { effort: "high", description: "high" },
      ],
      input_modalities: ["text", "image"],
      model_messages: { instructions_template: "Native instructions" },
    })
    expect(bySlug.get("my-codex-alias")).toMatchObject({
      slug: "my-codex-alias",
      display_name: "my-codex-alias",
      context_window: 400_000,
    })
    expect(bySlug.get("my-review")).toMatchObject({
      slug: "my-review",
      display_name: "my-review",
      visibility: "list",
      context_window: 272_000,
      max_output_tokens: 64_000,
      default_reasoning_level: "medium",
      model_messages: { instructions_template: "Review instructions" },
    })
    expect(bySlug.get("my-sonnet")).toMatchObject({
      slug: "my-sonnet",
      display_name: "my-sonnet",
      visibility: "list",
      context_window: 200_000,
    })
    expect(bySlug.get("my-custom")).toMatchObject({
      slug: "my-custom",
      display_name: "my-custom",
      visibility: "list",
    })
    expect(bySlug.has("gpt-5.3-codex")).toBe(true)

    // Disabling Codex prevents codex/* mappings from matching fallback models.
    enabledProviders = []
    providerConfigs = {
      codex: {
        ...createProviderConfig("codex", "https://codex.example"),
        enabled: false,
      },
    }
    modelMappings = { "only-when-codex-enabled": "codex/gpt-5.4" }
    setRouteConfig({ listedModelMappings: Object.keys(modelMappings) })
    const disabledRes = await createApp(false).request(
      "/models?client_version=0.166.0",
      {
        headers: { "user-agent": "codex-tui/0.166.0" },
      },
    )
    const disabledBody = (await disabledRes.json()) as CodexModelsResponse
    expect(
      disabledBody.models.some(
        (model) => model.slug === "only-when-codex-enabled",
      ),
    ).toBe(false)
  })

  test("auto-discovers mapped models for Google Gemini / Antigravity with variants, media aliases, and agentsModels visibility", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: {
              max_context_window_tokens: 200_000,
              max_output_tokens: 32_000,
              max_prompt_tokens: 180_000,
              vision: {
                supported_media_types: ["image/png", "application/pdf"],
              },
            },
            object: "model_capabilities",
            supports: {
              reasoning_effort: ["low", "high"],
              vision: true,
            },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-sonnet-4.6",
          model_picker_enabled: true,
          name: "Claude Sonnet 4.6",
          object: "model",
          preview: false,
          vendor: "anthropic",
          version: "test",
        },
        {
          capabilities: {
            family: "gpt",
            limits: { max_context_window_tokens: 128_000 },
            object: "model_capabilities",
            supports: {},
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "gpt-hidden",
          model_picker_enabled: true,
          name: "GPT Hidden",
          object: "model",
          preview: false,
          vendor: "openai",
          version: "test",
        },
      ],
    }
    providerConfigs = {
      "github-copilot": {
        ...createProviderConfig("github-copilot", "https://unused.test"),
        agentsModels: ["claude-sonnet-4.6"],
      },
    }
    modelMappings = {
      "team-sonnet": "claude-sonnet-4.6",
      "team-hidden": "gpt-hidden",
      "team-missing": "unknown/model",
    }
    setRouteConfig({ listedModelMappings: Object.keys(modelMappings) })
    modelMappings["team-internal"] = "claude-sonnet-4.6"

    const app = new Hono().route("/v1beta/models", googleRoutes)
    const response = await app.request("/v1beta/models")
    expect(response.status).toBe(200)
    const { models } = (await response.json()) as {
      models: Array<{
        name: string
        displayName: string
        inputTokenLimit?: number
        outputTokenLimit?: number
        supportedGenerationMethods?: Array<string>
      }>
    }
    expect(models.map(({ name }) => name)).toEqual([
      "models/my-gemini-claude-sonnet-4-6-low",
      "models/my-gemini-claude-sonnet-4-6-high",
      "models/my-gemini-team-sonnet-low",
      "models/my-gemini-team-sonnet-high",
    ])
    expect(
      models.find(({ name }) => name === "models/my-gemini-team-sonnet-high"),
    ).toEqual({
      name: "models/my-gemini-team-sonnet-high",
      displayName: "team-sonnet (High)",
      inputTokenLimit: 180_000,
      outputTokenLimit: 32_000,
      supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
    })
  })

  test("appendMappedModels selects the first target from multi-target arrays and enforces single-hop deduplication", async () => {
    const { appendMappedModels } =
      await import("~/routes/models/model-discovery")
    const base = [
      { id: "model-a", label: "Model A", tokens: 128_000 },
      { id: "model-b", label: "Model B", tokens: 64_000 },
    ]
    const emptyResult = appendMappedModels(base, {
      getId: (model) => model.id,
      cloneModel: (target, alias) => ({
        ...target,
        id: alias,
        label: alias,
      }),
      modelMappings: {},
    })
    expect(emptyResult.models).toBe(base)
    expect(emptyResult.addedIds).toEqual([])

    const result = appendMappedModels(base, {
      getId: (model) => model.id,
      cloneModel: (target, alias) => ({
        ...target,
        id: alias,
        label: alias,
      }),
      modelMappings: {
        "multi-target": ["  ", "model-a", "model-b"],
        "chained-alias": "multi-target",
        "model-b": "model-a",
        "   ": "model-a",
        " untrimmed ": "model-a",
        "empty-target": ["", "   "],
      },
      includeUnlistedModelMappings: true,
    })

    expect(result.addedIds).toEqual(["multi-target"])
    expect(result.models).toEqual([
      ...base,
      { id: "multi-target", label: "multi-target", tokens: 128_000 },
    ])
  })

  test("omits single-provider Copilot suffixes across client endpoints only when showSingleProviderModelSuffix is false", async () => {
    state.githubToken = "test-github-token"
    state.copilotToken = "test-copilot-token"
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: {
              max_context_window_tokens: 200_000,
              max_output_tokens: 32_000,
              max_prompt_tokens: 180_000,
            },
            object: "model_capabilities",
            supports: {
              reasoning_effort: ["low", "high"],
              vision: true,
            },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-sonnet-4.6",
          model_picker_enabled: true,
          name: "Claude Sonnet 4.6",
          object: "model",
          preview: false,
          vendor: "anthropic",
          version: "test",
        },
        {
          ...createCopilotModels(["gpt-5.4"]).data[0],
          name: "GPT-5.4",
        },
      ],
    }
    modelMappings = { "team-sonnet": "claude-sonnet-4.6" }

    const googleApp = new Hono().route("/v1beta/models", googleRoutes)
    const inspectAllClients = async () => {
      const app = createApp()
      const defaultBody = (await (
        await app.request("/v1/models", {
          headers: { "user-agent": "curl/8.0" },
        })
      ).json()) as { data: Array<Record<string, unknown>> }
      const claudeBody = (await (
        await app.request("/v1/models", {
          headers: { "user-agent": "claude-cli/2.1.258 (external, cli)" },
        })
      ).json()) as { data: Array<Record<string, unknown>> }
      const opencodeBody = (await (
        await app.request("/v1/models", {
          headers: { "user-agent": "opencode/2.0" },
        })
      ).json()) as { data: Array<OpencodeModel> }
      const deepseekBody = (await (
        await app.request("/v1/models", {
          headers: { "user-agent": "DeepSeek-CLI/1.0" },
        })
      ).json()) as { data: Array<Record<string, unknown>> }
      const googleBody = (await (
        await googleApp.request("/v1beta/models")
      ).json()) as { models: Array<{ name: string; displayName: string }> }
      return {
        defaultBody,
        claudeBody,
        opencodeBody,
        deepseekBody,
        googleBody,
      }
    }

    // Default (omitted / true) preserves existing provider suffixes.
    setRouteConfig({ listedModelMappings: ["team-sonnet"] })
    const defaultResult = await inspectAllClients()
    expect(
      defaultResult.defaultBody.data.find(
        (model) => model.id === "claude-sonnet-4-6",
      )?.display_name,
    ).toBe("Claude Sonnet 4.6 (github-copilot)")
    expect(
      defaultResult.defaultBody.data.find(
        (model) => model.id === "github-copilot/gpt-image-2.5-flare",
      )?.display_name,
    ).toBe("GPT Image 2.5 Flare (github-copilot)")
    expect(
      defaultResult.defaultBody.data.find(
        (model) => model.id === "team-sonnet",
      ),
    ).toMatchObject({
      display_name: "team-sonnet",
      name: "team-sonnet",
    })
    expect(
      defaultResult.claudeBody.data.find(
        (model) => model.id === "claude-sonnet-4-6[1m]",
      )?.display_name,
    ).toBe("Claude Sonnet 4.6 (github-copilot)")
    expect(
      defaultResult.opencodeBody.data.find(
        (model) => model.id === "claude-sonnet-4-6",
      )?.name,
    ).toBe("Claude Sonnet 4.6 (github-copilot)")
    expect(
      defaultResult.opencodeBody.data.find(
        (model) => model.id === "github-copilot/gpt-image-2.5-flare",
      )?.name,
    ).toBe("GPT Image 2.5 Flare (github-copilot)")
    expect(
      defaultResult.deepseekBody.data.find(
        (model) => model.id === "claude-sonnet-4-6",
      )?.display_name,
    ).toBe("Claude Sonnet 4.6 (github-copilot)")
    expect(
      defaultResult.googleBody.models.find(
        (model) => model.name === "models/my-gemini-claude-sonnet-4-6-high",
      )?.displayName,
    ).toBe("Claude Sonnet 4.6 (github-copilot) (High)")

    // Disabling showSingleProviderModelSuffix omits suffixes on a single-provider gateway.
    setRouteConfig({
      listedModelMappings: ["team-sonnet"],
      showSingleProviderModelSuffix: false,
    })
    const singleResult = await inspectAllClients()
    expect(
      singleResult.defaultBody.data.find(
        (model) => model.id === "claude-sonnet-4-6",
      ),
    ).toMatchObject({
      id: "claude-sonnet-4-6",
      display_name: "Claude Sonnet 4.6",
    })
    expect(
      singleResult.defaultBody.data.find((model) => model.id === "gpt-5.4")
        ?.display_name,
    ).toBe("GPT-5.4")
    expect(
      singleResult.defaultBody.data.find(
        (model) => model.id === "github-copilot/gpt-image-2.5-flare",
      ),
    ).toMatchObject({
      id: "github-copilot/gpt-image-2.5-flare",
      display_name: "GPT Image 2.5 Flare",
    })
    expect(
      singleResult.defaultBody.data.find((model) => model.id === "team-sonnet"),
    ).toMatchObject({
      display_name: "team-sonnet",
      name: "team-sonnet",
    })
    expect(
      singleResult.claudeBody.data.find(
        (model) => model.id === "claude-sonnet-4-6[1m]",
      )?.display_name,
    ).toBe("Claude Sonnet 4.6")
    expect(
      singleResult.claudeBody.data.find(
        (model) => model.id === "my-claude-team-sonnet[1m]",
      ),
    ).toMatchObject({
      display_name: "team-sonnet",
      name: "team-sonnet",
    })
    expect(
      singleResult.opencodeBody.data.find(
        (model) => model.id === "claude-sonnet-4-6",
      )?.name,
    ).toBe("Claude Sonnet 4.6")
    expect(
      singleResult.opencodeBody.data.find(
        (model) => model.id === "github-copilot/gpt-image-2.5-flare",
      )?.name,
    ).toBe("GPT Image 2.5 Flare")
    expect(
      singleResult.opencodeBody.data.find((model) => model.id === "team-sonnet")
        ?.name,
    ).toBe("team-sonnet")
    expect(
      singleResult.deepseekBody.data.find(
        (model) => model.id === "claude-sonnet-4-6",
      )?.display_name,
    ).toBe("Claude Sonnet 4.6")
    expect(
      singleResult.googleBody.models.find(
        (model) => model.name === "models/my-gemini-claude-sonnet-4-6-high",
      )?.displayName,
    ).toBe("Claude Sonnet 4.6 (High)")
    expect(
      singleResult.googleBody.models.find(
        (model) => model.name === "models/my-gemini-team-sonnet-high",
      )?.displayName,
    ).toBe("team-sonnet (High)")
  })

  test("omits suffix on aggregated single-provider custom gateway while keeping provider-scoped /:provider/v1/models unchanged", async () => {
    enabledProviders = ["custom"]
    providerConfigs.custom = createProviderConfig(
      "custom",
      "https://kimi.example",
    )
    setRouteConfig({ showSingleProviderModelSuffix: false })

    const app = createApp()
    const aggregated = (await (
      await app.request("/v1/models", { headers: { "user-agent": "curl/8.0" } })
    ).json()) as { data: Array<Record<string, unknown>> }
    expect(aggregated.data).toHaveLength(1)
    expect(aggregated.data[0]).toMatchObject({
      id: "custom/kimi-k2.5",
      display_name: "Kimi K2.5",
      name: "Kimi K2.5",
    })

    const claude = (await (
      await app.request("/v1/models", {
        headers: { "user-agent": "claude-cli/2.1" },
      })
    ).json()) as { data: Array<Record<string, unknown>> }
    expect(claude.data).toHaveLength(1)
    expect(claude.data[0]).toMatchObject({
      id: "custom/my-claude-kimi-k2.5[1m]",
      display_name: "Kimi K2.5",
    })

    const opencode = (await (
      await app.request("/v1/models", {
        headers: { "user-agent": "opencode/2.0" },
      })
    ).json()) as { data: Array<OpencodeModel> }
    expect(opencode.data[0]).toMatchObject({
      id: "custom/kimi-k2.5",
      name: "Kimi K2.5",
    })

    const scoped = (await (
      await app.request("/custom/v1/models", {
        headers: { "user-agent": "curl/8.0" },
      })
    ).json()) as { data: Array<Record<string, unknown>> }
    expect(scoped.data).toHaveLength(1)
    expect(scoped.data[0]).toMatchObject({
      id: "kimi-k2.5",
      display_name: "Kimi K2.5 (custom)",
    })

    // Disabling Copilot excludes it from active providers even if tokens/models linger in state.
    state.githubToken = "test-github-token"
    state.copilotToken = "test-copilot-token"
    state.models = createCopilotModels(["gpt-5.4"])
    setRouteConfig({
      showSingleProviderModelSuffix: false,
      providers: { "github-copilot": { enabled: false } },
    })
    const disabledCopilot = (await (
      await app.request("/v1/models", { headers: { "user-agent": "curl/8.0" } })
    ).json()) as { data: Array<Record<string, unknown>> }
    expect(disabledCopilot.data).toHaveLength(1)
    expect(disabledCopilot.data[0]).toMatchObject({
      id: "custom/kimi-k2.5",
      display_name: "Kimi K2.5",
      name: "Kimi K2.5",
    })
  })

  test("counts active providers at the gateway level regardless of unauthenticated OAuth, agentsModels, or upstream model-list failures", async () => {
    state.githubToken = "test-github-token"
    state.copilotToken = "test-copilot-token"
    state.models = {
      object: "list",
      data: [
        {
          ...createCopilotModels(["claude-sonnet-4.6"]).data[0],
          name: "Claude Sonnet 4.6",
        },
      ],
    }
    setRouteConfig({ showSingleProviderModelSuffix: false })
    const app = createApp()
    const googleApp = new Hono().route("/v1beta/models", googleRoutes)

    // Unauthenticated Codex does not count as an active provider.
    enabledProviders = ["codex"]
    providerConfigs.codex = {
      name: "codex",
      type: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api",
      apiKey: "codex-token",
      authType: "oauth2",
    }
    codexSetupError = new Error(
      "Codex credentials not found. Run `copilot-api auth login --provider codex` first.",
    )
    const unauthCodex = (await (
      await app.request("/v1/models", { headers: { "user-agent": "curl/8.0" } })
    ).json()) as { data: Array<Record<string, unknown>> }
    expect(
      unauthCodex.data.find((model) => model.id === "claude-sonnet-4-6")
        ?.display_name,
    ).toBe("Claude Sonnet 4.6")

    // An active second provider with agentsModels: [] still counts at the gateway level.
    codexSetupError = null
    enabledProviders = ["custom"]
    providerConfigs = {
      custom: {
        ...createProviderConfig("custom", "https://kimi.example"),
        agentsModels: [],
      },
    }
    for (const userAgent of [
      "claude-cli/2.1",
      "opencode/2.0",
      "DeepSeek-CLI/1.0",
    ]) {
      const body = (await (
        await app.request("/v1/models", {
          headers: { "user-agent": userAgent },
        })
      ).json()) as { data: Array<Record<string, unknown>> }
      const field = userAgent.startsWith("opencode") ? "name" : "display_name"
      expect(
        body.data.some((model) => String(model.id).startsWith("custom/")),
      ).toBe(false)
      const sonnet = body.data.find((model) =>
        String(model.id).startsWith("claude-sonnet-4-6"),
      )
      expect(sonnet?.[field]).toBe("Claude Sonnet 4.6 (github-copilot)")
    }
    const hiddenGoogle = (await (
      await googleApp.request("/v1beta/models")
    ).json()) as { models: Array<{ name: string; displayName: string }> }
    expect(hiddenGoogle.models).toHaveLength(1)
    expect(hiddenGoogle.models[0]).toMatchObject({
      name: "models/claude-sonnet-4-6",
      displayName: "Claude Sonnet 4.6 (github-copilot)",
    })

    // Upstream /v1/models failures or empty lists must not flip display names.
    for (const baseUrl of [
      "https://bad.example",
      "https://reject.example",
      "https://invalid.example",
    ]) {
      providerConfigs = {
        custom: createProviderConfig("custom", baseUrl),
      }
      const failedBody = (await (
        await app.request("/v1/models", {
          headers: { "user-agent": "curl/8.0" },
        })
      ).json()) as { data: Array<Record<string, unknown>> }
      expect(
        failedBody.data.find((model) => model.id === "claude-sonnet-4-6")
          ?.display_name,
      ).toBe("Claude Sonnet 4.6 (github-copilot)")
    }

    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(Response.json({ object: "list", data: [] })),
    )
    providerConfigs = {
      custom: createProviderConfig("custom", "https://empty.example"),
    }
    const emptyListBody = (await (
      await app.request("/v1/models", { headers: { "user-agent": "curl/8.0" } })
    ).json()) as { data: Array<Record<string, unknown>> }
    expect(
      emptyListBody.data.find((model) => model.id === "claude-sonnet-4-6")
        ?.display_name,
    ).toBe("Claude Sonnet 4.6 (github-copilot)")

    // Authenticated Copilot with empty state.models still counts alongside a custom provider.
    state.models = undefined
    providerConfigs = {
      custom: createProviderConfig("custom", "https://kimi.example"),
    }
    const emptyCopilotBody = (await (
      await app.request("/v1/models", { headers: { "user-agent": "curl/8.0" } })
    ).json()) as { data: Array<Record<string, unknown>> }
    expect(
      emptyCopilotBody.data.find((model) => model.id === "custom/kimi-k2.5")
        ?.display_name,
    ).toBe("Kimi K2.5 (custom)")

    // Two active custom providers without Copilot both keep their suffixes.
    state.githubToken = undefined
    state.copilotToken = undefined
    enabledProviders = ["first", "second"]
    providerConfigs = {
      first: createProviderConfig("first", "https://first.example"),
      second: createProviderConfig("second", "https://second.example"),
    }
    const twoCustomBody = (await (
      await app.request("/v1/models", { headers: { "user-agent": "curl/8.0" } })
    ).json()) as { data: Array<Record<string, unknown>> }
    expect(
      twoCustomBody.data.find((model) => model.id === "first/first-model")
        ?.display_name,
    ).toBe("first-model (first)")
    expect(
      twoCustomBody.data.find((model) => model.id === "second/second-model")
        ?.display_name,
    ).toBe("second-model (second)")
  })

  test("keeps Codex /v1/models display names unchanged when showSingleProviderModelSuffix is false", async () => {
    enableCodexCatalog()
    state.githubToken = "test-github-token"
    state.copilotToken = "test-copilot-token"
    state.models = {
      object: "list",
      data: [
        {
          ...createCopilotModels(["claude-sonnet-4.6"]).data[0],
          name: "Claude Sonnet 4.6",
          supported_endpoints: ["/v1/messages"],
        },
      ],
    }

    const fetchCodexCatalog = async () =>
      (await (
        await createApp(false).request("/v1/models?client_version=0.166.0", {
          headers: { "user-agent": "codex-tui/0.166.0" },
        })
      ).json()) as CodexModelsResponse

    setRouteConfig({ showSingleProviderModelSuffix: true })
    const baseline = await fetchCodexCatalog()
    setRouteConfig({ showSingleProviderModelSuffix: false })
    const disabled = await fetchCodexCatalog()

    expect(disabled.models).toEqual(baseline.models)
    expect(
      disabled.models.find((model) => model.slug === "gpt-native")
        ?.display_name,
    ).toBe("GPT Native")
    expect(
      disabled.models.find((model) => model.slug === "claude-sonnet-4-6")
        ?.display_name,
    ).toBe("Claude Sonnet 4.6")

    // Single-provider Copilot under Codex UA is also unaffected.
    enabledProviders = []
    providerConfigs = {}
    state.codexAccessToken = undefined
    state.codexAccountId = undefined
    setRouteConfig({ showSingleProviderModelSuffix: true })
    const copilotBaseline = await fetchCodexCatalog()
    setRouteConfig({ showSingleProviderModelSuffix: false })
    const copilotDisabled = await fetchCodexCatalog()
    expect(copilotDisabled.models).toEqual(copilotBaseline.models)
  })
})
