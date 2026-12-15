import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import {
  invalidateConfigCache,
  writeConfigToDisk,
} from "@copilot-api/runtime/config/config-store"
import { state } from "@copilot-api/runtime/state"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { closeUsageStore } from "~/lib/token-usage/runtime"
import type {
  ResponseInputImage,
  ResponseInputItem,
  ResponsesPayload,
  ResponsesResult,
} from "~/lib/types/responses"
import { createResponses } from "~/services/copilot/create-responses"
import { closeAllPooledWebSockets } from "~/services/responses-websocket"

type ListenerEvent = { data?: unknown; error?: unknown }
type Listener = (event: ListenerEvent) => void

const createResult = (model = "gpt-6.3-astra"): ResponsesResult => ({
  id: "resp-1",
  object: "response",
  created_at: 0,
  model,
  output: [],
  output_text: "ok",
  status: "completed",
  usage: null,
  error: null,
  incomplete_details: null,
  instructions: null,
  metadata: null,
  parallel_tool_calls: true,
  temperature: null,
  tool_choice: "auto",
  tools: [],
  top_p: null,
})

class MockWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: Array<MockWebSocket> = []
  static onSend:
    ((ws: MockWebSocket, payload: ResponsesPayload) => void) | undefined

  readonly sent: Array<ResponsesPayload> = []
  readonly headers: Record<string, string> | undefined
  readyState = MockWebSocket.CONNECTING
  private readonly listeners = new Map<string, Set<Listener>>()

  constructor(_url: string, init?: { headers?: Record<string, string> }) {
    this.headers = init?.headers
    MockWebSocket.instances.push(this)
    setTimeout(() => {
      this.readyState = MockWebSocket.OPEN
      this.emit("open", {})
    }, 0)
  }

  addEventListener(event: string, listener: Listener): void {
    const set = this.listeners.get(event) ?? new Set<Listener>()
    set.add(listener)
    this.listeners.set(event, set)
  }

  removeEventListener(event: string, listener: Listener): void {
    this.listeners.get(event)?.delete(listener)
  }

  send(data: string): void {
    const payload = JSON.parse(data) as ResponsesPayload
    this.sent.push(payload)
    setTimeout(() => {
      if (MockWebSocket.onSend) {
        MockWebSocket.onSend(this, payload)
        return
      }
      this.emitMessage({
        type: "response.completed",
        response: createResult(payload.model),
      })
    }, 0)
  }

  close(): void {
    if (this.readyState === MockWebSocket.CLOSED) return
    this.readyState = MockWebSocket.CLOSED
    this.emit("close", {})
  }

  emitMessage(event: unknown): void {
    this.emit("message", { data: JSON.stringify(event) })
  }

  private emit(event: string, payload: ListenerEvent): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload)
  }
}

const MIB = 1024 * 1024
const originalFetch = globalThis.fetch
const originalWebSocket = globalThis.WebSocket
const originalState = { ...state }
const originalConfigPath = PATHS.CONFIG_PATH
const originalGithubTokenPath = PATHS.GITHUB_TOKEN_PATH
const envKeys = [
  "COPILOT_API_SQLITE_DB_PATH",
  "COPILOT_API_SQLITE_INLINE",
  "COPILOT_API_ENTERPRISE_URL",
  "GITHUB_COPILOT_PROVIDER_BASE_URL",
] as const
const originalEnv = envKeys.map((key) => process.env[key])

const uploads: Array<{
  url: string
  authorization: string | null
  byteLength: number
  attachment: string
}> = []
const httpRequests: Array<{
  payload: ResponsesPayload
  authorization: string | null
}> = []
let rejectUploads = false
let fixedUploadUrl: string | undefined
let rejectedAttachment: string | undefined
let onUpload: (() => void) | undefined
let dbDir: string

const fetchMock = mock((input: string | URL | Request, init?: RequestInit) => {
  const rawUrl =
    input instanceof Request ? input.url
    : input instanceof URL ? input.toString()
    : input
  const url = new URL(rawUrl)
  if (url.hostname.startsWith("uploads.")) {
    onUpload?.()
    const attachment =
      fixedUploadUrl
      ?? `https://github.com/github-copilot/chat/attachments/${uploads.length + 1}`
    uploads.push({
      url: rawUrl,
      authorization: new Headers(init?.headers).get("authorization"),
      byteLength: Buffer.byteLength(init?.body as Uint8Array),
      attachment,
    })
    return Promise.resolve(
      rejectUploads ?
        new Response("forbidden", { status: 403 })
      : Response.json({ url: attachment }),
    )
  }

  const payload = JSON.parse(init?.body as string) as ResponsesPayload
  httpRequests.push({
    payload,
    authorization: new Headers(init?.headers).get("authorization"),
  })
  if (
    rejectedAttachment
    && collectImageUrls(payload).includes(rejectedAttachment)
  ) {
    return Promise.resolve(
      Response.json(
        { error: { code: "vision_attachment_not_accessible" } },
        { status: 400 },
      ),
    )
  }
  return Promise.resolve(Response.json(createResult(payload.model)))
})

function configureUploads(config: {
  useCopilotChatImageUploads?: boolean
  useCopilotResponsesImageUploads?: boolean
}): void {
  writeConfigToDisk(config)
  invalidateConfigCache()
}

function inputImage(size: number, seed = 1): ResponseInputImage {
  return {
    type: "input_image",
    image_url: `data:image/png;base64,${Buffer.alloc(size, seed).toString("base64")}`,
    detail: "low",
  }
}

function collectImageUrls(payload: ResponsesPayload): Array<string> {
  if (!Array.isArray(payload.input)) return []
  const urls: Array<string> = []
  for (const item of payload.input) {
    if (!item || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    const parts: Array<unknown> =
      Array.isArray(record.content) ? record.content
      : Array.isArray(record.output) ? record.output
      : []
    for (const part of parts) {
      if (!part || typeof part !== "object") continue
      const image = part as Partial<ResponseInputImage>
      if (image.type === "input_image" && typeof image.image_url === "string") {
        urls.push(image.image_url)
      }
    }
  }
  return urls
}

async function collectChunks(stream: unknown) {
  const chunks: Array<{ event?: string; data?: string }> = []
  for await (const chunk of stream as AsyncIterable<{
    event?: string
    data?: string
  }>) {
    chunks.push(chunk)
  }
  return chunks
}

beforeEach(async () => {
  dbDir = await mkdtemp(path.join(tmpdir(), "copilot-responses-attachments-"))
  PATHS.CONFIG_PATH = path.join(dbDir, "config.json")
  PATHS.GITHUB_TOKEN_PATH = path.join(dbDir, "github_token")
  configureUploads({ useCopilotResponsesImageUploads: true })
  process.env.COPILOT_API_SQLITE_DB_PATH = path.join(dbDir, "usage.sqlite")
  process.env.COPILOT_API_SQLITE_INLINE = "1"
  delete process.env.COPILOT_API_ENTERPRISE_URL
  delete process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
  Object.assign(state, {
    githubToken: "gho_responses_test",
    githubTokenSource: originalState.githubTokenSource,
    copilotToken: "copilot-responses-test",
    copilotApiUrl: "https://api.githubcopilot.com",
    accountType: "individual",
    vsCodeVersion: "1.0.0",
    models: originalState.models,
  })
  uploads.length = 0
  httpRequests.length = 0
  MockWebSocket.instances = []
  MockWebSocket.onSend = undefined
  rejectUploads = false
  fixedUploadUrl = undefined
  rejectedAttachment = undefined
  onUpload = undefined
  globalThis.fetch = fetchMock as unknown as typeof fetch
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket
})

afterEach(async () => {
  closeAllPooledWebSockets()
  globalThis.fetch = originalFetch
  globalThis.WebSocket = originalWebSocket
  Object.assign(state, originalState)
  await closeUsageStore()
  PATHS.CONFIG_PATH = originalConfigPath
  PATHS.GITHUB_TOKEN_PATH = originalGithubTokenPath
  invalidateConfigCache()
  for (const [index, key] of envKeys.entries()) {
    const value = originalEnv[index]
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  await rm(dbDir, { recursive: true, force: true })
})

test("requires useCopilotResponsesImageUploads opt-in and stays independent of Chat Completions switch", async () => {
  const image = inputImage(1024, 1)
  const payload: ResponsesPayload = {
    model: "gpt-6.3-astra",
    input: [{ role: "user", content: [image] }],
    stream: false,
  }

  configureUploads({ useCopilotChatImageUploads: true })
  await createResponses(payload, {
    initiator: "user",
    requestId: "opt-in-off",
    transport: "http",
    vision: true,
  })
  expect(uploads).toHaveLength(0)
  expect(collectImageUrls(httpRequests[0].payload)).toEqual([image.image_url!])

  configureUploads({ useCopilotResponsesImageUploads: true })
  await createResponses(payload, {
    initiator: "user",
    requestId: "opt-in-on",
    transport: "http",
    vision: true,
  })
  expect(uploads).toHaveLength(1)
  expect(collectImageUrls(httpRequests[1].payload)).toEqual([
    uploads[0].attachment,
  ])
  expect(image.image_url).toStartWith("data:image/png;base64,")
})

test("uploads message and tool output images, deduplicates them, preserves detail, and skips external/file_id images", async () => {
  const shared = inputImage(2048, 2)
  const toolImage = inputImage(2048, 3)
  const external: ResponseInputImage = {
    type: "input_image",
    image_url: "https://example.com/already-hosted.png",
    detail: "high",
  }
  const withFileId: ResponseInputImage = {
    type: "input_image",
    image_url: shared.image_url,
    file_id: "file-123",
  }
  const input: Array<ResponseInputItem> = [
    { role: "user", content: [shared, external, withFileId] },
    { type: "function_call_output", call_id: "c1", output: [shared] },
    { type: "custom_tool_call_output", call_id: "c2", output: [toolImage] },
    { role: "user", content: "follow-up" },
  ]

  await createResponses(
    { model: "gpt-6.3-astra", input, stream: false },
    {
      initiator: "user",
      requestId: "locations",
      transport: "http",
      vision: true,
    },
  )

  expect(uploads).toHaveLength(2)
  const sent = httpRequests[0].payload
  expect(collectImageUrls(sent)).toEqual([
    uploads[0].attachment,
    "https://example.com/already-hosted.png",
    shared.image_url!,
    uploads[0].attachment,
    uploads[1].attachment,
  ])
  const sentFirstImage = ((
    sent.input as Array<{ content?: Array<ResponseInputImage> }>
  )[0].content?.[0] ?? {}) as Record<string, unknown>
  expect(sentFirstImage.detail).toBe("low")
  expect(sentFirstImage).not.toHaveProperty("media_type")
})

test("shrinks oversized >16 MiB image history below the WebSocket cap and reuses cached URLs after reconnect", async () => {
  const input: Array<ResponseInputItem> = [
    {
      role: "user",
      content: [inputImage(4 * MIB, 10), inputImage(4 * MIB, 11)],
    },
    {
      type: "function_call_output",
      call_id: "view-1",
      output: [inputImage(5 * MIB, 12)],
    },
    { role: "user", content: "short follow-up" },
  ]
  expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(16 * MIB)

  const firstChunks = await collectChunks(
    await createResponses(
      { model: "gpt-6.3-astra", input, stream: true },
      {
        initiator: "user",
        requestId: "ws-replay",
        transport: "websocket",
        vision: true,
      },
    ),
  )
  expect(firstChunks.map((c) => c.event)).toEqual(["response.completed"])
  expect(uploads).toHaveLength(3)
  expect(MockWebSocket.instances).toHaveLength(1)
  expect(collectImageUrls(MockWebSocket.instances[0].sent[0])).toEqual(
    uploads.map((u) => u.attachment),
  )

  // Simulate pooled WebSocket idle expiration and replay the full history on a fresh socket.
  closeAllPooledWebSockets()

  const secondChunks = await collectChunks(
    await createResponses(
      { model: "gpt-6.3-astra", input, stream: true },
      {
        initiator: "user",
        requestId: "ws-replay",
        transport: "websocket",
        vision: true,
      },
    ),
  )
  expect(secondChunks.map((c) => c.event)).toEqual(["response.completed"])
  expect(uploads).toHaveLength(3)
  expect(MockWebSocket.instances).toHaveLength(2)
  expect(collectImageUrls(MockWebSocket.instances[1].sent[0])).toEqual(
    uploads.map((u) => u.attachment),
  )
})

test("retries once on WebSocket when Copilot rejects a stale attachment URL as the first error event", async () => {
  const payload: ResponsesPayload = {
    model: "gpt-6.3-astra",
    input: [{ role: "user", content: [inputImage(1024, 20)] }],
    stream: true,
  }

  // Prime cache with attachment #1.
  await createResponses(
    { ...payload, stream: false },
    { initiator: "user", requestId: "prime", transport: "http", vision: true },
  )
  const staleUrl = uploads[0].attachment

  MockWebSocket.onSend = (ws, sent) => {
    if (collectImageUrls(sent).includes(staleUrl)) {
      ws.emitMessage({
        type: "error",
        error: {
          code: "vision_attachment_not_accessible",
          message: "Attachment is no longer accessible",
        },
      })
      return
    }
    ws.emitMessage({
      type: "response.completed",
      response: createResult(sent.model),
    })
  }

  const chunks = await collectChunks(
    await createResponses(payload, {
      initiator: "user",
      requestId: "ws-stale-retry",
      transport: "websocket",
      vision: true,
    }),
  )

  expect(chunks.map((c) => c.event)).toEqual(["response.completed"])
  expect(uploads).toHaveLength(2)
  expect(MockWebSocket.instances).toHaveLength(2)
  expect(MockWebSocket.instances[0].readyState).toBe(MockWebSocket.CLOSED)
  expect(collectImageUrls(MockWebSocket.instances[1].sent[0])).toEqual([
    uploads[1].attachment,
  ])
})

test("falls back to inline image on WebSocket retry when re-upload fails and stops if URL is unchanged", async () => {
  const image = inputImage(1024, 21)
  const payload: ResponsesPayload = {
    model: "gpt-6.3-astra",
    input: [{ role: "user", content: [image] }],
    stream: true,
  }

  await createResponses(
    { ...payload, stream: false },
    {
      initiator: "user",
      requestId: "prime-inline",
      transport: "http",
      vision: true,
    },
  )
  const staleUrl = uploads[0].attachment
  rejectUploads = true

  MockWebSocket.onSend = (ws, sent) => {
    if (collectImageUrls(sent).includes(staleUrl)) {
      ws.emitMessage({
        type: "error",
        error: { code: null, message: "failed to inline attachments" },
      })
      return
    }
    ws.emitMessage({
      type: "response.completed",
      response: createResult(sent.model),
    })
  }

  const chunks = await collectChunks(
    await createResponses(payload, {
      initiator: "user",
      requestId: "ws-inline-fallback",
      transport: "websocket",
      vision: true,
    }),
  )
  expect(chunks.map((c) => c.event)).toEqual(["response.completed"])
  expect(collectImageUrls(MockWebSocket.instances[1].sent[0])).toEqual([
    image.image_url!,
  ])

  // If re-upload returns the identical rejected URL, yield the error without looping.
  rejectUploads = false
  fixedUploadUrl = "https://github.com/github-copilot/chat/attachments/fixed"
  const fixedPayload: ResponsesPayload = {
    model: "gpt-6.3-astra",
    input: [{ role: "user", content: [inputImage(1024, 22)] }],
    stream: true,
  }
  MockWebSocket.onSend = (ws) => {
    ws.emitMessage({
      type: "error",
      error: {
        code: "vision_attachment_not_accessible",
        message: "still inaccessible",
      },
    })
  }
  const unchangedChunks = await collectChunks(
    await createResponses(fixedPayload, {
      initiator: "user",
      requestId: "ws-unchanged",
      transport: "websocket",
      vision: true,
    }),
  )
  expect(unchangedChunks.map((c) => c.event)).toEqual(["error"])
})

test("evicts stale cached attachment when WebSocket fails mid-stream with response.failed", async () => {
  const payload: ResponsesPayload = {
    model: "gpt-6.3-astra",
    input: [{ role: "user", content: [inputImage(1024, 23)] }],
    stream: true,
  }
  await createResponses(
    { ...payload, stream: false },
    {
      initiator: "user",
      requestId: "prime-late",
      transport: "http",
      vision: true,
    },
  )
  const staleUrl = uploads[0].attachment

  MockWebSocket.onSend = (ws, sent) => {
    if (collectImageUrls(sent).includes(staleUrl)) {
      ws.emitMessage({
        type: "response.created",
        response: { ...createResult(sent.model), status: "in_progress" },
      })
      ws.emitMessage({
        type: "response.failed",
        response: {
          ...createResult(sent.model),
          status: "failed",
          error: {
            code: "vision_attachment_not_accessible",
            message: "Attachment expired",
          },
        },
      })
      return
    }
    ws.emitMessage({
      type: "response.completed",
      response: createResult(sent.model),
    })
  }

  const first = await collectChunks(
    await createResponses(payload, {
      initiator: "user",
      requestId: "ws-late-fail",
      transport: "websocket",
      vision: true,
    }),
  )
  expect(first.map((c) => c.event)).toEqual([
    "response.created",
    "response.failed",
  ])

  const second = await collectChunks(
    await createResponses(payload, {
      initiator: "user",
      requestId: "ws-late-fail",
      transport: "websocket",
      vision: true,
    }),
  )
  expect(second.map((c) => c.event)).toEqual(["response.completed"])
  expect(uploads).toHaveLength(2)
})

test("retries once over HTTP when Copilot rejects a cached attachment and keeps credentials paired on account switch", async () => {
  const payload: ResponsesPayload = {
    model: "gpt-6.3-astra",
    input: [{ role: "user", content: [inputImage(1024, 30)] }],
    stream: false,
  }

  // First call primes cache; simulate concurrent account switch during upload.
  onUpload = () => {
    state.githubToken = "gho_other_account"
    state.copilotToken = "copilot-other-account"
  }
  await createResponses(payload, {
    initiator: "user",
    requestId: "http-account-switch",
    transport: "http",
    vision: true,
  })
  expect(uploads[0].authorization).toBe("Bearer gho_responses_test")
  expect(httpRequests[0].authorization).toBe("Bearer copilot-responses-test")

  // Restore original credentials, mark attachment #1 as rejected, verify HTTP retry re-uploads.
  onUpload = undefined
  state.githubToken = "gho_responses_test"
  state.copilotToken = "copilot-responses-test"
  rejectedAttachment = uploads[0].attachment

  await createResponses(payload, {
    initiator: "user",
    requestId: "http-stale-retry",
    transport: "http",
    vision: true,
  })
  expect(uploads).toHaveLength(2)
  expect(httpRequests).toHaveLength(3)
  expect(collectImageUrls(httpRequests[1].payload)).toEqual([
    uploads[0].attachment,
  ])
  expect(collectImageUrls(httpRequests[2].payload)).toEqual([
    uploads[1].attachment,
  ])
})

test("leaves images inline for legacy ghu_* tokens and non-array inputs", async () => {
  state.githubToken = "ghu_legacy_token"
  const image = inputImage(1024, 40)
  await createResponses(
    {
      model: "gpt-6.3-astra",
      input: [{ role: "user", content: [image] }],
      stream: false,
    },
    { initiator: "user", requestId: "legacy", transport: "http", vision: true },
  )
  expect(uploads).toHaveLength(0)
  expect(collectImageUrls(httpRequests[0].payload)).toEqual([image.image_url!])

  state.githubToken = "gho_responses_test"
  await createResponses(
    { model: "gpt-6.3-astra", input: "plain string", stream: false },
    { initiator: "user", requestId: "string", transport: "http", vision: true },
  )
  expect(uploads).toHaveLength(0)
})
