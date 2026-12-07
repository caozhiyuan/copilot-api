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
import { fileURLToPath } from "node:url"

import { runAuthCodex, runAuthLogin } from "~/auth"
import {
  invalidateCodexRuntime,
  removeCodexAccount,
  stopCodexRefreshLoop,
} from "@copilot-api/runtime/auth/token"
import {
  getRawProviderConfig,
  invalidateConfigCache,
} from "@copilot-api/runtime/config"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"
import type { ProviderApiKeyStrategy } from "@copilot-api/core/types/config"

import { modelsDevCatalogFixture } from "@copilot-api/runtime/testing/models-dev-catalog"

interface ConfigFileShape {
  providers?: Record<
    string,
    {
      accountId?: string
      apiKey?: string
      apiKeyStrategy?: ProviderApiKeyStrategy
      authType?: string
      baseUrl?: string
      agentsModels?: Array<string>
      enabled?: boolean
      models?: Record<string, unknown>
      modelsDevProviderId?: string
      pricingCurrency?: string
      type?: string
    }
  >
}

interface PromptCall {
  message: string
  options: {
    default?: string
    initial?: string
    type?: string
  }
}

const cwd = fileURLToPath(new URL("../", import.meta.url))
const originalPaths = { ...PATHS }
const tempDirs: Array<string> = []
let infoMessages: Array<string> = []
let successMessages: Array<string> = []

function createTempDir(): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-auth-"))
  tempDirs.push(tempDir)
  stopCodexRefreshLoop()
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

function mockPrompts(answers: Array<string>): Array<PromptCall> {
  const remaining = [...answers]
  const calls: Array<PromptCall> = []
  spyOn(consola, "prompt").mockImplementation(((
    message: string,
    options?: PromptCall["options"],
  ) => {
    calls.push({ message, options: options ?? {} })
    return Promise.resolve(remaining.shift())
  }) as unknown as typeof consola.prompt)
  return calls
}

async function captureErrorMessage(
  fn: () => Promise<unknown>,
): Promise<string> {
  try {
    await fn()
    return "unexpected-success"
  } catch (error) {
    return (error instanceof Error ? error.message : String(error)).trim()
  }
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
  stopCodexRefreshLoop()
  invalidateCodexRuntime()
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("auth login validation", () => {
  test("rejects an unknown provider name before starting a login flow", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})

    const output = await captureErrorMessage(() =>
      runAuthLogin({ provider: "unknown", verbose: false, showToken: false }),
    )

    expect(output).toBe(
      "Unknown provider 'unknown'. Expected one of: copilot, codex, xai, opencode-go, kimi, deepseek, dashscope, openrouter, custom",
    )
  })

  test("configures deepseek from the quick provider template with defaults", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    const promptCalls = mockPrompts(["deepseek-key", "__default__", ""])

    await runAuthLogin({
      provider: "deepseek",
      verbose: false,
      showToken: false,
    })

    expect(promptCalls[2]).toMatchObject({
      message:
        "Enter provider baseUrl (default: https://api.deepseek.com/anthropic)",
      options: {
        default: "https://api.deepseek.com/anthropic",
        initial: "https://api.deepseek.com/anthropic",
        type: "text",
      },
    })
    expect(readConfigFile(tempDir).providers?.deepseek).toEqual({
      apiKey: "deepseek-key",
      baseUrl: "https://api.deepseek.com/anthropic",
      enabled: true,
      pricingCurrency: "CNY",
      type: "anthropic",
    })
  })

  test("masks quick provider apiKey input in an interactive terminal", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts(["__default__", ""])

    const writes: Array<string> = []
    const rawModes: Array<boolean> = []
    const stdinIsTTYDesc = Object.getOwnPropertyDescriptor(
      process.stdin,
      "isTTY",
    )
    const stdoutIsTTYDesc = Object.getOwnPropertyDescriptor(
      process.stdout,
      "isTTY",
    )
    const originalSetRawMode = Object.getOwnPropertyDescriptor(
      process.stdin,
      "setRawMode",
    )
    const originalResume = Object.getOwnPropertyDescriptor(
      process.stdin,
      "resume",
    )
    const originalPause = Object.getOwnPropertyDescriptor(
      process.stdin,
      "pause",
    )
    const originalWrite = Object.getOwnPropertyDescriptor(
      process.stdout,
      "write",
    )

    try {
      Object.defineProperty(process.stdin, "isTTY", {
        value: true,
        configurable: true,
      })
      Object.defineProperty(process.stdout, "isTTY", {
        value: true,
        configurable: true,
      })
      process.stdin.setRawMode = (enabled: boolean) => {
        rawModes.push(enabled)
        return process.stdin
      }
      process.stdin.resume = () => {
        queueMicrotask(() =>
          process.stdin.emit("data", Buffer.from("masked-key\r")),
        )
        return process.stdin
      }
      process.stdin.pause = () => process.stdin
      process.stdout.write = ((
        chunk: string | Uint8Array,
        encoding?: BufferEncoding | ((error?: Error | null) => void),
        callback?: (error?: Error | null) => void,
      ) => {
        writes.push(String(chunk))
        if (typeof encoding === "function") encoding()
        if (typeof callback === "function") callback()
        return true
      }) as typeof process.stdout.write

      await runAuthLogin({
        provider: "deepseek",
        verbose: false,
        showToken: false,
      })
    } finally {
      if (originalWrite)
        Object.defineProperty(process.stdout, "write", originalWrite)
      else Reflect.deleteProperty(process.stdout, "write")
      if (originalSetRawMode)
        Object.defineProperty(process.stdin, "setRawMode", originalSetRawMode)
      else Reflect.deleteProperty(process.stdin, "setRawMode")
      if (originalResume)
        Object.defineProperty(process.stdin, "resume", originalResume)
      else Reflect.deleteProperty(process.stdin, "resume")
      if (originalPause)
        Object.defineProperty(process.stdin, "pause", originalPause)
      else Reflect.deleteProperty(process.stdin, "pause")
      if (stdinIsTTYDesc)
        Object.defineProperty(process.stdin, "isTTY", stdinIsTTYDesc)
      else Reflect.deleteProperty(process.stdin, "isTTY")
      if (stdoutIsTTYDesc)
        Object.defineProperty(process.stdout, "isTTY", stdoutIsTTYDesc)
      else Reflect.deleteProperty(process.stdout, "isTTY")
    }

    const written = writes.join("")
    expect(rawModes).toEqual([true, false])
    expect(written).toContain("Enter deepseek apiKey: **********\n")
    expect(written).not.toContain("masked-key")
    expect(readConfigFile(tempDir).providers?.deepseek).toEqual({
      apiKey: "masked-key",
      baseUrl: "https://api.deepseek.com/anthropic",
      enabled: true,
      pricingCurrency: "CNY",
      type: "anthropic",
    })
  })

  test("configures deepseek with custom quick provider type and baseUrl", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts(["deepseek-key", "anthropic", "https://deepseek.example///"])

    await runAuthLogin({
      provider: "deepseek",
      verbose: false,
      showToken: false,
    })

    expect(readConfigFile(tempDir).providers?.deepseek).toEqual({
      apiKey: "deepseek-key",
      baseUrl: "https://deepseek.example",
      enabled: true,
      pricingCurrency: "CNY",
      type: "anthropic",
    })
  })

  test("configures dashscope from the quick provider template with defaults", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts(["dashscope-key", "__default__", ""])

    await runAuthLogin({
      provider: "dashscope",
      verbose: false,
      showToken: false,
    })

    expect(readConfigFile(tempDir).providers?.dashscope).toEqual({
      apiKey: "dashscope-key",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode",
      enabled: true,
      pricingCurrency: "CNY",
      type: "openai-compatible",
    })
  })

  test("configures dashscope with custom quick provider type and baseUrl", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts([
      "dashscope-key",
      "openai-responses",
      "https://dashscope.example/api///",
    ])

    await runAuthLogin({
      provider: "dashscope",
      verbose: false,
      showToken: false,
    })

    expect(readConfigFile(tempDir).providers?.dashscope).toEqual({
      apiKey: "dashscope-key",
      baseUrl: "https://dashscope.example/api",
      enabled: true,
      pricingCurrency: "CNY",
      type: "openai-responses",
    })
  })

  test("configures openrouter as an anthropic quick provider", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts(["openrouter-key", ""])

    await runAuthLogin({
      provider: "openrouter",
      verbose: false,
      showToken: false,
    })

    expect(readConfigFile(tempDir).providers?.openrouter).toEqual({
      apiKey: "openrouter-key",
      baseUrl: "https://openrouter.ai/api",
      enabled: true,
      pricingCurrency: "USD",
      type: "anthropic",
    })
  })

  test("configures openrouter with a custom baseUrl but fixed anthropic type", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts(["openrouter-key", "https://openrouter.example/api///"])

    await runAuthLogin({
      provider: "openrouter",
      verbose: false,
      showToken: false,
    })

    expect(readConfigFile(tempDir).providers?.openrouter).toEqual({
      apiKey: "openrouter-key",
      baseUrl: "https://openrouter.example/api",
      enabled: true,
      pricingCurrency: "USD",
      type: "anthropic",
    })
  })

  test("configures opencode-go as a fixed openai-compatible quick provider", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts(["opencode-key", ""])

    await runAuthLogin({
      provider: "opencode-go",
      verbose: false,
      showToken: false,
    })

    expect(readConfigFile(tempDir).providers?.["opencode-go"]).toEqual({
      apiKey: "opencode-key",
      baseUrl: "https://opencode.ai/inference/go",
      enabled: true,
      pricingCurrency: "USD",
      type: "openai-compatible",
    })
  })

  test("configures kimi with openai-compatible defaults and an editable type", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts(["kimi-key", "__default__", ""])

    await runAuthLogin({ provider: "kimi", verbose: false, showToken: false })

    expect(readConfigFile(tempDir).providers?.kimi).toEqual({
      apiKey: "kimi-key",
      baseUrl: "https://api.kimi.com/coding",
      enabled: true,
      pricingCurrency: "USD",
      type: "openai-compatible",
    })
  })

  test("configures opencode-go with a custom baseUrl but fixed openai-compatible type", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts(["opencode-key", "https://opencode.example/zen/go///"])

    await runAuthLogin({
      provider: "opencode-go",
      verbose: false,
      showToken: false,
    })

    expect(readConfigFile(tempDir).providers?.["opencode-go"]).toEqual({
      apiKey: "opencode-key",
      baseUrl: "https://opencode.example/zen/go",
      enabled: true,
      pricingCurrency: "USD",
      type: "openai-compatible",
    })
  })

  test("preserves quick provider routing and model settings when reconfiguring credentials", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: {
        dashscope: {
          apiKey: "old-key",
          apiKeyStrategy: "session-balanced",
          baseUrl: "https://old.example",
          agentsModels: [],
          enabled: true,
          models: {
            "qwen-plus": {
              temperature: 0.2,
            },
          },
          type: "openai-compatible",
        },
      },
    })
    mockPrompts(["new-key", "__default__", ""])

    await runAuthLogin({
      provider: "dashscope",
      verbose: false,
      showToken: false,
    })

    expect(readConfigFile(tempDir).providers?.dashscope).toEqual({
      apiKey: "new-key",
      apiKeyStrategy: "session-balanced",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode",
      agentsModels: [],
      enabled: true,
      models: {
        "qwen-plus": {
          temperature: 0.2,
        },
      },
      pricingCurrency: "CNY",
      type: "openai-compatible",
    })
  })

  test("configures a custom provider with the default auth type", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts([
      "manual",
      "dash",
      "openai-compatible",
      "https://dashscope.example///",
      "provider-key",
      "__default__",
    ])

    await runAuthLogin({ provider: "custom", verbose: false, showToken: false })

    expect(readConfigFile(tempDir).providers?.dash).toEqual({
      apiKey: "provider-key",
      baseUrl: "https://dashscope.example",
      enabled: true,
      type: "openai-compatible",
    })
  })

  test("configures a models.dev provider using the cached API URL and protocol", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    fs.writeFileSync(
      path.join(tempDir, "models-dev-api.json"),
      JSON.stringify({
        ...modelsDevCatalogFixture,
        example: {
          id: "example",
          name: "Example Provider",
          npm: "@ai-sdk/openai",
          api: "https://api.example.com/openai/v1",
          models: { answer: { id: "answer" } },
        },
      }),
    )
    mockPrompts([
      "models-dev",
      "exam",
      "example",
      "",
      "openai-responses",
      "",
      "provider-key",
      "__default__",
    ])

    await runAuthLogin({ provider: "custom", verbose: false, showToken: false })

    expect(readConfigFile(tempDir).providers?.example).toEqual({
      apiKey: "provider-key",
      baseUrl: "https://api.example.com/openai/v1",
      enabled: true,
      modelsDevProviderId: "example",
      type: "openai-responses",
    })
  })

  test("configures a custom provider selected from the provider prompt", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts([
      "custom",
      "manual",
      "claude",
      "anthropic",
      "https://api.anthropic.example",
      "provider-key",
      "x-api-key",
    ])

    await runAuthLogin({
      provider: undefined,
      verbose: false,
      showToken: false,
    })

    expect(readConfigFile(tempDir).providers?.claude).toEqual({
      apiKey: "provider-key",
      authType: "x-api-key",
      baseUrl: "https://api.anthropic.example",
      enabled: true,
      type: "anthropic",
    })
  })

  test.each(["__default__", "x-goog-api-key"])(
    "configures Google with %s auth from the CLI",
    async (authType) => {
      const tempDir = createTempDir()
      writeConfigFile(tempDir, {})
      mockPrompts([
        "manual",
        "google",
        "google",
        "https://generativelanguage.googleapis.com/v1beta",
        "google-key",
        authType,
      ])

      await runAuthLogin({
        provider: "custom",
        verbose: false,
        showToken: false,
      })

      expect(readConfigFile(tempDir).providers?.google).toEqual({
        apiKey: "google-key",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        enabled: true,
        type: "google",
        ...(authType !== "__default__" && { authType }),
      })
    },
  )

  test("writes the selected authorization auth type", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    mockPrompts([
      "manual",
      "responses",
      "openai-responses",
      "https://responses.example",
      "provider-key",
      "authorization",
    ])

    await runAuthLogin({ provider: "custom", verbose: false, showToken: false })

    expect(readConfigFile(tempDir).providers?.responses).toEqual({
      apiKey: "provider-key",
      authType: "authorization",
      baseUrl: "https://responses.example",
      enabled: true,
      type: "openai-responses",
    })
  })

  test("preserves custom provider model settings and Codex selection when reconfiguring credentials", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: {
        dash: {
          apiKey: "old-key",
          authType: "x-api-key",
          baseUrl: "https://old.example",
          agentsModels: ["qwen-plus"],
          enabled: true,
          models: {
            "qwen-plus": {
              temperature: 0.2,
            },
          },
          type: "anthropic",
        },
      },
    })
    mockPrompts([
      "manual",
      "dash",
      "openai-compatible",
      "https://new.example",
      "new-key",
      "__default__",
    ])

    await runAuthLogin({ provider: "custom", verbose: false, showToken: false })

    expect(readConfigFile(tempDir).providers?.dash).toEqual({
      apiKey: "new-key",
      baseUrl: "https://new.example",
      agentsModels: ["qwen-plus"],
      enabled: true,
      models: {
        "qwen-plus": {
          temperature: 0.2,
        },
      },
      type: "openai-compatible",
    })
  })

  test("rejects invalid custom provider inputs without writing provider config", async () => {
    const cases: Array<{ answers: Array<string>; message: string }> = [
      {
        answers: ["copilot"],
        message: "Provider name 'copilot' is reserved for a builtin provider",
      },
      {
        answers: ["codex"],
        message: "Provider name 'codex' is reserved for a builtin provider",
      },
      {
        answers: ["bad/name"],
        message:
          "Provider name must start with a letter or number and contain only letters, numbers, underscores, or hyphens",
      },
      {
        answers: ["dash", "unsupported"],
        message: "No provider type selected",
      },
      {
        answers: ["dash", "anthropic", "   "],
        message: "baseUrl must be a non-empty string",
      },
      {
        answers: ["dash", "anthropic", "https://example.com", "   "],
        message: "apiKey must be a non-empty string",
      },
      {
        answers: [
          "dash",
          "anthropic",
          "https://example.com",
          "provider-key",
          "oauth2",
        ],
        message: "No provider auth type selected",
      },
    ]

    for (const item of cases) {
      const tempDir = createTempDir()
      writeConfigFile(tempDir, {})
      mockPrompts(["manual", ...item.answers])

      const output = await captureErrorMessage(() =>
        runAuthLogin({ provider: "custom", verbose: false, showToken: false }),
      )

      expect(output).toBe(item.message)
      expect(readConfigFile(tempDir).providers).toBeUndefined()
    }
  })
})

describe("Codex account commands", () => {
  const codexAccounts = [
    {
      accessToken: "secret-access-one",
      refreshToken: "secret-refresh-one",
      expiresAt: 1,
      accountId: "acct_one",
      alias: "Work",
    },
    {
      accessToken: "secret-access-two",
      refreshToken: "secret-refresh-two",
      expiresAt: 2,
      accountId: "acct_two",
      alias: "Personal",
    },
  ]

  function writeCodexAccounts(
    tempDir: string,
    accounts: Array<(typeof codexAccounts)[number]> = codexAccounts,
  ): void {
    fs.writeFileSync(
      path.join(tempDir, "codex_credentials.json"),
      `${JSON.stringify({ version: 1, accounts }, null, 2)}\n`,
      "utf8",
    )
  }

  function readCodexAccountIds(tempDir: string): Array<string> {
    const store = JSON.parse(
      fs.readFileSync(path.join(tempDir, "codex_credentials.json"), "utf8"),
    ) as { accounts: Array<{ accountId: string }> }
    return store.accounts.map((account) => account.accountId)
  }

  test("lists Codex accounts without exposing credentials", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: { codex: { accountId: "acct_two" } },
    })
    writeCodexAccounts(tempDir)

    await runAuthCodex({ list: true })

    const serialized = JSON.stringify(infoMessages)
    expect(infoMessages).toContain("- Work (acct_one)")
    expect(infoMessages).toContain("* Personal (acct_two)")
    expect(serialized).not.toContain("secret-access")
    expect(serialized).not.toContain("secret-refresh")
  })

  test("selects a Codex account by case-insensitive alias", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: { codex: { accountId: "acct_two", enabled: true } },
    })
    writeCodexAccounts(tempDir)

    await runAuthCodex({ use: "work" })

    expect(getRawProviderConfig("codex")).toMatchObject({
      accountId: "acct_one",
      enabled: true,
      authType: "oauth2",
      baseUrl: "https://chatgpt.com/backend-api",
      type: "openai-responses",
    })
  })

  test("rejects an unknown Codex account without changing selection", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: { codex: { accountId: "acct_two", enabled: true } },
    })
    writeCodexAccounts(tempDir)

    const output = await captureErrorMessage(() =>
      runAuthCodex({ use: "missing" }),
    )

    expect(output).toBe("Codex account 'missing' was not found")
    expect(readConfigFile(tempDir).providers?.codex?.accountId).toBe("acct_two")
  })

  test("removes an unused Codex account by alias", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: { codex: { accountId: "acct_two", enabled: true } },
    })
    writeCodexAccounts(tempDir)

    await runAuthCodex({ remove: "work" })

    expect(successMessages).toEqual(["Removed Codex account Work (acct_one)"])
    expect(readCodexAccountIds(tempDir)).toEqual(["acct_two"])
    expect(readConfigFile(tempDir).providers?.codex?.accountId).toBe("acct_two")
  })

  test("keeps an account selected by another process after local config was cached", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: { codex: { accountId: "acct_one", enabled: true } },
    })
    writeCodexAccounts(tempDir)

    getRawProviderConfig("codex")

    const switchResult = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--eval",
        'const { selectCodexAccount } = await import("@copilot-api/runtime/auth/token"); await selectCodexAccount("acct_two");',
      ],
      cwd,
      env: {
        ...process.env,
        COPILOT_API_HOME: tempDir,
        COPILOT_API_OAUTH_APP: "",
        COPILOT_API_ENTERPRISE_URL: "",
      },
    })
    if (switchResult.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(switchResult.stderr))
    }

    const output = await captureErrorMessage(() =>
      removeCodexAccount("acct_two"),
    )

    expect(output).toBe(
      "Codex account 'acct_two' is currently in use; switch to another account before removing it",
    )
    expect(readCodexAccountIds(tempDir)).toEqual(["acct_one", "acct_two"])
    expect(readConfigFile(tempDir).providers?.codex?.accountId).toBe("acct_two")
    expect(
      fs.existsSync(path.join(tempDir, "codex_credentials.json.accounts.lock")),
    ).toBe(false)
  })

  test("rejects removing the Codex account that is in use", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {
      providers: { codex: { accountId: "acct_one", enabled: true } },
    })
    writeCodexAccounts(tempDir)

    const output = await captureErrorMessage(() =>
      runAuthCodex({ remove: "Work" }),
    )

    expect(output).toBe(
      "Codex account 'acct_one' is currently in use; switch to another account before removing it",
    )
    expect(readCodexAccountIds(tempDir)).toEqual(["acct_one", "acct_two"])
  })

  test("rejects removing the only stored Codex account", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    writeCodexAccounts(tempDir, [codexAccounts[0]])

    const output = await captureErrorMessage(() =>
      runAuthCodex({ remove: "acct_one" }),
    )

    expect(output).toBe(
      "Codex account 'acct_one' is currently in use; switch to another account before removing it",
    )
    expect(readCodexAccountIds(tempDir)).toEqual(["acct_one"])
  })

  test("rejects combining Codex account operations", async () => {
    const tempDir = createTempDir()
    writeConfigFile(tempDir, {})
    writeCodexAccounts(tempDir)

    const output = await captureErrorMessage(() =>
      runAuthCodex({ list: true, remove: "work" }),
    )

    expect(output).toBe(
      "Use only one of --list, --use, or --remove per invocation",
    )
  })
})
