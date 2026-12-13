import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import {
  invalidateConfigCache,
  writeConfigToDisk,
} from "@copilot-api/runtime/config/config-store"
import { state } from "@copilot-api/runtime/state"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { HTTPError } from "~/lib/http/error"
import { requestContext } from "~/lib/http/request-context"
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
const originalGithubTokenPath = PATHS.GITHUB_TOKEN_PATH
const envKeys = [
  "COPILOT_API_SQLITE_DB_PATH",
  "COPILOT_API_SQLITE_INLINE",
  "COPILOT_API_ENTERPRISE_URL",
  "COPILOT_API_OAUTH_APP",
  "GITHUB_COPILOT_PROVIDER_BASE_URL",
] as const
const originalEnv = envKeys.map((key) => process.env[key])
const uploads: Array<{
  rawUrl: string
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
let uploadGate: Promise<void> | undefined
let dbDir: string

const fetchMock = mock(
  async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      input instanceof Request ? input.url
      : input instanceof URL ? input.toString()
      : input
    const url = new URL(rawUrl)
    if (url.hostname.startsWith("uploads.")) {
      onUpload?.()
      if (uploadGate) await uploadGate
      const targetHost = url.hostname.slice("uploads.".length)
      const attachment = `https://${targetHost}/github-copilot/chat/attachments/${uploads.length + 1}`
      uploads.push({
        rawUrl,
        url,
        headers: new Headers(init?.headers),
        byteLength: Buffer.byteLength(init?.body as Uint8Array),
        attachment,
      })
      return rejectUploads ?
          new Response(
            JSON.stringify({
              message: "Resource not accessible by integration",
            }),
            { status: 403 },
          )
        : Response.json({ url: attachment })
    }

    const chat = JSON.parse(init?.body as string) as ChatCompletionsPayload
    chats.push(chat)
    chatAuthorizations.push(new Headers(init?.headers).get("authorization"))
    const rejected = rejectedAttachment
    if (
      rejected
      && chat.messages.some((message) => imageUrls(message).includes(rejected))
    ) {
      return Response.json(
        { error: { code: "vision_attachment_not_accessible" } },
        { status: 400 },
      )
    }
    return Response.json({ id: "chat-test", choices: [] })
  },
)

beforeEach(async () => {
  dbDir = await mkdtemp(path.join(tmpdir(), "copilot-chat-attachments-"))
  PATHS.CONFIG_PATH = path.join(dbDir, "config.json")
  PATHS.GITHUB_TOKEN_PATH = path.join(dbDir, "github_token")
  configureImageUploads(true)
  process.env.COPILOT_API_SQLITE_DB_PATH = path.join(dbDir, "usage.sqlite")
  process.env.COPILOT_API_SQLITE_INLINE = "1"
  delete process.env.COPILOT_API_ENTERPRISE_URL
  delete process.env.COPILOT_API_OAUTH_APP
  delete process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
  Object.assign(state, {
    githubToken: "github-oauth-test",
    githubTokenSource: originalState.githubTokenSource,
    copilotToken: "copilot-test",
    copilotApiUrl: "https://api.githubcopilot.com",
    accountType: "individual",
    vsCodeVersion: "1.0.0",
    models: originalState.models,
  })
  uploads.length = 0
  chats.length = 0
  chatAuthorizations.length = 0
  rejectUploads = false
  rejectedAttachment = undefined
  onUpload = undefined
  uploadGate = undefined
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  Object.assign(state, {
    githubToken: originalState.githubToken,
    githubTokenSource: originalState.githubTokenSource,
    copilotToken: originalState.copilotToken,
    copilotApiUrl: originalState.copilotApiUrl,
    accountType: originalState.accountType,
    vsCodeVersion: originalState.vsCodeVersion,
    models: originalState.models,
  })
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

test("uploads attachments to uploads.<tenant>.ghe.com with isolated cache", async () => {
  const picture = image(3 * MIB)
  const request = payload({ role: "user", content: [picture] })
  await createChatCompletions(request, { requestId: "dotcom" })

  process.env.COPILOT_API_ENTERPRISE_URL = "tenant.ghe.com"
  await createChatCompletions(request, { requestId: "ghe-tenant" })

  expect(uploads).toHaveLength(2)
  expect(uploads[0].url.hostname).toBe("uploads.github.com")
  expect(uploads[1].url.hostname).toBe("uploads.tenant.ghe.com")
  expect(uploads[1].url.pathname).toBe("/copilot/chat/attachments")
  expect(imageUrls(chats[0].messages[0])).toEqual([uploads[0].attachment])
  expect(imageUrls(chats[1].messages[0])).toEqual([uploads[1].attachment])
})

test("keeps images inline for a non-ghe.com enterprise host", async () => {
  process.env.COPILOT_API_ENTERPRISE_URL = "github.enterprise.internal"
  const picture = image(3 * MIB)
  await createChatCompletions(payload({ role: "user", content: [picture] }), {
    requestId: "ghes-domain",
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
  expect(uploads[0].rawUrl).toEndWith("?name=image.png&content_type=image/png")
  expect(uploads[0].url.searchParams.get("name")).toBe("image.png")
  expect(uploads[0].url.searchParams.get("content_type")).toBe("image/png")
  expect(uploads[0].headers.get("accept")).toBe("application/json")
  expect(uploads[0].headers.get("authorization")).toBe(
    "Bearer github-oauth-test",
  )
  expect(uploads[0].headers.get("content-type")).toBe(
    "application/octet-stream",
  )
  expect(uploads[0].headers.get("user-agent")).toMatch(/^GitHubCopilotChat\//u)
  expect([...uploads[0].headers.keys()]).toEqual([
    "accept",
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

test("uploads images with OpenCode headers when using the OpenCode OAuth app", async () => {
  process.env.COPILOT_API_OAUTH_APP = "opencode"
  const picture = image(3 * MIB)
  await createChatCompletions(payload({ role: "user", content: [picture] }), {
    requestId: "opencode",
  })

  expect(uploads).toHaveLength(1)
  expect(uploads[0].url.hostname).toBe("uploads.github.com")
  expect(uploads[0].headers.get("accept")).toBe("application/json")
  expect(uploads[0].headers.get("authorization")).toBe(
    "Bearer github-oauth-test",
  )
  expect(uploads[0].headers.get("content-type")).toBe(
    "application/octet-stream",
  )
  expect(uploads[0].headers.get("user-agent")).toBe("opencode/latest/2.5.1/cli")
  expect(
    uploads[0].headers.get("x-vscode-user-agent-library-version"),
  ).toBeNull()
  expect(imageUrls(chats[0].messages[0])).toEqual([uploads[0].attachment])
})

test("skips uploads for legacy GitHub App ghu_ tokens without failing the request", async () => {
  state.githubToken = "ghu_legacy_github_app_token"
  const picture = image(1024)
  await createChatCompletions(payload({ role: "user", content: [picture] }), {
    requestId: "legacy-ghu",
  })

  expect(uploads).toHaveLength(0)
  expect(imageUrls(chats[0].messages[0])).toEqual([picture.image_url.url])
})

test("backs off after a 403 upload rejection and resumes immediately after re-authenticating", async () => {
  rejectUploads = true
  const picture = image(1024)
  const request = payload({ role: "user", content: [picture] })

  await createChatCompletions(request, { requestId: "first-403" })
  await createChatCompletions(request, { requestId: "backed-off" })
  expect(uploads).toHaveLength(1)
  expect(imageUrls(chats[0].messages[0])).toEqual([picture.image_url.url])
  expect(imageUrls(chats[1].messages[0])).toEqual([picture.image_url.url])

  rejectUploads = false
  state.githubToken = "gho_fresh_oauth_token"
  await createChatCompletions(request, { requestId: "reauthenticated" })
  expect(uploads).toHaveLength(2)
  expect(imageUrls(chats[2].messages[0])).toEqual([uploads[1].attachment])
})

test("keeps a single image exceeding 15 MiB inline", async () => {
  const oversized = image(15 * MIB)
  await createChatCompletions(payload({ role: "user", content: [oversized] }), {
    requestId: "too-large",
  })

  expect(uploads).toHaveLength(0)
  expect(imageUrls(chats[0].messages[0])).toEqual([oversized.image_url.url])
})

test("refreshes a rejected cached attachment on oversized history without applyResponsesBodyLimit", async () => {
  const earlier = image(4 * MIB, 2)
  const latest = image(512 * 1024)
  const request = payload(
    { role: "user", content: [earlier] },
    { role: "assistant", content: "Previous turn" },
    { role: "user", content: [latest] },
  )
  await createChatCompletions(request, { requestId: "initial-oversized" })
  rejectedAttachment = uploads[0].attachment
  await createChatCompletions(request, { requestId: "retry-oversized" })

  expect(uploads).toHaveLength(2)
  expect(chats).toHaveLength(3)
  expect(imageUrls(chats[1].messages[2])).toEqual([uploads[0].attachment])
  expect(imageUrls(chats[2].messages[2])).toEqual([uploads[1].attachment])
})

test("does not retry with an oversized inline fallback when applyResponsesBodyLimit is set", async () => {
  const request = payload({ role: "user", content: [image(3.5 * MIB)] })
  await createChatCompletions(request, {
    requestId: "initial-limit",
    applyResponsesBodyLimit: true,
  })
  rejectedAttachment = uploads[0].attachment
  rejectUploads = true

  const error = await createChatCompletions(request, {
    requestId: "retry-limit",
    applyResponsesBodyLimit: true,
  }).catch((reason: unknown) => reason)

  expect(error).toBeInstanceOf(HTTPError)
  expect(uploads).toHaveLength(2)
  expect(chats).toHaveLength(2)
})

test("aborts an awaiting caller immediately on clientSignal without canceling a shared upload", async () => {
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  uploadGate = gate.promise
  onUpload = () => started.resolve()

  const controller = new AbortController()
  const request = payload({ role: "user", content: [image(1024)] })
  const first = createChatCompletions(request, {
    requestId: "aborted",
    clientSignal: controller.signal,
  })
  const second = createChatCompletions(request, { requestId: "shared" })

  await started.promise
  controller.abort(new Error("client disconnected"))
  const error = await first.catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toBe("client disconnected")

  gate.resolve()
  await second
  expect(uploads).toHaveLength(1)
  expect(chats).toHaveLength(1)
  expect(imageUrls(chats[0].messages[0])).toEqual([uploads[0].attachment])
})

test("scopes cached attachments by balanced OAuth account across token rotation", async () => {
  writeConfigToDisk({
    useCopilotChatImageUploads: true,
    providers: { "github-copilot": { accountStrategy: "session-balanced" } },
  })
  invalidateConfigCache()
  state.githubTokenSource = "file"
  state.models = { data: [], object: "list" }

  const saveAccount = async (accountId: string, token: string) => {
    state.githubToken = token
    await writeFile(
      `${PATHS.GITHUB_TOKEN_PATH}.accounts.json`,
      JSON.stringify({
        version: 1,
        activeAccountId: accountId,
        accounts: [{ accountId, login: `user-${accountId}`, token }],
      }),
    )
  }
  const runInSession = (sessionId: string, request: ChatCompletionsPayload) =>
    requestContext.run(
      {
        traceId: `trace-${sessionId}`,
        startTime: Date.now(),
        userAgent: "test",
        rootSessionId: sessionId,
        sessionAffinity: undefined,
        parentSessionId: undefined,
      },
      () => createChatCompletions(request, { requestId: sessionId }),
    )

  const request = payload({ role: "user", content: [image(1024)] })
  await saveAccount("101", "github-token-a")
  await runInSession("session-1", request)

  await saveAccount("101", "github-token-b")
  await runInSession("session-2", request)

  await saveAccount("202", "github-token-c")
  await runInSession("session-3", request)

  expect(uploads).toHaveLength(2)
  expect(imageUrls(chats[0].messages[0])).toEqual([uploads[0].attachment])
  expect(imageUrls(chats[1].messages[0])).toEqual([uploads[0].attachment])
  expect(imageUrls(chats[2].messages[0])).toEqual([uploads[1].attachment])
})
