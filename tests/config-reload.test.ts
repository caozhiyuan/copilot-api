import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
  type Mock,
} from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  getConfig,
  invalidateConfigCache,
  reloadConfig,
  writeConfigToDisk,
  type AppConfig,
} from "@copilot-api/runtime/config/config-store"
import { getClaudeAutoModel } from "@copilot-api/runtime/config/model-policy"
import { reloadServerConfig } from "~/services/config-reload"
import * as configModule from "@copilot-api/runtime/config"
import * as credentials from "@copilot-api/runtime/auth/credential-store"
import {
  getCopilotAccounts,
  saveCopilotAccount,
} from "@copilot-api/runtime/auth/copilot-accounts"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { state, type State } from "@copilot-api/runtime/state"
import * as tokens from "@copilot-api/runtime/auth/token"
import type { CodexCredentials } from "@copilot-api/runtime/auth/oauth/codex"
import * as models from "~/services/copilot/models-cache"
import * as copilotModels from "~/services/copilot/get-models"
import * as githubUser from "@copilot-api/runtime/auth/github/get-user"
import * as vscode from "~/services/vscode-env"
import { createServer } from "~/server"
import { type GetCopilotTokenResponse } from "@copilot-api/runtime/auth/github/get-copilot-token"
import * as copilotToken from "@copilot-api/runtime/auth/github/get-copilot-token"
import * as copilotUsage from "@copilot-api/runtime/auth/github/get-copilot-usage"

const originalPaths = { ...PATHS }
const setupCopilotToken = tokens.setupCopilotToken
const stopCopilotRefreshLoop = tokens.stopCopilotRefreshLoop
let tempDir: string
let originalState: State
let setupCopilotTokenMock: Mock<typeof tokens.setupCopilotToken>
let stopModelsRefreshLoopMock: Mock<typeof models.stopModelsRefreshLoop>

function saveConfig(overrides: AppConfig = {}): void {
  writeConfigToDisk({
    auth: { apiKeys: ["old-api"], adminApiKey: "old-admin" },
    providers: { "github-copilot": { enabled: false } },
    ...overrides,
  })
}

function createCodexCredentials(accountId: string): CodexCredentials {
  return {
    accountId,
    accessToken: `access-${accountId}`,
    refreshToken: `refresh-${accountId}`,
    expiresAt: 0,
  }
}

beforeEach(() => {
  originalState = { ...state }
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-config-reload-"))
  PATHS.APP_DIR = tempDir
  PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
  PATHS.GITHUB_TOKEN_PATH = path.join(tempDir, "github_token")
  saveConfig()
  reloadConfig()
  spyOn(configModule, "getRawProviderConfig").mockImplementation(
    (providerName) => getConfig().providers?.[providerName] ?? null,
  )
  state.githubToken = undefined
  state.githubTokenSource = undefined
  state.copilotToken = undefined
  state.models = undefined
  spyOn(credentials, "readGitHubTokenFromEnv").mockReturnValue(undefined)
  spyOn(credentials, "readGitHubToken").mockResolvedValue("saved-github-token")
  spyOn(tokens, "stopCopilotRefreshLoop").mockImplementation(() => {})
  spyOn(tokens, "stopCodexRefreshLoop").mockImplementation(() => {})
  spyOn(tokens, "logUser").mockImplementation((_deps, runtime = state) => {
    runtime.userName =
      runtime.githubToken === "changed-token" ? "work-user" : "test-user"
    runtime.tokenBasedBilling = runtime.userName === "work-user"
    runtime.accountType =
      runtime.userName === "work-user" ? "enterprise" : "individual"
    return Promise.resolve()
  })
  setupCopilotTokenMock = spyOn(tokens, "setupCopilotToken").mockImplementation(
    (_deps, runtime = state) => {
      runtime.copilotToken = `copilot-${runtime.githubToken}`
      runtime.copilotApiUrl = `https://${runtime.accountType}.example`
      return Promise.resolve(undefined)
    },
  )
  spyOn(copilotModels, "getModels").mockResolvedValue({
    object: "list",
    data: [],
  })
  spyOn(models, "cacheModels").mockImplementation(
    (_fetcher, _interval, prepared) => {
      state.models = prepared
      return Promise.resolve()
    },
  )
  stopModelsRefreshLoopMock = spyOn(
    models,
    "stopModelsRefreshLoop",
  ).mockImplementation(() => {})
  spyOn(vscode, "cacheVSCodeVersion").mockResolvedValue(undefined)
  spyOn(vscode, "cacheMacMachineId").mockImplementation(() => {})
  spyOn(vscode, "cacheVsCodeSessionId").mockImplementation(() => {})
  spyOn(vscode, "cacheVsCodeDeviceId").mockResolvedValue(undefined)
})

afterEach(() => {
  mock.restore()
  for (const key of Object.keys(state)) Reflect.deleteProperty(state, key)
  Object.assign(state, originalState)
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe("running server config reload", () => {
  test("loads provider settings and API keys from the latest file", async () => {
    saveConfig({
      auth: { apiKeys: ["new-api"], adminApiKey: "new-admin" },
      providers: {
        "github-copilot": { enabled: false },
        codex: { enabled: false },
        custom: { enabled: true, apiKey: "new-key" },
      },
      useMessagesApi: false,
    })
    await reloadServerConfig()
    expect(getConfig().auth?.apiKeys).toEqual(["new-api"])
    expect(getConfig().providers?.custom?.apiKey).toBe("new-key")
    expect(getConfig().useMessagesApi).toBe(false)
    expect(tokens.stopCodexRefreshLoop).toHaveBeenCalledTimes(1)
    expect(tokens.stopCopilotRefreshLoop).toHaveBeenCalledTimes(1)
    expect(models.stopModelsRefreshLoop).toHaveBeenCalledTimes(1)
    expect(tokens.setupCopilotToken).not.toHaveBeenCalled()
  })

  test("keeps the last working config after invalid JSON and allows a retry", async () => {
    const previous = getConfig()
    fs.writeFileSync(PATHS.CONFIG_PATH, "{invalid json")
    const failure = await reloadServerConfig().catch((error: unknown) => error)
    expect(failure).toHaveProperty(
      "message",
      expect.stringContaining("not valid JSON"),
    )
    expect(getConfig()).toBe(previous)
    expect(fs.readFileSync(PATHS.CONFIG_PATH, "utf8")).toBe("{invalid json")
    saveConfig({ useMessagesApi: false })
    await reloadServerConfig()
    expect(getConfig().useMessagesApi).toBe(false)
  })

  test("initializes tokens and models when Copilot is enabled while running", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    expect(getClaudeAutoModel(true)).toBeUndefined()
    await reloadServerConfig()
    expect(state.githubToken).toBe("saved-github-token")
    expect(state.githubTokenSource).toBe("file")
    expect(state.copilotToken).toBe("copilot-saved-github-token")
    expect(state.models?.data).toEqual([])
    expect(tokens.logUser).toHaveBeenCalledTimes(1)
    expect(tokens.setupCopilotToken).toHaveBeenCalledTimes(1)
    expect(getClaudeAutoModel(true)).toBe("gpt-6-luna")
  })

  test("keeps established Copilot credentials on an ordinary config reload", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    await reloadServerConfig()
    await reloadServerConfig()
    expect(tokens.setupCopilotToken).toHaveBeenCalledTimes(1)
  })

  test("reloads changed GitHub credentials without restarting the process", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    await reloadServerConfig()
    spyOn(credentials, "readGitHubToken").mockResolvedValue("changed-token")
    await reloadServerConfig()
    expect(state.githubToken).toBe("changed-token")
    expect(state.copilotToken).toBe("copilot-changed-token")
  })

  test("preserves CLI token precedence over environment and saved tokens", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    state.githubTokenSource = "cli"
    state.githubToken = "cli-token"
    spyOn(credentials, "readGitHubTokenFromEnv").mockReturnValue("env-token")
    await reloadServerConfig()
    expect(state.githubToken).toBe("cli-token")
    expect(state.githubTokenSource).toBe("cli")
    expect(credentials.readGitHubToken).not.toHaveBeenCalled()
  })

  test("uses an environment token before the saved token", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    spyOn(credentials, "readGitHubTokenFromEnv").mockReturnValue("env-token")
    await reloadServerConfig()
    expect(state.githubToken).toBe("env-token")
    expect(state.githubTokenSource).toBe("env")
    expect(credentials.readGitHubToken).not.toHaveBeenCalled()
  })

  test("clears Copilot credentials when the saved token is removed", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    await reloadServerConfig()
    expect(getClaudeAutoModel(true)).toBe("gpt-6-luna")
    spyOn(credentials, "readGitHubToken").mockResolvedValue(null)
    await reloadServerConfig()
    expect(state.githubToken).toBeUndefined()
    expect(state.copilotToken).toBeUndefined()
    expect(state.models).toBeUndefined()
    expect(state.userName).toBeUndefined()
    expect(getClaudeAutoModel(true)).toBeUndefined()
    expect(models.stopModelsRefreshLoop).toHaveBeenCalledTimes(1)
  })

  test("allows a retry after Copilot initialization fails", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    spyOn(tokens, "logUser").mockRejectedValueOnce(
      new Error("upstream offline"),
    )
    const failure = await reloadServerConfig().catch((error: unknown) => error)
    expect(failure).toHaveProperty("message", "upstream offline")
    await reloadServerConfig()
    expect(state.copilotToken).toBe("copilot-saved-github-token")
  })

  test("keeps the working account and model cache if a replacement fails to initialize", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    await reloadServerConfig()
    expect(state.models).toBeDefined()

    const originalModels = state.models
    setupCopilotTokenMock.mockRejectedValueOnce(new Error("upstream offline"))
    spyOn(credentials, "readGitHubToken").mockResolvedValue("changed-token")

    const failure = await reloadServerConfig().catch((error: unknown) => error)
    expect(failure).toHaveProperty("message", "upstream offline")
    expect(stopModelsRefreshLoopMock).not.toHaveBeenCalled()
    expect(state.models).toBe(originalModels)
    expect(state.githubToken).toBe("saved-github-token")
    expect(state.copilotToken).toBe("copilot-saved-github-token")
    expect(state.copilotApiUrl).toBe("https://individual.example")
  })

  test("reinitializes Copilot after a failed re-enable with the same GitHub token", async () => {
    const enabled = { providers: { "github-copilot": { enabled: true } } }
    saveConfig(enabled)
    await reloadServerConfig()

    saveConfig()
    await reloadServerConfig()
    expect(stopModelsRefreshLoopMock).toHaveBeenCalledTimes(1)

    saveConfig(enabled)
    setupCopilotTokenMock.mockRejectedValueOnce(new Error("upstream offline"))
    const failure = await reloadServerConfig().catch((error: unknown) => error)
    expect(failure).toHaveProperty("message", "upstream offline")

    await reloadServerConfig()
    expect(setupCopilotTokenMock).toHaveBeenCalledTimes(3)
    expect(models.cacheModels).toHaveBeenCalledTimes(2)
    expect(state.copilotToken).toBe("copilot-saved-github-token")
  })

  test("validates the selected account before persisting or publishing an admin switch", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    spyOn(copilotUsage, "getCopilotUsage").mockResolvedValue({
      copilot_plan: "individual",
    } as Awaited<ReturnType<typeof copilotUsage.getCopilotUsage>>)
    spyOn(copilotToken, "getCopilotToken").mockResolvedValue({
      token: "copilot-credential",
      expires_at: 0,
      refresh_in: 1800,
    })
    spyOn(githubUser, "getGitHubUser")
      .mockResolvedValueOnce({ id: 11, login: "personal" })
      .mockResolvedValueOnce({ id: 22, login: "work" })
    await saveCopilotAccount("saved-github-token")
    await saveCopilotAccount("changed-token")
    await reloadServerConfig()

    const app = createServer()
    const switchAccount = (key = "old-admin") =>
      app.request("/admin/config/reload", {
        method: "POST",
        headers: { "x-api-key": key, "content-type": "application/json" },
        body: JSON.stringify({ copilotAccountId: "22" }),
      })
    expect((await switchAccount("old-api")).status).toBe(401)
    const started = Promise.withResolvers<State>()
    const candidateModels =
      Promise.withResolvers<
        Awaited<ReturnType<typeof copilotModels.getModels>>
      >()
    spyOn(copilotModels, "getModels").mockImplementationOnce(
      (runtime = state) => {
        started.resolve(runtime)
        return candidateModels.promise
      },
    )
    const pending = switchAccount()
    expect(await started.promise).toMatchObject({
      githubToken: "changed-token",
      copilotToken: "copilot-changed-token",
      copilotApiUrl: "https://enterprise.example",
    })
    expect(state.githubToken).toBe("saved-github-token")
    expect(
      (await getCopilotAccounts()).find((account) => account.active)?.accountId,
    ).toBe("11")
    candidateModels.reject(new Error("cannot fetch new models"))
    expect((await pending).status).toBe(500)
    expect(state.userName).toBe("test-user")
    expect(
      (await getCopilotAccounts()).find((account) => account.active)?.accountId,
    ).toBe("11")

    expect((await switchAccount()).status).toBe(200)
    expect(state).toMatchObject({
      userName: "work-user",
      copilotToken: "copilot-changed-token",
      copilotApiUrl: "https://enterprise.example",
      accountType: "enterprise",
      tokenBasedBilling: true,
    })
    expect(
      (await getCopilotAccounts()).find((account) => account.active)?.accountId,
    ).toBe("22")
    expect(tokens.stopCodexRefreshLoop).toHaveBeenCalledTimes(1)
  })

  test("serializes reloads instead of losing config changes during initialization", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    const initializing = Promise.withResolvers<void>()
    spyOn(tokens, "logUser").mockImplementationOnce(() => initializing.promise)
    const first = reloadServerConfig()
    await Promise.resolve()
    await Promise.resolve()
    saveConfig({ useMessagesApi: false })
    const second = reloadServerConfig()
    initializing.resolve()
    await Promise.all([first, second])
    expect(getConfig().useMessagesApi).toBe(false)
    expect(getConfig().providers?.["github-copilot"]?.enabled).toBe(false)
  })

  test("authenticates rotation with the old admin key and then uses the new keys", async () => {
    const app = createServer()
    saveConfig({ auth: { apiKeys: ["new-api"], adminApiKey: "new-admin" } })
    const reloaded = await app.request("/admin/config/reload", {
      method: "POST",
      headers: { "x-api-key": "old-admin" },
    })
    expect(reloaded.status).toBe(200)
    expect(await reloaded.json()).toEqual({
      configPath: PATHS.CONFIG_PATH,
      reloaded: true,
    })
    const oldAdmin = await app.request("/admin/config/model-mappings", {
      headers: { "x-api-key": "old-admin" },
    })
    expect(oldAdmin.status).toBe(401)
    const newAdmin = await app.request("/admin/config/model-mappings", {
      headers: { "x-api-key": "new-admin" },
    })
    expect(newAdmin.status).toBe(200)
    const oldApi = await app.request("/unknown", {
      headers: { "x-api-key": "old-api" },
    })
    expect(oldApi.status).toBe(401)
    const newApi = await app.request("/unknown", {
      headers: { "x-api-key": "new-api" },
    })
    expect(newApi.status).toBe(404)
  })

  test("rejects unauthenticated and ordinary API keys on the reload endpoint", async () => {
    const app = createServer()
    const unauthenticated = await app.request("/admin/config/reload", {
      method: "POST",
    })
    expect(unauthenticated.status).toBe(401)
    const ordinaryKey = await app.request("/admin/config/reload", {
      method: "POST",
      headers: { "x-api-key": "old-api" },
    })
    expect(ordinaryKey.status).toBe(401)
  })

  test("regenerates an emptied admin key during reload", async () => {
    const app = createServer()
    saveConfig({ auth: { apiKeys: ["old-api"] } })
    const response = await app.request("/admin/config/reload", {
      method: "POST",
      headers: { "x-api-key": "old-admin" },
    })
    expect(response.status).toBe(200)
    expect(getConfig().auth?.adminApiKey).toMatch(/^[a-f0-9]{64}$/)
  })

  test("keeps a network listener authenticated after all regular keys are cleared", async () => {
    const app = createServer({ networkExposed: true })
    saveConfig({ auth: { apiKeys: [], adminApiKey: "old-admin" } })
    const response = await app.request("/admin/config/reload", {
      method: "POST",
      headers: { "x-api-key": "old-admin" },
    })
    expect(response.status).toBe(200)
    expect((await app.request("/unknown")).status).toBe(401)
  })

  test("does not apply a stale token after its refresh loop is stopped", async () => {
    saveConfig({ providers: { "github-copilot": { enabled: true } } })
    reloadConfig()
    const refreshing = Promise.withResolvers<GetCopilotTokenResponse>()
    const refreshStarted = Promise.withResolvers<void>()
    const initialToken: GetCopilotTokenResponse = {
      expires_at: 0,
      refresh_in: 0,
      token: "initial-token",
    }
    let fetchCount = 0
    await setupCopilotToken({
      getCopilotUsage: () => Promise.resolve(null),
      getCopilotToken: () => {
        fetchCount += 1
        if (fetchCount === 1) return Promise.resolve(initialToken)
        refreshStarted.resolve()
        return refreshing.promise
      },
    })
    try {
      await refreshStarted.promise
      stopCopilotRefreshLoop()
      refreshing.resolve({ ...initialToken, token: "stale-token" })
      await Promise.resolve()
      await Promise.resolve()
      expect(state.copilotToken).toBe("initial-token")
    } finally {
      stopCopilotRefreshLoop()
    }
  })

  test("stops the previous Codex refresh loop when the selected account changes", async () => {
    saveConfig({
      providers: {
        "github-copilot": { enabled: false },
        codex: { accountId: "account-a" },
      },
    })
    reloadConfig()
    saveConfig({
      providers: {
        "github-copilot": { enabled: false },
        codex: { accountId: "account-b" },
      },
    })
    await reloadServerConfig()
    expect(tokens.stopCodexRefreshLoop).toHaveBeenCalledTimes(1)
  })

  test("keeps Codex refresh attempts separate when accounts switch", async () => {
    const accountA = createCodexCredentials("account-a")
    const accountB = createCodexCredentials("account-b")
    const refreshingA = Promise.withResolvers<CodexCredentials>()
    const dependencies: tokens.CodexRefreshDependencies = {
      getCurrentCredentials: () => null,
      persistCodexCredentials: mock(() => Promise.resolve()),
      refreshCodexCredentials: mock((snapshot: CodexCredentials) =>
        snapshot.accountId === accountA.accountId ?
          refreshingA.promise
        : Promise.resolve({ ...snapshot, accessToken: "refreshed-b" }),
      ),
    }
    const first = tokens.refreshCodexCredentialsOnce(accountA, dependencies)
    expect(tokens.refreshCodexCredentialsOnce(accountA, dependencies)).toBe(
      first,
    )
    const second = await tokens.refreshCodexCredentialsOnce(
      accountB,
      dependencies,
    )
    refreshingA.resolve({ ...accountA, accessToken: "refreshed-a" })
    expect((await first).accountId).toBe("account-a")
    expect(second.accountId).toBe("account-b")
    expect(second.accessToken).toBe("refreshed-b")
    expect(dependencies.refreshCodexCredentials).toHaveBeenCalledTimes(2)
  })

  test("does not reuse another Codex account's rotated credentials", async () => {
    const accountB = createCodexCredentials("account-b")
    const dependencies: tokens.CodexRefreshDependencies = {
      getCurrentCredentials: () => ({
        ...createCodexCredentials("account-a"),
        expiresAt: Date.now() + 60_000,
      }),
      persistCodexCredentials: () => Promise.resolve(),
      refreshCodexCredentials: mock((snapshot: CodexCredentials) =>
        Promise.resolve({ ...snapshot, accessToken: "refreshed-b" }),
      ),
    }
    const result = await tokens.refreshCodexCredentialsOnce(
      accountB,
      dependencies,
    )
    expect(result.accountId).toBe("account-b")
    expect(dependencies.refreshCodexCredentials).toHaveBeenCalledWith(accountB)
  })

  test("keeps a failed Codex persistence retry isolated from other accounts", async () => {
    const accountA = createCodexCredentials("account-a")
    const accountB = createCodexCredentials("account-b")
    const dependenciesA: tokens.CodexRefreshDependencies = {
      getCurrentCredentials: () => null,
      persistCodexCredentials: mock(() =>
        Promise.resolve(),
      ).mockRejectedValueOnce(new Error("disk unavailable")),
      refreshCodexCredentials: mock(() =>
        Promise.resolve({ ...accountA, accessToken: "refreshed-a" }),
      ),
    }
    const failure = await tokens
      .refreshCodexCredentialsOnce(accountA, dependenciesA)
      .catch((error: unknown) => error)
    expect(failure).toHaveProperty("message", "disk unavailable")
    const resultB = await tokens.refreshCodexCredentialsOnce(accountB, {
      getCurrentCredentials: () => null,
      persistCodexCredentials: () => Promise.resolve(),
      refreshCodexCredentials: (snapshot) => Promise.resolve(snapshot),
    })
    expect(resultB.accountId).toBe("account-b")
    const retriedA = await tokens.refreshCodexCredentialsOnce(
      accountA,
      dependenciesA,
    )
    expect(retriedA.accessToken).toBe("refreshed-a")
    expect(dependenciesA.refreshCodexCredentials).toHaveBeenCalledTimes(1)
  })

  test("discards failed refresh persistence for a new sign-in without losing another account's retry", async () => {
    const accountA = createCodexCredentials("pending-signin-a")
    const accountB = createCodexCredentials("pending-signin-b")
    const createDependencies = (snapshot: CodexCredentials) => ({
      getCurrentCredentials: () => null,
      persistCodexCredentials: mock(() =>
        Promise.resolve(),
      ).mockRejectedValueOnce(new Error("disk unavailable")),
      refreshCodexCredentials: mock(() =>
        Promise.resolve({ ...snapshot, accessToken: "rotated-access" }),
      ),
    })
    const dependenciesA = createDependencies(accountA)
    const dependenciesB = createDependencies(accountB)
    for (const [snapshot, dependencies] of [
      [accountA, dependenciesA],
      [accountB, dependenciesB],
    ] as const) {
      const failure = await tokens
        .refreshCodexCredentialsOnce(snapshot, dependencies)
        .catch((error: unknown) => error)
      expect(failure).toHaveProperty("message", "disk unavailable")
    }
    spyOn(credentials, "writeCodexCredentials").mockResolvedValue(undefined)
    await tokens.persistCodexCredentials({
      ...accountA,
      accessToken: "new-signin-access",
    })
    await tokens.refreshCodexCredentialsOnce(accountA, dependenciesA)
    await tokens.refreshCodexCredentialsOnce(accountB, dependenciesB)
    expect(dependenciesA.refreshCodexCredentials).toHaveBeenCalledTimes(2)
    expect(dependenciesB.refreshCodexCredentials).toHaveBeenCalledTimes(1)
  })

  test("does not replace the active account when an old Codex refresh persists", async () => {
    saveConfig({
      providers: {
        "github-copilot": { enabled: false },
        codex: { accountId: "account-b" },
      },
    })
    reloadConfig()
    state.codexAccountId = "account-b"
    state.codexAccessToken = "active-b"
    spyOn(credentials, "writeCodexCredentials").mockResolvedValue(undefined)
    await tokens.persistCodexCredentials(createCodexCredentials("account-a"), {
      syncProvider: false,
      insertIfMissing: false,
    })
    expect(state.codexAccountId).toBe("account-b")
    expect(state.codexAccessToken).toBe("active-b")
    await tokens.persistCodexCredentials(createCodexCredentials("account-b"), {
      syncProvider: false,
      insertIfMissing: false,
    })
    expect(state.codexAccountId).toBe("account-b")
    expect(state.codexAccessToken).toBe("access-account-b")
  })
})
