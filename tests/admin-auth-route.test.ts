import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { Hono } from "hono"
import fs from "node:fs"
import { createServer as createHttpServer } from "node:http"
import os from "node:os"
import path from "node:path"

import {
  createOAuthLoginSessionManager,
  OAuthLoginSessionError,
} from "~/services/auth/oauth-login-session"
import {
  GITHUB_TOKEN_ENV,
  readCodexCredentials,
} from "@copilot-api/runtime/auth/credential-store"
import {
  CodexOAuthError,
  loginCodex,
  parseCodexAuthorizationInput,
} from "@copilot-api/runtime/auth/oauth/codex"
import { invalidateProviderOAuthRevision } from "@copilot-api/runtime/auth/provider-oauth-revision"
import {
  getRawProviderConfig,
  invalidateConfigCache,
  reloadConfig,
  type ProviderConfig,
} from "@copilot-api/runtime/config"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import { readXaiCredentials } from "@copilot-api/runtime/auth/xai-token"
import {
  configureProviderAuth,
  type ProviderAuthInput,
} from "@copilot-api/runtime/config/provider-auth"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import { state } from "@copilot-api/runtime/state"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { createAuthAdminRoutes } from "~/routes/admin/auth/route"
import { createServer } from "~/server"

const originalPaths = {
  APP_DIR: PATHS.APP_DIR,
  CONFIG_PATH: PATHS.CONFIG_PATH,
  GITHUB_TOKEN_PATH: PATHS.GITHUB_TOKEN_PATH,
  CODEX_CREDENTIAL_PATH: PATHS.CODEX_CREDENTIAL_PATH,
  XAI_CREDENTIAL_PATH: PATHS.XAI_CREDENTIAL_PATH,
}
const originalGitHubToken = state.githubToken
const originalGitHubTokenSource = state.githubTokenSource
const originalEnvGitHubToken = process.env[GITHUB_TOKEN_ENV]
const originalFetch = globalThis.fetch

let tempDir = ""

function writeConfig(config: Record<string, unknown>): void {
  fs.writeFileSync(PATHS.CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`)
  invalidateConfigCache()
  reloadConfig()
}

async function occupyCallbackPort(): Promise<() => Promise<void>> {
  const server = createHttpServer()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(1455, "127.0.0.1", resolve)
  })
  return () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
}

const fakeCodexAccessToken = `header.${Buffer.from(
  JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_manual_1" },
  }),
).toString("base64url")}.sig`

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-admin-auth-"))
  PATHS.APP_DIR = tempDir
  PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
  PATHS.GITHUB_TOKEN_PATH = path.join(tempDir, "github_token")
  PATHS.CODEX_CREDENTIAL_PATH = path.join(tempDir, "codex_credentials.json")
  PATHS.XAI_CREDENTIAL_PATH = path.join(tempDir, "xai_credentials.json")
  state.githubToken = undefined
  state.githubTokenSource = undefined
  delete process.env[GITHUB_TOKEN_ENV]
  invalidateConfigCache()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  PATHS.APP_DIR = originalPaths.APP_DIR
  PATHS.CONFIG_PATH = originalPaths.CONFIG_PATH
  PATHS.GITHUB_TOKEN_PATH = originalPaths.GITHUB_TOKEN_PATH
  PATHS.CODEX_CREDENTIAL_PATH = originalPaths.CODEX_CREDENTIAL_PATH
  PATHS.XAI_CREDENTIAL_PATH = originalPaths.XAI_CREDENTIAL_PATH
  state.githubToken = originalGitHubToken
  state.githubTokenSource = originalGitHubTokenSource
  if (originalEnvGitHubToken === undefined) {
    delete process.env[GITHUB_TOKEN_ENV]
  } else {
    process.env[GITHUB_TOKEN_ENV] = originalEnvGitHubToken
  }
  invalidateConfigCache()
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true })
    tempDir = ""
  }
})

describe("shared provider-auth helper", () => {
  test("restricts Azure auth to the Azure preset and replaces stored keys on Entra login", () => {
    const input = {
      provider: "custom",
      name: "my-azure",
      modelsDevProviderId: "azure",
      type: "openai-responses",
      baseUrl: "https://demo.openai.azure.com/openai",
    } as const
    let saved: ProviderConfig = {
      apiKey: "old",
      apiKeys: ["old", "old-2"],
      apiKeyStrategy: "failover",
      agentsModels: ["deployment"],
    }
    type CustomInput = Extract<ProviderAuthInput, { provider: "custom" }>
    const save = (patch: Partial<CustomInput>) =>
      configureProviderAuth(
        { ...input, ...patch },
        {
          getEnabledProviders: () => [input.name],
          getRawProviderConfig: () => saved,
          setProviderConfig: (_name, config) => {
            saved = config
            return saved
          },
        },
      )
    save({ authType: "azure-entra", apiKey: "ignored" })
    expect(saved).toMatchObject({
      authType: "azure-entra",
      baseUrl: input.baseUrl + "/v1",
      agentsModels: ["deployment"],
    })
    for (const key of ["apiKey", "apiKeys", "apiKeyStrategy"])
      expect(saved).not.toHaveProperty(key)
    save({
      baseUrl: "https://demo.services.ai.azure.com/openai/v1/",
      type: "anthropic",
    })
    expect(saved.baseUrl).toBe(
      "https://demo.services.ai.azure.com/anthropic/v1",
    )
    for (const baseUrl of [
      "http://demo.openai.azure.com",
      "https://demo.openai.azure.com.example.org",
      "https://demo.openai.azure.com@other.test",
      "https://demo.openai.azure.com/?q=key",
    ]) {
      expect(() => save({ baseUrl })).toThrow("Azure OpenAI URL")
    }
    expect(() => save({ type: "google" })).toThrow(
      "Unsupported Azure provider type",
    )
    expect(() => save({ authType: "x-api-key", apiKey: "ignored" })).toThrow(
      "Azure requires Microsoft Entra ID",
    )
    expect(() =>
      save({ modelsDevProviderId: "openai", authType: "azure-entra" }),
    ).toThrow("No provider auth type")
    expect(saved.authType).toBe("azure-entra")
  })

  test("configures quick and custom providers and validates bad inputs", () => {
    const written: Record<string, ProviderConfig> = {}
    const deps = {
      getEnabledProviders: () => Object.keys(written),
      getRawProviderConfig: () => null,
      setProviderConfig: (name: string, config: ProviderConfig) => {
        written[name] = config
        return config
      },
    }

    expect(
      configureProviderAuth(
        { provider: "deepseek", apiKey: "sk-a\nsk-b\nsk-a" },
        deps,
      ),
    ).toEqual({
      success: true,
      mode: "provider",
      providers: ["deepseek"],
    })
    expect(written.deepseek).toMatchObject({
      apiKey: "sk-a",
      apiKeys: ["sk-a", "sk-b"],
      enabled: true,
    })

    expect(
      configureProviderAuth(
        {
          provider: "custom",
          name: "my-provider",
          type: "openai-compatible",
          baseUrl: "https://api.example.com/v1/",
          apiKey: "sk-custom",
          authType: "x-api-key",
          modelsDevProviderId: "openai",
        },
        deps,
      ),
    ).toEqual({
      success: true,
      mode: "provider",
      providers: ["deepseek", "my-provider"],
    })

    expect(() =>
      configureProviderAuth(
        { provider: "unknown" as never, apiKey: "sk-1" },
        deps,
      ),
    ).toThrow("Unsupported provider")
    expect(() =>
      configureProviderAuth(
        {
          provider: "custom",
          name: "bad name!",
          type: "anthropic",
          baseUrl: "https://example.com",
          apiKey: "sk-1",
        },
        deps,
      ),
    ).toThrow("Provider name must start with a letter or number")
    expect(() =>
      configureProviderAuth(
        {
          provider: "custom",
          name: "",
          type: "anthropic",
          baseUrl: "https://example.com",
          apiKey: "sk-1",
        },
        deps,
      ),
    ).toThrow("Provider name must be a non-empty string")
    expect(() =>
      configureProviderAuth(
        {
          provider: "custom",
          name: "valid",
          type: "anthropic",
          baseUrl: 123 as never,
          apiKey: "sk-1",
        },
        deps,
      ),
    ).toThrow("baseUrl must be a non-empty string")
    expect(() =>
      configureProviderAuth(
        {
          provider: "deepseek",
          apiKey: 123 as never,
        },
        deps,
      ),
    ).toThrow("apiKey must be a non-empty string")
  })
})

describe("Codex manual callback racing", () => {
  test("accepts manual callback immediately while port 1455 is listening and releases port 1455", async () => {
    globalThis.fetch = Object.assign(
      mock(() =>
        Promise.resolve(
          Response.json({
            access_token: fakeCodexAccessToken,
            refresh_token: "rt-1",
            expires_in: 3600,
          }),
        ),
      ),
      { preconnect: () => {} },
    )

    const manual = Promise.withResolvers<string>()
    let authUrl = ""
    const loginPromise = loginCodex({
      manualCode: manual.promise,
      onAuth: (info) => {
        authUrl = info.url
        const stateParam = new URL(info.url).searchParams.get("state")!
        manual.resolve(
          `http://localhost:1455/auth/callback?code=manual-code&state=${stateParam}`,
        )
      },
      onPrompt: () => Promise.resolve(""),
    })

    const credentials = await loginPromise
    expect(authUrl).toContain("https://auth.openai.com/oauth/authorize")
    expect(credentials.accountId).toBe("acct_manual_1")

    // Port 1455 must be released right after manual completion.
    const release = await occupyCallbackPort()
    await release()
  })

  test("falls back to manual-only mode when port 1455 is occupied", async () => {
    globalThis.fetch = Object.assign(
      mock(() =>
        Promise.resolve(
          Response.json({
            access_token: fakeCodexAccessToken,
            refresh_token: "rt-2",
            expires_in: 3600,
          }),
        ),
      ),
      { preconnect: () => {} },
    )

    const release = await occupyCallbackPort()
    try {
      const manual = Promise.withResolvers<string>()
      const unavailable = mock(() => {
        manual.resolve("manual-only-code")
      })
      const credentials = await loginCodex({
        manualCode: manual.promise,
        onAuth: () => {},
        onPrompt: () => Promise.resolve(""),
        onCallbackListenerUnavailable: unavailable,
      })
      expect(unavailable).toHaveBeenCalledTimes(1)
      expect(credentials.accountId).toBe("acct_manual_1")
    } finally {
      await release()
    }
  })

  test("local port 1455 callback wins while manualCode is still pending and manual timeout reports configured minutes", async () => {
    globalThis.fetch = Object.assign(
      mock(() =>
        Promise.resolve(
          Response.json({
            access_token: fakeCodexAccessToken,
            refresh_token: "rt-local",
            expires_in: 3600,
          }),
        ),
      ),
      { preconnect: () => {} },
    )

    const neverManual = Promise.withResolvers<string>()
    const urlPublished = Promise.withResolvers<string>()
    const loginPromise = loginCodex({
      manualCode: neverManual.promise,
      onAuth: (info) => urlPublished.resolve(info.url),
      onPrompt: () => Promise.resolve(""),
    })

    const authUrl = new URL(await urlPublished.promise)
    const stateParam = authUrl.searchParams.get("state")!
    let callbackResponse: Response | undefined
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        callbackResponse = await originalFetch(
          `http://127.0.0.1:1455/auth/callback?code=local-wins&state=${stateParam}`,
        )
        break
      } catch {
        await Bun.sleep(5)
      }
    }
    expect(callbackResponse?.status).toBe(200)
    expect((await loginPromise).accountId).toBe("acct_manual_1")

    // Manual timeout error reflects 5-minute manual window.
    expect(new CodexOAuthError("callback_timeout", 5).message).toContain(
      "5 minutes",
    )
  })

  test("rejects mismatched state, empty manual input, timeout, and abort", async () => {
    expect(
      parseCodexAuthorizationInput(
        "http://localhost:1455/auth/callback?code=c&state=s",
      ),
    ).toEqual({ code: "c", state: "s" })

    const release = await occupyCallbackPort()
    try {
      const badStateErr = await loginCodex({
        manualCode: Promise.resolve(
          "http://localhost:1455/auth/callback?code=c&state=wrong",
        ),
        onAuth: () => {},
        onPrompt: () => Promise.resolve(""),
      }).catch((error: unknown) => error)
      expect(badStateErr).toBeInstanceOf(Error)
      expect((badStateErr as Error).message).toContain(
        "Codex OAuth state mismatch",
      )

      const emptyCodeErr = await loginCodex({
        manualCode: Promise.resolve("   "),
        onAuth: () => {},
        onPrompt: () => Promise.resolve(""),
      }).catch((error: unknown) => error)
      expect(emptyCodeErr).toBeInstanceOf(Error)
      expect((emptyCodeErr as Error).message).toContain(
        "Missing Codex authorization code",
      )

      const never = Promise.withResolvers<string>()
      const timeoutErr = await loginCodex({
        manualCode: never.promise,
        manualTimeoutMs: 25,
        onAuth: () => {},
        onPrompt: () => Promise.resolve(""),
      }).catch((error: unknown) => error)
      expect(timeoutErr).toBeInstanceOf(CodexOAuthError)

      const controller = new AbortController()
      const abortErr = await loginCodex({
        manualCode: never.promise,
        manualTimeoutMs: 60_000,
        signal: controller.signal,
        onAuth: () => {
          setTimeout(() => controller.abort(new Error("Cancelled")), 10)
        },
        onPrompt: () => Promise.resolve(""),
      }).catch((error: unknown) => error)
      expect(abortErr).toBeInstanceOf(Error)
      expect((abortErr as Error).message).toContain("Cancelled")
    } finally {
      await release()
    }
  })
})

describe("OAuth login session manager", () => {
  test.each(["codex", "xai"] as const)(
    "does not save %s credentials from a login started before deletion",
    async (provider) => {
      writeConfig({
        auth: { adminApiKey: "admin-secret" },
        providers: {
          "github-copilot": { enabled: false },
          // A pending xAI login can also be changing an API-key provider to OAuth.
          [provider]: {
            enabled: false,
            authType: provider === "codex" ? "oauth2" : "authorization",
          },
          deepseek: {
            type: "anthropic",
            baseUrl: "https://api.deepseek.com/anthropic",
            apiKey: "sk-ds",
          },
        },
      })
      const credentials = {
        accountId: "fixture-account",
        accessToken: "fixture-access",
        refreshToken: "fixture-refresh",
        expiresAt: Date.now() + 60_000,
      }
      const authorization = Promise.withResolvers<typeof credentials>()
      const manager = createOAuthLoginSessionManager({
        loginCodex: (options) => {
          options.onAuth({
            url: "https://auth.openai.com/oauth/authorize?state=fixture",
          })
          return authorization.promise
        },
        loginXai: (options) => {
          options.onAuth({
            url: "https://auth.x.ai/device",
            verificationUri: "https://auth.x.ai/device",
            userCode: "XAI1",
            expiresAt: Date.now() + 60_000,
          })
          return authorization.promise
        },
        reloadServerConfig: () => Promise.resolve(),
      })
      const readCredentials =
        provider === "codex" ? readCodexCredentials : readXaiCredentials
      const started = await manager.start(provider)
      expect(started.status).toBe("pending")
      const app = createServer()
      const removed = await app.request(`/admin/providers/${provider}`, {
        method: "DELETE",
        headers: { "x-api-key": "admin-secret" },
      })
      expect(removed.status).toBe(200)
      authorization.resolve(credentials)
      for (let attempt = 0; attempt < 100; attempt++) {
        const status = manager.get(provider, started.id)?.status
        if (status === "failed" || status === "succeeded") break
        await Bun.sleep(10)
      }
      expect(manager.get(provider, started.id)).toMatchObject({
        status: "failed",
        error:
          "The provider was deleted during authorization. Start a new sign-in.",
      })
      expect(await readCredentials()).toBeNull()
      expect(getRawProviderConfig(provider)).toBeNull()

      const next = await manager.start(provider)
      for (let attempt = 0; attempt < 100; attempt++) {
        if (manager.get(provider, next.id)?.status === "succeeded") break
        await Bun.sleep(10)
      }
      expect(manager.get(provider, next.id)?.status).toBe("succeeded")
      expect(await readCredentials()).toMatchObject({
        accountId: credentials.accountId,
      })
      expect(getRawProviderConfig(provider)?.enabled).toBe(true)
    },
  )

  test("replaces an invalidated pending session while leaving the current login in place", async () => {
    const manager = createOAuthLoginSessionManager({
      loginXai: (options) => {
        options.onAuth({
          url: "https://auth.x.ai/device",
          verificationUri: "https://auth.x.ai/device",
          userCode: "XAI1",
          expiresAt: Date.now() + 60_000,
        })
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener(
            "abort",
            () => {
              reject(options.signal?.reason as Error)
            },
            { once: true },
          )
        })
      },
    })
    const first = await manager.start("xai")
    try {
      await withConfigMutation(() => invalidateProviderOAuthRevision("xai"))
      const next = await manager.start("xai")
      expect(next.status).toBe("pending")
      expect(manager.get("xai", first.id)?.status).toBe("cancelled")
      const conflict: unknown = await manager
        .start("xai")
        .catch((error: unknown) => error)
      expect(conflict).toHaveProperty("code", "in_progress")
      expect(manager.getActive("xai")?.id).toBe(next.id)
    } finally {
      await manager.cancelAll()
    }
  })

  test("handles Copilot device-code flow, saving lock, concurrency guard, and TTL expiry", async () => {
    let currentTime = 1_000
    const tokenGate = Promise.withResolvers<string>()
    const saveGate = Promise.withResolvers<void>()
    const reloadSpy = mock(() => Promise.resolve())

    const manager = createOAuthLoginSessionManager({
      now: () => currentTime,
      completedSessionTtlMs: 500,
      getDeviceCode: () =>
        Promise.resolve({
          device_code: "dev-1",
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
      pollAccessToken: () => tokenGate.promise,
      saveCopilotAccount: async (_token, opts) => {
        await saveGate.promise
        return {
          accountId: "123",
          login: "octocat",
          alias: opts?.alias,
          active: true,
          accountType: "individual",
        }
      },
      reloadServerConfig: reloadSpy,
    })

    const started = await manager.start("copilot", { alias: " Work " })
    expect(started.status).toBe("pending")
    expect(started.copilotAuth).toEqual({
      user_code: "ABCD-1234",
      verification_uri: "https://github.com/login/device",
    })
    expect(JSON.stringify(started)).not.toContain("dev-1")

    // Rejects concurrent login for the same provider.
    const dupErr = await manager
      .start("copilot")
      .catch((error: unknown) => error)
    expect(dupErr).toBeInstanceOf(OAuthLoginSessionError)

    // Move into saving stage -> cancel returns false.
    tokenGate.resolve("gho_secret_token")
    await Bun.sleep(10)
    expect(manager.get("copilot", started.id)?.status).toBe("saving")
    expect(manager.cancelActive("copilot")).toMatchObject({
      cancelled: false,
      session: { id: started.id, status: "saving" },
    })
    expect(manager.cancel("copilot", started.id).cancelled).toBe(false)

    // Finish saving -> succeeded + reload called, never exposes token.
    saveGate.resolve()
    await Bun.sleep(10)
    const finished = manager.get("copilot", started.id)
    expect(finished?.status).toBe("succeeded")
    expect(finished?.result).toEqual({ success: true, mode: "copilot" })
    expect(JSON.stringify(finished)).not.toContain("gho_secret_token")
    expect(reloadSpy).toHaveBeenCalledTimes(1)

    // Cancelling an already completed session returns cancelled: false.
    expect(manager.cancel("copilot", started.id).cancelled).toBe(false)

    // Expired completed session is cleaned up lazily.
    currentTime += 1_000
    expect(manager.get("copilot", started.id)).toBeNull()
  })

  test("handles Codex session manual callback validation and completion", async () => {
    const reloadSpy = mock(() => Promise.resolve())
    const persistSpy = mock(() => Promise.resolve())

    const manager = createOAuthLoginSessionManager({
      loginCodex: async (options) => {
        options.onAuth({
          url: "https://auth.openai.com/oauth/authorize?state=expected-state",
        })
        options.onCallbackListenerUnavailable?.()
        const input = await options.manualCode!
        expect(input).toContain("good-code")
        return {
          accessToken: "at-secret",
          refreshToken: "rt-secret",
          expiresAt: Date.now() + 3600_000,
          accountId: "acct_codex_1",
        }
      },
      persistCodexCredentials: persistSpy,
      listEnabledProviders: () => ["codex"],
      reloadServerConfig: reloadSpy,
    })

    const started = await manager.start("codex", { alias: "Personal" })
    expect(started.status).toBe("pending")
    expect(started.codexAuth).toEqual({
      url: "https://auth.openai.com/oauth/authorize?state=expected-state",
      callbackMode: "manual-only",
    })

    // Invalid callback inputs do not terminate the session.
    expect(() => manager.submitCodexCallback(started.id, "   ")).toThrow(
      OAuthLoginSessionError,
    )
    expect(() =>
      manager.submitCodexCallback(
        started.id,
        "http://localhost:1455/auth/callback?state=expected-state",
      ),
    ).toThrow(OAuthLoginSessionError)
    expect(() =>
      manager.submitCodexCallback(
        started.id,
        "http://localhost:1455/auth/callback?code=c&state=wrong-state",
      ),
    ).toThrow("state mismatch")
    expect(manager.get("codex", started.id)?.status).toBe("pending")

    // Valid callback completes the session.
    manager.submitCodexCallback(
      started.id,
      "http://localhost:1455/auth/callback?code=good-code&state=expected-state",
    )
    await Bun.sleep(10)

    const done = manager.get("codex", started.id)
    expect(done?.status).toBe("succeeded")
    expect(done?.result).toEqual({
      success: true,
      mode: "provider",
      providers: ["codex"],
    })
    expect(JSON.stringify(done)).not.toContain("at-secret")
    expect(JSON.stringify(done)).not.toContain("rt-secret")
    expect(persistSpy).toHaveBeenCalledTimes(1)
    expect(reloadSpy).toHaveBeenCalledTimes(1)

    // Submitting again after completion fails with invalid_state.
    expect(() => manager.submitCodexCallback(started.id, "good-code")).toThrow(
      OAuthLoginSessionError,
    )
  })

  test("handles xAI login cancellation, startup failure, and resetForTest", async () => {
    const xaiPending = Promise.withResolvers<never>()
    const manager = createOAuthLoginSessionManager({
      loginXai: (options) => {
        options.onAuth({
          url: "https://auth.x.ai/device?user_code=XAI1",
          verificationUri: "https://auth.x.ai/device",
          userCode: "XAI1",
          expiresAt: Date.now() + 60_000,
        })
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener("abort", () =>
            reject(
              options.signal?.reason instanceof Error ?
                options.signal.reason
              : new Error("Cancelled"),
            ),
          )
          void xaiPending.promise.catch(reject)
        })
      },
      getDeviceCode: () => Promise.reject(new Error("GitHub unreachable")),
    })

    const startedXai = await manager.start("xai")
    expect(startedXai.status).toBe("pending")
    expect(startedXai.xaiAuth?.userCode).toBe("XAI1")

    const cancelResult = manager.cancel("xai", startedXai.id)
    expect(cancelResult.cancelled).toBe(true)
    expect(cancelResult.session.status).toBe("cancelled")
    expect(manager.cancel("xai", startedXai.id).cancelled).toBe(true)

    // Startup error surfaces as failed snapshot.
    const failedCopilot = await manager.start("copilot")
    expect(failedCopilot.status).toBe("failed")
    expect(failedCopilot.error).toBe("GitHub unreachable")

    // Invalid alias and unknown sessions throw typed errors.
    const badAliasErr = await manager
      .start("xai", { alias: 123 as never })
      .catch((error: unknown) => error)
    expect(badAliasErr).toBeInstanceOf(Error)
    expect((badAliasErr as Error).message).toContain(
      "The account alias must be a string",
    )
    expect(() => manager.cancel("xai", "missing")).toThrow(
      OAuthLoginSessionError,
    )
    expect(() => manager.submitCodexCallback("missing", "code")).toThrow(
      OAuthLoginSessionError,
    )

    manager.resetForTest()
    expect(manager.get("xai", startedXai.id)).toBeNull()
  })

  test("completes xAI login, serializes cancelled teardown before restart, and supports active session inspection/cancelAll", async () => {
    const reloadSpy = mock(() => Promise.resolve())
    const persistXaiSpy = mock(() => Promise.resolve())
    const teardownGate = Promise.withResolvers<void>()
    const events: Array<string> = []
    let codexStarts = 0

    const manager = createOAuthLoginSessionManager({
      loginXai: (options) => {
        options.onAuth({
          url: "https://auth.x.ai/device?user_code=XAI-OK",
          verificationUri: "https://auth.x.ai/device",
          userCode: "XAI-OK",
          expiresAt: Date.now() + 60_000,
        })
        return Promise.resolve({
          accessToken: "xai-at",
          refreshToken: "xai-rt",
          expiresAt: Date.now() + 60_000,
          accountId: "xai-acct-1",
        })
      },
      persistXaiCredentials: persistXaiSpy,
      loginCodex: async (options) => {
        codexStarts += 1
        const attempt = codexStarts
        events.push(`start-${attempt}`)
        options.onAuth({
          url: `https://auth.openai.com/oauth/authorize?state=s${attempt}`,
        })
        if (attempt === 1) {
          await new Promise<void>((resolve) => {
            options.signal?.addEventListener("abort", () => {
              void teardownGate.promise.then(() => {
                events.push("teardown-1")
                resolve()
              })
            })
          })
          throw options.signal?.reason ?? new Error("Cancelled")
        }
        await new Promise<void>((resolve, reject) => {
          options.signal?.addEventListener("abort", () =>
            reject(
              options.signal?.reason instanceof Error ?
                options.signal.reason
              : new Error("Cancelled"),
            ),
          )
          void options.manualCode?.then(() => resolve())
        })
        return {
          accessToken: "codex-at",
          refreshToken: "codex-rt",
          expiresAt: Date.now() + 60_000,
          accountId: "codex-acct-2",
        }
      },
      persistCodexCredentials: () => Promise.resolve(),
      listEnabledProviders: () => ["xai", "codex"],
      reloadServerConfig: reloadSpy,
    })

    // xAI full completion
    const xaiStarted = await manager.start("xai", { alias: "Pro" })
    await Bun.sleep(10)
    const xaiDone = manager.get("xai", xaiStarted.id)
    expect(xaiDone?.status).toBe("succeeded")
    expect(xaiDone?.result).toEqual({
      success: true,
      mode: "provider",
      providers: ["xai", "codex"],
    })
    expect(persistXaiSpy).toHaveBeenCalledTimes(1)
    expect(reloadSpy).toHaveBeenCalledTimes(1)

    // No active codex session initially
    expect(manager.getActive("codex")).toBeNull()
    expect(manager.cancelActive("codex")).toEqual({
      cancelled: false,
      session: null,
    })

    // Cancel first codex session and immediately start second: second must wait for teardown-1!
    const first = await manager.start("codex")
    expect(manager.getActive("codex")?.id).toBe(first.id)
    expect(manager.cancelActive("codex").cancelled).toBe(true)

    const secondPromise = manager.start("codex")
    await Bun.sleep(15)
    expect(events).toEqual(["start-1"])
    teardownGate.resolve()
    const second = await secondPromise
    expect(events).toEqual(["start-1", "teardown-1", "start-2"])
    expect(second.status).toBe("pending")

    // Graceful shutdown cancels active pending sessions
    await manager.cancelAll()
    expect(manager.get("codex", second.id)?.status).toBe("cancelled")
  })
})

describe("/admin/auth HTTP routes", () => {
  test("protects /admin/auth/* with Admin Key and handles status, providers, and models.dev", async () => {
    writeConfig({
      auth: { adminApiKey: "admin-secret" },
    })
    const app = createServer()
    const headers = {
      "x-api-key": "admin-secret",
      "content-type": "application/json",
    }

    // Fail closed without admin key.
    expect((await app.request("/admin/auth/status")).status).toBe(401)

    // Initial status -> mode none.
    const statusNone = await app.request("/admin/auth/status", { headers })
    expect(statusNone.status).toBe(200)
    expect(statusNone.headers.get("cache-control")).toBe("no-store")
    expect(await statusNone.json()).toEqual({
      success: false,
      mode: "none",
      providers: [],
    })

    // Configure quick provider via POST /admin/auth/providers.
    const badJson = await app.request("/admin/auth/providers", {
      method: "POST",
      headers,
      body: "{bad",
    })
    expect(badJson.status).toBe(400)

    const badProvider = await app.request("/admin/auth/providers", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "deepseek", apiKey: "  " }),
    })
    expect(badProvider.status).toBe(400)

    const saveProvider = await app.request("/admin/auth/providers", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "deepseek", apiKey: "sk-ds-1" }),
    })
    expect(saveProvider.status).toBe(200)
    expect(await saveProvider.json()).toEqual({
      success: true,
      mode: "provider",
      providers: ["deepseek"],
    })

    // Status now reports provider mode; setting GITHUB_TOKEN reports copilot + env override.
    const statusProvider = await app.request("/admin/auth/status", { headers })
    expect(await statusProvider.json()).toEqual({
      success: true,
      mode: "provider",
      providers: ["deepseek"],
    })

    process.env[GITHUB_TOKEN_ENV] = "gho_env_token"
    const statusEnv = await app.request("/admin/auth/status", { headers })
    expect(await statusEnv.json()).toEqual({
      success: true,
      mode: "copilot",
      providers: ["deepseek"],
      copilotExternalSource: "env",
    })

    delete process.env[GITHUB_TOKEN_ENV]
    state.githubToken = "gho_cli_token"
    state.githubTokenSource = "cli"
    const statusCli = await app.request("/admin/auth/status", { headers })
    expect(await statusCli.json()).toEqual({
      success: true,
      mode: "copilot",
      providers: ["deepseek"],
      copilotExternalSource: "cli",
    })
  })

  test("handles Copilot token saving, OAuth account management, and session endpoints without leaking 401", async () => {
    const copilotAccounts = [
      { accountId: "1", login: "alice", active: true },
      { accountId: "2", login: "bob", active: false },
    ]
    const codexAccounts = [{ accountId: "c1", active: true }]
    const xaiAccounts = [{ accountId: "x1", active: true }]
    const reloadSpy = mock(() => Promise.resolve())
    const selectCodexSpy = mock(() =>
      Promise.resolve({ accountId: "c1", active: true }),
    )
    const removeCodexSpy = mock(() =>
      Promise.resolve({ accountId: "c1", active: false }),
    )
    const selectXaiSpy = mock(() =>
      Promise.resolve({ accountId: "x1", active: true }),
    )
    const removeXaiSpy = mock(() =>
      Promise.resolve({ accountId: "x1", active: false }),
    )
    const removeCopilotSpy = mock(() =>
      Promise.resolve({ accountId: "2", login: "bob", active: false }),
    )

    const sessionManager = createOAuthLoginSessionManager({
      loginCodex: async (options) => {
        options.onAuth({
          url: "https://auth.openai.com/oauth/authorize?state=s1",
        })
        await new Promise<void>((resolve, reject) => {
          options.signal?.addEventListener("abort", () =>
            reject(
              options.signal?.reason instanceof Error ?
                options.signal.reason
              : new Error("Cancelled"),
            ),
          )
          void options.manualCode?.then(() => resolve())
        })
        return {
          accessToken: "at",
          refreshToken: "rt",
          expiresAt: Date.now() + 60_000,
          accountId: "c2",
        }
      },
      persistCodexCredentials: () => Promise.resolve(),
      listEnabledProviders: () => ["codex"],
      reloadServerConfig: reloadSpy,
    })

    const routes = createAuthAdminRoutes({
      sessionManager,
      loadModelsDevProviderOptions: () =>
        Promise.resolve([
          {
            id: "openai",
            name: "OpenAI",
            api: "https://api.openai.com/v1",
            type: "openai-responses",
          },
        ]),
      saveCopilotAccount: (token) => {
        if (token === "bad-token") {
          return Promise.reject(
            new HTTPError("Unauthorized", new Response("", { status: 401 })),
          )
        }
        return Promise.resolve({
          accountId: "1",
          login: "alice",
          active: true,
          accountType: "individual",
        })
      },
      getCopilotAccounts: () => Promise.resolve(copilotAccounts),
      removeCopilotAccount: removeCopilotSpy,
      getCodexAccounts: () => Promise.resolve(codexAccounts),
      selectCodexAccount: selectCodexSpy,
      removeCodexAccount: removeCodexSpy,
      getXaiAccounts: () => Promise.resolve(xaiAccounts),
      selectXaiAccount: selectXaiSpy,
      removeXaiAccount: removeXaiSpy,
      listEnabledProviders: () => ["codex", "xai"],
      reloadServerConfig: reloadSpy,
    })
    const app = new Hono()
    app.route("/admin/auth", routes)
    const jsonHeaders = { "content-type": "application/json" }

    // models.dev provider list
    const modelsDevRes = await app.request("/admin/auth/models-dev-providers")
    expect(modelsDevRes.status).toBe(200)
    expect(await modelsDevRes.json()).toHaveLength(1)

    // Copilot token save: upstream 401 becomes 400 (never admin 401!)
    const badTokenRes = await app.request("/admin/auth/copilot/token", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ token: "bad-token" }),
    })
    expect(badTokenRes.status).toBe(400)

    const okTokenRes = await app.request("/admin/auth/copilot/token", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ token: "gho_good" }),
    })
    expect(okTokenRes.status).toBe(200)
    expect(await okTokenRes.json()).toEqual({ success: true, mode: "copilot" })

    // Unsupported provider -> 400
    expect(
      (await app.request("/admin/auth/oauth/unknown/accounts")).status,
    ).toBe(400)

    // List, select, delete accounts for copilot, codex, xai
    expect(
      await (await app.request("/admin/auth/oauth/copilot/accounts")).json(),
    ).toEqual(copilotAccounts)
    expect(
      await (await app.request("/admin/auth/oauth/codex/accounts")).json(),
    ).toEqual(codexAccounts)
    expect(
      await (await app.request("/admin/auth/oauth/xai/accounts")).json(),
    ).toEqual(xaiAccounts)

    expect(
      (
        await app.request("/admin/auth/oauth/copilot/accounts/select", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ accountId: "2" }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request("/admin/auth/oauth/codex/accounts/select", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ accountId: "c1" }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request("/admin/auth/oauth/xai/accounts/select", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ accountId: "x1" }),
        })
      ).status,
    ).toBe(200)

    expect(
      (
        await app.request("/admin/auth/oauth/copilot/accounts/2", {
          method: "DELETE",
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request("/admin/auth/oauth/codex/accounts/c1", {
          method: "DELETE",
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request("/admin/auth/oauth/xai/accounts/x1", {
          method: "DELETE",
        })
      ).status,
    ).toBe(200)
    expect(removeCopilotSpy).toHaveBeenCalledWith("2")
    expect(selectCodexSpy).toHaveBeenCalledWith("c1")
    expect(removeCodexSpy).toHaveBeenCalledWith("c1")
    expect(selectXaiSpy).toHaveBeenCalledWith("x1")
    expect(removeXaiSpy).toHaveBeenCalledWith("x1")

    // Codex session lifecycle via HTTP endpoints (including /sessions/active)
    expect(
      (await app.request("/admin/auth/oauth/codex/sessions/active")).status,
    ).toBe(404)
    expect(
      (await app.request("/admin/auth/oauth/unknown/sessions/active")).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/oauth/unknown/sessions/active", {
          method: "DELETE",
        })
      ).status,
    ).toBe(400)

    const startRes = await app.request("/admin/auth/oauth/codex/sessions", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ alias: "Web" }),
    })
    expect(startRes.status).toBe(200)
    const started = (await startRes.json()) as { id: string; status: string }
    expect(started.status).toBe("pending")

    const activeRes = await app.request(
      "/admin/auth/oauth/codex/sessions/active",
    )
    expect(activeRes.status).toBe(200)
    expect(((await activeRes.json()) as { id: string }).id).toBe(started.id)

    // Concurrent session -> 409
    const dupRes = await app.request("/admin/auth/oauth/codex/sessions", {
      method: "POST",
      headers: jsonHeaders,
      body: "{}",
    })
    expect(dupRes.status).toBe(409)

    // Missing session -> 404
    expect(
      (await app.request("/admin/auth/oauth/codex/sessions/missing")).status,
    ).toBe(404)

    // Invalid callback -> 400
    expect(
      (
        await app.request(
          `/admin/auth/oauth/codex/sessions/${started.id}/callback`,
          {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({
              callbackUrlOrCode: "http://localhost/?state=wrong&code=x",
            }),
          },
        )
      ).status,
    ).toBe(400)

    // Valid callback -> 200 -> finishes session
    const cbRes = await app.request(
      `/admin/auth/oauth/codex/sessions/${started.id}/callback`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          callbackUrlOrCode:
            "http://localhost:1455/auth/callback?code=ok&state=s1",
        }),
      },
    )
    expect(cbRes.status).toBe(200)
    await Bun.sleep(10)

    const pollRes = await app.request(
      `/admin/auth/oauth/codex/sessions/${started.id}`,
    )
    expect(pollRes.status).toBe(200)
    expect(((await pollRes.json()) as { status: string }).status).toBe(
      "succeeded",
    )

    // Deleting unknown session -> 404
    expect(
      (
        await app.request("/admin/auth/oauth/codex/sessions/unknown", {
          method: "DELETE",
        })
      ).status,
    ).toBe(404)

    // Extra validation / error branches on /admin/auth/*
    expect(
      (
        await app.request("/admin/auth/copilot/token", {
          method: "POST",
          headers: jsonHeaders,
          body: "{bad",
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/copilot/token", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ token: "  " }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/oauth/unknown/accounts/select", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ accountId: "1" }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/oauth/copilot/accounts/select", {
          method: "POST",
          headers: jsonHeaders,
          body: "{bad",
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/oauth/copilot/accounts/select", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ accountId: "   " }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/oauth/unknown/accounts/1", {
          method: "DELETE",
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/oauth/unknown/sessions", {
          method: "POST",
          headers: jsonHeaders,
          body: "{}",
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/oauth/codex/sessions", {
          method: "POST",
          headers: jsonHeaders,
          body: "{bad",
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/oauth/codex/sessions", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ alias: 123 }),
        })
      ).status,
    ).toBe(400)
    expect(
      (await app.request("/admin/auth/oauth/unknown/sessions/s1")).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/oauth/codex/sessions/s1/callback", {
          method: "POST",
          headers: jsonHeaders,
          body: "{bad",
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request("/admin/auth/oauth/codex/sessions/s1/callback", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ callbackUrlOrCode: "  " }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request(
          `/admin/auth/oauth/codex/sessions/${started.id}/callback`,
          {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ callbackUrlOrCode: "late-code" }),
          },
        )
      ).status,
    ).toBe(409)
    expect(
      (
        await app.request("/admin/auth/oauth/unknown/sessions/s1", {
          method: "DELETE",
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await app.request(`/admin/auth/oauth/codex/sessions/${started.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200)

    // Failing dependencies return 502 / 400 safely
    const failingApp = new Hono()
    failingApp.route(
      "/admin/auth",
      createAuthAdminRoutes({
        loadModelsDevProviderOptions: () =>
          Promise.reject(new Error("catalog offline")),
        getCopilotAccounts: () => Promise.reject(new Error("corrupt store")),
        selectCodexAccount: () => Promise.reject(new Error("missing account")),
        removeCodexAccount: () => Promise.reject(new Error("active account")),
      }),
    )
    expect(
      (await failingApp.request("/admin/auth/models-dev-providers")).status,
    ).toBe(502)
    expect(
      (await failingApp.request("/admin/auth/oauth/copilot/accounts")).status,
    ).toBe(400)
    expect(
      (
        await failingApp.request("/admin/auth/oauth/codex/accounts/select", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ accountId: "c1" }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await failingApp.request("/admin/auth/oauth/codex/accounts/c1", {
          method: "DELETE",
        })
      ).status,
    ).toBe(400)
  })
})
