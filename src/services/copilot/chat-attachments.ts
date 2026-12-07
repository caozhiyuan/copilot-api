import consola from "consola"
import { createHash } from "node:crypto"

import { githubCopilotChatAttachmentHeaders } from "@copilot-api/runtime/providers/api-config"
import type { State } from "@copilot-api/runtime/state"
import { getRequestOAuthSessionAccount } from "~/lib/auth/oauth-session-account"
import {
  getUsageWorker,
  isTokenUsageStorageEnabled,
} from "~/lib/token-usage/runtime"
import type { CopilotChatAttachment } from "~/lib/token-usage/worker-client"
import type {
  ChatCompletionsPayload,
  ImagePart,
} from "~/lib/types/chat-completions"

const ATTACHMENT_UPLOAD_URL =
  "https://uploads.github.com/copilot/chat/attachments"
const INLINE_IMAGE_BUDGET_BYTES = 4 * 1024 * 1024
const MAX_CONCURRENT_UPLOADS = 3

interface InlineImage {
  hash: string
  mediaType: string
  bytes: Buffer<ArrayBuffer>
  inlineSize: number
  parts: Array<ImagePart["image_url"]>
}

interface AttachmentUpload {
  accountKey: string
  githubToken: string
  timeoutMs: number
}

interface PreparedChatAttachments {
  body: string
  accountKey: string
  attachments: Array<CopilotChatAttachment>
}

const pendingUploads = new Map<string, Promise<string | null>>()

export async function prepareCopilotChatAttachments(
  payload: ChatCompletionsPayload,
  body: string,
  options: {
    baseUrl: string
    runtime: State
    bodyLimitBytes: number
    timeoutMs: number
    clientSignal?: AbortSignal
  },
): Promise<PreparedChatAttachments | undefined> {
  const { githubToken } = options.runtime
  const upstream = URL.parse(options.baseUrl)
  if (
    !githubToken
    || upstream?.protocol !== "https:"
    || !/^api\.(?:(?:individual|business|enterprise)\.)?githubcopilot\.com$/iu.test(
      upstream.hostname,
    )
    || !isTokenUsageStorageEnabled()
  )
    return

  const { outgoing, images } = copyLatestUserImages(payload)
  if (!images.length) return

  try {
    options.clientSignal?.throwIfAborted()
    const accountId = await getRequestOAuthSessionAccount("github-copilot")
    const accountKey =
      accountId ? `account:${accountId}` : `credential:${sha256(githubToken)}`
    const worker = getUsageWorker()
    const rows = await worker.execute(
      "readCopilotChatAttachments",
      accountKey,
      images.map(({ hash }) => hash),
    )
    const known = new Map(rows.map(({ hash, url }) => [hash, url]))
    const attachments = new Map<string, string>()
    for (const image of images) {
      const url = known.get(image.hash)
      if (url) useAttachment(image, url, attachments)
    }

    const newImages = images.filter((image) => !known.has(image.hash))
    const inlinedImages = images
      .filter(({ hash }) => known.get(hash) === null)
      .reverse()
    const upload = { accountKey, githubToken, timeoutMs: options.timeoutMs }
    const fit = (
      candidates: Array<InlineImage>,
      limit: number,
      currentBody: string,
    ) =>
      uploadUntilFits(
        candidates,
        limit,
        currentBody,
        outgoing,
        attachments,
        upload,
        options.clientSignal,
      )
    if (attachments.size) body = JSON.stringify(outgoing)
    const replaceableBytes = [...newImages, ...inlinedImages].reduce(
      (total, image) => total + image.inlineSize,
      0,
    )
    // Attachments cannot help when the rest of the request already exceeds the limit.
    if (Buffer.byteLength(body) - replaceableBytes < options.bodyLimitBytes) {
      body = await fit(
        newImages.toSorted((a, b) => b.inlineSize - a.inlineSize),
        INLINE_IMAGE_BUDGET_BYTES,
        body,
      )
      // Keep previously inlined images as they were unless needed to fit the request.
      body = await fit(inlinedImages, options.bodyLimitBytes, body)
    }

    const inline = newImages.filter(({ hash }) => !attachments.has(hash))
    if (inline.length) {
      await worker.execute(
        "saveCopilotChatAttachments",
        accountKey,
        inline.map(({ hash }) => ({ hash, url: null })),
      )
    }
    return {
      body,
      accountKey,
      attachments: Array.from(attachments, ([hash, url]) => ({ hash, url })),
    }
  } catch {
    options.clientSignal?.throwIfAborted()
    consola.debug("Could not prepare Copilot Chat Completions attachments")
  }
}

function copyLatestUserImages(payload: ChatCompletionsPayload) {
  const images = new Map<string, InlineImage>()
  const index = payload.messages.findLastIndex(({ role }) => role === "user")
  const message = payload.messages[index]
  if (!Array.isArray(message?.content)) return { outgoing: payload, images: [] }

  const content = message.content.map((part) => {
    if (part?.type !== "image_url" || typeof part.image_url?.url !== "string")
      return part
    const { url } = part.image_url
    const header = /^data:(image\/(?:png|jpe?g|gif|webp));base64,/iu.exec(url)
    if (!header) return part
    const data = url.slice(header[0].length)
    if (data.length % 4 === 1 || !/^[A-Za-z0-9+/_-]+={0,2}$/u.test(data))
      return part
    const bytes = Buffer.from(data, "base64")
    if (!bytes.length) return part

    const hash = sha256(bytes)
    const imageUrl = { ...part.image_url }
    const existing = images.get(hash)
    if (existing) {
      existing.inlineSize += url.length
      existing.parts.push(imageUrl)
    } else {
      const mediaType = header[1].toLowerCase()
      images.set(hash, {
        hash,
        mediaType: mediaType === "image/jpg" ? "image/jpeg" : mediaType,
        bytes,
        inlineSize: url.length,
        parts: [imageUrl],
      })
    }
    return { ...part, image_url: imageUrl }
  })
  const messages = payload.messages.with(index, { ...message, content })
  return { outgoing: { ...payload, messages }, images: [...images.values()] }
}

function sha256(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex")
}

function useAttachment(
  image: InlineImage,
  url: string,
  attachments: Map<string, string>,
): void {
  for (const part of image.parts) {
    part.url = url
    part.media_type = image.mediaType
  }
  attachments.set(image.hash, url)
}

async function uploadUntilFits(
  candidates: Array<InlineImage>,
  limit: number,
  body: string,
  outgoing: ChatCompletionsPayload,
  attachments: Map<string, string>,
  upload: AttachmentUpload,
  clientSignal?: AbortSignal,
): Promise<string> {
  let index = 0
  while (index < candidates.length && Buffer.byteLength(body) > limit) {
    clientSignal?.throwIfAborted()
    let remaining = Buffer.byteLength(body) - limit
    const batch: Array<InlineImage> = []
    while (
      index < candidates.length
      && batch.length < MAX_CONCURRENT_UPLOADS
      && remaining > 0
    ) {
      const image = candidates[index++]
      batch.push(image)
      remaining -= image.inlineSize
    }
    const urls = await Promise.all(
      batch.map((image) => getOrUploadAttachment(image, upload)),
    )
    clientSignal?.throwIfAborted()
    for (const [i, url] of urls.entries()) {
      if (url) useAttachment(batch[i], url, attachments)
    }
    if (urls.some(Boolean)) body = JSON.stringify(outgoing)
  }
  return body
}

function getOrUploadAttachment(
  image: InlineImage,
  upload: AttachmentUpload,
): Promise<string | null> {
  const key = `${upload.accountKey}:${image.hash}`
  const existing = pendingUploads.get(key)
  if (existing) return existing
  const pending = uploadAttachment(image, upload).finally(() =>
    pendingUploads.delete(key),
  )
  pendingUploads.set(key, pending)
  return pending
}

async function uploadAttachment(
  image: InlineImage,
  upload: AttachmentUpload,
): Promise<string | null> {
  const worker = getUsageWorker()
  const [existing] = await worker.execute(
    "readCopilotChatAttachments",
    upload.accountKey,
    [image.hash],
  )
  if (existing?.url) return existing.url

  const url = new URL(ATTACHMENT_UPLOAD_URL)
  url.searchParams.set(
    "name",
    `image.${image.mediaType.slice("image/".length)}`,
  )
  url.searchParams.set("content_type", image.mediaType)
  let attachmentUrl: string
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: githubCopilotChatAttachmentHeaders(upload.githubToken),
      body: image.bytes,
      redirect: "error",
      signal: AbortSignal.timeout(upload.timeoutMs),
    })
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    const result = (await response.json()) as { url?: unknown } | null
    if (
      typeof result?.url !== "string"
      || URL.parse(result.url)?.protocol !== "https:"
    )
      return null
    attachmentUrl = result.url
  } catch {
    return null
  }

  await worker.execute("saveCopilotChatAttachments", upload.accountKey, [
    { hash: image.hash, url: attachmentUrl },
  ])
  const [saved] = await worker.execute(
    "readCopilotChatAttachments",
    upload.accountKey,
    [image.hash],
  )
  return saved?.url ?? attachmentUrl
}

export async function discardRejectedCopilotChatAttachments(
  response: Response,
  prepared: PreparedChatAttachments | undefined,
): Promise<boolean> {
  if (response.status !== 400 || !prepared?.attachments.length) return false
  const errorBody = await response
    .clone()
    .text()
    .catch(() => "")
  if (
    !/vision_attachment_not_accessible|failed to inline attachments/iu.test(
      errorBody,
    )
  )
    return false

  try {
    await getUsageWorker().execute(
      "deleteCopilotChatAttachments",
      prepared.accountKey,
      prepared.attachments,
    )
    return true
  } catch {
    return false
  }
}
