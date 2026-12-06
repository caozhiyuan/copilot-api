import { describe, expect, test } from "bun:test"

import {
  CLAUDE_ENV_DEFAULTS,
  CODEX_ENABLED_REASONING_EFFORTS,
  CODEX_STATIC_DEFAULTS,
} from "@copilot-api/core/client-presets"
import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import { isValidCostAmount } from "@copilot-api/core/currency"
import { getDefaultImageModel } from "@copilot-api/core/image-models"
import {
  isWildcardHostname,
  normalizeHostnameBase,
} from "@copilot-api/core/server-host"
import * as coreXaiImages from "@copilot-api/core/xai-images"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { state as runtimeState } from "@copilot-api/runtime/state"
import { PATHS as runtimePaths } from "@copilot-api/runtime/storage/paths"
import { modelsDevCatalogFixture as runtimeCatalogFixture } from "@copilot-api/runtime/testing/models-dev-catalog"
import {
  createProviderProxyResponse,
  createProviderProxyResponseHeaders,
} from "~/lib/http/proxy-response"
import { CODEX_API_BASE_URL as codexAuthBaseUrl } from "~/lib/auth/oauth/codex"
import { GITHUB_COPILOT_PROVIDER as libCopilotProvider } from "~/lib/providers/github-copilot-provider"
import { state as libState } from "~/lib/state"
import { PATHS as libPaths } from "~/lib/storage/paths"
import { CODEX_API_BASE_URL as codexServiceBaseUrl } from "~/services/codex/constants"
import * as serviceXaiImages from "~/services/xai/images"
import { modelsDevCatalogFixture as rootCatalogFixture } from "./fixtures/models-dev-catalog"

describe("@copilot-api/core workspace package", () => {
  test("exposes shared client presets and browser-safe helpers", () => {
    expect(CLAUDE_ENV_DEFAULTS.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("400000")
    expect(CLAUDE_ENV_DEFAULTS.MCP_CONNECT_TIMEOUT_MS).toBe("20000")
    expect(CODEX_ENABLED_REASONING_EFFORTS).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "ultra",
      "max",
    ])
    expect(CODEX_STATIC_DEFAULTS.modelContextWindow).toBe(400000)
    expect(CODEX_STATIC_DEFAULTS.analyticsEnabled).toBe(false)

    expect(new ConfigEditorError("validation", "bad value").code).toBe(
      "validation",
    )
    expect(isValidCostAmount(12.5)).toBe(true)
    expect(getDefaultImageModel("codex")).toBe("gpt-image-2")
    expect(isWildcardHostname("[::]")).toBe(true)
    expect(normalizeHostnameBase("[::1]")).toBe("::1")
    expect(
      coreXaiImages.translateXaiImageGeneration(
        { prompt: "a cat" },
        "grok-imagine-image",
      ),
    ).toMatchObject({
      model: "grok-imagine-image",
      prompt: "a cat",
    })
    expect("ensureImageResponseB64Json" in coreXaiImages).toBe(false)
    expect(typeof serviceXaiImages.ensureImageResponseB64Json).toBe("function")
  })

  test("keeps CODEX_API_BASE_URL aligned between lib/auth and services/codex", () => {
    expect(codexServiceBaseUrl).toBe(codexAuthBaseUrl)
    expect(codexAuthBaseUrl).toBe("https://chatgpt.com/backend-api")
  })
})

describe("@copilot-api/runtime workspace package", () => {
  test("shares canonical runtime singletons and fixtures with src/lib re-exports", () => {
    expect(libState).toBe(runtimeState)
    expect(libPaths).toBe(runtimePaths)
    expect(libCopilotProvider).toBe(GITHUB_COPILOT_PROVIDER)
    expect(rootCatalogFixture).toBe(runtimeCatalogFixture)
  })
})

describe("proxy-response helpers", () => {
  test("strips hop-by-hop and encoding headers while preserving safe response headers", () => {
    const headers = createProviderProxyResponseHeaders(
      new Headers({
        "content-type": "application/json",
        "x-request-id": "req_123",
        connection: "keep-alive",
        "content-encoding": "gzip",
        "content-length": "999",
        "keep-alive": "timeout=5",
        "proxy-authenticate": "Basic",
        "proxy-authorization": "secret",
        te: "trailers",
        trailer: "Expires",
        "transfer-encoding": "chunked",
        upgrade: "websocket",
      }),
    )

    expect(headers.get("content-type")).toBe("application/json")
    expect(headers.get("x-request-id")).toBe("req_123")
    for (const stripped of [
      "connection",
      "content-encoding",
      "content-length",
      "keep-alive",
      "proxy-authenticate",
      "proxy-authorization",
      "te",
      "trailer",
      "transfer-encoding",
      "upgrade",
    ]) {
      expect(headers.has(stripped)).toBe(false)
    }
  })

  test("creates proxy responses with original or overridden body streams", async () => {
    const makeUpstream = () =>
      new Response('{"ok":true}', {
        status: 201,
        statusText: "Created",
        headers: {
          "content-type": "application/json",
          "content-encoding": "br",
          "x-custom": "1",
        },
      })

    const passthrough = createProviderProxyResponse(makeUpstream())
    expect(passthrough.status).toBe(201)
    expect(passthrough.statusText).toBe("Created")
    expect(passthrough.headers.get("content-encoding")).toBeNull()
    expect(passthrough.headers.get("x-custom")).toBe("1")
    expect(await passthrough.text()).toBe('{"ok":true}')

    const overrideBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("override"))
        controller.close()
      },
    })
    const overridden = createProviderProxyResponse(makeUpstream(), overrideBody)
    expect(await overridden.text()).toBe("override")
  })
})
