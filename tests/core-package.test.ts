import { describe, expect, test } from "bun:test"

import * as coreXaiImages from "@copilot-api/core/xai-images"
import { CODEX_API_BASE_URL as codexAuthBaseUrl } from "@copilot-api/runtime/auth/oauth/codex"
import {
  createProviderProxyResponse,
  createProviderProxyResponseHeaders,
} from "~/lib/http/proxy-response"
import { CODEX_API_BASE_URL as codexServiceBaseUrl } from "~/services/codex/constants"
import * as serviceXaiImages from "~/services/xai/images"

describe("workspace package parity", () => {
  test("keeps CODEX_API_BASE_URL aligned between runtime/auth and services/codex", () => {
    expect(codexServiceBaseUrl).toBe(codexAuthBaseUrl)
    expect(codexAuthBaseUrl).toBe("https://chatgpt.com/backend-api")
  })

  test("keeps xAI image response normalization in the gateway service layer", () => {
    expect("ensureImageResponseB64Json" in coreXaiImages).toBe(false)
    expect(typeof serviceXaiImages.ensureImageResponseB64Json).toBe("function")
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
