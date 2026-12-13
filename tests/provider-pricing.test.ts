import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { Hono } from "hono"

import {
  arePricingConfigsEqual,
  convertPricingCurrency,
  hasBuiltinCodexImagePricing,
  isPricingManagedProvider,
  managedTokenUsagePricingSchema,
  normalizePricingCurrency,
  resolveProviderDefaultCurrency,
  scalePricingConfig,
  stripEmptyPricingFields,
} from "@copilot-api/core/pricing"
import { installModelsDevCatalog } from "@copilot-api/runtime/catalog/models-dev-cache"
import {
  buildModelsDevPricingTemplates,
  buildProviderPricingSnapshot,
  loadModelsDevPricingTemplates,
  loadProviderPricingSnapshot,
  resolveBuiltinCodexPricingModelId,
  resolveProviderCatalogSource,
  resolveProviderDefaultModelPricing,
} from "@copilot-api/runtime/catalog/provider-pricing"
import {
  invalidateConfigCache,
  type AppConfig,
} from "@copilot-api/runtime/config/config-store"
import {
  applyProviderManagementUpdate,
  saveProviderManagementConfig,
} from "@copilot-api/runtime/config/provider-management"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import {
  modelsDevCatalogFixture,
  modelsDevProviderCatalogFixture,
} from "@copilot-api/runtime/testing/models-dev-catalog"
import type { RequestEventObserver } from "@copilot-api/core/types/gateway-plugins"
import type { PersistedTokenUsageEvent } from "@copilot-api/core/types/token-usage"
import {
  getApiKeyModelAccessError,
  requestContext,
} from "~/lib/http/request-context"
import {
  getTokenUsagePricingCurrency,
  resolveTokenUsageCost,
} from "~/lib/token-usage/pricing"
import { providersAdminRoutes } from "~/routes/admin/providers/route"
import { handleProviderChatCompletionsForProvider } from "~/routes/provider/chat-completions/handler"
import { createProviderMessagesUsageRecorder } from "~/routes/provider/messages/handlers/usage"

const originalPaths = {
  APP_DIR: PATHS.APP_DIR,
  CONFIG_PATH: PATHS.CONFIG_PATH,
}
let tempDir: string | undefined

afterEach(() => {
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
  tempDir = undefined
})

describe("core pricing helpers and schema", () => {
  test("classifies managed vs unmanaged providers and resolves default currencies", () => {
    expect(isPricingManagedProvider("github-copilot")).toBe(false)
    expect(isPricingManagedProvider("copilot")).toBe(false)
    expect(isPricingManagedProvider("openrouter")).toBe(false)
    expect(isPricingManagedProvider("xai")).toBe(false)
    expect(isPricingManagedProvider("  XAI  ")).toBe(false)
    expect(isPricingManagedProvider("")).toBe(false)

    expect(isPricingManagedProvider("codex")).toBe(true)
    expect(isPricingManagedProvider("opencode-go")).toBe(true)
    expect(isPricingManagedProvider("deepseek")).toBe(true)
    expect(isPricingManagedProvider("dashscope")).toBe(true)
    expect(isPricingManagedProvider("kimi")).toBe(true)
    expect(isPricingManagedProvider("my-relay")).toBe(true)

    expect(normalizePricingCurrency(" cny ")).toBe("CNY")
    expect(normalizePricingCurrency("   ")).toBeNull()
    expect(resolveProviderDefaultCurrency("codex")).toBe("USD")
    expect(resolveProviderDefaultCurrency("deepseek")).toBe("CNY")
    expect(resolveProviderDefaultCurrency("my-relay")).toBeNull()
    expect(hasBuiltinCodexImagePricing("gpt-image-2")).toBe(true)
    expect(hasBuiltinCodexImagePricing("gpt-image-2.5-flare-2026-10-30")).toBe(
      true,
    )
    expect(hasBuiltinCodexImagePricing("gpt-6-sol")).toBe(false)
  })

  test("scales, cleans, and compares pricing configs accurately", () => {
    const pricing = {
      input: 0.3,
      output: 1.2,
      cachedInput: 0.06,
      tiers: [
        { maxInputTokens: 200_000, input: 1, output: 3 },
        { input: 2, output: 6 },
      ],
      peakWindows: [
        { startMinuteUtc: 60, endMinuteUtc: 180, weekdays: [5, 1] },
      ],
      offPeak: { input: 0.15, output: 0.6 },
    }
    const scaled = scalePricingConfig(pricing, 0.5)
    expect(scaled).toEqual({
      input: 0.15,
      output: 0.6,
      cachedInput: 0.03,
      tiers: [
        { maxInputTokens: 200_000, input: 0.5, output: 1.5 },
        { input: 1, output: 3 },
      ],
      peakWindows: [
        { startMinuteUtc: 60, endMinuteUtc: 180, weekdays: [1, 5] },
      ],
      offPeak: { input: 0.075, output: 0.3 },
    })
    expect(() => scalePricingConfig(pricing, -1)).toThrow()
    expect(
      arePricingConfigsEqual(
        { input: 1, output: 2, tiers: [] },
        { output: 2, input: 1 },
      ),
    ).toBe(true)
    expect(arePricingConfigsEqual({ input: 1 }, { input: 2 })).toBe(false)
    expect(arePricingConfigsEqual(undefined, undefined)).toBe(true)
    expect(arePricingConfigsEqual({ input: 1 }, undefined)).toBe(false)
    expect(
      stripEmptyPricingFields({
        input: 1,
        peakWindows: [
          {
            startMinuteUtc: 0,
            endMinuteUtc: 60,
            weekdays: [1, 2, 3, 4, 5, 6, 7],
          },
        ],
      }),
    ).toEqual({
      input: 1,
      peakWindows: [{ startMinuteUtc: 0, endMinuteUtc: 60 }],
    })
  })

  test("validates managedTokenUsagePricingSchema rules", () => {
    expect(
      managedTokenUsagePricingSchema.safeParse({ input: 1, output: 2 }).success,
    ).toBe(true)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        tiers: [
          { maxInputTokens: 100_000, input: 1, output: 2 },
          { input: 2, output: 4 },
        ],
      }).success,
    ).toBe(true)
    expect(managedTokenUsagePricingSchema.safeParse({}).success).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({ input: -1 }).success,
    ).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        tiers: [
          { maxInputTokens: 100_000, input: 1 },
          { maxInputTokens: 100_000, input: 2 },
        ],
      }).success,
    ).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        tiers: [{ input: 1 }, { input: 2 }],
      }).success,
    ).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        input: 1,
        peakWindows: [{ startMinuteUtc: 120, endMinuteUtc: 60 }],
        offPeak: { input: 0.5 },
      }).success,
    ).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        input: 1,
        peakWindows: [{ startMinuteUtc: 60, endMinuteUtc: 120 }],
      }).success,
    ).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        input: 1,
        offPeak: { input: 0.5 },
      }).success,
    ).toBe(false)
  })
})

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

describe("provider management pricing mutations", () => {
  test("patches pricingCurrency and modelPricing while preserving other model fields", () => {
    const original: AppConfig = {
      providers: {
        dashscope: {
          type: "openai-compatible",
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode",
          apiKey: "secret",
          pricingCurrency: "CNY",
          models: {
            "qwen3.8-max": {
              temperature: 0.3,
              contextWindow: 128_000,
            },
          },
        },
        relay: {
          type: "openai-compatible",
          baseUrl: "https://relay.example/v1",
          apiKey: "secret",
        },
      },
    }

    const updated = applyProviderManagementUpdate(original, {
      providers: {
        dashscope: {
          pricingCurrency: "usd",
          modelPricing: {
            "qwen3.8-max": { input: 2, output: 6, cachedInput: 0.2 },
            "qwen-new": { input: 0.5, output: 1.5 },
          },
        },
        relay: {
          pricingCurrency: "USD",
          modelPricing: {
            "gpt-5": {
              tiers: [
                { maxInputTokens: 200_000, input: 1, output: 4 },
                { input: 2, output: 8 },
              ],
            },
          },
        },
      },
    })

    expect(updated.providers?.dashscope.pricingCurrency).toBe("USD")
    expect(updated.providers?.dashscope.models?.["qwen3.8-max"]).toEqual({
      temperature: 0.3,
      contextWindow: 128_000,
      pricing: { input: 2, output: 6, cachedInput: 0.2 },
    })
    expect(updated.providers?.dashscope.models?.["qwen-new"]).toEqual({
      pricing: { input: 0.5, output: 1.5 },
    })
    expect(updated.providers?.relay.pricingCurrency).toBe("USD")
    expect(updated.providers?.relay.models?.["gpt-5"]?.pricing).toEqual({
      tiers: [
        { maxInputTokens: 200_000, input: 1, output: 4 },
        { input: 2, output: 8 },
      ],
    })

    // Resetting pricing preserves temperature/contextWindow on qwen3.8-max and removes empty qwen-new.
    const reset = applyProviderManagementUpdate(updated, {
      providers: {
        dashscope: {
          pricingCurrency: null,
          modelPricing: {
            "qwen3.8-max": null,
            "qwen-new": null,
          },
        },
        relay: {
          modelPricing: {
            "gpt-5": null,
          },
        },
      },
    })

    expect(reset.providers?.dashscope).not.toHaveProperty("pricingCurrency")
    expect(reset.providers?.dashscope.models).toEqual({
      "qwen3.8-max": { temperature: 0.3, contextWindow: 128_000 },
    })
    expect(reset.providers?.relay).not.toHaveProperty("models")
  })

  test("rejects unmanaged providers, missing currency on custom provider, and unsafe keys", () => {
    const config: AppConfig = {
      providers: {
        openrouter: {
          type: "anthropic",
          baseUrl: "https://openrouter.ai/api",
          apiKey: "secret",
        },
        xai: {
          type: "openai-responses",
          authType: "oauth2",
        },
        relay: {
          type: "openai-compatible",
          baseUrl: "https://relay.example/v1",
          apiKey: "secret",
        },
      },
    }

    for (const provider of ["github-copilot", "openrouter", "xai"]) {
      expect(() =>
        applyProviderManagementUpdate(config, {
          providers: {
            [provider]: { modelPricing: { foo: { input: 1, output: 2 } } },
          },
        }),
      ).toThrow("upstream-reported pricing")
    }

    expect(() =>
      applyProviderManagementUpdate(config, {
        providers: {
          relay: { modelPricing: { "gpt-5": { input: 1, output: 2 } } },
        },
      }),
    ).toThrow("pricing currency")

    expect(() =>
      applyProviderManagementUpdate(config, {
        providers: {
          relay: {
            pricingCurrency: "USD",
            modelPricing: { constructor: { input: 1, output: 2 } },
          },
        },
      }),
    ).toThrow("Invalid model ID")

    expect(() =>
      applyProviderManagementUpdate(config, {
        providers: {
          relay: { pricingCurrency: "US" },
        },
      }),
    ).toThrow("3-letter ISO code")
  })
})

describe("admin providers pricing routes and runtime pricing consistency", () => {
  test("serves /pricing and /pricing/templates and persists pricing via PUT", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-pricing-"))
    PATHS.APP_DIR = tempDir
    PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        providers: {
          codex: { type: "openai-responses", authType: "oauth2" },
          relay: {
            type: "openai-compatible",
            baseUrl: "https://relay.example/v1",
            apiKey: "secret",
          },
        },
      }),
    )
    invalidateConfigCache()
    installModelsDevCatalog(modelsDevProviderCatalogFixture)

    const loadedSnapshot = await loadProviderPricingSnapshot("codex")
    expect(Object.keys(loadedSnapshot.providers)).toEqual(["codex"])
    const loadedTemplates = await loadModelsDevPricingTemplates("deepseek")
    expect(loadedTemplates.selectedProvider?.id).toBe("deepseek")

    const pricingRes = await providersAdminRoutes.request(
      "/pricing?provider=codex",
    )
    expect(pricingRes.status).toBe(200)
    const pricingBody = (await pricingRes.json()) as {
      providers: Record<string, { editable: boolean }>
    }
    expect(pricingBody.providers.codex?.editable).toBe(true)

    const templatesRes = await providersAdminRoutes.request(
      "/pricing/templates?provider=deepseek",
    )
    expect(templatesRes.status).toBe(200)
    const templatesBody = (await templatesRes.json()) as {
      selectedProvider?: { id: string; models: Array<{ id: string }> }
    }
    expect(templatesBody.selectedProvider?.id).toBe("deepseek")
    expect(templatesBody.selectedProvider?.models.length).toBeGreaterThan(0)

    saveProviderManagementConfig({
      providers: {
        relay: {
          pricingCurrency: "USD",
          modelPricing: { "relay-pro": { input: 3, output: 9 } },
        },
      },
    })
    const afterSave = await loadProviderPricingSnapshot("relay")
    expect(afterSave.providers.relay?.configuredCurrency).toBe("USD")
    expect(
      afterSave.providers.relay?.models.find((m) => m.modelId === "relay-pro")
        ?.effectivePricing,
    ).toEqual({ input: 3, output: 9 })
  })

  test("resolves modelsDevProviderId and host-aliased catalog pricing in runtime helpers and quota admission", () => {
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      "alibaba-coding-plan-cn": {
        id: "alibaba-coding-plan-cn",
        name: "Alibaba Coding Plan CN",
        npm: "@ai-sdk/openai-compatible",
        api: "https://coding.dashscope.aliyuncs.com/v1",
        models: {
          "coding-only-model": {
            id: "coding-only-model",
            name: "Coding Only",
            release_date: "2026-08-01",
            cost: { input: 2, output: 6 },
          },
        },
      },
      mycat: {
        id: "mycat",
        name: "My Cat",
        npm: "@ai-sdk/openai-compatible",
        api: "https://mycat.example/v1",
        models: {
          "my-model": {
            id: "my-model",
            name: "My Model",
            release_date: "2026-08-01",
            cost: { input: 1, output: 3 },
          },
        },
      },
    })

    expect(
      resolveTokenUsageCost({
        source: "provider",
        providerName: "custom-provider",
        modelsDevProviderId: "mycat",
        model: "my-model",
        input_tokens: 1_000,
        output_tokens: 2_000,
      }),
    ).toEqual({
      currency: "USD",
      source: "models.dev",
      total_cost_nanos: 7_000_000,
    })

    expect(
      getTokenUsagePricingCurrency({
        source: "provider",
        providerName: "dashscope",
        baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
        model: "coding-only-model",
      }),
    ).toBe("USD")

    expect(
      getApiKeyModelAccessError(
        { id: "capped", key: "k", quota: { period: "month", amount: 10 } },
        "my-model",
        {
          name: "custom-provider",
          type: "openai-compatible",
          baseUrl: "https://mycat.example/v1",
          modelsDevProviderId: "mycat",
          apiKey: "secret",
          authType: "authorization",
        },
      ),
    ).toBeNull()
  })

  test("converts USD/CNY pricing, rejects raw __proto__ JSON keys, and keeps builtin/models.dev default currencies isolated from custom pricingCurrency", async () => {
    expect(
      convertPricingCurrency({ input: 2, output: 6 }, "USD", "CNY"),
    ).toEqual({ input: 13.4, output: 40.2 })
    expect(
      convertPricingCurrency({ input: 2, output: 6 }, "USD", "CNY", {
        CNY: 7.2,
      }),
    ).toEqual({ input: 14.4, output: 43.2 })
    expect(
      convertPricingCurrency({ input: 2, output: 6 }, "USD", "EUR"),
    ).toEqual({ input: 1.84, output: 5.52 })
    expect(
      convertPricingCurrency({ input: 2, output: 6 }, "USD", "JPY"),
    ).toEqual({ input: 300, output: 900 })
    expect(
      convertPricingCurrency({ input: 2, output: 6 }, "USD", "GBP", {
        GBP: 0.8,
      }),
    ).toEqual({ input: 1.6, output: 4.8 })
    expect(
      convertPricingCurrency({ input: 13.4, output: 40.2 }, "CNY", "USD"),
    ).toEqual({ input: 2, output: 6 })
    expect(
      convertPricingCurrency({ input: 14.4, output: 43.2 }, "CNY", "USD", {
        CNY: 7.2,
      }),
    ).toEqual({ input: 2, output: 6 })
    expect(convertPricingCurrency({ input: 2 }, "USD", "USD")).toEqual({
      input: 2,
    })
    expect(convertPricingCurrency({ input: 2 }, "USD", "CHF")).toBeNull()
    expect(
      buildProviderPricingSnapshot({
        exchangeRates: { CNY: 7.2, GBP: 0.8 },
        providers: {},
      }).exchangeRates,
    ).toEqual({ CNY: 7.2, EUR: 0.92, JPY: 150, GBP: 0.8 })
    expect(
      buildProviderPricingSnapshot({ providers: {} }).exchangeRates,
    ).toEqual({
      CNY: 6.7,
      EUR: 0.92,
      JPY: 150,
    })

    // Raw JSON "__proto__" key is rejected before Zod strips it.
    const rawProtoUpdate = JSON.parse(
      '{"providers":{"relay":{"pricingCurrency":"USD","modelPricing":{"__proto__":{"input":1,"output":2}}}}}',
    ) as unknown
    expect(() =>
      applyProviderManagementUpdate(
        {
          providers: {
            relay: {
              type: "openai-compatible",
              baseUrl: "https://relay.example/v1",
              apiKey: "secret",
            },
          },
        },
        rawProtoUpdate,
      ),
    ).toThrow("Invalid model ID")

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-pricing-proto-"))
    PATHS.APP_DIR = tempDir
    PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        providers: {
          relay: {
            type: "openai-compatible",
            baseUrl: "https://relay.example/v1",
            apiKey: "secret",
          },
        },
      }),
    )
    invalidateConfigCache()
    const putProtoRes = await providersAdminRoutes.request("/", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: '{"providers":{"relay":{"pricingCurrency":"USD","modelPricing":{"__proto__":{"input":1,"output":2}}}}}',
    })
    expect(putProtoRes.status).toBe(400)

    // Codex builtin and opencode-go models.dev defaults stay USD even when provider.pricingCurrency is CNY/EUR.
    installModelsDevCatalog(modelsDevCatalogFixture)
    expect(
      resolveTokenUsageCost({
        source: "provider",
        providerName: "codex",
        model: "gpt-6-sol",
        pricingCurrency: "CNY",
        input_tokens: 1_000,
        output_tokens: 1_000,
      }),
    ).toEqual({
      currency: "USD",
      source: "builtin",
      total_cost_nanos: 12_000_000,
    })
    expect(
      getTokenUsagePricingCurrency({
        source: "provider",
        providerName: "codex",
        model: "gpt-6-sol",
        pricingCurrency: "EUR",
      }),
    ).toBe("USD")
    expect(
      resolveTokenUsageCost({
        source: "provider",
        providerName: "codex",
        model: "gpt-6-sol",
        pricing: { input: 10, output: 20 },
        pricingCurrency: "CNY",
        input_tokens: 1_000,
        output_tokens: 1_000,
      }),
    ).toEqual({
      currency: "CNY",
      source: "config",
      total_cost_nanos: 30_000_000,
    })
    expect(
      getTokenUsagePricingCurrency({
        source: "provider",
        providerName: "opencode-go",
        model: "glm-5.3-flash",
        pricingCurrency: "CNY",
      }),
    ).toBe("USD")
  })

  test("forwards modelsDevProviderId and baseUrl from non-image handlers so capped API keys settle api_key_cost_nanos", async () => {
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      mycat: {
        id: "mycat",
        name: "My Cat",
        npm: "@ai-sdk/openai-compatible",
        api: "https://mycat.example/v1",
        models: {
          "my-model": {
            id: "my-model",
            name: "My Model",
            release_date: "2026-08-01",
            cost: { input: 1, output: 3 },
          },
        },
      },
      "alibaba-coding-plan-cn": {
        id: "alibaba-coding-plan-cn",
        name: "Alibaba Coding Plan CN",
        npm: "@ai-sdk/openai-compatible",
        api: "https://coding.dashscope.aliyuncs.com/v1",
        models: {
          "coding-only-model": {
            id: "coding-only-model",
            name: "Coding Only",
            release_date: "2026-08-01",
            cost: { input: 2, output: 6 },
          },
        },
      },
    })

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-pricing-e2e-"))
    PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        providers: {
          "custom-provider": {
            type: "openai-compatible",
            baseUrl: "https://mycat.example/v1",
            modelsDevProviderId: "mycat",
            apiKey: "secret",
          },
          dashscope: {
            type: "openai-compatible",
            baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
            apiKey: "secret",
          },
        },
      }),
    )
    invalidateConfigCache()

    const recorded: PersistedTokenUsageEvent[] = []
    const pluginRequest: RequestEventObserver = {
      id: "req-pricing-test",
      setModel: () => {},
      setActualModel: () => {},
      setSessionId: () => {},
      recordFirstToken: () => {},
      recordUsage: (event) => {
        recorded.push(event)
      },
    }

    const originalFetch = globalThis.fetch
    const app = new Hono()
    app.post("/:provider/chat/completions", async (c) =>
      handleProviderChatCompletionsForProvider(c, {
        provider: c.req.param("provider"),
        payload: await c.req.json(),
      }),
    )

    try {
      ;(globalThis as unknown as { fetch: typeof fetch }).fetch = (() =>
        Promise.resolve(
          Response.json({
            id: "chatcmpl-1",
            object: "chat.completion",
            created: 1_700_000_000,
            model: "my-model",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "hi" },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 1_000,
              completion_tokens: 2_000,
              total_tokens: 3_000,
            },
          }),
        )) as unknown as typeof fetch

      const cappedKey = {
        id: "capped-key",
        key: "k",
        quota: { period: "month" as const, amount: 10 },
      }
      const makeContext = () => ({
        apiKey: cappedKey,
        pluginRequest,
        traceId: "trace-pricing",
        startTime: Date.now(),
        userAgent: "test-agent",
        sessionAffinity: undefined,
        parentSessionId: undefined,
      })

      const customRes = await requestContext.run(makeContext(), () =>
        app.request("/custom-provider/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "my-model",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      )
      expect(customRes.status).toBe(200)

      const dashRes = await requestContext.run(makeContext(), () =>
        app.request("/dashscope/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "coding-only-model",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      )
      expect(dashRes.status).toBe(200)

      // Also verify messages usage recorder forwards catalogRef without pre-populated modelConfig.pricing.
      requestContext.run(makeContext(), () => {
        const recordCustomMessagesUsage = createProviderMessagesUsageRecorder(
          {
            model: "my-model",
            max_tokens: 100,
            messages: [{ role: "user", content: "hi" }],
          },
          "custom-provider",
          undefined,
          undefined,
          "provider_messages",
          {
            baseUrl: "https://mycat.example/v1",
            modelsDevProviderId: "mycat",
          },
        )
        recordCustomMessagesUsage({ input_tokens: 1_000, output_tokens: 2_000 })

        const recordDashMessagesUsage = createProviderMessagesUsageRecorder(
          {
            model: "coding-only-model",
            max_tokens: 100,
            messages: [{ role: "user", content: "hi" }],
          },
          "dashscope",
          undefined,
          "CNY",
          "provider_messages",
          {
            baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
          },
        )
        recordDashMessagesUsage({ input_tokens: 1_000, output_tokens: 2_000 })
      })

      expect(recorded).toHaveLength(4)
      expect(recorded[0]).toMatchObject({
        provider_name: "custom-provider",
        model: "my-model",
        cost_currency: "USD",
        total_cost_nanos: 7_000_000,
        api_key_cost_nanos: 7_000_000,
      })
      expect(recorded[1]).toMatchObject({
        provider_name: "dashscope",
        model: "coding-only-model",
        cost_currency: "USD",
        total_cost_nanos: 14_000_000,
        api_key_cost_nanos: 14_000_000,
      })
      expect(recorded[2]).toMatchObject({
        provider_name: "custom-provider",
        model: "my-model",
        cost_source: "models.dev",
        cost_currency: "USD",
        api_key_cost_nanos: 7_000_000,
      })
      expect(recorded[3]).toMatchObject({
        provider_name: "dashscope",
        model: "coding-only-model",
        cost_source: "models.dev",
        cost_currency: "USD",
        api_key_cost_nanos: 14_000_000,
      })
    } finally {
      ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
    }
  })
})
