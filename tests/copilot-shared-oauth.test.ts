import { prepareUsageSchema } from "./fixtures/postgres-config-gateway"
import { SQL } from "bun"
import { expect, spyOn, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import {
  copilotSharedScope,
  getCopilotAccounts,
  readSelectedGitHubToken,
  saveCopilotAccount,
} from "@copilot-api/runtime/auth/copilot-accounts"
import {
  startSharedOAuth,
  stopSharedOAuth,
} from "@copilot-api/runtime/auth/shared-oauth"
import { createOAuthBackend } from "../packages/runtime/src/auth/shared-oauth-store"
import { createPostgresConfigStore } from "@copilot-api/runtime/config/postgres-config-store"
import {
  startSharedConfig,
  stopSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import { state } from "@copilot-api/runtime/state"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import {
  loadSharedCopilotRuntime,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"

async function checkCopilotGateway(
  directory: string,
  postgres: string,
  redis: string,
  key: string,
  networkFetch: typeof fetch,
) {
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(),
  })
  const base = probe.url.origin
  await probe.stop(true)
  const gateway = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
      globalThis.fetch = async (input, options) => {
        const url = new URL(input)
        const auth = new Headers(options?.headers).get("authorization")
        if (url.hostname === "models.dev") return Promise.resolve(Response.json({ "opencode-go": { models: { fixture: { id: "fixture", name: "Fixture" } } } }))
        if (url.pathname.endsWith("/copilot_internal/user") && auth === "token fake-gh") {
          return Promise.resolve(Response.json({ login: "test", endpoints: { api: "https://api.usage.test" }, copilot_plan: "individual" }))
        }
        if (url.origin === "https://api.exchange.test" && url.pathname === "/v1/images/generations" && auth === "Bearer fake-gh") {
          const { model } = await new Response(options?.body).json()
          return Response.json({ data: [{ b64_json: "aW1hZ2U=", revised_prompt: model }] })
        }
        if (url.origin === "https://api.exchange.test" && auth === "Bearer fake-short-lived-copilot") {
          if (url.pathname === "/models") return Response.json({ object: "list", data: [{
            id: "gpt-6-luna", name: "Luna", model_picker_enabled: true,
            capabilities: { type: "chat", family: "gpt", tokenizer: "o200k_base", supports: {}, limits: {} },
            supported_endpoints: ["/v1/messages"],
          }] })
          if (url.pathname === "/v1/messages") {
            const { model } = await new Response(options?.body).json()
            return Response.json({
              id: "msg-fixture", type: "message", role: "assistant", model,
              content: [{ type: "text", text: "fixture-auto" }],
              stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
            })
          }
          if (url.pathname === "/chat/completions") {
            return Promise.resolve(Response.json({
              id: "chatcmpl-fixture", object: "chat.completion", created: 1, model: "fixture",
              choices: [{ index: 0, message: { role: "assistant", content: "fixture-upstream-ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }))
          }
        }
        return Promise.reject(new Error("Unexpected upstream, endpoint or authorization in shared Copilot gateway test"))
      }
      const { state } = await import("@copilot-api/runtime/state")
      // Machine IDs depend on OS network/registry permissions, not auth storage.
      state.macMachineId = "fixture-machine"
      const { runServer } = await import("./src/start")
      await runServer({ host: "127.0.0.1", port: ${new URL(base).port}, verbose: false, proxyEnv: false, showToken: false })
    `,
    ],
    {
      env: {
        HOME: directory,
        XDG_CACHE_HOME: directory,
        COPILOT_API_HOME: directory,
        COPILOT_API_SHARED_OAUTH: "1",
        COPILOT_API_POSTGRES_URL: postgres,
        COPILOT_API_REDIS_URL: redis,
        COPILOT_API_CONFIG_ENCRYPTION_KEY: key,
      },
      stdout: "ignore",
      stderr: "pipe",
    },
  )
  try {
    const deadline = Date.now() + 5_000
    let ready = false
    while (gateway.exitCode === null && Date.now() < deadline) {
      const status = await networkFetch(base + "/health", {
        signal: AbortSignal.timeout(500),
      }).catch(() => null)
      await status?.body?.cancel()
      if (status?.ok) {
        ready = true
        break
      }
      await Bun.sleep(25)
    }
    if (!ready) {
      gateway.kill("SIGKILL")
      await gateway.exited
      throw new Error(
        "Shared Copilot test gateway did not start: "
          + (await gateway.stderr.text()),
      )
    }
    const headers = {
      "x-api-key": "fixture-client",
      "Content-Type": "application/json",
    }
    const models = await networkFetch(base + "/v1/models", { headers })
    expect(models.status).toBe(200)
    await models.body?.cancel()
    const chat = await networkFetch(base + "/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "fixture",
        messages: [{ role: "user", content: "fixture" }],
      }),
    })
    expect(chat.status).toBe(200)
    expect(await chat.json()).toMatchObject({
      choices: [{ message: { content: "fixture-upstream-ok" } }],
    })
    const image = await networkFetch(base + "/v1/images/generations", {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "fixture" }),
    })
    expect(image.status).toBe(200)
    expect(await image.json()).toMatchObject({
      data: [{ revised_prompt: "gpt-image-2.5-flare" }],
    })
    const auto = await networkFetch(base + "/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "fixture",
        max_tokens: 16,
        stop_sequences: ["</block>"],
        system: "You are a security monitor for autonomous AI coding agents.",
        messages: [{ role: "user", content: "fixture" }],
      }),
    })
    const autoBody: unknown = await auto.json()
    expect({ status: auto.status, body: autoBody }).toMatchObject({
      status: 200,
      body: { model: "gpt-6-luna" },
    })
  } finally {
    gateway.kill("SIGKILL")
    await gateway.exited
  }
}

const postgresUrl = process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL
const redisUrl = process.env.COPILOT_API_TEST_CONFIG_REDIS_URL
test.skipIf(!postgresUrl || !redisUrl)(
  "shared Copilot exchanges once, reuses PG on restart, scopes passthrough and never falls back to disk",
  async () => {
    const local = await mkdtemp(path.join(tmpdir(), "copilot-shared-oauth-"))
    const admin = new SQL({ url: postgresUrl!, max: 1, connectionTimeout: 3 })
    const db = "copilot_github_oauth_" + randomBytes(8).toString("hex")
    const target = new URL(postgresUrl!)
    target.pathname = "/" + db
    const encryptionKey = randomBytes(32).toString("base64")
    const savedPaths = { ...PATHS }
    const savedState = { ...state }
    const savedEnv = { ...process.env }
    const localToken = "unused-fake-local-token"
    let backend: ReturnType<typeof createOAuthBackend> | undefined
    let exchangeRequests = 0
    const loadModelsWith: Array<string | null> = []
    const loadUsersWith: Array<string | null> = []
    const networkFetch = globalThis.fetch
    const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        (
          resource: Parameters<typeof fetch>[0],
          options?: Parameters<typeof fetch>[1],
        ) => {
          const endpoint = new URL(
            resource instanceof Request ? resource.url : resource,
          )
          const auth = new Headers(options?.headers).get("authorization")
          if (endpoint.pathname.endsWith("/v2/token")) {
            exchangeRequests++
            expect(auth).toBe("token fake-gh")
            return Promise.resolve(
              Response.json({
                token: "fake-short-lived-copilot",
                refresh_in: 3600,
                expires_at: Math.floor(Date.now() / 1000) + 4000,
                endpoints: { api: "https://api.exchange.test" },
              }),
            )
          }
          if (endpoint.pathname.endsWith("/user")) {
            loadUsersWith.push(auth)
            return Promise.resolve(
              Response.json({
                login: "test",
                endpoints: { api: "https://api.usage.test" },
                copilot_plan: "individual",
              }),
            )
          }
          if (endpoint.pathname.endsWith("/models")) {
            loadModelsWith.push(auth)
            return Promise.resolve(Response.json({ object: "list", data: [] }))
          }
          throw new Error("Unexpected network request")
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    )
    try {
      await admin`CREATE DATABASE ${admin(db)}`
      await prepareUsageSchema(target.href)
      process.env.COPILOT_API_SHARED_OAUTH = "1"
      delete process.env.COPILOT_API_OAUTH_APP
      delete process.env.COPILOT_API_ENTERPRISE_URL
      process.env.COPILOT_API_POSTGRES_URL = target.href
      process.env.COPILOT_API_REDIS_URL = redisUrl!
      process.env.COPILOT_API_CONFIG_ENCRYPTION_KEY = encryptionKey
      PATHS.APP_DIR = local
      PATHS.CONFIG_PATH = path.join(local, "config.json")
      PATHS.GITHUB_TOKEN_PATH = path.join(local, "github_token")
      await writeFile(PATHS.CONFIG_PATH, "{}")
      await writeFile(PATHS.GITHUB_TOKEN_PATH, localToken)
      Object.assign(state, {
        vsCodeVersion: "1.0.0",
        macMachineId: "fake-machine",
        vsCodeSessionId: "fake-session",
      })
      backend = createOAuthBackend({
        postgresUrl: target.href,
        redisUrl: redisUrl!,
        encryptionKey,
      })
      await backend.provision()
      const config = createPostgresConfigStore(target.href, encryptionKey)
      try {
        await config.provision({
          auth: {
            adminApiKey: "fake-admin",
            apiKeyConfigs: [
              { id: "fixture", key: "fixture-client", enabled: true },
            ],
          },
        })
      } finally {
        await config.close()
      }
      await startSharedConfig()
      await startSharedOAuth()
      expect(await readSelectedGitHubToken()).toBeNull()
      const prior = state.copilotToken
      state.copilotToken = "fixture-stale-global"
      try {
        expect(
          (await resolveCopilotRequestRuntime()).copilotToken,
        ).toBeUndefined()
      } finally {
        state.copilotToken = prior
      }
      expect(await loadSharedCopilotRuntime()).toBeUndefined()
      await expect(saveCopilotAccount("fake-write")).rejects.toThrow("offline")
      expect(await readFile(PATHS.GITHUB_TOKEN_PATH, "utf8")).toBe(localToken)
      const scope = copilotSharedScope()
      const account = { accountId: "11", login: "test", token: "fake-gh" }
      expect(scope).toBe("github.com/copilot")
      await backend.seed("github-copilot", account, scope)
      const runtimes = await Promise.all([
        loadSharedCopilotRuntime(),
        loadSharedCopilotRuntime(),
      ])
      expect(runtimes[0]?.copilotApiUrl).toBe("https://api.exchange.test")
      expect(runtimes[1]?.copilotApiUrl).toBe("https://api.exchange.test")
      expect(exchangeRequests).toBe(1)
      expect(loadModelsWith).toEqual(["Bearer fake-short-lived-copilot"])
      await stopSharedOAuth()
      await startSharedOAuth()
      expect((await loadSharedCopilotRuntime())?.copilotToken).toBe(
        "fake-short-lived-copilot",
      )
      expect(exchangeRequests).toBe(1)
      await checkCopilotGateway(
        local,
        target.href,
        redisUrl!,
        encryptionKey,
        networkFetch,
      )
      expect((await getCopilotAccounts())[0]).toEqual({
        accountId: "11",
        login: "test",
        active: true,
      })
      await backend.seed(
        "github-copilot",
        { ...account, accountId: "12" },
        scope,
      )
      await expect(loadSharedCopilotRuntime()).rejects.toThrow("accountId")
      expect((await loadSharedCopilotRuntime("12"))?.copilotToken).toBe(
        "fake-short-lived-copilot",
      )
      process.env.COPILOT_API_ENTERPRISE_URL = "https://Ghe.Example/"
      process.env.COPILOT_API_OAUTH_APP = "opencode"
      expect(copilotSharedScope()).toBe("ghe.example/opencode")
      expect(await readSelectedGitHubToken()).toBeNull()
      await backend.seed(
        "github-copilot",
        { ...account, token: "fake-opencode" },
        copilotSharedScope(),
      )
      const passthrough = await loadSharedCopilotRuntime()
      expect(passthrough?.copilotToken).toBe("fake-opencode")
      expect(loadUsersWith.at(-1)).toBe("Bearer fake-opencode")
      expect(exchangeRequests).toBe(2)
      expect(state.githubToken).toBeUndefined()
      expect(state.copilotToken).toBeUndefined()
    } finally {
      mockFetch.mockRestore()
      Object.assign(state, savedState)
      Object.assign(PATHS, savedPaths)
      for (const name of Object.keys(process.env)) {
        if (!(name in savedEnv)) delete process.env[name]
      }
      Object.assign(process.env, savedEnv)
      await stopSharedOAuth()
      await stopSharedConfig()
      await backend?.close()
      await admin`DROP DATABASE IF EXISTS ${admin(db)} WITH (FORCE)`
      await admin.close()
      await rm(local, { recursive: true, force: true })
    }
  },
  30_000,
)
