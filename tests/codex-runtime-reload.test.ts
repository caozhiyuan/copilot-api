import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import * as credentialStore from "@copilot-api/runtime/auth/credential-store"
import {
  invalidateCodexRuntime,
  stopCodexRefreshLoop,
} from "@copilot-api/runtime/auth/token"
import { reloadServerConfig } from "~/services/config-reload"
import {
  invalidateConfigCache,
  reloadConfig,
  writeConfigToDisk,
} from "@copilot-api/runtime/config/config-store"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import { state } from "@copilot-api/runtime/state"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"
import { buildCodexRequestHeaders } from "~/services/codex/create-responses"

const originalPaths = { ...PATHS }
const originalFetch = globalThis.fetch
const tempDirs: Array<string> = []

interface CodexCredentials {
  accountId: string
  accessToken: string
  refreshToken: string
  expiresAt: number
}

const credentials = (
  accountId: string,
  label: string,
  expired = false,
): CodexCredentials => ({
  accountId,
  accessToken: `${label}-access`,
  refreshToken: `${label}-refresh`,
  expiresAt: Date.now() + (expired ? -3_600_000 : 3_600_000),
})

const saveConfig = (accountId?: string, enabled = true) =>
  writeConfigToDisk({
    auth: { adminApiKey: "test-admin" },
    providers: {
      "github-copilot": { enabled: false },
      codex: {
        accountId,
        enabled,
        type: "openai-responses",
        authType: "oauth2",
        baseUrl: "https://chatgpt.com/backend-api",
      },
    },
  })

const writeAccounts = (accounts: Array<CodexCredentials>) =>
  fs.writeFileSync(
    PATHS.CODEX_CREDENTIAL_PATH,
    JSON.stringify({ version: 1, accounts }),
  )

const tokenResponse = (accountId: string, label: string) => {
  const payload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    }),
  ).toString("base64url")
  return Response.json({
    access_token: `header.${payload}.${label}`,
    refresh_token: `${label}-refresh`,
    expires_in: 3600,
  })
}

beforeEach(() => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-reload-"))
  tempDirs.push(tempDir)
  stopCodexRefreshLoop()
  invalidateCodexRuntime()
  reconfigurePaths({ homeDir: tempDir, oauthApp: "", enterpriseUrl: "" })
  invalidateConfigCache()
})

afterEach(() => {
  mock.restore()
  globalThis.fetch = originalFetch
  stopCodexRefreshLoop()
  invalidateCodexRuntime()
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  for (const tempDir of tempDirs.splice(0)) {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test.each([false, true])(
  "loads newly saved same-account credentials instead of cached credentials (expired: %s)",
  async (expired) => {
    const accountA = credentials("account-a", "old-a", true)
    saveConfig(accountA.accountId)
    writeAccounts([{ ...accountA, expiresAt: Date.now() + 3_600_000 }])
    reloadConfig()
    await resolveProviderConfig("codex")
    if (expired) state.codexExpiresAt = Date.now() - 3_600_000
    const fresh = credentials(accountA.accountId, "new-signin")
    writeAccounts([fresh])
    globalThis.fetch = (() => {
      throw new Error("Must not refresh the old token")
    }) as unknown as typeof fetch
    await reloadServerConfig()
    expect(state.codexAccessToken).toBeUndefined()
    const resolved = await resolveProviderConfig("codex")
    expect(resolved?.apiKey).toBe(fresh.accessToken)
    expect(state.codexRefreshToken).toBe(fresh.refreshToken)
  },
)

test.each([200, 401])(
  "keeps account B after account A initialization finishes late (OAuth status: %s)",
  async (status) => {
    const accountA = credentials("account-a", "old-a", true)
    const accountB = credentials("account-b", "valid-b")
    saveConfig(accountA.accountId)
    writeAccounts([accountA, accountB])
    reloadConfig()
    const started = Promise.withResolvers<void>()
    const refreshing = Promise.withResolvers<Response>()
    globalThis.fetch = (() => {
      started.resolve()
      return refreshing.promise
    }) as unknown as typeof fetch
    const oldRequest = resolveProviderConfig("codex")
    await started.promise
    saveConfig(accountB.accountId)
    await reloadServerConfig()
    await resolveProviderConfig("codex")
    refreshing.resolve(
      status === 200 ?
        tokenResponse(accountA.accountId, "rotated-a")
      : Response.json({ error: "invalid_grant" }, { status: 401 }),
    )
    const oldResult = await oldRequest
    expect(oldResult?.apiKey).toBe(accountB.accessToken)
    expect(state.codexAccountId).toBe(accountB.accountId)
    expect(state.codexRefreshToken).toBe(accountB.refreshToken)
    expect(
      buildCodexRequestHeaders(new Headers()).get("chatgpt-account-id"),
    ).toBe(accountB.accountId)
  },
)

test.each([false, true])(
  "does not overwrite a new same-account sign-in with a late refresh (new credentials expired: %s)",
  async (expired) => {
    const accountA = credentials("account-a", "old-a", true)
    saveConfig(accountA.accountId)
    writeAccounts([accountA])
    reloadConfig()
    const started = Promise.withResolvers<void>()
    const refreshing = Promise.withResolvers<Response>()
    const fresh = credentials(accountA.accountId, "new-signin", expired)
    globalThis.fetch = ((_input: unknown, options?: RequestInit) => {
      const params =
        options?.body instanceof URLSearchParams ?
          options.body
        : new URLSearchParams(
            typeof options?.body === "string" ? options.body : "",
          )
      const token = params.get("refresh_token")
      if (token === accountA.refreshToken) {
        started.resolve()
        return refreshing.promise
      }
      expect(token).toBe(fresh.refreshToken)
      return Promise.resolve(
        tokenResponse(accountA.accountId, "rotated-new-signin"),
      )
    }) as unknown as typeof fetch
    const oldRequest = resolveProviderConfig("codex")
    await started.promise
    writeAccounts([fresh])
    await reloadServerConfig()
    const resolved = await resolveProviderConfig("codex")
    const expectedRefreshToken =
      expired ? "rotated-new-signin-refresh" : fresh.refreshToken
    refreshing.resolve(tokenResponse(accountA.accountId, "rotated-old-signin"))
    const oldResult = await oldRequest
    const stored = await credentialStore.readCodexCredentials(
      accountA.accountId,
    )
    expect(oldResult?.apiKey).toBe(resolved?.apiKey)
    expect(state.codexRefreshToken).toBe(expectedRefreshToken)
    expect(stored?.refreshToken).toBe(expectedRefreshToken)
    expect(stored?.accessToken).toBe(resolved?.apiKey)
  },
)

test.each([200, 401])(
  "does not revive a disabled Codex provider after initialization (OAuth status: %s)",
  async (status) => {
    const accountA = credentials("account-a", "old-a", true)
    saveConfig(accountA.accountId)
    writeAccounts([accountA])
    reloadConfig()
    const started = Promise.withResolvers<void>()
    const refreshing = Promise.withResolvers<Response>()
    globalThis.fetch = (() => {
      started.resolve()
      return refreshing.promise
    }) as unknown as typeof fetch
    const oldRequest = resolveProviderConfig("codex")
    await started.promise
    saveConfig(accountA.accountId, false)
    await reloadServerConfig()
    refreshing.resolve(
      status === 200 ?
        tokenResponse(accountA.accountId, "rotated-a")
      : Response.json({ error: "invalid_grant" }, { status: 401 }),
    )
    expect(await oldRequest).toBeNull()
    expect(state.codexAccessToken).toBeUndefined()
    expect(state.codexAccountId).toBeUndefined()
  },
)

test.each([false, true])(
  "ignores an old credential-store read after account selection changes (initial selection: %s)",
  async (selected) => {
    const accountA = credentials("account-a", "old-a", true)
    const accountB = credentials("account-b", "valid-b")
    saveConfig(selected ? accountA.accountId : undefined)
    writeAccounts([accountA, accountB])
    reloadConfig()
    const reading = Promise.withResolvers<{
      version: 1
      accounts: Array<CodexCredentials>
    }>()
    const started = Promise.withResolvers<void>()
    spyOn(credentialStore, "readCodexCredentialStore").mockImplementationOnce(
      () => {
        started.resolve()
        return reading.promise
      },
    )
    const oldRequest = resolveProviderConfig("codex")
    await started.promise
    saveConfig(accountB.accountId)
    await reloadServerConfig()
    await resolveProviderConfig("codex")
    reading.resolve({ version: 1, accounts: [accountA] })
    expect((await oldRequest)?.apiKey).toBe(accountB.accessToken)
    expect(state.codexAccountId).toBe(accountB.accountId)
  },
)
