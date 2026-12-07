import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  getConfig,
  invalidateConfigCache,
  mergeConfigWithDefaults,
} from "@copilot-api/runtime/config"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"

interface ConfigFileShape {
  auth?: {
    apiKeys?: Array<string>
    adminApiKey?: string
  }
}

const originalPaths = { ...PATHS }
const tempDirs: Array<string> = []
const corruptConfigContent = '{ "auth": { "apiKeys": ["regular-key"] },'

function createTempConfigDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "copilot-api-corrupt-config-"),
  )
  tempDirs.push(tempDir)
  reconfigurePaths({ homeDir: tempDir, oauthApp: "", enterpriseUrl: "" })
  invalidateConfigCache()
  return tempDir
}

function writeCorruptConfigFile(tempDir: string): string {
  const configPath = path.join(tempDir, "config.json")
  fs.writeFileSync(configPath, corruptConfigContent, "utf8")
  invalidateConfigCache()
  return configPath
}

afterEach(() => {
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  while (tempDirs.length > 0) {
    const tempDir = tempDirs.pop()!
    const configPath = path.join(tempDir, "config.json")
    try {
      fs.chmodSync(configPath, 0o600)
    } catch {
      // The config file may not exist for tests that only exercise creation.
    }
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

describe("corrupt config file", () => {
  test("refuses to merge defaults and preserves the corrupt config on disk", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeCorruptConfigFile(tempDir)

    expect(() => mergeConfigWithDefaults()).toThrow(
      `Config file is not valid JSON: ${configPath}`,
    )
    expect(fs.readFileSync(configPath, "utf8")).toBe(corruptConfigContent)
  })

  test("getConfig fails closed instead of falling back to the default config", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeCorruptConfigFile(tempDir)

    expect(() => getConfig()).toThrow("Config file is not valid JSON")
    expect(fs.readFileSync(configPath, "utf8")).toBe(corruptConfigContent)
  })

  test.skipIf(process.platform === "win32")(
    "does not overwrite an unreadable config file",
    () => {
      const tempDir = createTempConfigDir()
      const configPath = path.join(tempDir, "config.json")
      const sentinelConfig = '{"auth":{"apiKeys":["preserve-me"]}}\n'
      fs.writeFileSync(configPath, sentinelConfig, "utf8")
      fs.chmodSync(configPath, 0o200)
      invalidateConfigCache()

      expect(() => getConfig()).toThrow(/EACCES/)
      fs.chmodSync(configPath, 0o600)
      expect(fs.readFileSync(configPath, "utf8")).toBe(sentinelConfig)
    },
  )

  test("still generates a fresh config when the file is missing", () => {
    const tempDir = createTempConfigDir()

    mergeConfigWithDefaults()

    const config = JSON.parse(
      fs.readFileSync(path.join(tempDir, "config.json"), "utf8"),
    ) as ConfigFileShape
    expect(typeof config.auth?.adminApiKey).toBe("string")
    expect(config.auth?.adminApiKey?.length).toBeGreaterThan(0)
  })

  test("still regenerates the default config when the file is empty", () => {
    const tempDir = createTempConfigDir()
    const configPath = path.join(tempDir, "config.json")
    fs.writeFileSync(configPath, "", "utf8")
    invalidateConfigCache()

    mergeConfigWithDefaults()

    const config = JSON.parse(
      fs.readFileSync(configPath, "utf8"),
    ) as ConfigFileShape
    expect(typeof config.auth?.adminApiKey).toBe("string")
  })
})
