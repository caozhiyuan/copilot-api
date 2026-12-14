import type { MiddlewareHandler } from "hono"

import { zstdDecompress } from "node:zlib"

import { getUpstreamTransportConfig } from "@copilot-api/runtime/config"

type BinaryData = ArrayBuffer | ArrayBufferView

const ZSTD_CONTENT_ENCODING = "zstd"
const INVALID_BODY_STATUS = 400

export const zstdDecompressionMiddleware: MiddlewareHandler = async (
  c,
  next,
) => {
  const contentEncoding = c.req.header("content-encoding")?.trim().toLowerCase()
  if (contentEncoding !== ZSTD_CONTENT_ENCODING) {
    return next()
  }

  try {
    const maxOutputLength = getUpstreamTransportConfig().zstdMaxOutputBytes
    const compressedBody = new Uint8Array(await c.req.raw.arrayBuffer())
    const decompressedBody = await decompressZstd(
      compressedBody,
      maxOutputLength,
    )
    const headers = new Headers(c.req.raw.headers)
    headers.delete("content-encoding")
    headers.delete("content-length")

    c.req.raw = new Request(c.req.raw.url, {
      body: decompressedBody,
      headers,
      method: c.req.raw.method,
      signal: c.req.raw.signal,
    })
    c.req.bodyCache = {}
  } catch {
    return c.json(
      {
        error: {
          message: "Failed to decompress zstd request body.",
          type: "invalid_request_error",
        },
      },
      INVALID_BODY_STATUS,
    )
  }

  return next()
}

const decompressZstd = (
  input: Uint8Array,
  maxOutputLength: number,
): Promise<Uint8Array<ArrayBuffer>> =>
  new Promise((resolve, reject) => {
    zstdDecompress(input, { maxOutputLength }, (error, result) => {
      if (error) {
        reject(error)
        return
      }

      resolve(toUint8Array(result))
    })
  })

export const toUint8Array = (data: BinaryData): Uint8Array<ArrayBuffer> => {
  if (data instanceof Uint8Array && data.buffer instanceof ArrayBuffer) {
    return data as Uint8Array<ArrayBuffer>
  }

  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data)
  }

  const view =
    data instanceof Uint8Array ? data : (
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    )
  const copy = new Uint8Array(view.byteLength)
  copy.set(view)
  return copy
}
