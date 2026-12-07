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
  ChatCompletionsPayload,
  ImagePart,
  Message,
} from "~/lib/types/chat-completions"
import {
  CopilotChatCompletionsContextLengthError,
  createChatCompletions,
} from "~/services/copilot/create-chat-completions"

const MIB = 1024 * 1024
const originalFetch = globalThis.fetch
const originalState = { ...state }
const originalConfigPath = PATHS.CONFIG_PATH
const envKeys = [
  "COPILOT_API_SQLITE_DB_PATH",
  "COPILOT_API_SQLITE_INLINE",
  "COPILOT_API_ENTERPRISE_URL",
  "GITHUB_COPILOT_PROVIDER_BASE_URL",
] as const
const originalEnv = envKeys.map((key) => process.env[key])
const uploads: Array<{
  url: URL
  headers: Headers
  byteLength: number
  attachment: string
}> = []
const chats: Array<ChatCompletionsPayload> = []
const chatAuthorizations: Array<string | null> = []
let rejectUploads = false
let rejectedAttachment: string | undefined
let onUpload: (() => void) | undefined
let dbDir: string

const fetchMock = mock((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.hostname === "uploads.github.com") {
    onUpload?.()
    const attachment = `https://github.com/github-copilot/chat/attachments/${uploads.length + 1}`
    uploads.push({
      url,
      headers: new Headers(init?.headers),
      byteLength: Buffer.byteLength(init?.body as Uint8Array),
      attachment,
    })
    return Promise.resolve(
      rejectUploads ?
        new Response(null, { status: 403 })
      : Response.json({ url: attachment }),
    )
  }

  const chat = JSON.parse(init?.body as string) as ChatCompletionsPayload
  chats.push(chat)
  chatAuthorizations.push(new Headers(init?.headers).get("authorization"))
  const rejected = rejectedAttachment
  if (
    rejected
    && chat.messages.some((message) => imageUrls(message).includes(rejected))
  ) {
    return Promise.resolve(
      Response.json(
        { error: { code: "vision_attachment_not_accessible" } },
        { status: 400 },
      ),
    )
  }
  return Promise.resolve(Response.json({ id: "chat-test", choices: [] }))
})

beforeEach(async () => {
  dbDir = await mkdtemp(path.join(tmpdir(), "copilot-chat-attachments-"))
  PATHS.CONFIG_PATH = path.join(dbDir, "config.json")
  configureImageUploads(true)
  process.env.COPILOT_API_SQLITE_DB_PATH = path.join(dbDir, "usage.sqlite")
  process.env.COPILOT_API_SQLITE_INLINE = "1"
  delete process.env.COPILOT_API_ENTERPRISE_URL
  delete process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
  Object.assign(state, {
    githubToken: "github-oauth-test",
    copilotToken: "copilot-test",
    copilotApiUrl: "https://api.githubcopilot.com",
    accountType: "individual",
    vsCodeVersion: "1.0.0",
  })
  uploads.length = 0
  chats.length = 0
  chatAuthorizations.length = 0
  rejectUploads = false
  rejectedAttachment = undefined
  onUpload = undefined
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  Object.assign(state, {
    githubToken: originalState.githubToken,
    copilotToken: originalState.copilotToken,
    copilotApiUrl: originalState.copilotApiUrl,
    accountType: originalState.accountType,
    vsCodeVersion: originalState.vsCodeVersion,
  })
  await closeUsageStore()
  PATHS.CONFIG_PATH = originalConfigPath
  invalidateConfigCache()
  for (const [index, key] of envKeys.entries()) {
    const value = originalEnv[index]
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  await rm(dbDir, { recursive: true, force: true })
})

function configureImageUploads(enabled: boolean | undefined): void {
  writeConfigToDisk({ useCopilotChatImageUploads: enabled })
  invalidateConfigCache()
}

function image(size: number, seed = 1): ImagePart {
  return {
    type: "image_url",
    image_url: {
      url: `data:image/png;base64,${Buffer.alloc(size, seed).toString("base64")}`,
      detail: "high",
    },
  }
}

function imageUrls(message: Message): Array<string> {
  return Array.isArray(message.content) ?
      message.content.flatMap((part) =>
        part.type === "image_url" ? [part.image_url.url] : [],
      )
    : []
}

const payload = (...messages: Array<Message>): ChatCompletionsPayload => ({
  model: "gemini-4-neon",
  messages,
})

test("requires opt-in and bypasses a stored attachment after disabling uploads", async () => {
  const picture = image(1024)
  const request = payload({ role: "user", content: [picture] })

  configureImageUploads(undefined)
  await createChatCompletions(request, { requestId: "default" })
  expect(uploads).toHaveLength(0)
  expect(imageUrls(chats[0].messages[0])).toEqual([picture.image_url.url])

  configureImageUploads(true)
  await createChatCompletions(request, { requestId: "enabled" })
  expect(uploads).toHaveLength(1)
  expect(imageUrls(chats[1].messages[0])).toEqual([uploads[0].attachment])

  configureImageUploads(false)
  await createChatCompletions(request, { requestId: "disabled" })
  expect(uploads).toHaveLength(1)
  expect(imageUrls(chats[2].messages[0])).toEqual([picture.image_url.url])
})

test.each(["individual", "business", "enterprise"])(
  "uploads attachments on the GitHub.com %s Copilot host",
  async (accountType) => {
    state.accountType = accountType
    state.copilotApiUrl = `https://api.${accountType}.githubcopilot.com`
    await createChatCompletions(
      payload({ role: "user", content: [image(3 * MIB)] }),
      { requestId: "plan-host" },
    )

    expect(uploads).toHaveLength(1)
    expect(imageUrls(chats[0].messages[0])).toEqual([uploads[0].attachment])
  },
)

test("keeps images inline for a GitHub Enterprise Cloud tenant domain", async () => {
  process.env.COPILOT_API_ENTERPRISE_URL = "tenant.ghe.com"
  const picture = image(3 * MIB)
  await createChatCompletions(payload({ role: "user", content: [picture] }), {
    requestId: "enterprise-domain",
  })

  expect(uploads).toHaveLength(0)
  expect(imageUrls(chats[0].messages[0])).toEqual([picture.image_url.url])
})

test("uploads only images from the latest user message and keeps the input intact", async () => {
  const first = image(1024, 2)
  const earlier = image(1024, 3)
  const latest = image(3 * MIB)
  const tool = image(1024, 4)
  const request = payload(
    { role: "user", content: [first] },
    { role: "assistant", content: "Earlier answer" },
    { role: "user", content: [earlier] },
    { role: "user", content: [latest] },
    { role: "tool", content: [tool] },
  )
  await createChatCompletions(request, {
    requestId: "latest",
    applyResponsesBodyLimit: true,
  })

  expect(uploads).toHaveLength(1)
  expect(uploads[0].url.pathname).toBe("/copilot/chat/attachments")
  expect(uploads[0].url.searchParams.get("name")).toBe("image.png")
  expect(uploads[0].url.searchParams.get("content_type")).toBe("image/png")
  expect(uploads[0].headers.get("authorization")).toBe(
    "Bearer github-oauth-test",
  )
  expect(uploads[0].headers.get("content-type")).toBe(
    "application/octet-stream",
  )
  expect(uploads[0].headers.get("user-agent")).toMatch(/^GitHubCopilotChat\//u)
  expect([...uploads[0].headers.keys()]).toEqual([
    "authorization",
    "content-type",
    "user-agent",
    "x-vscode-user-agent-library-version",
  ])
  expect(uploads[0].headers.get("x-vscode-user-agent-library-version")).toBe(
    "electron-fetch",
  )
  expect(uploads[0].byteLength).toBe(3 * MIB)
  expect(chats[0].messages[0].content).toEqual([first])
  expect(chats[0].messages[2].content).toEqual([earlier])
  expect(chats[0].messages[3].content).toEqual([
    {
      ...latest,
      image_url: {
        url: uploads[0].attachment,
        detail: "high",
        media_type: "image/png",
      },
    },
  ])
  expect(chats[0].messages[4].content).toEqual([tool])
  expect(latest.image_url.url).toStartWith("data:image/png;base64,")
})

test("does not select a previous user image when the latest user message is text", async () => {
  const earlier = image(3 * MIB)
  await createChatCompletions(
    payload(
      { role: "user", content: [earlier] },
      { role: "assistant", content: "Previous turn" },
      { role: "user", content: "Follow up" },
    ),
    { requestId: "text" },
  )

  expect(uploads).toHaveLength(0)
  expect(chats[0].messages[0].content).toEqual([earlier])
})

test("uploads the latest image without rewriting oversized history", async () => {
  const earlier = image(4 * MIB, 2)
  const latest = image(512 * 1024)
  await createChatCompletions(
    payload(
      { role: "user", content: [earlier] },
      { role: "assistant", content: "Previous turn" },
      { role: "user", content: [latest] },
    ),
    { requestId: "oversized-history" },
  )

  expect(uploads).toHaveLength(1)
  expect(chats[0].messages[0].content).toEqual([earlier])
  expect(imageUrls(chats[0].messages[2])).toEqual([uploads[0].attachment])
})

test("keeps upload and inference on the same credentials during an account switch", async () => {
  onUpload = () => {
    state.githubToken = "new-github-token"
    state.copilotToken = "new-copilot-token"
  }
  await createChatCompletions(
    payload({ role: "user", content: [image(3 * MIB)] }),
    { requestId: "account-switch" },
  )

  expect(uploads[0].headers.get("authorization")).toBe(
    "Bearer github-oauth-test",
  )
  expect(chatAuthorizations).toEqual(["Bearer copilot-test"])
})

test("reuses one upload across sessions and a SQLite reopen, scoped to the GitHub credential", async () => {
  const request = payload({ role: "user", content: [image(3 * MIB)] })
  await createChatCompletions(request, { requestId: "one", sessionId: "one" })
  await closeUsageStore()
  await createChatCompletions(request, { requestId: "two", sessionId: "two" })

  expect(uploads).toHaveLength(1)
  expect(imageUrls(chats[0].messages[0])).toEqual([uploads[0].attachment])
  expect(imageUrls(chats[1].messages[0])).toEqual([uploads[0].attachment])

  state.githubToken = "another-github-oauth-test"
  await createChatCompletions(request, { requestId: "other" })
  expect(uploads).toHaveLength(2)
  expect(imageUrls(chats[2].messages[0])).toEqual([uploads[1].attachment])
})

test("uploads every supported Base64 image in a small first message", async () => {
  const first = image(1024)
  const second = image(1024, 2)
  const remote: ImagePart = {
    type: "image_url",
    image_url: { url: "https://example.test/direct.png" },
  }
  const request = payload({
    role: "user",
    content: [first, second, remote, first],
  })

  await createChatCompletions(request, { requestId: "small" })
  await createChatCompletions(request, { requestId: "again" })

  expect(uploads).toHaveLength(2)
  const urls = imageUrls(chats[0].messages[0])
  expect(new Set(urls.slice(0, 2))).toEqual(
    new Set(uploads.map(({ attachment }) => attachment)),
  )
  expect(urls.slice(2)).toEqual([remote.image_url.url, urls[0]])
  expect(imageUrls(chats[1].messages[0])).toEqual(urls)
})

test("shares an upload when requests with the same image overlap", async () => {
  const request = payload({ role: "user", content: [image(3 * MIB)] })
  await Promise.all([
    createChatCompletions(request, { requestId: "one" }),
    createChatCompletions(request, { requestId: "two" }),
  ])

  expect(uploads).toHaveLength(1)
  expect(chats.map((chat) => imageUrls(chat.messages[0]))).toEqual([
    [uploads[0].attachment],
    [uploads[0].attachment],
  ])
})

test("falls back to the inline image when uploads are rejected", async () => {
  rejectUploads = true
  const picture = image(3 * MIB)
  const request = payload({ role: "user", content: [picture] })
  await createChatCompletions(request, { requestId: "fallback" })
  expect(uploads).toHaveLength(1)
  expect(imageUrls(chats[0].messages[0])).toEqual([picture.image_url.url])
  const error = await createChatCompletions(request, {
    requestId: "guard",
    applyResponsesBodyLimit: true,
  }).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(CopilotChatCompletionsContextLengthError)
  expect(chats).toHaveLength(1)
})

test("refreshes a rejected cached attachment and retries the chat request once", async () => {
  const request = payload({ role: "user", content: [image(3 * MIB)] })
  await createChatCompletions(request, { requestId: "initial" })
  rejectedAttachment = uploads[0].attachment
  await createChatCompletions(request, { requestId: "retry" })

  expect(uploads).toHaveLength(2)
  expect(chats).toHaveLength(3)
  expect(imageUrls(chats[1].messages[0])).toEqual([uploads[0].attachment])
  expect(imageUrls(chats[2].messages[0])).toEqual([uploads[1].attachment])
})

test("leaves the image inline for a custom Copilot upstream", async () => {
  process.env.GITHUB_COPILOT_PROVIDER_BASE_URL =
    "https://githubcopilot.example.test"
  const picture = image(3 * MIB)
  await createChatCompletions(payload({ role: "user", content: [picture] }), {
    requestId: "proxy",
  })

  expect(uploads).toHaveLength(0)
  expect(imageUrls(chats[0].messages[0])).toEqual([picture.image_url.url])
})
