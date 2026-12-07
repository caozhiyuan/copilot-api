import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  invalidateCodexRuntime,
  persistCodexCredentials,
  stopCodexRefreshLoop,
} from "@copilot-api/runtime/auth/token"
import {
  getRawProviderConfig,
  invalidateConfigCache,
  type ProviderConfig,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import { getConfig } from "@copilot-api/runtime/config/config-store"
import {
  getProviderConfig,
  listEnabledProviders,
} from "@copilot-api/runtime/config/provider-config"
import {
  isProviderAgentModelVisible,
  saveProviderManagementConfig,
} from "@copilot-api/runtime/config/provider-management"
import {
  ensureConfiguredProviderModelAlias,
  resolveConfiguredProviderModelAlias,
  resolveProviderConfig,
} from "~/lib/providers/provider-resolver"
import { state } from "@copilot-api/runtime/state"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"

interface CodexCredentialsShape {
  accessToken: string
  accountId: string
  expiresAt: number
  refreshToken: string
}

interface ConfigFileShape {
  providers?: Record<string, ProviderConfig>
}

const originalPaths = { ...PATHS }
const tempDirs: Array<string> = []

function createTempDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "copilot-api-resolver-"),
  )
  tempDirs.push(tempDir)
  invalidateCodexRuntime()
  reconfigurePaths({ homeDir: tempDir, oauthApp: "", enterpriseUrl: "" })
  invalidateConfigCache()
  return tempDir
}

function writeConfigFile(tempDir: string, config: ConfigFileShape): void {
  fs.writeFileSync(
    path.join(tempDir, "config.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  )
  invalidateConfigCache()
}

function readConfigFile(tempDir: string): ConfigFileShape {
  return JSON.parse(
    fs.readFileSync(path.join(tempDir, "config.json"), "utf8"),
  ) as ConfigFileShape
}

function writeCodexCredentials(
  tempDir: string,
  credentials: CodexCredentialsShape,
): void {
  fs.writeFileSync(
    path.join(tempDir, "codex_credentials.json"),
    `${JSON.stringify(credentials, null, 2)}\n`,
    "utf8",
  )
}

function writeCodexAccountStore(
  tempDir: string,
  accounts: Array<CodexCredentialsShape & { alias?: string }>,
): void {
  fs.writeFileSync(
    path.join(tempDir, "codex_credentials.json"),
    `${JSON.stringify({ version: 1, accounts }, null, 2)}\n`,
    "utf8",
  )
}

afterEach(() => {
  stopCodexRefreshLoop()
  invalidateCodexRuntime()
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  while (tempDirs.length > 0) {
    const tempDir = tempDirs.pop()
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

describe("provider resolver", () => {
  test("provider enablement controls all routing independently of Codex catalog visibility", () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: {
        dashscope: {
          type: "openai-compatible",
          baseUrl: "https://provider.example/v1",
          apiKey: "provider-key",
        },
      },
    })

    const before = getProviderConfig("dashscope") !== null
    saveProviderManagementConfig({
      providers: { dashscope: { enabled: false } },
    })
    const disabled =
      getProviderConfig("dashscope") === null
      && !listEnabledProviders().includes("dashscope")
    saveProviderManagementConfig({
      providers: { dashscope: { enabled: true, agentsModels: [] } },
    })

    expect({
      before,
      disabled,
      reenabled: getProviderConfig("dashscope") !== null,
      credentialsPreserved:
        getProviderConfig("dashscope")?.apiKey === "provider-key",
      codexVisible: isProviderAgentModelVisible(
        getConfig().providers?.dashscope,
        "model",
      ),
    }).toEqual({
      before: true,
      disabled: true,
      reenabled: true,
      credentialsPreserved: true,
      codexVisible: false,
    })
  })

  test("resolves codex from config.providers to the ChatGPT Codex backend", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: {
        codex: {
          type: "openai-responses",
          enabled: true,
          authType: "oauth2",
          baseUrl: "https://chatgpt.com/backend-api",
        },
      },
    })
    writeCodexCredentials(tempDir, {
      accessToken: "codex-access-token",
      accountId: "acct_test",
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: "codex-refresh-token",
    })

    expect(await resolveProviderConfig("codex")).toMatchObject({
      apiKey: "codex-access-token",
      authType: "oauth2",
      baseUrl: "https://chatgpt.com/backend-api",
      name: "codex",
      type: "openai-responses",
    })
  })

  test("returns null when codex provider is disabled", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: {
        codex: { enabled: false },
      },
    })

    expect(await resolveProviderConfig("codex")).toBeNull()
  })

  test("migrates legacy codex credentials into config.providers", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    writeCodexCredentials(tempDir, {
      accessToken: "codex-access-token",
      accountId: "acct_test",
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: "codex-refresh-token",
    })

    expect(await resolveProviderConfig("codex")).toMatchObject({
      apiKey: "codex-access-token",
      authType: "oauth2",
      baseUrl: "https://chatgpt.com/backend-api",
      name: "codex",
      type: "openai-responses",
    })
    expect(readConfigFile(tempDir).providers?.codex).toMatchObject({
      accountId: "acct_test",
      type: "openai-responses",
      authType: "oauth2",
      baseUrl: "https://chatgpt.com/backend-api",
    })
  })

  test("loads the Codex account selected in provider config", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: {
        codex: {
          accountId: "acct_two",
          type: "openai-responses",
          enabled: true,
          authType: "oauth2",
          baseUrl: "https://chatgpt.com/backend-api",
        },
      },
    })
    writeCodexAccountStore(tempDir, [
      {
        accessToken: "first-access-token",
        accountId: "acct_one",
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: "first-refresh-token",
      },
      {
        accessToken: "second-access-token",
        accountId: "acct_two",
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: "second-refresh-token",
      },
    ])

    const config = await resolveProviderConfig("codex")
    expect({
      apiKey: config?.apiKey,
      accountId: state.codexAccountId,
    }).toEqual({
      apiKey: "second-access-token",
      accountId: "acct_two",
    })
  })

  test("requires an explicit selection when multiple Codex accounts exist", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: {
        codex: {
          type: "openai-responses",
          enabled: true,
          authType: "oauth2",
          baseUrl: "https://chatgpt.com/backend-api",
        },
      },
    })
    writeCodexAccountStore(tempDir, [
      {
        accessToken: "first-access-token",
        accountId: "acct_one",
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: "first-refresh-token",
      },
      {
        accessToken: "second-access-token",
        accountId: "acct_two",
        expiresAt: Date.now() + 60 * 60 * 1000,
        refreshToken: "second-refresh-token",
      },
    ])

    let message = ""
    try {
      await resolveProviderConfig("codex")
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain(
      "Multiple Codex accounts found but no account is selected",
    )
  })

  test("preserves a disabled codex provider when credentials are persisted", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: {
        codex: {
          type: "openai-responses",
          enabled: false,
          authType: "oauth2",
          baseUrl: "https://chatgpt.com/backend-api",
        },
      },
    })

    await persistCodexCredentials({
      accessToken: "codex-access-token",
      accountId: "acct_test",
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshToken: "codex-refresh-token",
    })

    expect(getRawProviderConfig("codex")).toMatchObject({
      type: "openai-responses",
      enabled: false,
      authType: "oauth2",
      baseUrl: "https://chatgpt.com/backend-api",
    })
  })

  test("resolves azure-entra providers with an Azure access token", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: {
        foundry: {
          type: "openai-compatible",
          authType: "azure-entra",
          baseUrl: "https://example.openai.azure.com/openai",
        },
      },
    })

    expect(
      await resolveProviderConfig("foundry", () =>
        Promise.resolve("entra-access-token"),
      ),
    ).toMatchObject({
      apiKey: "entra-access-token",
      authType: "azure-entra",
      baseUrl: "https://example.openai.azure.com/openai",
      name: "foundry",
      type: "openai-compatible",
    })
  })
})

describe("configured provider/model alias helpers", () => {
  const configuredResolver = () => Promise.resolve({} as ResolvedProviderConfig)
  const missingResolver = () => Promise.resolve(null)

  test("returns null without calling the resolver for plain model ids", async () => {
    let calls = 0
    const countingResolver = (_providerName: string) => {
      calls += 1
      return Promise.resolve(null)
    }

    expect(
      await resolveConfiguredProviderModelAlias("gpt-5-mini", countingResolver),
    ).toBeNull()
    expect(
      await ensureConfiguredProviderModelAlias(null, countingResolver),
    ).toBeNull()
    expect(calls).toBe(0)
  })

  test("returns the alias when the provider is configured", async () => {
    expect(
      await resolveConfiguredProviderModelAlias(
        "dash/qwen-plus",
        configuredResolver,
      ),
    ).toEqual({ provider: "dash", model: "qwen-plus" })
  })

  test("returns null when the provider is not configured", async () => {
    expect(
      await resolveConfiguredProviderModelAlias(
        "contoso/glm-5.2",
        missingResolver,
      ),
    ).toBeNull()
    expect(
      await ensureConfiguredProviderModelAlias(
        { provider: "contoso", model: "family/glm-5.2" },
        missingResolver,
      ),
    ).toBeNull()
  })
})
