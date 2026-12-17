import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  getConfig,
  invalidateConfigCache,
  type AppConfig,
  type ModelConfig,
  type ProviderConfig,
} from "@copilot-api/runtime/config/config-store"
import { installModelsDevCatalog } from "@copilot-api/runtime/catalog/models-dev-cache"
import { modelsDevCatalogFixture } from "@copilot-api/runtime/testing/models-dev-catalog"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import {
  applyProviderManagementDelete,
  applyProviderManagementUpdate,
  deleteProviderManagementConfig,
  getProviderAgentModels,
  getProviderManagementConfig,
  isProviderAgentModelVisible,
  saveProviderManagementConfig,
} from "@copilot-api/runtime/config/provider-management"

const originalPaths = {
  CONFIG_PATH: PATHS.CONFIG_PATH,
  GITHUB_TOKEN_PATH: PATHS.GITHUB_TOKEN_PATH,
  CODEX_CREDENTIAL_PATH: PATHS.CODEX_CREDENTIAL_PATH,
  XAI_CREDENTIAL_PATH: PATHS.XAI_CREDENTIAL_PATH,
}
let tempDir: string | undefined
afterEach(() => {
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
  tempDir = undefined
})
function fixture(): AppConfig {
  return {
    auth: {
      apiKeyConfigs: [{ id: "test-key", key: "secret" }],
      adminApiKey: "admin-secret",
    },
    modelMappings: { a: "b" },
    providers: {
      dashscope: {
        type: "openai-compatible",
        apiKey: "provider-secret",
        apiKeys: ["backup-secret", "env:PROVIDER_FALLBACK"],
        baseUrl: "https://example.test",
        models: { model: { temperature: 0.2 } },
      },
      codex: {
        enabled: false,
        authType: "oauth2",
        accountId: "account",
        apiKey: "codex-secret",
        agentsModels: ["gpt-6.1-sol"],
      },
    },
  }
}
describe("provider management", () => {
  test("returns safe summaries including disabled providers without a model count limit", () => {
    const summary = getProviderManagementConfig(fixture())
    expect(summary).not.toHaveProperty("maxModels")
    expect(summary.providers.map((p) => [p.name, p.enabled])).toEqual([
      ["github-copilot", true],
      ["dashscope", true],
      ["codex", false],
    ])
    expect(JSON.stringify(summary)).not.toContain("secret")
    expect(summary.providers[0]?.accountStrategy).toBe("default")
    expect(summary.providers[1]?.apiKeyStrategy).toBe("failover")
    expect(summary.providers[1]).not.toHaveProperty("accountStrategy")
    expect(summary.providers[2]).not.toHaveProperty("apiKeyStrategy")
    expect(summary.providers[2]?.accountStrategy).toBe("default")
    expect(
      getProviderManagementConfig({ providers: { copilot: {} } }).providers,
    ).toEqual([
      {
        name: "github-copilot",
        type: "github-copilot",
        enabled: true,
        agentsModels: undefined,
        accountStrategy: "default",
      },
    ])
    expect(getProviderManagementConfig({}).providers[0]?.name).toBe(
      "github-copilot",
    )
  })
  test("controls builtin GitHub Copilot in legacy configurations without changing credentials", () => {
    const config = fixture()
    const disabled = applyProviderManagementUpdate(config, {
      providers: {
        "github-copilot": { enabled: false, agentsModels: ["gpt-5.4"] },
      },
    })
    expect(disabled.providers?.["github-copilot"]).toEqual({
      enabled: false,
      agentsModels: ["gpt-5.4"],
    })
    expect(disabled.providers?.dashscope).toEqual(config.providers?.dashscope)
    expect(disabled.auth).toEqual(config.auth)
    const enabled = applyProviderManagementUpdate(disabled, {
      providers: { "github-copilot": { enabled: true } },
    })
    expect(enabled.providers?.["github-copilot"]).toEqual({
      enabled: true,
      agentsModels: ["gpt-5.4"],
    })
    expect(getProviderManagementConfig(disabled).providers[0]?.enabled).toBe(
      false,
    )
  })
  test("supports automatic, empty, and explicit model lists", () => {
    expect(isProviderAgentModelVisible(undefined, "anything")).toBe(true)
    expect(isProviderAgentModelVisible({ enabled: false }, "anything")).toBe(
      false,
    )
    expect(isProviderAgentModelVisible({ agentsModels: [] }, "anything")).toBe(
      false,
    )
    expect(
      isProviderAgentModelVisible(
        { agentsModels: [" model ", "model"] },
        "model",
      ),
    ).toBe(true)
    expect(
      isProviderAgentModelVisible({ agentsModels: ["model"] }, "other"),
    ).toBe(false)
    expect(
      getProviderAgentModels({ agentsModels: [" model ", "", "model"] }),
    ).toEqual(["model"])
    expect(
      getProviderAgentModels({ agentsModels: [42] as unknown as string[] }),
    ).toBeUndefined()
  })
  test("updates only requested fields, deduplicates selections, and preserves credentials", () => {
    const original = fixture()
    const updated = applyProviderManagementUpdate(original, {
      providers: {
        dashscope: {
          enabled: false,
          agentsModels: [" model ", "model"],
          apiKeyStrategy: "session-balanced",
        },
      },
    })
    expect(updated.providers?.dashscope).toEqual({
      ...original.providers?.dashscope,
      enabled: false,
      agentsModels: ["model"],
      apiKeyStrategy: "session-balanced",
    })
    expect(updated.providers?.codex).toEqual(original.providers?.codex)
    expect(updated.auth).toEqual(original.auth)
    expect(updated.modelMappings).toEqual(original.modelMappings)
    expect(original.providers?.dashscope.enabled).toBeUndefined()
    expect(original.providers?.dashscope.apiKeyStrategy).toBeUndefined()
    expect(
      getProviderManagementConfig(updated).providers[1]?.apiKeyStrategy,
    ).toBe("session-balanced")
    expect(
      applyProviderManagementUpdate(updated, {
        providers: { dashscope: { agentsModels: null } },
      }).providers?.dashscope,
    ).not.toHaveProperty("agentsModels")
    expect(applyProviderManagementUpdate(original, {})).toEqual(original)
  })
  test.each([
    { name: "github-copilot", provider: {} },
    { name: "codex", provider: { authType: "oauth2" } },
    { name: "xai", provider: { authType: "oauth2" } },
    { name: "azure", provider: { authType: "azure-entra" } },
  ] satisfies Array<{ name: string; provider: ProviderConfig }>)(
    "omits and rejects a key strategy for $name",
    ({ name, provider }) => {
      const config = { providers: { [name]: provider } }
      expect(
        getProviderManagementConfig(config).providers.find(
          (entry) => entry.name === name,
        ),
      ).not.toHaveProperty("apiKeyStrategy")
      expect(() =>
        applyProviderManagementUpdate(config, {
          providers: { [name]: { apiKeyStrategy: "session-balanced" } },
        }),
      ).toThrow("does not use upstream API keys")
    },
  )
  test.each([
    { name: "github-copilot", provider: {} },
    { name: "codex", provider: { authType: "oauth2" } },
    { name: "xai", provider: { authType: "oauth2" } },
  ] satisfies Array<{ name: string; provider: ProviderConfig }>)(
    "reads and updates account strategy for OAuth provider $name",
    ({ name, provider }) => {
      const config: AppConfig = {
        providers: name === "github-copilot" ? {} : { [name]: provider },
      }
      expect(
        getProviderManagementConfig(config).providers.find(
          (entry) => entry.name === name,
        )?.accountStrategy,
      ).toBe("default")

      const sessionBalanced = applyProviderManagementUpdate(config, {
        providers: { [name]: { accountStrategy: "session-balanced" } },
      })
      expect(sessionBalanced.providers?.[name]?.accountStrategy).toBe(
        "session-balanced",
      )
      expect(
        getProviderManagementConfig(sessionBalanced).providers.find(
          (entry) => entry.name === name,
        )?.accountStrategy,
      ).toBe("session-balanced")

      const keyBalanced = applyProviderManagementUpdate(sessionBalanced, {
        providers: { [name]: { accountStrategy: "client-key-balanced" } },
      })
      expect(
        getProviderManagementConfig(keyBalanced).providers.find(
          (entry) => entry.name === name,
        )?.accountStrategy,
      ).toBe("client-key-balanced")

      const resetDefault = applyProviderManagementUpdate(keyBalanced, {
        providers: { [name]: { accountStrategy: "default" } },
      })
      expect(resetDefault.providers?.[name]?.accountStrategy).toBe("default")
      expect(
        getProviderManagementConfig(resetDefault).providers.find(
          (entry) => entry.name === name,
        )?.accountStrategy,
      ).toBe("default")
    },
  )
  test.each([
    {
      name: "dashscope",
      provider: { type: "openai-compatible", apiKey: "secret" },
    },
    { name: "xai", provider: { type: "openai-responses", apiKey: "secret" } },
    { name: "azure", provider: { authType: "azure-entra" } },
  ] satisfies Array<{ name: string; provider: ProviderConfig }>)(
    "omits and rejects an account strategy for non-OAuth provider $name",
    ({ name, provider }) => {
      const config = { providers: { [name]: provider } }
      expect(
        getProviderManagementConfig(config).providers.find(
          (entry) => entry.name === name,
        ),
      ).not.toHaveProperty("accountStrategy")
      expect(() =>
        applyProviderManagementUpdate(config, {
          providers: { [name]: { accountStrategy: "session-balanced" } },
        }),
      ).toThrow("does not use OAuth accounts")
    },
  )
  test.each([
    { maxModels: 20 },
    { maxModels: 0 },
    { maxModels: "20" },
    { providers: { missing: { enabled: true } } },
    { providers: { copilot: { enabled: false } } },
    { providers: { dashscope: { apiKey: "overwrite" } } },
    { providers: { dashscope: { apiKeyStrategy: "round-robin" } } },
    { providers: { "github-copilot": { accountStrategy: "failover" } } },
    { providers: { codex: { accountStrategy: "round-robin" } } },
    { providers: { dashscope: { agentsModels: [""] } } },
    { providers: { dashscope: { enabled: "false" } } },
  ])("rejects invalid updates %j", (input) => {
    expect(() => applyProviderManagementUpdate(fixture(), input)).toThrow()
  })
  test("patches the latest disk config and invalidates only the current process cache", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-management-"))
    PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
    fs.writeFileSync(PATHS.CONFIG_PATH, JSON.stringify(fixture()))
    invalidateConfigCache()
    expect(getConfig().providers?.codex.enabled).toBe(false)
    const latest = { ...fixture(), extraPrompts: { new: "preserve" } }
    fs.writeFileSync(PATHS.CONFIG_PATH, JSON.stringify(latest))
    const summary = saveProviderManagementConfig({
      providers: { codex: { enabled: true } },
    })
    expect(summary.providers.find((p) => p.name === "codex")?.enabled).toBe(
      true,
    )
    expect(getConfig().providers?.codex.enabled).toBe(true)
    const stored = JSON.parse(
      fs.readFileSync(PATHS.CONFIG_PATH, "utf8"),
    ) as AppConfig
    expect(stored).toEqual({
      ...latest,
      providers: {
        ...latest.providers,
        codex: { ...latest.providers?.codex, enabled: true },
      },
    })
    const before = fs.readFileSync(PATHS.CONFIG_PATH, "utf8")
    expect(() =>
      saveProviderManagementConfig({
        providers: { missing: { enabled: true } },
      }),
    ).toThrow()
    expect(fs.readFileSync(PATHS.CONFIG_PATH, "utf8")).toBe(before)
    expect(getProviderManagementConfig().providers).toHaveLength(3)
  })
  test("deletes disabled providers when at least one other provider remains", () => {
    const base: AppConfig = {
      ...fixture(),
      providers: {
        ...fixture().providers,
        xai: { enabled: false, authType: "oauth2", accountId: "xai-1" },
        "xai-api": { enabled: false, type: "openai-responses", apiKey: "k" },
        "github-copilot": { enabled: false },
      },
    }

    const removedCodex = applyProviderManagementDelete(base, "codex", {
      hasGitHubCopilot: false,
    })
    expect(removedCodex.removedOAuthProvider).toBe("codex")
    expect(removedCodex.config.providers).not.toHaveProperty("codex")
    expect(removedCodex.config.providers).toHaveProperty("dashscope")

    const removedXai = applyProviderManagementDelete(base, "xai", {
      hasGitHubCopilot: false,
    })
    expect(removedXai.removedOAuthProvider).toBe("xai")
    expect(removedXai.config.providers).not.toHaveProperty("xai")

    const removedApi = applyProviderManagementDelete(base, "xai-api", {
      hasGitHubCopilot: false,
    })
    expect(removedApi.removedOAuthProvider).toBeUndefined()
    expect(removedApi.config.providers).not.toHaveProperty("xai-api")

    const removedCopilot = applyProviderManagementDelete(
      base,
      "github-copilot",
      { hasGitHubCopilot: true },
    )
    expect(removedCopilot.removedOAuthProvider).toBe("github-copilot")
    expect(removedCopilot.config.providers).not.toHaveProperty("github-copilot")
  })
  test("rejects deleting enabled, last, missing, or externally managed providers", () => {
    const config = fixture()
    expect(() =>
      applyProviderManagementDelete(config, "dashscope", {
        hasGitHubCopilot: false,
      }),
    ).toThrow("Disable provider 'dashscope' before deleting it.")
    expect(() =>
      applyProviderManagementDelete(config, "github-copilot", {
        hasGitHubCopilot: true,
      }),
    ).toThrow("Disable provider 'github-copilot' before deleting it.")
    expect(() =>
      applyProviderManagementDelete(
        { providers: { "github-copilot": { enabled: false } } },
        "github-copilot",
        { hasGitHubCopilot: true, copilotRemovable: false },
      ),
    ).toThrow("cannot be deleted here")
    expect(() =>
      applyProviderManagementDelete(
        { providers: { dashscope: { enabled: false } } },
        "dashscope",
        { hasGitHubCopilot: false },
      ),
    ).toThrow("At least one provider must remain configured.")
    expect(() =>
      applyProviderManagementDelete(
        { providers: { "github-copilot": { enabled: false } } },
        "github-copilot",
        { hasGitHubCopilot: true },
      ),
    ).toThrow("At least one provider must remain configured.")
    expect(() =>
      applyProviderManagementDelete(config, "missing", {
        hasGitHubCopilot: true,
      }),
    ).toThrow("is not configured")
    expect(() =>
      applyProviderManagementDelete(config, "copilot", {
        hasGitHubCopilot: true,
      }),
    ).toThrow("is not configured")
    expect(() =>
      applyProviderManagementDelete(config, "github-copilot", {
        hasGitHubCopilot: false,
      }),
    ).toThrow("is not configured")
  })
  test("deletes disabled providers on disk and clears saved OAuth credentials", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-delete-"))
    PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
    PATHS.GITHUB_TOKEN_PATH = path.join(tempDir, "github_token")
    PATHS.CODEX_CREDENTIAL_PATH = path.join(tempDir, "codex_credentials.json")
    PATHS.XAI_CREDENTIAL_PATH = path.join(tempDir, "xai_credentials.json")

    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        providers: {
          "github-copilot": { enabled: false },
          dashscope: {
            type: "openai-compatible",
            enabled: true,
            apiKey: "dash-key",
          },
          codex: {
            type: "openai-responses",
            enabled: false,
            authType: "oauth2",
            accountId: "codex-1",
          },
          xai: {
            type: "openai-responses",
            enabled: false,
            authType: "oauth2",
            accountId: "xai-1",
          },
        },
      }),
    )
    fs.writeFileSync(PATHS.GITHUB_TOKEN_PATH, "gho_legacy")
    const copilotAccountsPath = `${PATHS.GITHUB_TOKEN_PATH}.accounts.json`
    fs.writeFileSync(
      copilotAccountsPath,
      JSON.stringify({
        version: 1,
        activeAccountId: "1",
        accounts: [{ accountId: "1", login: "octocat", token: "gho_1" }],
      }),
    )
    fs.writeFileSync(
      PATHS.CODEX_CREDENTIAL_PATH,
      JSON.stringify({
        version: 1,
        accounts: [
          {
            accountId: "codex-1",
            accessToken: "at",
            refreshToken: "rt",
            expiresAt: Date.now() + 60_000,
          },
        ],
      }),
    )
    fs.writeFileSync(
      PATHS.XAI_CREDENTIAL_PATH,
      JSON.stringify({
        version: 1,
        accounts: [
          {
            accountId: "xai-1",
            accessToken: "at",
            refreshToken: "rt",
            expiresAt: Date.now() + 60_000,
          },
        ],
      }),
    )
    invalidateConfigCache()

    await deleteProviderManagementConfig("codex", { hasGitHubCopilot: true })
    expect(fs.readFileSync(PATHS.CODEX_CREDENTIAL_PATH, "utf8")).toBe("")
    expect(getConfig().providers).not.toHaveProperty("codex")

    await deleteProviderManagementConfig("xai", { hasGitHubCopilot: true })
    expect(fs.readFileSync(PATHS.XAI_CREDENTIAL_PATH, "utf8")).toBe("")
    expect(getConfig().providers).not.toHaveProperty("xai")

    await deleteProviderManagementConfig("github-copilot", {
      hasGitHubCopilot: true,
    })
    expect(fs.readFileSync(PATHS.GITHUB_TOKEN_PATH, "utf8")).toBe("")
    expect(
      JSON.parse(fs.readFileSync(copilotAccountsPath, "utf8")) as {
        version: number
        activeAccountId: string | null
        accounts: unknown[]
      },
    ).toEqual({ version: 1, activeAccountId: null, accounts: [] })
    expect(getConfig().providers).not.toHaveProperty("github-copilot")

    const error = await deleteProviderManagementConfig("dashscope", {
      hasGitHubCopilot: false,
    }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe(
      "Disable provider 'dashscope' before deleting it.",
    )
  })
})

describe("custom provider models", () => {
  const id = "deepseek-v4.1-flash-1214"
  const metadata: ModelConfig = {
    contextWindow: 1_000_000,
    reasoningEfforts: ["max"],
    inputModalities: ["text", "image"],
  }
  const pricing = {
    input: 0.3,
    output: 1.2,
    cachedInput: 0.006,
    peakWindows: [{ startMinuteUtc: 0, endMinuteUtc: 840 }],
    offPeak: { input: 0.15, output: 0.6, cachedInput: 0.003 },
  }

  test("saves capabilities and pricing together, keeping unknown fields and agent selection", () => {
    const existing = {
      extraBody: { preserve_thinking: true },
      futureOption: 42,
    }
    const config: AppConfig = {
      providers: {
        dashscope: { agentsModels: [], models: { [id]: existing } },
      },
    }
    const saved = applyProviderManagementUpdate(config, {
      revision: getProviderManagementConfig(config).revision,
      providers: {
        dashscope: {
          customModels: { [id]: metadata },
          modelPricing: { [id]: pricing },
        },
      },
    })
    expect(saved.providers?.dashscope?.models?.[id]).toEqual({
      ...existing,
      ...metadata,
      pricing,
    })
    expect(saved.providers?.dashscope?.agentsModels).toEqual([])
    expect(config.providers?.dashscope?.models?.[id]).toEqual(existing)
    const readback = getProviderManagementConfig(saved).providers.find(
      (provider) => provider.name === "dashscope",
    )
    expect(readback?.supportsCustomModels).toBe(true)
    expect(readback).not.toHaveProperty("customModels")

    const changed = applyProviderManagementUpdate(saved, {
      revision: getProviderManagementConfig(saved).revision,
      providers: {
        dashscope: { customModels: { [id]: { contextWindow: 80_000 } } },
      },
    })
    expect(changed.providers?.dashscope?.models?.[id]?.pricing).toEqual(pricing)
    expect(changed.providers?.dashscope?.models?.[id]?.extraBody).toEqual(
      existing.extraBody,
    )
  })

  test("allows namespaced IDs and merges only supplied top-level extraBody keys", () => {
    const key = "openrouter/auto"
    const config: AppConfig = {
      providers: {
        openrouter: {
          models: {
            [key]: {
              extraBody: { old: 1, changed: false },
              reasoningEfforts: ["max"],
              defaultReasoningEffort: "max",
            },
          },
        },
      },
    }
    const write = (customModels: unknown) =>
      applyProviderManagementUpdate(config, {
        revision: getProviderManagementConfig(config).revision,
        providers: { openrouter: { customModels } },
      })
    const saved = write({ [key]: { extraBody: { changed: true } } })
    expect(saved.providers?.openrouter?.models?.[key]?.extraBody).toEqual({
      old: 1,
      changed: true,
    })
    expect(() => write({ [key]: metadata, [key + " "]: metadata })).toThrow(
      /Invalid model ID/,
    )
    expect(() => write({ [key]: { reasoningEfforts: ["low"] } })).toThrow(
      /Default reasoning effort/,
    )
    expect(() => write({ [key]: { defaultReasoningEffort: "low" } })).toThrow(
      /Default reasoning effort/,
    )
  })

  test("exposes capability for eligible providers without exposing model configurations", () => {
    const { providers } = getProviderManagementConfig({
      providers: {
        dashscope: { models: { [id]: { pricing } } },
        custom: { modelsDevProviderId: "alibaba-cn" },
        proxy: {},
      },
    })
    expect(
      providers.find((provider) => provider.name === "dashscope")
        ?.supportsCustomModels,
    ).toBe(true)
    expect(
      providers.find((provider) => provider.name === "custom")
        ?.supportsCustomModels,
    ).toBe(true)
    expect(
      providers.find((provider) => provider.name === "proxy")
        ?.supportsCustomModels,
    ).toBeUndefined()
  })

  test("rejects stale or missing revision and ineligible providers", () => {
    const config: AppConfig = { providers: { dashscope: {}, proxy: {} } }
    const revision = getProviderManagementConfig(config).revision
    const providers = { dashscope: { customModels: { [id]: metadata } } }
    expect(() => applyProviderManagementUpdate(config, { providers })).toThrow(
      /revision/,
    )
    expect(() =>
      applyProviderManagementUpdate(
        { ...config, providers: { ...config.providers, kimi: {} } },
        { revision, providers },
      ),
    ).toThrow()
    expect(() =>
      applyProviderManagementUpdate(config, {
        revision,
        providers: { proxy: providers.dashscope },
      }),
    ).toThrow(/does not support custom models/)
  })

  test.each(["", "__proto__", "  constructor "])(
    "validates raw model IDs: %j",
    (modelId) => {
      const config: AppConfig = { providers: { dashscope: {} } }
      expect(() =>
        applyProviderManagementUpdate(config, {
          revision: getProviderManagementConfig(config).revision,
          providers: { dashscope: { customModels: { [modelId]: metadata } } },
        }),
      ).toThrow(/Invalid model ID/)
    },
  )

  test.each([
    {},
    { extraBody: [] },
    { extraBody: null },
    { pricing },
    { contextWindow: 0 },
  ])("rejects invalid custom model metadata: %j", (model) => {
    const config: AppConfig = { providers: { dashscope: {} } }
    expect(() =>
      applyProviderManagementUpdate(config, {
        revision: getProviderManagementConfig(config).revision,
        providers: { dashscope: { customModels: { [id]: model } } },
      }),
    ).toThrow()
  })
})

describe("custom model details and deletion", () => {
  const config: AppConfig = {
    providers: {
      dashscope: {
        agentsModels: ["sample"],
        models: {
          sample: {
            contextWindow: 1_000_000,
            defaultReasoningEffort: "max",
            reasoningEfforts: ["max"],
            extraBody: { confidential: "example-private-data" },
            pricing: { input: 0.3 },
          },
          priceOnly: { pricing: { input: 0.3 } },
          extraOnly: { extraBody: {} },
        },
      },
    },
  }
  const revision = getProviderManagementConfig(config).revision

  test("reads safe capabilities but never extraBody, price-only rows or malformed fields", () => {
    const malformed = JSON.parse(JSON.stringify(config)) as AppConfig
    Object.assign(malformed.providers?.dashscope?.models?.sample ?? {}, {
      topP: "malformed-secret",
      unknown: { credentials: "another-secret" },
    })
    const readback = getProviderManagementConfig(malformed).providers.find(
      (provider) => provider.name === "dashscope",
    )
    expect(readback?.customModelDetails).toEqual({
      sample: {
        fields: {
          contextWindow: 1_000_000,
          defaultReasoningEffort: "max",
          reasoningEfforts: ["max"],
        },
        hasExtraBody: true,
        catalog: "unknown",
      },
      extraOnly: { fields: {}, hasExtraBody: true, catalog: "unknown" },
    })
  })

  test("checks catalog membership only against the resolved provider's available catalog", () => {
    installModelsDevCatalog({
      ...modelsDevCatalogFixture,
      "alibaba-cn": { models: { sample: { id: "sample" } } },
    })
    const details = getProviderManagementConfig(config).providers.find(
      (provider) => provider.name === "dashscope",
    )?.customModelDetails
    expect(details?.sample.catalog).toBe("listed")
    expect(details?.extraOnly.catalog).toBe("missing")

    const incomplete: AppConfig = {
      providers: {
        dashscope: {
          ...config.providers?.dashscope,
          modelsDevProviderId: "absent-provider",
        },
      },
    }
    expect(
      getProviderManagementConfig(incomplete).providers.find(
        (provider) => provider.name === "dashscope",
      )?.customModelDetails?.sample.catalog,
    ).toBe("unknown")
  })

  test("clears selected fields, merges submitted extraBody keys, and removes entire entries explicitly", () => {
    const patched = applyProviderManagementUpdate(config, {
      revision,
      providers: {
        dashscope: {
          customModels: {
            sample: {
              defaultReasoningEffort: null,
              extraBody: { next: false },
            },
          },
        },
      },
    })
    expect(patched.providers?.dashscope?.models?.sample).toEqual({
      contextWindow: 1_000_000,
      reasoningEfforts: ["max"],
      extraBody: { confidential: "example-private-data", next: false },
      pricing: { input: 0.3 },
    })
    const removed = applyProviderManagementUpdate(patched, {
      revision: getProviderManagementConfig(patched).revision,
      providers: { dashscope: { customModels: { sample: null } } },
    })
    expect(removed.providers?.dashscope?.models?.sample).toBeUndefined()
    expect(removed.providers?.dashscope?.agentsModels).toEqual(["sample"])
    expect(removed.providers?.dashscope?.models?.priceOnly).toEqual({
      pricing: { input: 0.3 },
    })
  })

  test("clearing the last capability keeps pricing outside the custom model list", () => {
    const priced: AppConfig = {
      providers: {
        dashscope: {
          models: {
            sample: { contextWindow: 4096, pricing: { input: 0.3 } },
          },
        },
      },
    }
    const result = applyProviderManagementUpdate(priced, {
      revision: getProviderManagementConfig(priced).revision,
      providers: {
        dashscope: { customModels: { sample: { contextWindow: null } } },
      },
    })
    expect(result.providers?.dashscope?.models?.sample).toEqual({
      pricing: { input: 0.3 },
    })
    expect(
      getProviderManagementConfig(result).providers.find(
        ({ name }) => name === "dashscope",
      )?.customModelDetails,
    ).toEqual({})
  })

  test("keeps protected provider pricing intact on removal", () => {
    const locked: AppConfig = {
      providers: {
        openrouter: {
          models: {
            sample: { contextWindow: 4096, pricing: { input: 1 } },
          },
        },
      },
    }
    expect(() =>
      applyProviderManagementUpdate(locked, {
        revision: getProviderManagementConfig(locked).revision,
        providers: { openrouter: { customModels: { sample: null } } },
      }),
    ).toThrow(/protected price override/)
  })

  test("rejects deleting price-only, unknown and concurrently priced IDs", () => {
    for (const id of ["priceOnly", "unknown"]) {
      expect(() =>
        applyProviderManagementUpdate(config, {
          revision,
          providers: { dashscope: { customModels: { [id]: null } } },
        }),
      ).toThrow(/Cannot remove/)
    }
    expect(() =>
      applyProviderManagementUpdate(config, {
        revision,
        providers: {
          dashscope: {
            customModels: { sample: null },
            modelPricing: { " sample ": { input: 1 } },
          },
        },
      }),
    ).toThrow(/Cannot remove/)
  })
})
