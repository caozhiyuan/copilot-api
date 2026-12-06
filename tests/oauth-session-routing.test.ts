import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { Hono } from "hono"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import * as codexOAuth from "~/lib/auth/oauth/codex"
import { invalidateCodexRuntime } from "~/lib/auth/token"
import { findEndpointModel } from "~/lib/catalog/models"
import {
  invalidateConfigCache,
  writeConfigToDisk,
  type AppConfig,
} from "~/lib/config"
import { requestContext } from "~/lib/http/request-context"
import { resolveCopilotRequestRuntime } from "~/lib/providers/copilot-runtime"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import {
  hashSessionCandidate,
  UpstreamCooldownTracker,
} from "~/lib/providers/upstream-cooldown"
import { state, type State } from "~/lib/state"
import { PATHS, reconfigurePaths } from "~/lib/storage/paths"
import { recordTokenUsageEvent } from "~/lib/token-usage"
import { closeUsageStore } from "~/lib/token-usage/runtime"
import { getTokenUsageEventsPage } from "~/lib/token-usage/store"
import { getVideoUsageJob } from "~/lib/video-settlement"
import { videoRoutes } from "~/routes/videos/route"
import {
  buildCodexRequestHeaders,
  getCodexRequestAuth,
  prepareCodexResponsesWebSocketRequest,
} from "~/services/codex/create-responses"
import { createChatCompletions } from "~/services/copilot/create-chat-completions"
import { executeWithModelTargetFailover } from "~/services/upstream-failover"
import { settlePendingVideoUsage } from "~/services/xai/video-usage-settlement"

const originalPaths = { ...PATHS }
const originalDbPath = process.env.COPILOT_API_SQLITE_DB_PATH
let originalState: State
let directory: string

function mockFetch(
  handler: (...args: Parameters<typeof fetch>) => Promise<Response>,
) {
  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(handler, { preconnect: fetch.preconnect }),
  )
}

const providers = {
  "github-copilot": { accountStrategy: "session-balanced" },
  codex: {
    type: "openai-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    authType: "oauth2",
    accountId: "1",
    accountStrategy: "session-balanced",
  },
  xai: {
    type: "openai-responses",
    baseUrl: "https://api.x.ai",
    authType: "oauth2",
    accountId: "1",
    accountStrategy: "session-balanced",
  },
} satisfies AppConfig["providers"]

function setProviders(config: AppConfig["providers"] = providers): void {
  writeConfigToDisk({ providers: config })
  invalidateConfigCache()
}

function saveOAuthFixtures(
  filePath: string,
  provider: string,
  ids: Array<string>,
  expiredAccountId?: string,
) {
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      accounts: ids.map((accountId) => ({
        accountId,
        accessToken: `${provider}-access-${accountId}`,
        refreshToken: `${provider}-refresh-${accountId}`,
        expiresAt: accountId === expiredAccountId ? 0 : Date.now() + 3_600_000,
      })),
    }),
  )
}

function saveCopilotFixtures(ids: Array<string>): void {
  fs.writeFileSync(
    `${PATHS.GITHUB_TOKEN_PATH}.accounts.json`,
    JSON.stringify({
      version: 1,
      activeAccountId: "1",
      accounts: ids.map((accountId) => ({
        accountId,
        login: `user-${accountId}`,
        token: `fixture-github-${accountId}`,
      })),
    }),
  )
}

function rootFor(accountId: string, ids = ["1", "2"]): string {
  for (let index = 0; index < 100; index++) {
    const root = `root-${index}`
    const score = hashSessionCandidate(root, accountId)
    if (
      ids.every(
        (id) =>
          id === accountId || score.compare(hashSessionCandidate(root, id)) > 0,
      )
    ) {
      return root
    }
  }
  throw new Error(`No test root for account ${accountId}`)
}

function inSession<T>(
  fn: () => T,
  rootSessionId?: string,
  sessionAffinity?: string,
  apiKeyId = "gateway-key",
): T {
  return requestContext.run(
    {
      apiKey: { id: apiKeyId, key: "fixture-gateway-token" },
      traceId: "trace-fixture",
      startTime: Date.now(),
      userAgent: "fixture",
      rootSessionId,
      sessionAffinity,
      parentSessionId: undefined,
    },
    fn,
  )
}

beforeEach(() => {
  originalState = { ...state }
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-account-routing-"))
  reconfigurePaths({ homeDir: directory, oauthApp: "", enterpriseUrl: "" })
  process.env.COPILOT_API_SQLITE_DB_PATH = path.join(directory, "usage.sqlite")
  setProviders()
  saveOAuthFixtures(PATHS.CODEX_CREDENTIAL_PATH, "codex", ["1", "2"])
  saveOAuthFixtures(PATHS.XAI_CREDENTIAL_PATH, "xai", ["1", "2"])
})

afterEach(async () => {
  await closeUsageStore()
  mock.restore()
  invalidateCodexRuntime()
  for (const key of Object.keys(state)) Reflect.deleteProperty(state, key)
  Object.assign(state, originalState)
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  if (originalDbPath === undefined)
    delete process.env.COPILOT_API_SQLITE_DB_PATH
  else process.env.COPILOT_API_SQLITE_DB_PATH = originalDbPath
  fs.rmSync(directory, { recursive: true, force: true })
})

test("binds a root across child sessions and keeps it across SQLite reopen and account changes", async () => {
  const root = rootFor("2")
  saveOAuthFixtures(PATHS.CODEX_CREDENTIAL_PATH, "codex", ["1"])
  expect(
    await inSession(() => resolveProviderConfig("codex"), root),
  ).toHaveProperty("oauthAccountId", "1")
  await closeUsageStore()
  saveOAuthFixtures(PATHS.CODEX_CREDENTIAL_PATH, "codex", ["1", "2"])

  const select = (child: string, key?: string) =>
    inSession(() => resolveProviderConfig("codex"), root, child, key)
  const [main, child] = await Promise.all([select("main"), select("child")])
  expect([main?.oauthAccountId, child?.oauthAccountId]).toEqual(["1", "1"])
  expect((await select("child", "another-gateway-key"))?.oauthAccountId).toBe(
    "2",
  )
  expect(
    (await inSession(() => resolveProviderConfig("xai"), root))?.oauthAccountId,
  ).toBe("2")

  saveOAuthFixtures(PATHS.CODEX_CREDENTIAL_PATH, "codex", ["2"])
  const error = await select("child").catch((reason: unknown) => reason)
  expect(error).toHaveProperty("response.status", 401)
  expect(
    await inSession(
      () => resolveProviderConfig("codex"),
      root,
      "child",
      "another-gateway-key",
    ),
  ).toHaveProperty("apiKey", "codex-access-2")
})

test("refreshes a bound Codex account once without activating it", async () => {
  saveOAuthFixtures(PATHS.CODEX_CREDENTIAL_PATH, "codex", ["1", "2"], "2")
  const refresh = spyOn(
    codexOAuth,
    "refreshCodexCredentials",
  ).mockImplementation((credentials) =>
    Promise.resolve({
      ...credentials,
      accessToken: "rotated-codex-access",
      refreshToken: "rotated-codex-refresh",
      expiresAt: Date.now() + 3600_000,
    }),
  )
  const select = () =>
    inSession(() => resolveProviderConfig("codex"), rootFor("2"))
  const results = await Promise.all([select(), select()])
  expect(results.map((result) => result?.apiKey)).toEqual([
    "rotated-codex-access",
    "rotated-codex-access",
  ])
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(refresh.mock.calls[0]?.[0].accountId).toBe("2")
  expect(state.codexAccountId).toBeUndefined()
  expect(await resolveProviderConfig("codex")).toHaveProperty(
    "oauthAccountId",
    "1",
  )
})

test("preserves selected accounts in default mode and for requests without a stable session", async () => {
  expect(await resolveProviderConfig("xai")).toHaveProperty(
    "apiKey",
    "xai-access-1",
  )
  expect(await inSession(() => resolveProviderConfig("codex"))).toHaveProperty(
    "apiKey",
    "codex-access-1",
  )
  const affinity = rootFor("2")
  expect(
    await inSession(() => resolveProviderConfig("xai"), undefined, affinity),
  ).toHaveProperty("apiKey", "xai-access-2")
  setProviders({
    ...providers,
    xai: { ...providers.xai, accountStrategy: "default" },
  })
  expect(
    await inSession(() => resolveProviderConfig("xai"), affinity),
  ).toHaveProperty("apiKey", "xai-access-1")
})

test("uses the root-bound Codex credentials for headers and isolates WebSocket pools", async () => {
  const payload = { model: "gpt", input: "test" }
  const headers = new Headers({ "session-id": "same-ws-session" })
  const resolve = (accountId: string) =>
    inSession(
      async () => {
        const config = await resolveProviderConfig("codex")
        const auth = await getCodexRequestAuth()
        const request = prepareCodexResponsesWebSocketRequest(
          payload,
          headers,
          config?.baseUrl,
          auth,
        )
        return {
          auth,
          http: buildCodexRequestHeaders(headers, auth),
          websocket: request,
        }
      },
      rootFor(accountId),
      rootFor(accountId === "1" ? "2" : "1"),
    )
  const [one, two] = await Promise.all([resolve("1"), resolve("2")])
  expect(one.auth.accountId).toBe("1")
  expect(two.http.get("authorization")).toBe("Bearer codex-access-2")
  expect(two.http.get("chatgpt-account-id")).toBe("2")
  expect(new Headers(two.websocket.headers).get("authorization")).toBe(
    "Bearer codex-access-2",
  )
  expect(two.websocket.poolKey).not.toBe(one.websocket.poolKey)
  expect(state.codexAccountId).toBeUndefined()
})

test("routes concurrent Copilot accounts through their own models, endpoint, credentials and usage", async () => {
  const ids = ["1", "2", "3"]
  saveCopilotFixtures(ids)
  Object.assign(state, {
    githubToken: "fixture-github-1",
    githubTokenSource: "file",
    copilotToken: "fixture-copilot-1",
    userName: "user-1",
    copilotApiUrl: "https://runtime-1.example",
    models: { object: "list", data: [] },
    vsCodeVersion: "1.0",
    vsCodeSessionId: "session",
    macMachineId: "machine",
  })
  const exchanges: Array<string> = []
  const fetchMock = mockFetch((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const auth = new Headers(init?.headers).get("authorization") ?? ""
    const id = auth.split("-").at(-1)
    if (url.pathname === "/copilot_internal/user") {
      return Promise.resolve(
        Response.json({
          login: `user-${id}`,
          endpoints: { api: `https://identity-${id}.example` },
        }),
      )
    }
    if (url.pathname === "/copilot_internal/v2/token") {
      exchanges.push(id ?? "")
      return Promise.resolve(
        Response.json({
          token: `fixture-copilot-${id}`,
          endpoints: { api: `https://runtime-${id}.example` },
          refresh_in: 1800,
        }),
      )
    }
    expect(url.hostname).toBe(`runtime-${id}.example`)
    expect(auth).toBe(`Bearer fixture-copilot-${id}`)
    if (url.pathname === "/models") {
      return Promise.resolve(
        Response.json({
          object: "list",
          data: [{ id: `model-${id}`, model_picker_enabled: true }],
        }),
      )
    }
    expect(url.pathname).toBe("/chat/completions")
    return Promise.resolve(Response.json({ choices: [] }))
  })
  const chat = (id: string, child: string) =>
    inSession(
      async () => {
        const runtime = await resolveCopilotRequestRuntime()
        const model = `model-${id}`
        expect(findEndpointModel(model)?.id).toBe(model)
        expect(
          await createChatCompletions(
            { model, messages: [] },
            { requestId: child },
          ),
        ).toHaveProperty("choices")
        recordTokenUsageEvent({
          source: "copilot",
          endpoint: "chat_completions",
          model,
          input_tokens: 1,
        })
        return runtime.userName
      },
      rootFor(id, ids),
      child,
    )
  expect(
    await Promise.all([
      chat("2", "agent-1"),
      chat("3", "agent-2"),
      chat("2", "agent-3"),
    ]),
  ).toEqual(["user-2", "user-3", "user-2"])
  expect(exchanges.sort()).toEqual(["2", "3"])
  expect(state.copilotToken).toBe("fixture-copilot-1")
  expect(state.models?.data).toHaveLength(0)

  const usage = await getTokenUsageEventsPage({
    period: "lifetime",
    page: 1,
    pageSize: 10,
  })
  expect(usage.items).toHaveLength(3)
  for (const event of usage.items) {
    const accountId = event.model.at(-1) ?? ""
    expect(event.root_session_id).toBe(rootFor(accountId, ids))
    expect(event.session_id).toMatch(/^agent-/u)
    expect(event.user_id).toBe(`user-${accountId}`)
    expect(event.upstream_credential).toBe(`github:user-${accountId}`)
  }

  saveCopilotFixtures(["1", "3"])
  const accountError = await inSession(
    resolveCopilotRequestRuntime,
    rootFor("2", ids),
  ).catch((reason: unknown) => reason)
  expect(accountError).toHaveProperty("response.status", 401)

  fetchMock.mockClear()
  state.githubTokenSource = "env"
  expect(await inSession(resolveCopilotRequestRuntime, rootFor("2", ids))).toBe(
    state,
  )
  expect(fetchMock).not.toHaveBeenCalled()
})

test("keeps a Copilot route cooldown scoped to the session's account", async () => {
  saveCopilotFixtures(["1", "2"])
  state.githubToken = "fixture-github-1"
  state.githubTokenSource = "file"
  const tracker = new UpstreamCooldownTracker()
  const execute = (accountId: string) =>
    inSession(
      () =>
        executeWithModelTargetFailover({
          requestedModel: "mapping",
          targets: ["copilot-model", "xai/alternative"],
          tracker,
          execute: (target) =>
            Promise.resolve(
              target === "copilot-model" && accountId === "2" ?
                new Response(null, { status: 429 })
              : new Response("ok"),
            ),
        }),
      rootFor(accountId),
    )
  expect((await execute("2")).targetModel).toBe("xai/alternative")
  expect((await execute("1")).targetModel).toBe("copilot-model")
  expect((await execute("2")).targetModel).toBe("xai/alternative")
})

test("settles xAI videos through the account that accepted the job and records the original root", async () => {
  const app = new Hono().route("/v1/videos", videoRoutes)
  const auths: Array<string | null> = []
  let jobsCreated = 0
  mockFetch((_input, init) => {
    auths.push(new Headers(init?.headers).get("authorization"))
    return Promise.resolve(
      init?.method === "POST" ?
        Response.json({ request_id: `video-fixture-${++jobsCreated}` })
      : Response.json({
          status: "done",
          usage: { cost_in_usd_ticks: 1_000_000 },
        }),
    )
  })
  const root = rootFor("2")
  const created = await inSession(
    () =>
      app.request("/v1/videos/generations", {
        method: "POST",
        body: JSON.stringify({
          model: "xai/grok-imagine-video-1.5",
          prompt: "test",
        }),
      }),
    root,
  )
  expect(created.status).toBe(200)
  expect(await getVideoUsageJob("xai", "video-fixture-1")).toMatchObject({
    oauth_account_id: "2",
    root_session_id: root,
  })

  const clientPoll = await inSession(
    () => app.request("/v1/videos/video-fixture-1"),
    rootFor("1"),
  )
  expect(clientPoll.status).toBe(200)
  expect(auths).toEqual(["Bearer xai-access-2", "Bearer xai-access-2"])
  const usage = await getTokenUsageEventsPage({
    period: "lifetime",
    page: 1,
    pageSize: 10,
  })
  expect(usage.items[0]).toMatchObject({
    root_session_id: root,
    upstream_credential: "2",
  })

  await inSession(
    () =>
      app.request("/v1/videos/generations", {
        method: "POST",
        body: JSON.stringify({
          model: "xai/grok-imagine-video-1.5",
          prompt: "test",
        }),
      }),
    root,
  )
  await settlePendingVideoUsage(
    new AbortController().signal,
    Date.now() + 10_000,
  )
  expect(auths).toEqual(Array.from({ length: 4 }, () => "Bearer xai-access-2"))
  expect(await getVideoUsageJob("xai", "video-fixture-2")).toHaveProperty(
    "settled",
    1,
  )
})
