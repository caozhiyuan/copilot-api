import { afterEach, beforeEach, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { ResolvedProviderConfig } from "@copilot-api/runtime/config"
import { requestContext } from "~/lib/http/request-context"
import {
  getCredentialSlotId,
  UpstreamCooldownTracker,
  upstreamClientKeyAffinity,
} from "@copilot-api/runtime/providers/upstream-cooldown"
import {
  observeHttpQuota,
  observeProviderResponsesQuota,
  observeResponsesQuota,
  readQuotaCooldowns,
} from "~/lib/providers/upstream-quota-cooldown"
import { closeUsageStore } from "~/lib/token-usage/runtime"
import { forwardProviderImages } from "~/services/providers/provider-proxy"
import { createResponsesHttpEventStream } from "~/services/responses-http"
import {
  executeWithProviderKeyFailover,
  selectPreferredProviderConfig,
} from "~/services/upstream-failover"

const originalDbPath = process.env.COPILOT_API_SQLITE_DB_PATH
const provider: ResolvedProviderConfig = {
  name: "quota-fixture",
  type: "openai-responses",
  baseUrl: "https://upstream.invalid",
  apiKey: "fixture-upstream-1",
  apiKeys: ["fixture-upstream-1", "fixture-upstream-2"],
  authType: "authorization",
}
let directory: string

function withGatewayKey<T>(
  keyId: string,
  rootSessionId: string,
  run: () => T,
): T {
  return requestContext.run(
    {
      apiKey: { id: keyId, key: "fixture-gateway-secret" },
      rootSessionId,
      sessionAffinity: undefined,
      parentSessionId: undefined,
      traceId: "trace-fixture",
      startTime: Date.now(),
      userAgent: "fixture",
    },
    run,
  )
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-quota-cooldown-"))
  process.env.COPILOT_API_SQLITE_DB_PATH = path.join(directory, "usage.sqlite")
})

afterEach(async () => {
  await closeUsageStore()
  if (originalDbPath === undefined)
    delete process.env.COPILOT_API_SQLITE_DB_PATH
  else process.env.COPILOT_API_SQLITE_DB_PATH = originalDbPath
  fs.rmSync(directory, { recursive: true, force: true })
})

test.each(["failover", "session-balanced", "client-key-balanced"] as const)(
  "%s skips exhausted API keys across gateway keys and database reopen",
  async (apiKeyStrategy) => {
    const config = { ...provider, apiKeyStrategy }
    const tracker = new UpstreamCooldownTracker()
    const attempts: Array<string> = []
    const resetAt = Math.floor(Date.now() / 1000) + 3_600
    const first = await withGatewayKey("client-a", "root-1", () =>
      executeWithProviderKeyFailover(
        config,
        (attempt) => {
          attempts.push(attempt.apiKey)
          if (attempts.length > 1)
            return Promise.resolve(Response.json({ ok: true }))
          return Promise.resolve(
            Response.json(
              {
                error: { code: "insufficient_quota", resets_at: resetAt },
              },
              { status: 429 },
            ),
          )
        },
        { tracker },
      ),
    )
    expect(first.ok).toBe(true)
    expect(new Set(attempts).size).toBe(2)
    await closeUsageStore()

    const afterReopen: Array<string> = []
    const second = await withGatewayKey("client-b", "root-2", () =>
      executeWithProviderKeyFailover(config, (attempt) => {
        afterReopen.push(attempt.apiKey)
        return Promise.resolve(
          Response.json(
            {
              error: { type: "quota_exceeded", resets_in_seconds: 1_800 },
            },
            { status: 402 },
          ),
        )
      }),
    )
    expect(second.status).toBe(402)
    expect(afterReopen).toEqual([attempts[1]])
    expect(await second.json()).toMatchObject({
      error: { type: "quota_exceeded" },
    })

    const allCooling = await executeWithProviderKeyFailover(config, () => {
      throw new Error("A quota-exhausted credential was tried")
    })
    expect(allCooling.status).toBe(429)
    expect(Number(allCooling.headers.get("Retry-After"))).toBeGreaterThan(1_790)
    expect(Number(allCooling.headers.get("Retry-After"))).toBeLessThanOrEqual(
      1_800,
    )
  },
)

test("prefers the same upstream Key for different roots authenticated by the same gateway Key", () => {
  const tracker = new UpstreamCooldownTracker()
  const config = { ...provider, apiKeyStrategy: "client-key-balanced" as const }
  const preferred = (client: string, root: string) =>
    withGatewayKey(
      client,
      root,
      () => selectPreferredProviderConfig(config, { tracker }).apiKey,
    )

  expect(preferred("gateway:one", "root-a")).toBe(
    preferred("gateway:one", "root-b"),
  )
  expect(
    new Set(
      Array.from({ length: 32 }, (_, i) =>
        preferred(`gateway-${i}`, "same-root"),
      ),
    ).size,
  ).toBe(2)
  expect(upstreamClientKeyAffinity(undefined, "gateway:one")).not.toBe(
    upstreamClientKeyAffinity("gateway:one", undefined),
  )
})

test("stores scoped stream quota errors and leaves unrelated models and tiers healthy", async () => {
  const model = "reasoning-model"
  const event = {
    event: "error",
    data: JSON.stringify({
      type: "error",
      status_code: 429,
      error: {
        type: "usage_limit_reached",
        model,
        param: "service_tier",
        resets_in_seconds: 900,
      },
    }),
  }
  const stream = createResponsesHttpEventStream(
    new Response(
      `event: error\ndata: malformed\n\nevent: error\ndata: ${event.data}\n\n`,
    ),
  )
  const credentialId = "oauth:account-1"
  const chunks = await Array.fromAsync(
    observeResponsesQuota(stream, {
      provider: "codex",
      credentialId,
      target: { model, serviceTier: "priority" },
    }),
  )
  expect(chunks[1]).toEqual(event)
  const cooling = await readQuotaCooldowns("codex", {
    model,
    serviceTier: "fast",
  })
  expect(cooling.get(credentialId)).toBeGreaterThan(Date.now() + 890_000)
  expect(await readQuotaCooldowns("codex", { model })).toHaveProperty("size", 0)
  expect(
    await readQuotaCooldowns("codex", {
      model: "other",
      serviceTier: "priority",
    }),
  ).toHaveProperty("size", 0)
})

test("keeps generic throttles out of quota cooldown and respects Retry-After for a confirmed limit", async () => {
  const credential = {
    provider: provider.name,
    credentialId: getCredentialSlotId(provider.apiKey),
  }
  const throttle = Response.json(
    {
      error: { type: "rate_limit_exceeded" },
    },
    { status: 429, headers: { "Retry-After": "45" } },
  )
  expect(await observeHttpQuota(credential, throttle)).toBeUndefined()
  expect(await readQuotaCooldowns(provider.name, {})).toHaveProperty("size", 0)
  const quota = Response.json(
    {
      error: { code: "billing_hard_limit_reached" },
    },
    { status: 429, headers: { "Retry-After": "7200" } },
  )
  expect(await observeHttpQuota(credential, quota)).toBeGreaterThan(
    Date.now() + 7_190_000,
  )
  expect(await quota.json()).toMatchObject({
    error: { code: "billing_hard_limit_reached" },
  })
})

test("cancels unread image request bodies when every upstream API key is in quota cooldown", async () => {
  for (const apiKey of provider.apiKeys ?? []) {
    await observeHttpQuota(
      {
        provider: provider.name,
        credentialId: getCredentialSlotId(apiKey),
      },
      Response.json(
        { error: { code: "insufficient_quota", resets_in_seconds: 600 } },
        { status: 429 },
      ),
    )
  }

  let canceled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"prompt":"cat"}'))
    },
    cancel() {
      canceled = true
    },
  })
  const request = new Request("http://localhost/v1/images/generations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    duplex: "half",
  } as RequestInit)

  const response = await forwardProviderImages(provider, request, "generations")
  expect(response.status).toBe(429)
  expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(590)
  expect(canceled).toBe(true)
})

test("records quota cooldowns from non-Codex Responses SSE error events via provider failover", async () => {
  const model = "gpt-responses-fixture"
  const event = {
    type: "error",
    status_code: 429,
    error: {
      type: "usage_limit_reached",
      param: "model",
      resets_in_seconds: 900,
    },
  }
  const upstreamResponse = await executeWithProviderKeyFailover(
    provider,
    () =>
      Promise.resolve(
        new Response(`event: error\ndata: ${JSON.stringify(event)}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    { quotaTarget: { model } },
  )

  const chunks = await Array.fromAsync(
    observeProviderResponsesQuota(
      createResponsesHttpEventStream(upstreamResponse),
      upstreamResponse,
    ),
  )
  expect(chunks).toHaveLength(1)
  const cooling = await readQuotaCooldowns(provider.name, { model })
  expect(cooling.get(getCredentialSlotId(provider.apiKey))).toBeGreaterThan(
    Date.now() + 890_000,
  )
  expect(
    await readQuotaCooldowns(provider.name, { model: "other-model" }),
  ).toHaveProperty("size", 0)
})
