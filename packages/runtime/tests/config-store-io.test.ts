import { afterEach, beforeEach, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  defaultConfig,
  getAlphaSearchModel,
  getMessageApiWebSearchModel,
  getOpencodeModelContextWindow,
  getResponsesImageSoftLimit,
  invalidateConfigCache,
  mergeConfigWithDefaults,
  reloadConfig,
  setConfiguredApiKeys,
  shouldShowSingleProviderModelSuffix,
  writeConfigToDisk,
  type AppConfig,
} from "@copilot-api/runtime/config/config-store"
import {
  getClaudeAutoModel,
  getSmallModel,
  getSmallModelForProvider,
  isOutputEncryptedContentDisabled,
} from "@copilot-api/runtime/config/model-policy"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { state } from "@copilot-api/runtime/state"

interface StoredConfig {
  auth: {
    apiKeys?: Array<string>
    apiKeyConfigs: Array<{ id: string; key: string }>
    adminApiKey: string
  }
  providers: Record<string, { apiKey: string; baseUrl: string }>
  modelMappings: Record<string, string>
}

const originalAppDir = PATHS.APP_DIR
const originalConfigPath = PATHS.CONFIG_PATH
const originalAccessSync = fs.accessSync
const originalGitHubToken = state.githubToken
const originalCopilotToken = state.copilotToken
const tempDirs: Array<string> = []

function useTempConfigPath(): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-store-io-"))
  tempDirs.push(tempDir)
  PATHS.APP_DIR = tempDir
  PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
  return PATHS.CONFIG_PATH
}

beforeEach(() => {
  state.githubToken = undefined
  state.copilotToken = undefined
})

afterEach(() => {
  fs.accessSync = originalAccessSync
  PATHS.APP_DIR = originalAppDir
  PATHS.CONFIG_PATH = originalConfigPath
  invalidateConfigCache()
  state.githubToken = originalGitHubToken
  state.copilotToken = originalCopilotToken
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

test("writeConfigToDisk atomically replaces the editable config", () => {
  const configPath = useTempConfigPath()
  fs.writeFileSync(configPath, '{"auth":{"apiKeys":["old"]}}\n', "utf8")

  writeConfigToDisk({
    auth: {
      apiKeys: ["new"],
    },
    providers: {
      example: {
        apiKey: "provider-key",
        baseUrl: "https://provider.example",
      },
    },
  })

  expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
    auth: {
      apiKeys: ["new"],
      apiKeyConfigs: [
        { id: "key_a949fa412bb7b318a927b99ea4e5ae7e", key: "new" },
      ],
    },
    providers: {
      example: {
        apiKey: "provider-key",
        baseUrl: "https://provider.example",
      },
    },
  })
  expect(fs.readdirSync(path.dirname(configPath))).toEqual(["config.json"])
})

test("reloadConfig creates a default config when it is missing", () => {
  const configPath = useTempConfigPath()

  const config = reloadConfig()

  expect(config.auth?.apiKeyConfigs).toEqual([])
  expect(config.smallModels).toEqual({
    codex: "gpt-6-luna",
    copilot: "gpt-6-luna",
  })
  expect(config.alphaSearchModel).toBe("gpt-6-luna")
  expect(config.messageApiWebSearchModel).toBe("gpt-6-luna")
  expect(config.opencodeModelContextWindow).toBe(400_000)
  expect(config.noEncryptedOutputModels).toEqual([])
  expect(config.codexMultiAgentV1).toBe(false)
  expect(config.showSingleProviderModelSuffix).toBe(true)
  expect(shouldShowSingleProviderModelSuffix()).toBe(true)
  expect(isOutputEncryptedContentDisabled("gpt-6-astra")).toBe(false)
  expect(getOpencodeModelContextWindow()).toBe(400_000)
  expect(config.extraPrompts).toBeUndefined()
  expect(config.modelReasoningEfforts).toBeUndefined()
  if (process.platform !== "win32") {
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600)
  }
})

test("reloads Codex Multi-Agent V1 changes saved through the config store", () => {
  useTempConfigPath()
  for (const codexMultiAgentV1 of [true, false]) {
    writeConfigToDisk({ codexMultiAgentV1 })
    expect(reloadConfig().codexMultiAgentV1).toBe(codexMultiAgentV1)
  }
})

test("reloads showSingleProviderModelSuffix changes saved through the config store", () => {
  useTempConfigPath()
  for (const showSingleProviderModelSuffix of [false, true]) {
    writeConfigToDisk({ showSingleProviderModelSuffix })
    expect(reloadConfig().showSingleProviderModelSuffix).toBe(
      showSingleProviderModelSuffix,
    )
    expect(shouldShowSingleProviderModelSuffix()).toBe(
      showSingleProviderModelSuffix,
    )
  }
})

test.each([
  { configured: undefined, expected: true },
  { configured: true, expected: true },
  { configured: false, expected: false },
  { configured: null, expected: true },
  { configured: "false", expected: true },
  { configured: 0, expected: true },
])(
  "defaults showSingleProviderModelSuffix to true for config %j",
  ({ configured, expected }) => {
    const configPath = useTempConfigPath()
    fs.writeFileSync(
      configPath,
      JSON.stringify({ showSingleProviderModelSuffix: configured }),
      "utf8",
    )
    invalidateConfigCache()

    expect(shouldShowSingleProviderModelSuffix()).toBe(expected)
  },
)

test.each([
  { configured: undefined, expected: false },
  { configured: [], expected: false },
  { configured: ["gpt-6-astra"], expected: true },
  { configured: ["gpt-6-luna"], expected: false },
  { configured: ["gpt-6-astra-preview"], expected: false },
  { configured: null, expected: false },
  { configured: "gpt-6-astra", expected: false },
  { configured: {}, expected: false },
])(
  "matches only exact encrypted output exclusions from config %j",
  ({ configured, expected }) => {
    const configPath = useTempConfigPath()
    fs.writeFileSync(
      configPath,
      JSON.stringify({ noEncryptedOutputModels: configured }),
      "utf8",
    )
    invalidateConfigCache()

    expect(isOutputEncryptedContentDisabled("gpt-6-astra")).toBe(expected)
  },
)

test("reloadConfig refreshes and clears encrypted output model exclusions", () => {
  useTempConfigPath()
  for (const models of [["gpt-6-astra"], ["gpt-6-luna"], []]) {
    writeConfigToDisk({
      auth: { adminApiKey: "existing-admin-key" },
      noEncryptedOutputModels: models,
    })
    expect(reloadConfig().noEncryptedOutputModels).toEqual(models)
    expect(isOutputEncryptedContentDisabled("gpt-6-astra")).toBe(
      models.includes("gpt-6-astra"),
    )
    expect(isOutputEncryptedContentDisabled("gpt-6-luna")).toBe(
      models.includes("gpt-6-luna"),
    )
  }
})

test.each([
  { configured: undefined, expected: 45 },
  { configured: 1, expected: 1 },
  { configured: 52, expected: 52 },
  { configured: 0, expected: 45 },
  { configured: -1, expected: 45 },
  { configured: 2.5, expected: 45 },
  { configured: "52", expected: 45 },
])(
  "reads the Copilot Responses image threshold %j",
  ({ configured, expected }) => {
    const configPath = useTempConfigPath()
    fs.writeFileSync(
      configPath,
      JSON.stringify({ responsesImageSoftLimit: configured }),
    )
    reloadConfig()
    expect(getResponsesImageSoftLimit()).toBe(expected)
  },
)

test.each([
  { configured: undefined, expected: 400_000 },
  { configured: 150_000, expected: 150_000 },
  { configured: 300_000, expected: 300_000 },
  { configured: 600_000, expected: 600_000 },
  { configured: 150_000.9, expected: 150_000 },
  { configured: 1, expected: 1 },
  { configured: 0, expected: 400_000 },
  { configured: -1, expected: 400_000 },
  { configured: 0.5, expected: 400_000 },
  { configured: null, expected: 400_000 },
  { configured: "600000", expected: 400_000 },
  { configured: true, expected: 400_000 },
  { configured: {}, expected: 400_000 },
  { configured: [], expected: 400_000 },
])(
  "normalizes the OpenCode context window on read without rewriting config %j",
  ({ configured, expected }) => {
    const configPath = useTempConfigPath()
    const storedConfig = JSON.stringify({
      ...defaultConfig,
      auth: { adminApiKey: "existing-admin-key" },
      opencodeModelContextWindow: configured,
    })
    fs.writeFileSync(configPath, storedConfig, "utf8")

    reloadConfig()
    expect(getOpencodeModelContextWindow()).toBe(expected)
    expect(fs.readFileSync(configPath, "utf8")).toBe(storedConfig)
    reloadConfig()
    expect(getOpencodeModelContextWindow()).toBe(expected)
    expect(fs.readFileSync(configPath, "utf8")).toBe(storedConfig)
  },
)

test("uses the default OpenCode context ceiling on a lazy read and reload without rewriting legacy config", () => {
  const configPath = useTempConfigPath()
  const legacyConfig = JSON.stringify({
    ...defaultConfig,
    auth: { adminApiKey: "existing-admin-key" },
    opencodeModelContextWindow: undefined,
  })
  fs.writeFileSync(configPath, legacyConfig, "utf8")
  invalidateConfigCache()

  expect(getOpencodeModelContextWindow()).toBe(400_000)
  expect(fs.readFileSync(configPath, "utf8")).toBe(legacyConfig)
  reloadConfig()
  expect(getOpencodeModelContextWindow()).toBe(400_000)
  expect(fs.readFileSync(configPath, "utf8")).toBe(legacyConfig)
})

test("reloadConfig refreshes an explicitly configured OpenCode context ceiling", () => {
  useTempConfigPath()
  for (const ceiling of [150_000, 600_000]) {
    writeConfigToDisk({
      auth: { adminApiKey: "existing-admin-key" },
      opencodeModelContextWindow: ceiling,
    })
    reloadConfig()
    expect(getOpencodeModelContextWindow()).toBe(ceiling)
  }
})

test("small and search model getters use gpt-6-luna when config fields are absent", () => {
  const configPath = useTempConfigPath()
  fs.writeFileSync(
    configPath,
    '{"auth":{"adminApiKey":"existing-admin-key"}}\n',
    "utf8",
  )

  reloadConfig()

  expect(getSmallModel()).toBe("gpt-6-luna")
  expect(getSmallModelForProvider("codex")).toBe("gpt-6-luna")
  expect(getSmallModelForProvider("copilot")).toBe("gpt-6-luna")
  expect(getSmallModelForProvider("other-provider")).toBeUndefined()
  expect(getAlphaSearchModel()).toBe("gpt-6-luna")
  expect(getMessageApiWebSearchModel()).toBe("gpt-6-luna")
  expect(getClaudeAutoModel()).toBeUndefined()
})

test.each([undefined, "existing-admin-key"])(
  "startup migrates retired role models with admin key %j and persists once",
  (adminApiKey) => {
    const configPath = useTempConfigPath()
    const legacyConfig: AppConfig = {
      ...defaultConfig,
      auth: { apiKeys: ["existing-api-key"], adminApiKey },
      alphaSearchModel: "gpt-5-mini",
      messageApiWebSearchModel: "gpt-5-mini",
      claudeAutoModel: "gpt-5-mini",
      modelMappings: { "gpt-5-mini": "custom/gpt-5-mini" },
      extraPrompts: { "gpt-5-mini": "custom prompt" },
      modelReasoningEfforts: { "gpt-5-mini": "low" },
      providers: { custom: { apiKey: "provider-key" } },
    }
    fs.writeFileSync(configPath, JSON.stringify(legacyConfig), "utf8")

    const config = mergeConfigWithDefaults()

    expect(config).toMatchObject({
      ...legacyConfig,
      auth: {
        apiKeys: ["existing-api-key"],
        ...(adminApiKey ? { adminApiKey } : {}),
      },
      alphaSearchModel: "gpt-6-luna",
      messageApiWebSearchModel: "gpt-6-luna",
      claudeAutoModel: "gpt-6-luna",
    })
    expect(config.auth?.adminApiKey).toBeTruthy()
    const storedConfig = fs.readFileSync(configPath, "utf8")
    expect(JSON.parse(storedConfig)).toEqual(config)
    expect(getAlphaSearchModel()).toBe("gpt-6-luna")
    expect(getMessageApiWebSearchModel()).toBe("gpt-6-luna")
    expect(getClaudeAutoModel()).toBe("gpt-6-luna")

    fs.utimesSync(configPath, 1, 1)
    const modifiedTime = fs.statSync(configPath).mtimeMs
    expect(mergeConfigWithDefaults()).toEqual(config)
    expect(fs.readFileSync(configPath, "utf8")).toBe(storedConfig)
    expect(fs.statSync(configPath).mtimeMs).toBe(modifiedTime)
  },
)

test.each(["", "custom/gpt-5-mini", "gpt-5-mini-custom", "gpt-6-luna"])(
  "startup preserves explicit role model setting %j without rewriting the file",
  (model) => {
    const configPath = useTempConfigPath()
    const config: AppConfig = {
      ...defaultConfig,
      auth: { adminApiKey: "existing-admin-key" },
      alphaSearchModel: model,
      messageApiWebSearchModel: model,
      claudeAutoModel: model,
    }
    const storedConfig = JSON.stringify(config)
    fs.writeFileSync(configPath, storedConfig, "utf8")
    fs.utimesSync(configPath, 1, 1)
    const modifiedTime = fs.statSync(configPath).mtimeMs

    expect(mergeConfigWithDefaults()).toEqual(config)
    expect(fs.readFileSync(configPath, "utf8")).toBe(storedConfig)
    expect(fs.statSync(configPath).mtimeMs).toBe(modifiedTime)
  },
)

test.each<{
  name: string
  providers: AppConfig["providers"]
  githubToken?: string
  copilotToken?: string
  expected: string | undefined
}>([
  {
    name: "missing providers without authorization",
    providers: undefined,
    expected: undefined,
  },
  {
    name: "missing providers with authorized Copilot",
    providers: undefined,
    githubToken: "test-github-token",
    copilotToken: "test-copilot-token",
    expected: "gpt-6-luna",
  },
  {
    name: "enabled Copilot without authorization",
    providers: { "github-copilot": { enabled: true } },
    expected: undefined,
  },
  {
    name: "custom provider without Copilot authorization",
    providers: { custom: { enabled: true } },
    expected: undefined,
  },
  {
    name: "enabled Copilot with only a GitHub token",
    providers: { "github-copilot": { enabled: true } },
    githubToken: "test-github-token",
    expected: undefined,
  },
  {
    name: "enabled Copilot with only a Copilot token",
    providers: { "github-copilot": { enabled: true } },
    copilotToken: "test-copilot-token",
    expected: undefined,
  },
  {
    name: "enabled and authorized Copilot",
    providers: { "github-copilot": { enabled: true } },
    githubToken: "test-github-token",
    copilotToken: "test-copilot-token",
    expected: "gpt-6-luna",
  },
  {
    name: "enabled Codex without Copilot",
    providers: {
      codex: { enabled: true },
      "github-copilot": { enabled: false },
    },
    expected: "codex-auto-review",
  },
  {
    name: "both providers enabled",
    providers: {
      codex: { enabled: true },
      "github-copilot": { enabled: true },
    },
    githubToken: "test-github-token",
    copilotToken: "test-copilot-token",
    expected: "codex-auto-review",
  },
  {
    name: "Codex with no enabled flag",
    providers: { codex: {} },
    expected: "codex-auto-review",
  },
  {
    name: "disabled Codex with authorized default Copilot",
    providers: { codex: { enabled: false } },
    githubToken: "test-github-token",
    copilotToken: "test-copilot-token",
    expected: "gpt-6-luna",
  },
  {
    name: "disabled Codex without Copilot authorization",
    providers: { codex: { enabled: false } },
    expected: undefined,
  },
  {
    name: "disabled Copilot with missing Codex",
    providers: {
      "github-copilot": { enabled: false },
      custom: { enabled: true },
    },
    githubToken: "test-github-token",
    copilotToken: "test-copilot-token",
    expected: undefined,
  },
  {
    name: "both providers disabled",
    providers: {
      codex: { enabled: false },
      "github-copilot": { enabled: false },
    },
    expected: undefined,
  },
])(
  "Claude auto model defaults for $name",
  ({ providers, githubToken, copilotToken, expected }) => {
    useTempConfigPath()
    writeConfigToDisk({
      auth: { adminApiKey: "existing-admin-key" },
      providers,
    })
    reloadConfig()
    state.githubToken = githubToken
    state.copilotToken = copilotToken

    expect(getClaudeAutoModel()).toBeUndefined()
    expect(getClaudeAutoModel(false)).toBeUndefined()
    expect(getClaudeAutoModel(true)).toBe(expected)
  },
)

test.each([
  { model: "custom-model", expected: "custom-model" },
  { model: " custom/model ", expected: "custom/model" },
  { model: "", expected: undefined },
  { model: " \t\n", expected: undefined },
])(
  "Claude auto model preserves user configuration %j",
  ({ model, expected }) => {
    useTempConfigPath()
    writeConfigToDisk({
      auth: { adminApiKey: "existing-admin-key" },
      providers: {
        codex: { enabled: true },
        "github-copilot": { enabled: true },
      },
      claudeAutoModel: model,
    })
    reloadConfig()

    expect(getClaudeAutoModel()).toBe(expected)
    expect(getClaudeAutoModel(true)).toBe(expected)
  },
)

test("Claude auto model defaults follow provider changes without persisting a user override", () => {
  const configPath = useTempConfigPath()
  state.githubToken = "test-github-token"
  state.copilotToken = "test-copilot-token"
  for (const [enabled, expected] of [
    [true, "codex-auto-review"],
    [false, "gpt-6-luna"],
  ] as const) {
    writeConfigToDisk({
      auth: { adminApiKey: "existing-admin-key" },
      providers: { codex: { enabled } },
    })
    expect(reloadConfig().claudeAutoModel).toBeUndefined()
    expect(getClaudeAutoModel(true)).toBe(expected)
    const storedConfig = JSON.parse(
      fs.readFileSync(configPath, "utf8"),
    ) as AppConfig
    expect(storedConfig.claudeAutoModel).toBeUndefined()
  }
})

test("Claude auto model follows Copilot token readiness without reloading config", () => {
  useTempConfigPath()
  writeConfigToDisk({ auth: { adminApiKey: "existing-admin-key" } })
  reloadConfig()

  expect(getClaudeAutoModel(true)).toBeUndefined()
  state.githubToken = "test-github-token"
  expect(getClaudeAutoModel(true)).toBeUndefined()
  state.copilotToken = "test-copilot-token"
  expect(getClaudeAutoModel(true)).toBe("gpt-6-luna")
  state.copilotToken = undefined
  expect(getClaudeAutoModel(true)).toBeUndefined()
})

test("smallModels selects provider models and allows an empty value to disable switching", () => {
  const configPath = useTempConfigPath()
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      auth: { adminApiKey: "existing-admin-key" },
      smallModels: {
        codex: "",
        copilot: "gpt-copilot-small",
        openai: "gpt-openai-small",
      },
    }),
    "utf8",
  )

  reloadConfig()

  expect(getSmallModelForProvider("codex")).toBeUndefined()
  expect(getSmallModelForProvider("copilot")).toBe("gpt-copilot-small")
  expect(getSmallModelForProvider("openai")).toBe("gpt-openai-small")
  expect(getSmallModelForProvider("dashscope")).toBeUndefined()
  expect(getSmallModel()).toBe("gpt-copilot-small")
})

test("reloadConfig preserves an unreadable config file", () => {
  const configPath = useTempConfigPath()
  const sentinelConfig = '{"auth":{"apiKeys":["preserve-me"]}}\n'
  fs.writeFileSync(configPath, sentinelConfig, "utf8")
  fs.accessSync = () => {
    throw Object.assign(new Error("access denied"), { code: "EACCES" })
  }

  expect(() => reloadConfig()).toThrow("access denied")

  expect(fs.readFileSync(configPath, "utf8")).toBe(sentinelConfig)
})

test("reloadConfig propagates nonmissing filesystem errors", () => {
  useTempConfigPath()
  fs.accessSync = () => {
    throw Object.assign(new Error("operation not permitted"), {
      code: "EPERM",
    })
  }

  expect(() => reloadConfig()).toThrow("operation not permitted")
})

test("setConfiguredApiKeys normalizes keys and preserves other config fields", () => {
  const configPath = useTempConfigPath()
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      auth: { adminApiKey: "existing-admin-key" },
      providers: {
        example: {
          apiKey: "provider-key",
          baseUrl: "https://provider.example",
        },
      },
      modelMappings: { "claude-opus-4-7": "gpt-5-mini" },
    }),
    "utf8",
  )

  const storedKeys = setConfiguredApiKeys([" key-1 ", "key-1", " key-2 "])

  expect(storedKeys).toEqual(["key-1", "key-2"])
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as StoredConfig
  expect(config.auth.apiKeyConfigs.map((key) => key.key)).toEqual([
    "key-1",
    "key-2",
  ])
  expect(config.auth.adminApiKey).toBe("existing-admin-key")
  expect(config.providers).toEqual({
    example: {
      apiKey: "provider-key",
      baseUrl: "https://provider.example",
    },
  })
  expect(config.modelMappings).toEqual({
    "codex-auto-review": "codex/codex-auto-review",
    "gpt-reserve": "codex/gpt-reserve",
    "claude-opus-4-7": "gpt-5-mini",
  })
})

test("setConfiguredApiKeys can clear all keys", () => {
  const configPath = useTempConfigPath()
  fs.writeFileSync(
    configPath,
    JSON.stringify({ auth: { apiKeys: ["key-1"], adminApiKey: "admin-key" } }),
    "utf8",
  )

  const storedKeys = setConfiguredApiKeys([])
  expect(storedKeys).toEqual([])
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as StoredConfig
  expect(config.auth.apiKeyConfigs).toEqual([])
  expect(config.auth.apiKeys).toEqual(["key-1"])
  expect(config.auth.adminApiKey).toBe("admin-key")
})

test("reloadConfig preserves extension fields when persisting normalized defaults", () => {
  const configPath = useTempConfigPath()
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      auth: { adminApiKey: "test-admin" },
      futureRoot: { keep: true },
      contextManagement: { messages: false, futureContext: { keep: true } },
      upstreamTransport: {
        headersTimeoutMs: 1234,
        futureTransport: { keep: true },
      },
    }),
  )
  reloadConfig()
  const persisted = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
    futureRoot: { keep: boolean }
    contextManagement: {
      messages: boolean
      responses: boolean
      futureContext: { keep: boolean }
    }
    upstreamTransport: {
      headersTimeoutMs: number
      futureTransport: { keep: boolean }
    }
  }
  expect(persisted.futureRoot).toEqual({ keep: true })
  expect(persisted.contextManagement).toEqual({
    messages: false,
    responses: false,
    futureContext: { keep: true },
  })
  expect(persisted.upstreamTransport.headersTimeoutMs).toBe(1234)
  expect(persisted.upstreamTransport.futureTransport).toEqual({ keep: true })
})
