import { describe, expect, test } from "bun:test"

import {
  getModelsDevProviderOptions,
  installModelsDevCatalog,
} from "@copilot-api/runtime/catalog/models-dev-cache"
import {
  isReservedProviderName,
  normalizeProviderBaseUrl,
  resolveProviderAuthType,
  resolveProviderConfigForModel,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import { assertCustomProviderName } from "@copilot-api/runtime/config/provider-auth"
import { modelsDevProviderCatalogFixture } from "@copilot-api/runtime/testing/models-dev-catalog"

import {
  buildProviderUpstreamHeaders,
  resolveProviderEndpointUrl,
} from "~/services/providers/provider-proxy"

function createProviderConfig(
  overrides: Partial<ResolvedProviderConfig> = {},
): ResolvedProviderConfig {
  return {
    name: "custom",
    type: "anthropic",
    baseUrl: "https://example.com",
    apiKey: "provider-key",
    authType: "x-api-key",
    ...overrides,
  }
}

describe("buildProviderUpstreamHeaders", () => {
  test("routes Azure models by protocol and keeps the configured resource", () => {
    installModelsDevCatalog({
      ...modelsDevProviderCatalogFixture,
      azure: {
        npm: "@ai-sdk/azure",
        api: "https://wrong.example",
        models: {
          claude: {
            id: "claude",
            provider: {
              npm: "@ai-sdk/anthropic",
              api: "https://wrong.example/anthropic/v1",
            },
          },
          chat: { id: "chat", provider: { shape: "completions" } },
          gpt: { id: "gpt" },
        },
      },
      "azure-cognitive-services": { npm: "@ai-sdk/azure" },
    })
    expect(
      getModelsDevProviderOptions().filter(({ id }) => id.startsWith("azure")),
    ).toEqual([
      { id: "azure", name: "Azure", type: "openai-responses", api: "" },
    ])
    const provider = createProviderConfig({
      type: "openai-compatible",
      modelsDevProviderId: "azure",
      baseUrl: "https://demo.openai.azure.com/openai/v1",
      authType: "azure-entra",
      authTypeExplicit: true,
    })
    const messages = resolveProviderConfigForModel(provider, "claude")
    expect(messages.type).toBe("anthropic")
    expect(resolveProviderEndpointUrl(messages, "messages")).toBe(
      "https://demo.services.ai.azure.com/anthropic/v1/messages",
    )
    const headers = buildProviderUpstreamHeaders(messages, new Headers())
    expect(headers["x-api-key"]).toBeUndefined()
    expect(headers["api-key"]).toBeUndefined()
    expect(headers["anthropic-version"]).toBe("2023-06-01")
    expect(headers.authorization).toBe("Bearer provider-key")
    expect(resolveProviderConfigForModel(provider, "gpt").type).toBe(
      "openai-responses",
    )
    expect(
      resolveProviderConfigForModel({ ...provider, type: "anthropic" }, "chat")
        .type,
    ).toBe("openai-compatible")
    expect(resolveProviderConfigForModel(provider, "my-deployment").type).toBe(
      "openai-compatible",
    )
    expect(
      resolveProviderConfigForModel(
        { ...provider, models: { gpt: { type: "anthropic" } } },
        "gpt",
      ).type,
    ).toBe("anthropic")
    expect(() =>
      resolveProviderEndpointUrl(
        { ...messages, baseUrl: "https://example.org" },
        "messages",
      ),
    ).toThrow("Invalid Azure")
    const openaiHeaders = buildProviderUpstreamHeaders(provider, new Headers())
    expect(openaiHeaders["api-key"]).toBeUndefined()
    expect(openaiHeaders.authorization).toBe("Bearer provider-key")
    for (const endpoint of ["responses", "chat/completions"]) {
      expect(resolveProviderEndpointUrl(provider, endpoint)).toBe(
        `https://demo.openai.azure.com/openai/v1/${endpoint}`,
      )
    }
  })

  test("uses x-api-key auth by default", () => {
    const headers = buildProviderUpstreamHeaders(
      createProviderConfig(),
      new Headers({
        accept: "application/json",
        "anthropic-version": "2023-06-01",
      }),
    )

    expect(headers).toEqual({
      "content-type": "application/json",
      accept: "application/json",
      "x-api-key": "provider-key",
      "anthropic-version": "2023-06-01",
    })
  })

  test("uses Authorization bearer auth when configured", () => {
    const headers = buildProviderUpstreamHeaders(
      createProviderConfig({ authType: "authorization" }),
      new Headers({
        accept: "application/json",
        "user-agent": "test-client",
      }),
    )

    expect(headers).toEqual({
      "content-type": "application/json",
      accept: "application/json",
      authorization: "Bearer provider-key",
      "user-agent": "test-client",
    })
  })

  test("does not forward Anthropic-only headers to OpenAI-compatible providers", () => {
    const headers = buildProviderUpstreamHeaders(
      createProviderConfig({
        authType: "authorization",
        type: "openai-compatible",
      }),
      new Headers({
        accept: "application/json",
        "anthropic-version": "2023-06-01",
      }),
    )

    expect(headers).toEqual({
      "content-type": "application/json",
      accept: "application/json",
      authorization: "Bearer provider-key",
    })
  })

  test("sets an Anthropic API version for a selected models.dev provider", () => {
    const headers = buildProviderUpstreamHeaders(
      createProviderConfig({ modelsDevProviderId: "anthropic-provider" }),
      new Headers(),
    )
    expect(headers["anthropic-version"]).toBe("2023-06-01")
    expect(headers["x-api-key"]).toBe("provider-key")
  })
})

describe("resolveProviderAuthType", () => {
  test("supports OAuth bearer auth for xAI", () => {
    expect(resolveProviderAuthType("xai", "oauth2", "openai-responses")).toBe(
      "oauth2",
    )
    const headers = buildProviderUpstreamHeaders(
      createProviderConfig({
        name: "xai",
        type: "openai-responses",
        authType: "oauth2",
        apiKey: "xai-access-token",
      }),
      new Headers({
        authorization: "Bearer client-token",
        "x-api-key": "client-key",
      }),
    )
    expect(headers.authorization).toBe("Bearer xai-access-token")
    expect(headers["x-api-key"]).toBeUndefined()
  })
  test("falls back to OpenAI-compatible default for invalid authType", () => {
    expect(
      resolveProviderAuthType("dash", "invalid-auth-type", "openai-compatible"),
    ).toBe("authorization")
  })

  test("falls back to Anthropic default for invalid authType", () => {
    expect(
      resolveProviderAuthType("custom", "invalid-auth-type", "anthropic"),
    ).toBe("x-api-key")
  })

  test("falls back for non-codex oauth2 providers", () => {
    expect(
      resolveProviderAuthType("custom", "oauth2", "openai-responses"),
    ).toBe("authorization")
  })

  test("reserves builtin and gateway route provider names", () => {
    for (const reserved of [
      "copilot",
      "github-copilot",
      "console",
      "CONSOLE",
      "admin",
      "ADMIN",
    ]) {
      expect(isReservedProviderName(reserved)).toBe(true)
    }
    expect(isReservedProviderName("custom")).toBe(false)

    expect(() => assertCustomProviderName("console")).toThrow(
      "reserved for a gateway route",
    )
    expect(() => assertCustomProviderName("CONSOLE")).toThrow(
      "reserved for a gateway route",
    )
    expect(() => assertCustomProviderName("admin")).toThrow(
      "reserved for a gateway route",
    )
    expect(() => assertCustomProviderName("codex")).toThrow(
      "reserved for a builtin provider",
    )
  })
})

describe("provider endpoint URL", () => {
  test("keeps the custom DashScope gateway path when using catalog pricing", () => {
    installModelsDevCatalog(modelsDevProviderCatalogFixture)
    const baseUrl = "https://gateway.example/model/cn397"
    const resolved = resolveProviderConfigForModel(
      createProviderConfig({
        name: "dashscope",
        type: "openai-compatible",
        baseUrl,
        authType: "authorization",
        pricingCurrency: "CNY",
      }),
      "qwen3.8-max",
    )
    expect(resolved.pricingCurrency).toBe("USD")
    expect(resolveProviderEndpointUrl(resolved, "chat/completions")).toBe(
      `${baseUrl}/v1/chat/completions`,
    )
  })

  test.each([
    ["https://opencode.ai/zen/go", "https://opencode.ai/inference/go"],
    [" https://opencode.ai/zen/go/v1/ ", "https://opencode.ai/inference/go/v1"],
    ["https://opencode.ai/zen", "https://opencode.ai/zen"],
    ["https://opencode.ai/zen/gopher", "https://opencode.ai/zen/gopher"],
    ["https://proxy.example/zen/go", "https://proxy.example/zen/go"],
  ])("normalizes the legacy Go base URL %s", (baseUrl, expected) => {
    expect(normalizeProviderBaseUrl(baseUrl)).toBe(expected)
  })

  test.each([
    { type: "anthropic", endpoint: "messages" },
    { type: "openai-compatible", endpoint: "chat/completions" },
    { type: "openai-responses", endpoint: "responses" },
    { type: "google", endpoint: "models/gemini-test:generateContent" },
    { type: "google", endpoint: "models/gemini-test:streamGenerateContent" },
  ] as const)(
    "migrates Go $type requests without duplicating v1",
    ({ type, endpoint }) => {
      for (const baseUrl of [
        "https://opencode.ai/zen/go",
        "https://opencode.ai/zen/go/v1/",
        "https://opencode.ai/inference/go",
        "https://opencode.ai/inference/go/v1",
      ]) {
        expect(
          resolveProviderEndpointUrl(
            createProviderConfig({ name: "opencode-go", type, baseUrl }),
            endpoint,
          ),
        ).toBe(`https://opencode.ai/inference/go/v1/${endpoint}`)
      }
    },
  )

  test("uses models.dev API paths directly for all three supported protocols", () => {
    const provider = createProviderConfig({
      baseUrl: "https://api.example.com/anthropic/v1",
      modelsDevProviderId: "example",
    })
    expect(resolveProviderEndpointUrl(provider, "messages")).toBe(
      "https://api.example.com/anthropic/v1/messages",
    )
    expect(resolveProviderEndpointUrl(provider, "chat/completions")).toBe(
      "https://api.example.com/anthropic/v1/chat/completions",
    )
    expect(resolveProviderEndpointUrl(provider, "responses")).toBe(
      "https://api.example.com/anthropic/v1/responses",
    )
  })

  test("does not duplicate a catalog URL's final chat endpoint", () => {
    expect(
      resolveProviderEndpointUrl(
        createProviderConfig({
          baseUrl: "https://api.example.com/v1/chat/completions",
          modelsDevProviderId: "example",
        }),
        "chat/completions",
      ),
    ).toBe("https://api.example.com/v1/chat/completions")
  })

  test.each([
    { type: "anthropic", endpoint: "messages" },
    { type: "openai-compatible", endpoint: "chat/completions" },
    { type: "openai-responses", endpoint: "responses" },
  ] as const)(
    "adds v1 once for manual $type requests",
    ({ type, endpoint }) => {
      for (const baseUrl of [
        "https://api.example.com/api",
        "https://api.example.com/api/v1",
        "https://api.example.com/api/v1/",
      ]) {
        expect(
          resolveProviderEndpointUrl(
            createProviderConfig({ type, baseUrl }),
            endpoint,
          ),
        ).toBe(`https://api.example.com/api/v1/${endpoint}`)
      }
    },
  )
})
