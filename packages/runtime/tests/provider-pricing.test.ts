import { describe, expect, test } from "bun:test"

import { installModelsDevCatalog } from "@copilot-api/runtime/catalog/models-dev-cache"
import {
  buildModelsDevPricingTemplates,
  buildProviderPricingSnapshot,
  resolveBuiltinCodexPricingModelId,
  resolveProviderCatalogSource,
  resolveProviderDefaultModelPricing,
} from "@copilot-api/runtime/catalog/provider-pricing"
import type { AppConfig } from "@copilot-api/runtime/config/config-store"
import {
  modelsDevCatalogFixture,
  modelsDevProviderCatalogFixture,
} from "@copilot-api/runtime/testing/models-dev-catalog"

describe("runtime provider pricing snapshot and templates", () => {
  test("aggregates models.dev, builtin codex, custom overrides, and unmanaged exclusions", () => {
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      "alibaba-coding-plan-cn": {
        id: "alibaba-coding-plan-cn",
        name: "Alibaba Coding Plan CN",
        npm: "@ai-sdk/openai-compatible",
        api: "https://coding.dashscope.aliyuncs.com/v1",
        models: {
          "qwen3.8-max": {
            id: "qwen3.8-max",
            name: "Qwen 3.8 Max",
            release_date: "2026-08-01",
            cost: { input: 1.5, output: 4.5, cache_read: 0.2 },
          },
        },
      },
      customcat: {
        id: "customcat",
        name: "Custom Catalog",
        npm: "@ai-sdk/openai-compatible",
        api: "https://cat.example/v1",
        models: {
          "cat-model": {
            id: "cat-model",
            name: "Cat Model",
            release_date: "2026-08-01",
            cost: { input: 0.5, output: 1.5 },
          },
          "deprecated-model": {
            id: "deprecated-model",
            name: "Deprecated",
            status: "deprecated",
            release_date: "2026-08-01",
            cost: { input: 9, output: 9 },
          },
        },
      },
    })

    const config: AppConfig = {
      providers: {
        codex: {
          type: "openai-responses",
          authType: "oauth2",
          models: {
            "gpt-6-sol": { pricing: { input: 1.8, output: 9 } },
          },
        },
        "opencode-go": {
          type: "openai-compatible",
          baseUrl: "https://opencode.ai/inference/go",
          apiKey: "secret",
        },
        dashscope: {
          type: "openai-compatible",
          baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
          apiKey: "secret",
          pricingCurrency: "CNY",
        },
        openrouter: {
          type: "anthropic",
          baseUrl: "https://openrouter.ai/api",
          apiKey: "secret",
        },
        xai: {
          type: "openai-responses",
          authType: "oauth2",
        },
        "custom-cat": {
          type: "openai-compatible",
          baseUrl: "https://cat.example/v1",
          modelsDevProviderId: "customcat",
          apiKey: "secret",
          models: {
            "deprecated-model": { pricing: { input: 0.2, output: 0.8 } },
          },
        },
        relay: {
          type: "openai-compatible",
          baseUrl: "https://relay.example/v1",
          apiKey: "secret",
          agentsModels: ["relay-alpha"],
        },
      },
    }

    const snapshot = buildProviderPricingSnapshot(config)
    expect(snapshot.catalogLoaded).toBe(true)

    expect(snapshot.providers["github-copilot"]?.editable).toBe(false)
    expect(snapshot.providers.openrouter?.editable).toBe(false)
    expect(snapshot.providers.openrouter?.models).toEqual([])
    expect(snapshot.providers.xai?.editable).toBe(false)

    const codex = snapshot.providers.codex
    expect(codex?.editable).toBe(true)
    expect(codex?.catalogSource).toEqual({
      kind: "builtin",
      providerId: "codex",
    })
    const codexSol = codex?.models.find((m) => m.modelId === "gpt-6-sol")
    expect(codexSol?.effectiveSource).toBe("config")
    expect(codexSol?.effectivePricing).toEqual({ input: 1.8, output: 9 })
    expect(codexSol?.defaultSource).toBe("builtin")
    expect(codexSol?.defaultPricing?.input).toBe(2)

    const codexImage = codex?.models.find((m) => m.modelId === "gpt-image-2")
    expect(codexImage?.effectiveSource).toBe("builtin_image")
    expect(codexImage?.builtinImagePricing).toEqual({
      textInput: 5,
      imageInput: 8,
      imageOutput: 30,
    })

    expect(resolveBuiltinCodexPricingModelId("gpt-5.6")).toBe("gpt-5.6-sol")
    expect(
      resolveProviderDefaultModelPricing("codex", "gpt-5.6")?.pricing?.input,
    ).toBe(4)

    const opencode = snapshot.providers["opencode-go"]
    expect(opencode?.catalogSource).toEqual({
      kind: "models.dev",
      providerId: "opencode-go",
    })
    expect(
      opencode?.models.some(
        (m) =>
          m.effectiveSource === "models.dev" && m.effectiveCurrency === "USD",
      ),
    ).toBe(true)

    const dashscope = snapshot.providers.dashscope
    expect(dashscope?.catalogSource).toEqual({
      kind: "models.dev",
      providerId: "alibaba-coding-plan-cn",
    })
    expect(
      dashscope?.models.find((m) => m.modelId === "qwen3.8-max"),
    ).toMatchObject({
      effectiveSource: "models.dev",
      effectiveCurrency: "USD",
      effectivePricing: { input: 1.5, output: 4.5, cachedInput: 0.2 },
    })

    const customCat = snapshot.providers["custom-cat"]
    expect(customCat?.catalogSource).toEqual({
      kind: "models.dev",
      providerId: "customcat",
    })
    expect(
      customCat?.models.find((m) => m.modelId === "cat-model")?.effectiveSource,
    ).toBe("models.dev")
    // Explicit override remains visible even for deprecated catalog models.
    expect(
      customCat?.models.find((m) => m.modelId === "deprecated-model")
        ?.effectiveSource,
    ).toBe("config")

    const relay = snapshot.providers.relay
    expect(relay?.catalogSource).toBeNull()
    expect(relay?.models).toEqual([
      {
        modelId: "relay-alpha",
        effectiveSource: "none",
        effectiveCurrency: null,
      },
    ])

    expect(
      resolveProviderCatalogSource("relay", config.providers?.relay),
    ).toBeNull()

    const single = buildProviderPricingSnapshot(config, {
      providerName: "codex",
    })
    expect(Object.keys(single.providers)).toEqual(["codex"])
  })

  test("reuses template counts within a catalog and isolates returned providers", () => {
    let reads = 0
    installModelsDevCatalog({
      ...modelsDevProviderCatalogFixture,
      extra: {
        name: "Extra",
        models: {
          sample: {
            id: "sample",
            get cost() {
              reads++
              return { input: 1 }
            },
          },
        },
      },
    })
    const list = buildModelsDevPricingTemplates()
    const extra = list.providers.find((provider) => provider.id === "extra")
    expect(extra?.modelCount).toBe(1)
    if (extra) extra.modelCount = 0
    list.providers.length = 0

    const selected = buildModelsDevPricingTemplates("deepseek")
    expect(selected.providers).toContainEqual({
      id: "extra",
      name: "Extra",
      modelCount: 1,
    })
    expect(reads).toBe(1)

    installModelsDevCatalog(modelsDevProviderCatalogFixture)
    expect(
      buildModelsDevPricingTemplates().providers.some(
        (provider) => provider.id === "extra",
      ),
    ).toBe(false)
  })

  test("lists models.dev pricing templates and fetches selected provider models", () => {
    installModelsDevCatalog(modelsDevProviderCatalogFixture)
    const list = buildModelsDevPricingTemplates()
    expect(list.catalogLoaded).toBe(true)
    expect(list.providers.some((p) => p.id === "deepseek")).toBe(true)
    expect(list.selectedProvider).toBeUndefined()

    const withDeepseek = buildModelsDevPricingTemplates("deepseek")
    expect(withDeepseek.selectedProvider?.id).toBe("deepseek")
    expect(
      withDeepseek.selectedProvider?.models.some(
        (m) => m.id === "deepseek-flash" && m.pricing.input !== undefined,
      ),
    ).toBe(true)
    expect(
      buildModelsDevPricingTemplates("missing-provider").selectedProvider,
    ).toBeUndefined()
  })
})
