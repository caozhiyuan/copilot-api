export * from "@copilot-api/core/xai-images"

const MAX_RESPONSE_IMAGE_BYTES = 32 * 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function responseHasB64Json(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== ""
}

function imageCreatedTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.trunc(value)
  }

  return Math.floor(Date.now() / 1000)
}

function trustedImageUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null

  try {
    const url = new URL(value.trim())
    // xAI's documented output CDN is imgen.x.ai. Never let an upstream
    // response turn this fallback into a request to an arbitrary host/port.
    if (
      url.protocol !== "https:"
      || url.hostname !== "imgen.x.ai"
      || url.port
      || url.username
      || url.password
    ) {
      return null
    }
    return url.toString()
  } catch {
    return null
  }
}

async function readImageBytes(response: Response): Promise<Buffer | null> {
  const declaredLength = Number(response.headers.get("content-length"))
  if (
    Number.isFinite(declaredLength)
    && declaredLength > MAX_RESPONSE_IMAGE_BYTES
  ) {
    await response.body?.cancel().catch(() => {})
    return null
  }

  if (!response.body) return null

  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  const chunks: Array<Uint8Array> = []
  let length = 0
  let complete = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        complete = true
        return length > 0 ? Buffer.concat(chunks, length) : null
      }

      length += value.byteLength
      if (length > MAX_RESPONSE_IMAGE_BYTES) return null
      chunks.push(value)
    }
  } finally {
    if (!complete) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function imageDownloadErrorResponse(): Response {
  return Response.json(
    {
      error: {
        message: "Failed to retrieve xAI image output as b64_json",
        type: "upstream_error",
      },
    },
    { status: 502 },
  )
}

interface ImageResponseOptions {
  clientSignal?: AbortSignal
  onImageUrl?: (url: string) => void
  responseFormat?: "url" | "b64_json"
}

function imageOutputUrlForLog(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null
  try {
    const url = new URL(value.trim())
    if (url.protocol !== "https:" && url.protocol !== "http:") return null
    url.username = ""
    url.password = ""
    for (const key of url.searchParams.keys()) {
      if (
        /token|secret|signature|credential|password|authorization|api[_-]?key|^key$|^sig$/iu.test(
          key,
        )
      ) {
        url.searchParams.set(key, "[REDACTED]")
      }
    }
    return url.toString()
  } catch {
    return null
  }
}

function rebuildJsonResponse(response: Response, body: string): Response {
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  if (!headers.get("content-type")) {
    headers.set("content-type", "application/json")
  }
  return new Response(body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
}

/**
 * Adapts an xAI image body to the OpenAI Images response.
 * Generation returns created: null, and edits omit created. OpenAI clients
 * require a unix timestamp. When b64_json is requested, a URL-only result
 * is downloaded from the xAI CDN with redirects disabled and a byte limit.
 */
export async function ensureImageResponseB64Json(
  response: Response,
  fetchImage: (
    url: string,
    init: RequestInit,
  ) => Promise<Response> = globalThis.fetch,
  {
    clientSignal,
    onImageUrl,
    responseFormat = "b64_json",
  }: ImageResponseOptions = {},
): Promise<Response> {
  if (!response.ok) return response

  clientSignal?.throwIfAborted()

  const body = await response.text()
  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    return rebuildJsonResponse(response, body)
  }
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    return rebuildJsonResponse(response, body)
  }

  let changed = false
  const data: Array<unknown> = []
  for (const item of payload.data) {
    if (isRecord(item) && onImageUrl) {
      const outputUrl = imageOutputUrlForLog(item.url)
      if (outputUrl) onImageUrl(outputUrl)
    }
    if (
      !isRecord(item)
      || responseFormat === "url"
      || responseHasB64Json(item.b64_json)
    ) {
      data.push(item)
      continue
    }

    const url = trustedImageUrl(item.url)
    if (!url) return imageDownloadErrorResponse()

    try {
      clientSignal?.throwIfAborted()
      const timeoutSignal = AbortSignal.timeout(60_000)
      const imageResponse = await fetchImage(url, {
        method: "GET",
        redirect: "error",
        signal:
          clientSignal ?
            AbortSignal.any([clientSignal, timeoutSignal])
          : timeoutSignal,
      })
      if (!imageResponse.ok) {
        await imageResponse.body?.cancel().catch(() => {})
        return imageDownloadErrorResponse()
      }
      const bytes = await readImageBytes(imageResponse)
      if (!bytes) return imageDownloadErrorResponse()
      data.push({
        ...item,
        b64_json: bytes.toString("base64"),
      })
      changed = true
    } catch {
      clientSignal?.throwIfAborted()
      return imageDownloadErrorResponse()
    }
  }

  const created = imageCreatedTimestamp(payload.created)
  if (!changed && payload.created === created) {
    return rebuildJsonResponse(response, body)
  }
  return rebuildJsonResponse(
    response,
    JSON.stringify({ ...payload, created, data }),
  )
}
