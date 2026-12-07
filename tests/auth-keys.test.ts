import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import consola from "consola"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { runAuthKeys } from "~/auth"
import { getMissingApiKeysMessage } from "~/lib/auth/request-auth"
import { invalidateConfigCache } from "@copilot-api/runtime/config"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"

interface ConfigFileShape {
  auth?: {
    apiKeys?: Array<string>
    apiKeyConfigs?: Array<{
      id: string
      key: string
      name?: string
      enabled?: boolean
      quota?: { period: "lifetime"; amount: number }
    }>
    adminApiKey?: string
  }
  providers?: Record<string, unknown>
  modelMappings?: Record<string, string>
}

const originalPaths = { ...PATHS }
const tempDirs: Array<string> = []
let infoMessages: Array<string> = []
let successMessages: Array<string> = []

function createTempConfigDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "copilot-api-auth-keys-"),
  )
  tempDirs.push(tempDir)
  reconfigurePaths({ homeDir: tempDir, oauthApp: "", enterpriseUrl: "" })
  invalidateConfigCache()
  return tempDir
}

function configPathFor(tempDir: string): string {
  return path.join(tempDir, "config.json")
}

function writeConfigFile(tempDir: string, config: ConfigFileShape): void {
  fs.writeFileSync(
    configPathFor(tempDir),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  )
  invalidateConfigCache()
}

function readConfigFile(tempDir: string): ConfigFileShape {
  return JSON.parse(
    fs.readFileSync(configPathFor(tempDir), "utf8"),
  ) as ConfigFileShape
}

async function invokeAuthKeys(
  options: Parameters<typeof runAuthKeys>[0] = {},
): Promise<{ output: string }> {
  infoMessages = []
  successMessages = []
  await runAuthKeys(options)
  return { output: [...infoMessages, ...successMessages].join("\n") }
}

beforeEach(() => {
  infoMessages = []
  successMessages = []
  spyOn(consola, "info").mockImplementation(
    Object.assign(
      (...args: Array<unknown>) => {
        infoMessages.push(args.map(String).join(" "))
      },
      { raw: () => {} },
    ),
  )
  spyOn(consola, "success").mockImplementation(
    Object.assign(
      (...args: Array<unknown>) => {
        successMessages.push(args.map(String).join(" "))
      },
      { raw: () => {} },
    ),
  )
})

afterEach(() => {
  mock.restore()
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("auth keys CLI", () => {
  test("adds an API key and preserves other config fields", async () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {
      auth: { adminApiKey: "existing-admin-key" },
      providers: { example: { apiKey: "provider-key" } },
      modelMappings: { old: "new" },
    })

    await invokeAuthKeys({ add: " key-1 " })

    const config = readConfigFile(tempDir)
    expect(config.auth?.apiKeyConfigs?.map((key) => key.key)).toEqual(["key-1"])
    expect(config.auth?.adminApiKey).toBe("existing-admin-key")
    expect(config.providers).toEqual({ example: { apiKey: "provider-key" } })
    expect(config.modelMappings).toEqual({
      "codex-auto-review": "codex/codex-auto-review",
      "gpt-reserve": "codex/gpt-reserve",
      old: "new",
    })
  })

  test("does not duplicate an existing key", async () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, { auth: { apiKeys: ["key-1"] } })

    const result = await invokeAuthKeys({ add: "key-1" })

    expect(result.output).toContain("already configured")
    expect(
      readConfigFile(tempDir).auth?.apiKeyConfigs?.map((key) => key.key),
    ).toEqual(["key-1"])
  })

  test("removes an API key", async () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, { auth: { apiKeys: ["key-1", "key-2"] } })

    await invokeAuthKeys({ remove: "key-1" })

    expect(
      readConfigFile(tempDir).auth?.apiKeyConfigs?.map((key) => key.key),
    ).toEqual(["key-2"])
  })

  test("lists configured API keys", async () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, { auth: { apiKeys: ["key-1", "key-2"] } })

    const result = await invokeAuthKeys({ list: true })

    expect(result.output).toContain("key-1")
    expect(result.output).toContain("key-2")
  })

  test("lists a hint when no keys are configured", async () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {})

    const result = await invokeAuthKeys()

    expect(result.output).toContain("No API keys configured")
  })

  test("clears all keys", async () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, { auth: { apiKeys: ["key-1", "key-2"] } })

    await invokeAuthKeys({ clear: true })

    expect(
      readConfigFile(tempDir).auth?.apiKeyConfigs?.map((key) => key.key),
    ).toEqual([])
  })

  test("rejects combining multiple operations", async () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {})

    let message = ""
    try {
      await invokeAuthKeys({ add: "key-1", clear: true })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain("only one")
  })

  test("rejects adding an empty key", async () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {})

    let message = ""
    try {
      await invokeAuthKeys({ add: "  " })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain("non-empty")
  })
})

describe("missing API keys startup warning", () => {
  test("returns a message when no API keys are configured", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {})
    expect(getMissingApiKeysMessage() !== null).toBe(true)
  })

  test("returns no message when API keys are configured", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, { auth: { apiKeys: ["key-1"] } })
    expect(getMissingApiKeysMessage() !== null).toBe(false)
  })
})

describe("API key migration and legacy CLI", () => {
  test("keeps policies when adding and removing keys and leaves old JSON untouched", async () => {
    const tempDir = createTempConfigDir()
    const policy = {
      id: "existing",
      key: "managed",
      name: "Named",
      enabled: false,
      quota: { period: "lifetime" as const, amount: 100 },
    }
    writeConfigFile(tempDir, {
      auth: { apiKeys: ["ignored-old"], apiKeyConfigs: [policy] },
    })

    await invokeAuthKeys({ add: "new" })
    const added = readConfigFile(tempDir)
    expect(added.auth?.apiKeys).toEqual(["ignored-old"])
    expect(
      added.auth?.apiKeyConfigs?.find((key) => key.id === "existing"),
    ).toEqual(policy)
    expect((await invokeAuthKeys({ list: true })).output).not.toContain(
      "ignored-old",
    )

    await invokeAuthKeys({ remove: "new" })
    expect(readConfigFile(tempDir).auth?.apiKeyConfigs).toEqual([policy])

    await invokeAuthKeys({ clear: true })
    expect(readConfigFile(tempDir).auth?.apiKeyConfigs).toEqual([])
    expect(readConfigFile(tempDir).auth?.apiKeys).toEqual(["ignored-old"])
    expect((await invokeAuthKeys({ list: true })).output).not.toContain(
      "ignored-old",
    )
  })
})
