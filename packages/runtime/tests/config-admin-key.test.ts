import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  invalidateConfigCache,
  mergeConfigWithDefaults,
  resolveMappedModel,
  setModelMappings,
} from "@copilot-api/runtime/config"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"

interface ConfigFileShape {
  auth?: {
    apiKeys?: Array<string>
    adminApiKey?: string
  }
  modelMappings?: Record<string, string>
}

const originalPaths = { ...PATHS }
const tempDirs: Array<string> = []

function createTempConfigDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "copilot-api-admin-key-"),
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
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("config admin api key", () => {
  test("merges default model mappings without replacing user entries", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      auth: { adminApiKey: "existing-admin-key" },
      modelMappings: {
        "codex-auto-review": "gpt-5.6-luna",
        custom: "provider/model",
      },
    })

    mergeConfigWithDefaults()
    expect(resolveMappedModel("codex-auto-review")).toBe("gpt-5.6-luna")
    expect(resolveMappedModel("gpt-reserve")).toBe("codex/gpt-reserve")
    expect(resolveMappedModel("custom")).toBe("provider/model")

    expect(readConfigFile(configPath).modelMappings).toEqual({
      "codex-auto-review": "gpt-5.6-luna",
      "gpt-reserve": "codex/gpt-reserve",
      custom: "provider/model",
    })
  })

  test("generates and persists an admin api key when missing", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      auth: {
        apiKeys: ["regular-key"],
      },
      modelMappings: {
        "claude-opus-4-7": "gpt-5-mini",
      },
    })

    mergeConfigWithDefaults()

    const config = readConfigFile(configPath)
    expect(config.auth?.apiKeys).toEqual(["regular-key"])
    expect(typeof config.auth?.adminApiKey).toBe("string")
    expect(config.auth?.adminApiKey?.length).toBeGreaterThan(0)
    expect(config.modelMappings).toEqual({
      "codex-auto-review": "codex/codex-auto-review",
      "gpt-reserve": "codex/gpt-reserve",
      "claude-opus-4-7": "gpt-5-mini",
    })
  })

  test("keeps an existing admin api key stable across startup merges", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      auth: {
        apiKeys: ["regular-key"],
        adminApiKey: "existing-admin-key",
      },
    })

    mergeConfigWithDefaults()

    const config = readConfigFile(configPath)
    expect(config.auth?.adminApiKey).toBe("existing-admin-key")
  })

  test("preserves the generated admin api key when model mappings are updated", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      auth: {
        apiKeys: ["regular-key"],
      },
    })

    mergeConfigWithDefaults()
    const generatedAdminApiKey = readConfigFile(configPath).auth?.adminApiKey

    invalidateConfigCache()
    mergeConfigWithDefaults()
    setModelMappings({ "claude-opus-4-7": "dash/qwen-plus" })

    const config = readConfigFile(configPath)
    expect(config.auth?.adminApiKey).toBe(generatedAdminApiKey)
    expect(config.modelMappings).toEqual({
      "codex-auto-review": "codex/codex-auto-review",
      "gpt-reserve": "codex/gpt-reserve",
      "claude-opus-4-7": "dash/qwen-plus",
    })
  })

  test("regenerates an admin api key if model mappings are saved after the key is removed", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      auth: {
        apiKeys: ["regular-key"],
      },
    })

    mergeConfigWithDefaults()
    const generatedAdminApiKey = readConfigFile(configPath).auth?.adminApiKey

    writeConfigFile(tempDir, {
      auth: {
        apiKeys: ["regular-key"],
      },
    })

    setModelMappings({ "claude-opus-4-7": "gpt-5-mini" })

    const config = readConfigFile(configPath)
    expect(config.auth?.adminApiKey).not.toBeUndefined()
    expect(config.auth?.adminApiKey?.length).toBeGreaterThan(0)
    expect(config.auth?.adminApiKey).not.toBe(generatedAdminApiKey)
    expect(config.modelMappings).toEqual({
      "codex-auto-review": "codex/codex-auto-review",
      "gpt-reserve": "codex/gpt-reserve",
      "claude-opus-4-7": "gpt-5-mini",
    })
  })
})
