import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  invalidateConfigCache,
  reloadConfig,
} from "@copilot-api/runtime/config"
import { state } from "@copilot-api/runtime/state"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import {
  createSanitizedClientModelsRequest,
  extractAdminClientModels,
} from "~/routes/admin/clients/route"
import * as claudeModelsRoute from "~/routes/models/claude-models"
import * as codexModelsRoute from "~/routes/models/codex-models"
import { createServer } from "~/server"

const originalPaths = {
  APP_DIR: PATHS.APP_DIR,
  CONFIG_PATH: PATHS.CONFIG_PATH,
  GITHUB_TOKEN_PATH: PATHS.GITHUB_TOKEN_PATH,
}
const originalGitHubToken = state.githubToken
const originalCopilotToken = state.copilotToken
const originalModels = state.models
const originalFetch = globalThis.fetch

let tempDir = ""

function writeConfig(config: Record<string, unknown>): void {
  fs.writeFileSync(PATHS.CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`)
  invalidateConfigCache()
  reloadConfig()
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-admin-clients-"))
  PATHS.APP_DIR = tempDir
  PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
  PATHS.GITHUB_TOKEN_PATH = path.join(tempDir, "github_token")
  state.githubToken = undefined
  state.copilotToken = undefined
  state.models = undefined
})

afterEach(() => {
  PATHS.APP_DIR = originalPaths.APP_DIR
  PATHS.CONFIG_PATH = originalPaths.CONFIG_PATH
  PATHS.GITHUB_TOKEN_PATH = originalPaths.GITHUB_TOKEN_PATH
  state.githubToken = originalGitHubToken
  state.copilotToken = originalCopilotToken
  state.models = originalModels
  globalThis.fetch = originalFetch
  invalidateConfigCache()
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true })
    tempDir = ""
  }
})

describe("extractAdminClientModels", () => {
  test("returns null for invalid payloads", () => {
    expect(extractAdminClientModels("claude", null)).toBeNull()
    expect(extractAdminClientModels("claude", [])).toBeNull()
    expect(extractAdminClientModels("claude", { data: "bad" })).toBeNull()
    expect(extractAdminClientModels("codex", { models: "bad" })).toBeNull()
  })

  test("normalizes, deduplicates, and filters invalid entries", () => {
    const claude = extractAdminClientModels("claude", {
      data: [
        null,
        { id: "" },
        { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
        { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6 Updated" },
        { id: "gpt-5.4" },
      ],
    })
    expect(claude).toEqual([
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 Updated" },
      { id: "gpt-5.4", name: "gpt-5.4" },
    ])

    const codex = extractAdminClientModels("codex", {
      models: [
        "invalid",
        { slug: "   " },
        {
          slug: "gpt-5.4",
          display_name: "GPT-5.4",
          supported_reasoning_levels: [
            null,
            { effort: "medium" },
            { effort: "max" },
            { effort: "max" },
            { effort: "bogus" },
          ],
        },
        { slug: "gpt-5.4-mini" },
      ],
    })
    expect(codex).toEqual([
      {
        id: "gpt-5.4",
        name: "GPT-5.4",
        reasoningEfforts: ["medium", "max"],
      },
      { id: "gpt-5.4-mini", name: "gpt-5.4-mini" },
    ])
  })
})

describe("GET /admin/clients/models", () => {
  test("fails closed without admin key and validates client parameter", async () => {
    writeConfig({ auth: { adminApiKey: "admin-secret" } })
    const app = createServer()

    const unauth = await app.request("/admin/clients/models?client=claude")
    expect(unauth.status).toBe(401)

    const badClient = await app.request(
      "/admin/clients/models?client=opencode",
      {
        headers: { "x-api-key": "admin-secret" },
      },
    )
    expect(badClient.status).toBe(400)
    expect(badClient.headers.get("cache-control")).toBe("no-store")
  })

  test("filters Codex and Claude models by the selected key's mapped model permissions", async () => {
    writeConfig({
      auth: {
        adminApiKey: "admin-secret",
        apiKeyConfigs: [
          {
            id: "team",
            key: "team-key",
            allowedModels: [
              "custom/team-*",
              "github-copilot/claude-sonnet-4-6",
            ],
          },
          { id: "none", key: "no-models-key", allowedModels: [] },
          { id: "all", key: "unrestricted-key" },
          { id: "disabled", key: "disabled-key", enabled: false },
          {
            id: "expired",
            key: "expired-key",
            expiresAt: "2000-01-01T00:00:00.000Z",
          },
        ],
      },
      providers: {
        custom: {
          baseUrl: "https://provider.example.invalid",
          apiKey: "provider-key",
        },
      },
      modelMappings: { "public-mini": "custom/team-mini" },
    })
    const codexSpy = spyOn(
      codexModelsRoute,
      "handleCodexModels",
    ).mockImplementation(() =>
      Promise.resolve(
        Response.json({
          models: [
            { slug: "public-mini" },
            { slug: "custom/team-small" },
            { slug: "custom/large" },
            { slug: "github-copilot/claude-sonnet-4-6" },
          ],
        }),
      ),
    )
    const claudeSpy = spyOn(
      claudeModelsRoute,
      "handleClaudeModels",
    ).mockImplementation(() =>
      Promise.resolve(
        Response.json({
          data: [
            { id: "custom/my-claude-team-mini[1m]" },
            { id: "custom/my-claude-large[1m]" },
            { id: "claude-sonnet-4-6[1m]" },
          ],
        }),
      ),
    )
    try {
      const app = createServer()
      const fetchModels = async (client: "codex" | "claude", keyId: string) => {
        const response = await app.request(
          `/admin/clients/models?client=${client}&apiKeyId=${keyId}`,
          { headers: { "x-api-key": "admin-secret" } },
        )
        expect(response.status).toBe(200)
        return (await response.json()) as Array<{ id: string }>
      }

      expect((await fetchModels("codex", "team")).map(({ id }) => id)).toEqual([
        "public-mini",
        "custom/team-small",
        "github-copilot/claude-sonnet-4-6",
      ])
      expect((await fetchModels("claude", "team")).map(({ id }) => id)).toEqual(
        ["custom/my-claude-team-mini[1m]", "claude-sonnet-4-6[1m]"],
      )
      expect(await fetchModels("codex", "all")).toHaveLength(4)
      expect(await fetchModels("codex", "none")).toEqual([])
      for (const key of ["disabled", "expired", "missing"]) {
        expect(await fetchModels("codex", key)).toEqual([])
      }
      expect(codexSpy).toHaveBeenCalledTimes(3)

      for (const client of ["codex", "claude"] as const) {
        const path = `/clients/models?client=${client}&apiKeyId=all`
        expect((await app.request(path)).status).toBe(401)
        const response = await app.request(path, {
          headers: { authorization: "Bearer team-key" },
        })
        expect(response.status).toBe(200)
        expect(response.headers.get("cache-control")).toBe("no-store")
        expect(await response.json()).toEqual(await fetchModels(client, "team"))
        const denied = await app.request(path, {
          headers: { "x-api-key": "no-models-key" },
        })
        expect(await denied.json()).toEqual([])
      }
    } finally {
      codexSpy.mockRestore()
      claudeSpy.mockRestore()
    }
  })

  test("returns normalized Claude and Codex model catalogs with no-store header", async () => {
    writeConfig({ auth: { adminApiKey: "admin-secret" } })
    const claudeSpy = spyOn(
      claudeModelsRoute,
      "handleClaudeModels",
    ).mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    )
    const codexSpy = spyOn(
      codexModelsRoute,
      "handleCodexModels",
    ).mockResolvedValue(
      new Response(
        JSON.stringify({
          models: [
            {
              slug: "gpt-5.4",
              display_name: "GPT-5.4",
              supported_reasoning_levels: [
                { effort: "high" },
                { effort: "max" },
              ],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    )

    try {
      const app = createServer()

      const claudeRes = await app.request(
        "/admin/clients/models?client=claude",
        {
          headers: { "x-api-key": "admin-secret" },
        },
      )
      expect(claudeRes.status).toBe(200)
      expect(claudeRes.headers.get("cache-control")).toBe("no-store")
      expect(await claudeRes.json()).toEqual([
        { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      ])

      const codexRes = await app.request(
        "/admin/clients/models?client=codex&client_version=0.166.0",
        {
          headers: { "x-api-key": "admin-secret" },
        },
      )
      expect(codexRes.status).toBe(200)
      expect(codexRes.headers.get("cache-control")).toBe("no-store")
      expect(await codexRes.json()).toEqual([
        {
          id: "gpt-5.4",
          name: "GPT-5.4",
          reasoningEfforts: ["high", "max"],
        },
      ])
    } finally {
      claudeSpy.mockRestore()
      codexSpy.mockRestore()
    }
  })

  test("handles upstream error responses, invalid catalog payloads, and thrown errors", async () => {
    writeConfig({ auth: { adminApiKey: "admin-secret" } })
    const app = createServer()

    const upstreamErrSpy = spyOn(
      codexModelsRoute,
      "handleCodexModels",
    ).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "Upstream fail" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
    )
    try {
      const errRes = await app.request("/admin/clients/models?client=codex", {
        headers: { "x-api-key": "admin-secret" },
      })
      expect(errRes.status).toBe(503)
    } finally {
      upstreamErrSpy.mockRestore()
    }

    const invalidPayloadSpy = spyOn(
      claudeModelsRoute,
      "handleClaudeModels",
    ).mockResolvedValueOnce(
      new Response(JSON.stringify({ wrong: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    try {
      const badRes = await app.request("/admin/clients/models?client=claude", {
        headers: { "x-api-key": "admin-secret" },
      })
      expect(badRes.status).toBe(502)
    } finally {
      invalidPayloadSpy.mockRestore()
    }

    const throwSpy = spyOn(
      claudeModelsRoute,
      "handleClaudeModels",
    ).mockRejectedValueOnce(new Error("boom"))
    try {
      const failRes = await app.request("/admin/clients/models?client=claude", {
        headers: { "x-api-key": "admin-secret" },
      })
      expect(failRes.status).toBe(500)
    } finally {
      throwSpy.mockRestore()
    }
  })

  test("strips browser headers and extra query parameters before calling model handlers and codex upstream", async () => {
    writeConfig({ auth: { adminApiKey: "admin-secret" } })
    let seenUrl = ""
    let seenHeaders: Headers | null = null

    const codexSpy = spyOn(
      codexModelsRoute,
      "handleCodexModels",
    ).mockImplementation((c) => {
      seenUrl = c.req.url
      seenHeaders = new Headers(c.req.raw.headers)
      return Promise.resolve(
        new Response(JSON.stringify({ models: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
    })

    try {
      const app = createServer()
      const res = await app.request(
        "/admin/clients/models?client=codex&client_version=0.166.0&extra=leak",
        {
          headers: {
            "x-api-key": "admin-secret",
            cookie: "session=secret-sso-cookie",
            origin: "https://console.internal.local",
            referer: "https://console.internal.local/console",
            "sec-fetch-mode": "cors",
            "user-agent": "Mozilla/5.0 EvilBrowser",
          },
        },
      )
      expect(res.status).toBe(200)
      expect(seenUrl).toBe("http://localhost/v1/models?client_version=0.166.0")
      expect(seenHeaders).not.toBeNull()
      expect(seenHeaders!.get("cookie")).toBeNull()
      expect(seenHeaders!.get("origin")).toBeNull()
      expect(seenHeaders!.get("referer")).toBeNull()
      expect(seenHeaders!.get("sec-fetch-mode")).toBeNull()
      expect(seenHeaders!.get("x-api-key")).toBeNull()
      expect(seenHeaders!.get("user-agent")).toBe(
        "codex-cli/0.166.0 (copilot-api-web)",
      )
    } finally {
      codexSpy.mockRestore()
    }

    // Invalid client_version is dropped from sanitized requests.
    const invalidVersionReq = createSanitizedClientModelsRequest(
      "codex",
      "0.166.0&evil=1",
    )
    expect(invalidVersionReq.url).toBe("http://localhost/v1/models")
  })

  test("exposes custom mapped models for Claude and Codex clients and enforces apiKeyId allowedModels", async () => {
    const { state } = await import("@copilot-api/runtime/state")
    const originalModels = state.models
    state.models = {
      object: "list",
      data: [
        {
          id: "claude-sonnet-4.6",
          name: "Claude Sonnet 4.6",
          object: "model",
          vendor: "anthropic",
          version: "test",
          preview: false,
          model_picker_enabled: true,
          supported_endpoints: ["/v1/messages"],
          capabilities: {
            family: "claude",
            object: "model_capabilities",
            tokenizer: "o200k_base",
            type: "chat",
            limits: {
              max_context_window_tokens: 200_000,
              max_prompt_tokens: 200_000,
              max_output_tokens: 32_000,
            },
            supports: {
              reasoning_effort: ["low", "high"],
              vision: true,
            },
          },
        },
      ],
    }
    writeConfig({
      auth: {
        adminApiKey: "admin-secret",
        apiKeyConfigs: [
          {
            id: "sonnet-only",
            name: "Sonnet Only",
            key: "sk-sonnet",
            enabled: true,
            allowedModels: ["github-copilot/claude-sonnet-4.6"],
          },
        ],
      },
      modelMappings: {
        "team-sonnet": "claude-sonnet-4.6",
        "team-missing": "unknown/model",
      },
      listedModelMappings: ["team-sonnet", "team-missing"],
    })
    try {
      const app = createServer()

      const claudeRes = await app.request(
        "/admin/clients/models?client=claude&apiKeyId=sonnet-only",
        { headers: { "x-api-key": "admin-secret" } },
      )
      expect(claudeRes.status).toBe(200)
      const claudeModels = (await claudeRes.json()) as Array<{
        id: string
        name: string
      }>
      expect(claudeModels).toEqual([
        {
          id: "claude-sonnet-4-6[1m]",
          name: "Claude Sonnet 4.6 (github-copilot)",
        },
        { id: "my-claude-team-sonnet[1m]", name: "team-sonnet" },
      ])

      const codexRes = await app.request(
        "/admin/clients/models?client=codex&apiKeyId=sonnet-only",
        { headers: { "x-api-key": "admin-secret" } },
      )
      expect(codexRes.status).toBe(200)
      const codexModels = (await codexRes.json()) as Array<{
        id: string
        name: string
        reasoningEfforts?: Array<string>
      }>
      const mappedCodex = codexModels.find((m) => m.id === "team-sonnet")
      expect(mappedCodex).toEqual({
        id: "team-sonnet",
        name: "team-sonnet",
        reasoningEfforts: ["low", "high", "ultra"],
      })
      expect(codexModels.some((m) => m.id === "team-missing")).toBe(false)
    } finally {
      state.models = originalModels
    }
  })

  test("honors showSingleProviderModelSuffix at the gateway level across /admin/clients/models and /clients/models", async () => {
    state.githubToken = "test-github-token"
    state.copilotToken = "test-copilot-token"
    state.models = {
      object: "list",
      data: [
        {
          id: "claude-sonnet-4.6",
          name: "Claude Sonnet 4.6",
          object: "model",
          vendor: "anthropic",
          version: "test",
          preview: false,
          model_picker_enabled: true,
          supported_endpoints: ["/v1/messages"],
          capabilities: {
            family: "claude",
            object: "model_capabilities",
            tokenizer: "o200k_base",
            type: "chat",
            limits: {
              max_context_window_tokens: 200_000,
              max_prompt_tokens: 200_000,
              max_output_tokens: 32_000,
            },
            supports: {
              reasoning_effort: ["low", "high"],
              vision: true,
            },
          },
        },
      ],
    }

    // Single-provider Copilot gateway with showSingleProviderModelSuffix: false omits suffix.
    writeConfig({
      auth: {
        adminApiKey: "admin-secret",
        apiKeyConfigs: [
          {
            id: "copilot-only",
            name: "Copilot Only",
            key: "sk-copilot-only",
            enabled: true,
            allowedModels: ["github-copilot/claude-sonnet-4.6"],
          },
        ],
      },
      showSingleProviderModelSuffix: false,
      modelMappings: {
        "team-sonnet": "claude-sonnet-4.6",
      },
      listedModelMappings: ["team-sonnet"],
    })
    const app = createServer()

    const singleAdminRes = await app.request(
      "/admin/clients/models?client=claude",
      { headers: { "x-api-key": "admin-secret" } },
    )
    expect(singleAdminRes.status).toBe(200)
    expect(await singleAdminRes.json()).toEqual([
      { id: "claude-sonnet-4-6[1m]", name: "Claude Sonnet 4.6" },
      { id: "my-claude-team-sonnet[1m]", name: "team-sonnet" },
    ])

    const singleClientRes = await app.request("/clients/models?client=claude", {
      headers: { authorization: "Bearer sk-copilot-only" },
    })
    expect(singleClientRes.status).toBe(200)
    expect(await singleClientRes.json()).toEqual([
      { id: "claude-sonnet-4-6[1m]", name: "Claude Sonnet 4.6" },
      { id: "my-claude-team-sonnet[1m]", name: "team-sonnet" },
    ])

    // Multi-provider gateway keeps suffixes even when an API key restricts models to Copilot.
    globalThis.fetch = Object.assign(
      (url: string | URL | Request) => {
        const requestUrl =
          typeof url === "string" ? url
          : url instanceof URL ? url.toString()
          : url.url
        if (requestUrl === "https://provider.example.invalid/v1/models") {
          return Promise.resolve(
            Response.json({
              object: "list",
              data: [{ id: "qwen-plus", name: "Qwen Plus", object: "model" }],
            }),
          )
        }
        return Promise.reject(new Error(`Unexpected fetch: ${requestUrl}`))
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch
    writeConfig({
      auth: {
        adminApiKey: "admin-secret",
        apiKeyConfigs: [
          {
            id: "copilot-only",
            name: "Copilot Only",
            key: "sk-copilot-only",
            enabled: true,
            allowedModels: ["github-copilot/claude-sonnet-4.6"],
          },
        ],
      },
      providers: {
        custom: {
          type: "openai-compatible",
          baseUrl: "https://provider.example.invalid",
          apiKey: "provider-key",
        },
      },
      showSingleProviderModelSuffix: false,
      modelMappings: {
        "team-sonnet": "claude-sonnet-4.6",
      },
      listedModelMappings: ["team-sonnet"],
    })

    const scopedAdminRes = await app.request(
      "/admin/clients/models?client=claude&apiKeyId=copilot-only",
      { headers: { "x-api-key": "admin-secret" } },
    )
    expect(scopedAdminRes.status).toBe(200)
    expect(await scopedAdminRes.json()).toEqual([
      {
        id: "claude-sonnet-4-6[1m]",
        name: "Claude Sonnet 4.6 (github-copilot)",
      },
      { id: "my-claude-team-sonnet[1m]", name: "team-sonnet" },
    ])

    const scopedClientRes = await app.request("/clients/models?client=claude", {
      headers: { authorization: "Bearer sk-copilot-only" },
    })
    expect(scopedClientRes.status).toBe(200)
    expect(await scopedClientRes.json()).toEqual([
      {
        id: "claude-sonnet-4-6[1m]",
        name: "Claude Sonnet 4.6 (github-copilot)",
      },
      { id: "my-claude-team-sonnet[1m]", name: "team-sonnet" },
    ])

    const unrestrictedAdminRes = await app.request(
      "/admin/clients/models?client=claude",
      { headers: { "x-api-key": "admin-secret" } },
    )
    expect(unrestrictedAdminRes.status).toBe(200)
    expect(await unrestrictedAdminRes.json()).toEqual([
      {
        id: "claude-sonnet-4-6[1m]",
        name: "Claude Sonnet 4.6 (github-copilot)",
      },
      {
        id: "custom/my-claude-qwen-plus[1m]",
        name: "Qwen Plus (custom)",
      },
      { id: "my-claude-team-sonnet[1m]", name: "team-sonnet" },
    ])
  })
})
