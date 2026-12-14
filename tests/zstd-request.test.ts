import { describe, expect, spyOn, test } from "bun:test"
import { Hono } from "hono"

import * as config from "@copilot-api/runtime/config"
import {
  toUint8Array,
  zstdDecompressionMiddleware,
} from "~/lib/http/zstd-request"
import { createServer } from "~/server"

const createApp = () => {
  const app = new Hono()

  app.use(zstdDecompressionMiddleware)
  app.post("/echo", async (c) =>
    c.json({
      contentEncoding: c.req.header("content-encoding") ?? null,
      contentLength: c.req.raw.headers.get("content-length"),
      payload: await c.req.json(),
    }),
  )

  return app
}

describe("zstd request middleware", () => {
  test("is registered only on Responses API routes", () => {
    const registeredPaths = createServer()
      .routes.filter((route) => route.handler === zstdDecompressionMiddleware)
      .map((route) => route.path)

    expect(registeredPaths).toEqual([
      "/responses/*",
      "/v1/responses/*",
      "/:provider/v1/responses/*",
      "/:provider/responses/*",
    ])
  })

  test("decompresses zstd encoded json request bodies", async () => {
    const app = createApp()
    const payload = { model: "gpt-5", messages: [{ role: "user" }] }
    const body = await Bun.zstdCompress(JSON.stringify(payload))

    const response = await app.request("/echo", {
      body,
      headers: {
        "content-encoding": "zstd",
        "content-length": String(body.byteLength),
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      contentEncoding: null,
      contentLength: null,
      payload,
    })
  })

  test("leaves unencoded request bodies unchanged", async () => {
    const app = createApp()
    const payload = { ok: true }

    const response = await app.request("/echo", {
      body: JSON.stringify(payload),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ payload })
  })

  test("rejects invalid zstd request bodies", async () => {
    const app = createApp()

    const response = await app.request("/echo", {
      body: "not-zstd",
      headers: {
        "content-encoding": "zstd",
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: {
        message: "Failed to decompress zstd request body.",
        type: "invalid_request_error",
      },
    })
  })

  test("normalizes binary decompression outputs into ArrayBuffer-backed Uint8Array", () => {
    const direct = new Uint8Array([1, 2, 3])
    expect(toUint8Array(direct)).toBe(direct)

    const arrayBuffer = new Uint8Array([4, 5, 6]).buffer
    const fromBuffer = toUint8Array(arrayBuffer)
    expect(fromBuffer.buffer).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(fromBuffer)).toEqual([4, 5, 6])

    const view = new DataView(new Uint8Array([7, 8, 9, 10]).buffer, 1, 2)
    const fromView = toUint8Array(view)
    expect(fromView.buffer).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(fromView)).toEqual([8, 9])

    const shared = new SharedArrayBuffer(3)
    const sharedView = new Uint8Array(shared)
    sharedView.set([11, 12, 13])
    const fromShared = toUint8Array(sharedView)
    expect(fromShared.buffer).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(fromShared)).toEqual([11, 12, 13])
  })

  test("rejects zstd bodies exceeding configured zstdMaxOutputBytes", async () => {
    const app = createApp()
    const body = await Bun.zstdCompress(
      JSON.stringify({ pad: "a".repeat(2048) }),
    )
    const spy = spyOn(config, "getUpstreamTransportConfig").mockReturnValue({
      ...config.defaultUpstreamTransportConfig,
      zstdMaxOutputBytes: 128,
    })

    try {
      const response = await app.request("/echo", {
        body,
        headers: {
          "content-encoding": "zstd",
          "content-type": "application/json",
        },
        method: "POST",
      })

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: {
          message: "Failed to decompress zstd request body.",
          type: "invalid_request_error",
        },
      })
      const smallBody = await Bun.zstdCompress(JSON.stringify({ ok: true }))
      const allowed = await app.request("/echo", {
        body: smallBody,
        headers: {
          "content-encoding": "zstd",
          "content-type": "application/json",
        },
        method: "POST",
      })
      expect(allowed.status).toBe(200)
    } finally {
      spy.mockRestore()
    }
  })
})
