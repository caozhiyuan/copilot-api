import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { Hono } from "hono"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import * as backend from "@copilot-api/runtime/auth/shared-oauth"
import {
  getCodexAccounts,
  invalidateCodexRuntime,
  persistCodexCredentials,
  selectCodexAccount,
} from "@copilot-api/runtime/auth/token"
import {
  getXaiAccounts,
  persistXaiCredentials,
  removeXaiAccount,
} from "@copilot-api/runtime/auth/xai-token"
import {
  invalidateConfigCache,
  writeConfigToDisk,
} from "@copilot-api/runtime/config/config-store"
import { requestContext } from "@copilot-api/runtime/http/request-context-store"
import { state } from "@copilot-api/runtime/state"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import { getCodexRequestAuth } from "~/services/codex/create-responses"
import { handleCodexModelsProxy } from "~/routes/models/codex-models"
import { usageRoute } from "~/routes/usage/route"
import { getCodexSubscriptionPlanType } from "~/services/subscription-usage"
import * as grokBuild from "~/lib/providers/grok-build"

const originalPaths = { ...PATHS }
const originalFlag = process.env.COPILOT_API_SHARED_OAUTH
const originalFetch = globalThis.fetch
let tempDir: string

const fixture = (accountId: string) => ({
  accountId,
  accessToken: "fixture-expired-access",
  refreshToken: "fixture-refresh",
  expiresAt: Date.now() - 1000,
  alias: "fixture",
})
type Credential = ReturnType<typeof fixture>

function fakeSharedBackend(records: {
  codex?: Map<string, Credential>
  xai?: Map<string, Credential>
}) {
  const get = (provider: "codex" | "xai") => records[provider]
  const list = mock((provider: "codex" | "xai") =>
    Promise.resolve([...(get(provider)?.keys() ?? [])]),
  )
  const read = mock((provider: "codex" | "xai", id: string) =>
    Promise.resolve(get(provider)?.get(id) ?? null),
  )
  const resolve = mock(
    async (
      provider: "codex" | "xai",
      id: string,
      isFresh: (current: Credential) => boolean,
      refresh: (current: Credential) => Promise<Credential>,
    ) => {
      const current = await read(provider, id)
      if (!current) return null
      const next = isFresh(current) ? current : await refresh(current)
      get(provider)?.set(id, next)
      return {
        accountId: next.accountId,
        accessToken: next.accessToken,
        expiresAt: next.expiresAt,
      }
    },
  )
  spyOn(backend, "sharedOAuth").mockReturnValue({
    list,
    read,
    resolveAccess: resolve,
  } as unknown as ReturnType<typeof backend.sharedOAuth>)
  return { list, read, resolve }
}

beforeEach(() => {
  process.env.COPILOT_API_SHARED_OAUTH = "1"
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-rotating-oauth-"))
  reconfigurePaths({ homeDir: tempDir, oauthApp: "", enterpriseUrl: "" })
  fs.mkdirSync(path.dirname(PATHS.CONFIG_PATH), { recursive: true })
  invalidateConfigCache()
})

afterEach(() => {
  mock.restore()
  if (originalFlag === undefined) delete process.env.COPILOT_API_SHARED_OAUTH
  else process.env.COPILOT_API_SHARED_OAUTH = originalFlag
  globalThis.fetch = originalFetch
  invalidateCodexRuntime()
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

function configure(codexId?: string, xaiId?: string) {
  writeConfigToDisk({
    providers: {
      codex: {
        type: "openai-responses",
        authType: "oauth2",
        baseUrl: "https://chatgpt.com/backend-api",
        accountId: codexId,
      },
      xai: {
        type: "openai-responses",
        authType: "oauth2",
        baseUrl: "https://api.x.ai",
        accountId: xaiId,
      },
    },
  })
}

test("Codex routes explicit, default and request-scoped shared credentials and calls its real refresher", async () => {
  const account = fixture("codex-a")
  configure(account.accountId)
  const adapter = fakeSharedBackend({
    codex: new Map([[account.accountId, account]]),
  })
  const payload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: account.accountId },
    }),
  ).toString("base64url")
  const access = `header.${payload}.fixture-signature`
  const fetchMock = mock((_input: string, init?: RequestInit) => {
    expect((init?.body as URLSearchParams).get("refresh_token")).toBe(
      account.refreshToken,
    )
    return Promise.resolve(
      Response.json({
        access_token: access,
        refresh_token: "fixture-new-refresh",
        expires_in: 3600,
      }),
    )
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  expect(await getCodexAccounts()).toEqual([
    { accountId: account.accountId, alias: "fixture", active: true },
  ])
  const selected = await resolveProviderConfig("codex", undefined, {
    skipOAuthSession: true,
  })
  expect(selected).toMatchObject({
    oauthAccountId: account.accountId,
    apiKey: access,
  })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(state.codexAccessToken).toBeUndefined()
  await requestContext.run(
    {
      traceId: "shared-oauth-test",
      startTime: Date.now(),
      userAgent: "fixture",
      sessionAffinity: undefined,
      parentSessionId: undefined,
    },
    async () => {
      expect(await getCodexRequestAuth()).toMatchObject({
        accountId: account.accountId,
        accessToken: access,
      })
      expect(await getCodexRequestAuth()).not.toHaveProperty("refreshToken")
    },
  )
  expect(adapter.resolve).toHaveBeenCalledTimes(2)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(
    await resolveProviderConfig("codex", undefined, {
      oauthAccountId: "not-provisioned",
    }),
  ).toBeNull()
  await expect(selectCodexAccount(account.accountId)).rejects.toThrow(
    /disabled in shared mode/u,
  )
  await expect(persistCodexCredentials(account)).rejects.toThrow(
    /disabled in shared mode/u,
  )
})

test("xAI routes an explicit or sole shared account and preserves a reused refresh token", async () => {
  const account = fixture("xai-a")
  configure()
  const fetched = mock((input: string, init?: RequestInit) => {
    expect(input).toBe("https://auth.x.ai/oauth2/token")
    expect((init?.body as URLSearchParams).get("refresh_token")).toBe(
      account.refreshToken,
    )
    return Response.json({
      access_token: "fixture-fresh-xai",
      expires_in: 3600,
    })
  })
  globalThis.fetch = fetched as unknown as typeof fetch
  const records = new Map([[account.accountId, account]])
  fakeSharedBackend({ xai: records })
  expect(await getXaiAccounts()).toEqual([
    { accountId: account.accountId, alias: "fixture", active: true },
  ])
  expect(await resolveProviderConfig("xai")).toMatchObject({
    oauthAccountId: account.accountId,
    apiKey: "fixture-fresh-xai",
    baseUrl: "https://cli-chat-proxy.grok.com",
  })
  expect(records.get(account.accountId)?.refreshToken).toBe(
    account.refreshToken,
  )
  expect(
    await resolveProviderConfig("xai", undefined, {
      oauthAccountId: account.accountId,
    }),
  ).toMatchObject({ oauthAccountId: account.accountId })
  expect(fetched).toHaveBeenCalledTimes(1)
  await expect(removeXaiAccount(account.accountId)).rejects.toThrow(
    /disabled in shared mode/u,
  )
  await expect(persistXaiCredentials(account)).rejects.toThrow(
    /disabled in shared mode/u,
  )
})

test("empty shared store does not use existing files or stale process credentials", async () => {
  const account = fixture("local-only")
  configure(account.accountId, account.accountId)
  fakeSharedBackend({})
  for (const file of [PATHS.CODEX_CREDENTIAL_PATH, PATHS.XAI_CREDENTIAL_PATH]) {
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        accounts: [{ ...account, expiresAt: Date.now() + 3600000 }],
      }),
    )
  }
  state.codexAccountId = account.accountId
  state.codexAccessToken = account.accessToken
  expect(await getCodexSubscriptionPlanType()).toBeUndefined()
  expect(await resolveProviderConfig("codex")).toBeNull()
  expect(await resolveProviderConfig("xai")).toBeNull()
  await expect(getCodexRequestAuth()).rejects.toThrow(/Shared Codex requests/u)
})

test("Codex catalog and xAI usage HTTP routes send only the shared provider account", async () => {
  const accountId = "shared-account"
  const credentials = {
    ...fixture(accountId),
    accessToken: "fixture-shared-access",
    expiresAt: Date.now() + 3600000,
  }
  configure()
  fakeSharedBackend({
    codex: new Map([[accountId, credentials]]),
    xai: new Map([[accountId, credentials]]),
  })
  state.codexAccountId = "different-local-state"
  state.codexAccessToken = "fixture-different-local-access"
  spyOn(grokBuild, "getGrokBuildVersion").mockResolvedValue("1.2.3")
  const fetched = mock((input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe("Bearer fixture-shared-access")
    if (url.pathname.endsWith("/codex/models")) {
      expect(headers.get("chatgpt-account-id")).toBe(accountId)
      return Promise.resolve(
        Response.json({ models: [{ slug: "test-model" }] }),
      )
    }
    expect(url.pathname).toBe("/v1/billing")
    expect(headers.get("x-userid")).toBe(accountId)
    return Promise.resolve(
      Response.json({ config: { creditUsagePercent: 40 } }),
    )
  })
  globalThis.fetch = fetched as unknown as typeof fetch
  const catalog = new Hono().get("/models", (c) => handleCodexModelsProxy(c))
  const response = await catalog.request("/models?client_version=fixture")
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    models: [{ slug: "test-model" }],
  })
  const usage = await usageRoute.request("/xai")
  expect(usage.status).toBe(200)
  expect(await usage.json()).toMatchObject({ provider: "xai" })
  expect(fetched).toHaveBeenCalledTimes(2)
})

test("multiple shared accounts require explicit selection for unbound requests", async () => {
  const records = new Map(
    ["account-a", "account-b"].map((accountId) => [
      accountId,
      { ...fixture(accountId), expiresAt: Date.now() + 3600000 },
    ]),
  )
  configure()
  fakeSharedBackend({ codex: records, xai: records })
  for (const name of ["codex", "xai"]) {
    await expect(resolveProviderConfig(name)).rejects.toThrow(
      /Multiple shared .* accounts are provisioned/u,
    )
    expect(
      await resolveProviderConfig(name, undefined, {
        oauthAccountId: "account-b",
      }),
    ).toMatchObject({ oauthAccountId: "account-b" })
  }
})
