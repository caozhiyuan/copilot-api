import { COMPACT_REQUEST, type CompactType } from "~/lib/http/compact"
import type {
  ChatCompletionsPayload,
  ContentPart,
  ImagePart,
  Message,
  TextPart,
} from "~/lib/types/chat-completions"

// GitHub Copilot's /chat/completions frontend enforces a 5 MiB request body
// limit and returns HTTP 413 ("Request Entity Too Large") above it.
export const COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES = 5 * 1024 * 1024
// Leave 64 KiB of headroom below 5 MiB so minor framing/header differences or
// subsequent small fields never straddle the hard boundary.
export const COPILOT_CHAT_COMPLETIONS_SAFE_REQUEST_BYTES =
  COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES - 64 * 1024
// Hysteresis margin applied once trimming starts: dropping images down to
// (maxBytes - hysteresis) keeps the trimmed prefix stable across subsequent
// turns for prompt caching.
export const COPILOT_CHAT_COMPLETIONS_TRIM_HYSTERESIS_BYTES = 512 * 1024

export const TRIMMED_CHAT_IMAGE_TEXT =
  "[Image omitted by copilot-api: older images were removed to stay within GitHub Copilot's 5 MiB Chat Completions request limit. View it again if it is still needed.]"

export const OVERSIZED_CHAT_IMAGE_TEXT =
  "[Image omitted by copilot-api: image exceeded GitHub Copilot's per-image size limit.]"

const DATA_URL_PREFIX = "data:"
const MOVED_TOOL_RESULT_PREFIX = "Tool result for "

export class ChatCompletionsPayloadTooLargeError extends Error {
  readonly code = "context_length_exceeded"
  readonly payloadBytes: number
  readonly maxBytes: number

  constructor(payloadBytes: number, maxBytes: number) {
    super(
      `The Chat Completions request is ${formatMiB(payloadBytes)} MiB, which exceeds GitHub Copilot's ${formatMiB(maxBytes)} MiB limit. Compact the conversation or start a new one.`,
    )
    this.name = "ChatCompletionsPayloadTooLargeError"
    this.payloadBytes = payloadBytes
    this.maxBytes = maxBytes
  }
}

export interface FitChatCompletionsPayloadOptions {
  compactType?: CompactType
  maxBytes?: number
  hardMaxBytes?: number
  hysteresisBytes?: number
  maxPromptImageSize?: number
}

export interface ChatCompletionsFitResult {
  exceededLimit: boolean
  finalBytes: number
  sanitizedOversizedImages: number
  serializedBody: string
  strippedReasoningFields: number
  trimmedImages: number
}

interface ImageSlot {
  content: Array<ContentPart>
  index: number
  part: ImagePart
}

export function fitCopilotChatCompletionsPayload(
  payload: ChatCompletionsPayload,
  options: FitChatCompletionsPayloadOptions = {},
): ChatCompletionsFitResult {
  const maxBytes =
    options.maxBytes ?? COPILOT_CHAT_COMPLETIONS_SAFE_REQUEST_BYTES
  const hardMaxBytes =
    options.hardMaxBytes
    ?? (options.maxBytes !== undefined ?
      options.maxBytes
    : COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES)
  const hysteresisBytes =
    options.hysteresisBytes
    ?? Math.min(
      COPILOT_CHAT_COMPLETIONS_TRIM_HYSTERESIS_BYTES,
      Math.floor(maxBytes * 0.1),
    )

  const sanitizedOversizedImages = sanitizeOversizedChatImages(
    payload.messages,
    options.maxPromptImageSize,
  )

  let serializedBody = JSON.stringify(payload)
  let currentBytes = Buffer.byteLength(serializedBody)
  if (currentBytes <= maxBytes) {
    return {
      exceededLimit: currentBytes > hardMaxBytes,
      finalBytes: currentBytes,
      sanitizedOversizedImages,
      serializedBody,
      strippedReasoningFields: 0,
      trimmedImages: 0,
    }
  }

  const slots = collectInlineImageSlots(payload.messages)
  let trimmedImages = 0
  let strippedReasoningFields = 0

  if (options.compactType === COMPACT_REQUEST) {
    for (const slot of slots) {
      replaceImageSlotWithText(slot, TRIMMED_CHAT_IMAGE_TEXT)
      trimmedImages += 1
    }
    if (trimmedImages > 0) {
      serializedBody = JSON.stringify(payload)
      currentBytes = Buffer.byteLength(serializedBody)
    }
    if (currentBytes > maxBytes) {
      strippedReasoningFields = stripReasoningFieldsForCompaction(
        payload.messages,
        currentBytes,
        maxBytes,
      )
      if (strippedReasoningFields > 0) {
        serializedBody = JSON.stringify(payload)
        currentBytes = Buffer.byteLength(serializedBody)
      }
    }
  } else if (slots.length > 0) {
    const targetBytes = Math.max(0, maxBytes - hysteresisBytes)
    let estimatedBytes = currentBytes
    for (const slot of slots) {
      if (estimatedBytes <= targetBytes) break
      const oldBytes = Buffer.byteLength(JSON.stringify(slot.part))
      const replacement = replaceImageSlotWithText(
        slot,
        TRIMMED_CHAT_IMAGE_TEXT,
      )
      const newBytes = Buffer.byteLength(JSON.stringify(replacement))
      estimatedBytes -= oldBytes - newBytes
      trimmedImages += 1
    }
    if (trimmedImages > 0) {
      serializedBody = JSON.stringify(payload)
      currentBytes = Buffer.byteLength(serializedBody)
      // Re-check in case JSON escaping changed the exact byte count slightly.
      for (
        let i = trimmedImages;
        i < slots.length && currentBytes > maxBytes;
        i++
      ) {
        replaceImageSlotWithText(slots[i], TRIMMED_CHAT_IMAGE_TEXT)
        trimmedImages += 1
        serializedBody = JSON.stringify(payload)
        currentBytes = Buffer.byteLength(serializedBody)
      }
    }
  }

  return {
    exceededLimit: currentBytes > hardMaxBytes,
    finalBytes: currentBytes,
    sanitizedOversizedImages,
    serializedBody,
    strippedReasoningFields,
    trimmedImages,
  }
}

const sanitizeOversizedChatImages = (
  messages: Array<Message>,
  maxPromptImageSize: number | undefined,
): number => {
  if (typeof maxPromptImageSize !== "number" || maxPromptImageSize <= 0) {
    return 0
  }

  let count = 0
  for (const slot of collectInlineImageSlots(messages)) {
    const decodedBytes = estimateDataUrlDecodedBytes(slot.part.image_url.url)
    if (decodedBytes > maxPromptImageSize) {
      replaceImageSlotWithText(slot, OVERSIZED_CHAT_IMAGE_TEXT)
      count += 1
    }
  }
  return count
}

const collectInlineImageSlots = (
  messages: Array<Message>,
): Array<ImageSlot> => {
  const toolResultSlots: Array<ImageSlot> = []
  const userMessageSlots: Array<ImageSlot> = []

  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    const target =
      isToolResultMessage(message) ? toolResultSlots : userMessageSlots

    for (let index = 0; index < message.content.length; index += 1) {
      const part = message.content[index]
      if (isInlineImagePart(part)) {
        target.push({ content: message.content, index, part })
      }
    }
  }

  return [...toolResultSlots, ...userMessageSlots]
}

const isToolResultMessage = (message: Message): boolean => {
  if (message.role === "tool") return true
  if (message.role !== "user" || !Array.isArray(message.content)) return false
  const firstPart = message.content[0]
  return (
    firstPart !== undefined
    && firstPart.type === "text"
    && firstPart.text.startsWith(MOVED_TOOL_RESULT_PREFIX)
  )
}

const isInlineImagePart = (part: ContentPart): part is ImagePart =>
  part.type === "image_url"
  && typeof part.image_url?.url === "string"
  && part.image_url.url.startsWith(DATA_URL_PREFIX)

const replaceImageSlotWithText = (slot: ImageSlot, text: string): TextPart => {
  const replacement: TextPart = {
    type: "text",
    text,
    ...(slot.part.cache_control ?
      { cache_control: slot.part.cache_control }
    : {}),
  }
  slot.content[slot.index] = replacement
  return replacement
}

const stripReasoningFieldsForCompaction = (
  messages: Array<Message>,
  initialBytes: number,
  maxBytes: number,
): number => {
  let estimatedBytes = initialBytes
  let stripped = 0

  // Pass 1: drop opaque thought signatures first (e.g. Gemini reasoning_opaque),
  // which are not needed to summarize a conversation during compaction.
  for (const message of messages) {
    if (estimatedBytes <= maxBytes) break
    if (message.role !== "assistant" || !message.reasoning_opaque) continue
    estimatedBytes -= Buffer.byteLength(
      JSON.stringify(message.reasoning_opaque),
    )
    delete message.reasoning_opaque
    stripped += 1
  }

  // Pass 2: if still over limit, drop older reasoning text fields.
  for (const message of messages) {
    if (estimatedBytes <= maxBytes) break
    if (message.role !== "assistant") continue
    for (const field of ["reasoning_text", "reasoning_content"] as const) {
      const value = message[field]
      if (!value) continue
      estimatedBytes -= Buffer.byteLength(JSON.stringify(value))
      delete message[field]
      stripped += 1
      if (estimatedBytes <= maxBytes) break
    }
  }

  return stripped
}

const estimateDataUrlDecodedBytes = (url: string): number =>
  Math.max(0, Math.floor((url.length * 3) / 4))

const formatMiB = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(2)
