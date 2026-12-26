import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  getExtraPromptForModel,
  getModelResponsesApiCompactThreshold,
  getProviderConfig,
  getReasoningEffortForModel,
  invalidateConfigCache,
  isAlphaSearchCodexPriorityEnabled,
  isContextManagementEnabledForMessages,
  isContextManagementEnabledForResponses,
  isGpt56OrAbove,
  mergeConfigWithDefaults,
} from "@copilot-api/runtime/config"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"

interface ConfigFileShape {
  alphaSearchCodexPriority?: boolean
  builtinProviders?: Record<string, unknown>
  contextManagement?: {
    messages?: boolean
    responses?: boolean
  }
  extraPrompts?: Record<string, string>
  modelReasoningEfforts?: Record<string, string>
  modelResponsesApiCompactThresholds?: Record<string, number>
  providers?: Record<
    string,
    {
      type?: string
      enabled?: boolean
      baseUrl?: string
      apiKey?: string
      authType?: string
    }
  >
}

const originalPaths = { ...PATHS }
const tempDirs: Array<string> = []

function createTempConfigDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "copilot-api-builtin-provider-"),
  )
  tempDirs.push(tempDir)
  reconfigurePaths({ homeDir: tempDir, oauthApp: "", enterpriseUrl: "" })
  invalidateConfigCache()
  return tempDir
}

function writeConfigFile(tempDir: string, config: ConfigFileShape): string {
  const configPath = path.join(tempDir, "config.json")
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8")
  invalidateConfigCache()
  return configPath
}

function readConfigFile(configPath: string): ConfigFileShape {
  return JSON.parse(fs.readFileSync(configPath, "utf8")) as ConfigFileShape
}

afterEach(() => {
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  while (tempDirs.length > 0) {
    const tempDir = tempDirs.pop()
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

describe("builtin provider config", () => {
  test("does not persist builtinProviders when missing", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {})

    mergeConfigWithDefaults()

    expect(readConfigFile(configPath).builtinProviders).toBeUndefined()
  })

  test("uses context management defaults by endpoint", () => {
    const tempDir = createTempConfigDir()
    const configPath = path.join(tempDir, "config.json")

    expect({
      messages: isContextManagementEnabledForMessages(),
      responses: isContextManagementEnabledForResponses(),
    }).toEqual({
      messages: true,
      responses: false,
    })
    expect(readConfigFile(configPath).contextManagement).toEqual({
      messages: true,
      responses: false,
    })
  })

  test("enables alpha search Codex priority by default", () => {
    const tempDir = createTempConfigDir()
    const configPath = path.join(tempDir, "config.json")

    expect(isAlphaSearchCodexPriorityEnabled()).toBe(true)
    expect(readConfigFile(configPath).alphaSearchCodexPriority).toBe(true)
  })

  test("allows disabling alpha search Codex priority", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, { alphaSearchCodexPriority: false })

    expect(isAlphaSearchCodexPriorityEnabled()).toBe(false)
  })

  test("allows overriding context management per endpoint", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {
      contextManagement: {
        messages: false,
        responses: true,
      },
    })

    expect({
      messages: isContextManagementEnabledForMessages(),
      responses: isContextManagementEnabledForResponses(),
    }).toEqual({
      messages: false,
      responses: true,
    })
  })

  test("does not add quick provider templates by default", () => {
    const tempDir = createTempConfigDir()
    const configPath = path.join(tempDir, "config.json")

    mergeConfigWithDefaults()

    expect(readConfigFile(configPath).providers).toEqual({})
  })

  test("isGpt56OrAbove detects gpt-5.6 and above models", () => {
    createTempConfigDir()

    expect({
      "gpt-5.5": isGpt56OrAbove("gpt-5.5"),
      "gpt-5.6": isGpt56OrAbove("gpt-5.6"),
      "gpt-5.6-sol": isGpt56OrAbove("gpt-5.6-sol"),
      "gpt-5.6-terra": isGpt56OrAbove("gpt-5.6-terra"),
      "gpt-5.6-luna": isGpt56OrAbove("gpt-5.6-luna"),
      "gpt-5.10": isGpt56OrAbove("gpt-5.10"),
      "gpt-4.9": isGpt56OrAbove("gpt-4.9"),
      "gpt-6": isGpt56OrAbove("gpt-6"),
      "gpt-5-mini": isGpt56OrAbove("gpt-5-mini"),
      "claude-opus": isGpt56OrAbove("claude-opus"),
    }).toEqual({
      "gpt-5.5": false,
      "gpt-5.6": true,
      "gpt-5.6-sol": true,
      "gpt-5.6-terra": true,
      "gpt-5.6-luna": true,
      "gpt-5.10": true,
      "gpt-4.9": false,
      "gpt-6": true,
      "gpt-5-mini": false,
      "claude-opus": false,
    })
  })

  test("does not add missing quick providers to existing provider config", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      providers: {
        deepseek: {
          apiKey: "custom-key",
          baseUrl: "https://custom.deepseek.example",
          enabled: false,
          type: "anthropic",
        },
      },
    })

    mergeConfigWithDefaults()

    expect(readConfigFile(configPath).providers).toEqual({
      deepseek: {
        apiKey: "custom-key",
        baseUrl: "https://custom.deepseek.example",
        enabled: false,
        type: "anthropic",
      },
    })
  })

  test("allows overriding model Responses API compact thresholds", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {
      modelResponsesApiCompactThresholds: {
        "gpt-5.4": 123456,
      },
    })

    expect({
      gpt54: getModelResponsesApiCompactThreshold("gpt-5.4"),
      gpt55: getModelResponsesApiCompactThreshold("gpt-5.5"),
      gpt56Sol: getModelResponsesApiCompactThreshold("gpt-5.6-sol") ?? null,
      gpt56Terra: getModelResponsesApiCompactThreshold("gpt-5.6-terra") ?? null,
      gpt56Luna: getModelResponsesApiCompactThreshold("gpt-5.6-luna") ?? null,
    }).toEqual({
      gpt54: 123456,
      gpt55: 217600,
      gpt56Sol: null,
      gpt56Terra: null,
      gpt56Luna: null,
    })
  })

  test("allows codex to be configured in config.providers", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {
      providers: {
        codex: {
          type: "openai-responses",
          authType: "oauth2",
          baseUrl: "https://chatgpt.com/backend-api",
        },
      },
    })

    expect(getProviderConfig("codex")).toMatchObject({
      name: "codex",
      type: "openai-responses",
      authType: "oauth2",
      baseUrl: "https://chatgpt.com/backend-api",
      apiKey: "",
    })
  })

  test("keeps copilot reserved for config.providers", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {
      providers: {
        copilot: {
          type: "openai-compatible",
          baseUrl: "https://example.com",
          apiKey: "provider-key",
        },
      },
    })

    expect(getProviderConfig("copilot")).toBeNull()
  })

  test("requires apiKey for non-codex oauth2 providers", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {
      providers: {
        custom: {
          type: "openai-responses",
          authType: "oauth2",
          baseUrl: "https://example.com",
        },
      },
    })

    expect(getProviderConfig("custom")).toBeNull()
  })

  test("returns commentary prompt for gpt-5.3+ models by default", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {})

    expect({
      codex: getExtraPromptForModel("gpt-5.3-codex").length > 0,
      gpt54: getExtraPromptForModel("gpt-5.4").length > 0,
      gpt55: getExtraPromptForModel("gpt-5.5").length > 0,
      gpt6: getExtraPromptForModel("gpt-6").length > 0,
      gpt52: getExtraPromptForModel("gpt-5.2").length > 0,
      unknown: getExtraPromptForModel("gpt-test"),
    }).toEqual({
      codex: true,
      gpt54: true,
      gpt55: true,
      gpt6: true,
      gpt52: false,
      unknown: "",
    })
  })

  test("returns xhigh reasoning effort for gpt-5.3+ models by default", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {})

    expect({
      codex: getReasoningEffortForModel("gpt-5.3-codex"),
      gpt54: getReasoningEffortForModel("gpt-5.4"),
      gpt55: getReasoningEffortForModel("gpt-5.5"),
      gpt6: getReasoningEffortForModel("gpt-6"),
      gpt52: getReasoningEffortForModel("gpt-5.2"),
      unknown: getReasoningEffortForModel("gpt-test"),
    }).toEqual({
      codex: "xhigh",
      gpt54: "xhigh",
      gpt55: "xhigh",
      gpt6: "xhigh",
      gpt52: "high",
      unknown: "high",
    })
  })

  test("user extraPrompts override takes priority over fallback", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {
      extraPrompts: {
        "gpt-5.4": "custom prompt",
      },
    })

    expect({
      gpt54: getExtraPromptForModel("gpt-5.4"),
      gpt55HasPrompt: getExtraPromptForModel("gpt-5.5").length > 0,
    }).toEqual({
      gpt54: "custom prompt",
      gpt55HasPrompt: true,
    })
  })

  test("user modelReasoningEfforts override takes priority over fallback", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {
      modelReasoningEfforts: {
        "gpt-5.4": "medium",
      },
    })

    expect({
      gpt54: getReasoningEffortForModel("gpt-5.4"),
      gpt55: getReasoningEffortForModel("gpt-5.5"),
    }).toEqual({
      gpt54: "medium",
      gpt55: "xhigh",
    })
  })

  test("does not persist gpt-5.3+ extraPrompts in config file", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {})

    mergeConfigWithDefaults()

    const writtenConfig = readConfigFile(configPath)
    expect(writtenConfig.extraPrompts).toBeDefined()
    expect(writtenConfig.extraPrompts).toEqual({})
  })

  test("does not persist gpt-5.3+ modelReasoningEfforts in config file", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {})

    mergeConfigWithDefaults()

    expect(readConfigFile(configPath).modelReasoningEfforts).toEqual({})
  })
})
