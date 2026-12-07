import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  invalidateConfigCache,
  mergeConfigWithDefaults,
} from "@copilot-api/runtime/config"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"

interface StoredConfig {
  responsesTransport?: Record<string, number>
  upstreamTransport?: Record<string, number>
}

const originalPaths = { ...PATHS }
const tempDirs: Array<string> = []

function createTempConfigDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "copilot-api-transport-migration-"),
  )
  tempDirs.push(tempDir)
  reconfigurePaths({ homeDir: tempDir, oauthApp: "", enterpriseUrl: "" })
  invalidateConfigCache()
  return tempDir
}

function writeConfigFile(tempDir: string, transport: StoredConfig): string {
  const configPath = path.join(tempDir, "config.json")
  fs.writeFileSync(
    configPath,
    `${JSON.stringify(
      { auth: { adminApiKey: "existing-admin-key" }, ...transport },
      null,
      2,
    )}\n`,
    "utf8",
  )
  invalidateConfigCache()
  return configPath
}

function readStoredConfig(configPath: string): StoredConfig {
  return JSON.parse(fs.readFileSync(configPath, "utf8")) as StoredConfig
}

function runStartupMerge(): void {
  invalidateConfigCache()
  mergeConfigWithDefaults()
}

afterEach(() => {
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("upstreamTransport legacy key migration", () => {
  test("moves responsesTransport to upstreamTransport and drops the legacy key", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      responsesTransport: { streamInactivityTimeoutMs: 120_000 },
    })

    runStartupMerge()

    const stored = readStoredConfig(configPath)
    expect(stored.upstreamTransport?.streamInactivityTimeoutMs).toBe(120_000)
    expect(stored.upstreamTransport?.headersTimeoutMs).toBe(300_000)
    expect(stored).not.toHaveProperty("responsesTransport")
  })

  test("moves the legacy headersTimeoutMsV2 key to headersTimeoutMs", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      responsesTransport: { headersTimeoutMsV2: 60_000 },
    })

    runStartupMerge()

    const stored = readStoredConfig(configPath)
    expect(stored.upstreamTransport?.headersTimeoutMs).toBe(60_000)
    expect(stored.upstreamTransport).not.toHaveProperty("headersTimeoutMsV2")
    expect(stored).not.toHaveProperty("responsesTransport")
  })

  test("keeps upstreamTransport when a config already carries both keys", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      responsesTransport: { headersTimeoutMs: 15_000 },
      upstreamTransport: { headersTimeoutMs: 90_000 },
    })

    runStartupMerge()

    const stored = readStoredConfig(configPath)
    expect(stored.upstreamTransport?.headersTimeoutMs).toBe(90_000)
    expect(stored).not.toHaveProperty("responsesTransport")
  })

  test("leaves configs already on the new key untouched", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      upstreamTransport: { headersTimeoutMs: 45_000 },
    })

    runStartupMerge()

    const stored = readStoredConfig(configPath)
    expect(stored.upstreamTransport?.headersTimeoutMs).toBe(45_000)
  })
})
