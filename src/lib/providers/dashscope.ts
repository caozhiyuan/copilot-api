import type { ResolvedProviderConfig } from "@copilot-api/runtime/config"
import type { ContentPart, Message } from "~/lib/types/chat-completions"

const OPENAI_COMPATIBLE_CONTEXT_CACHE_CONTROL = {
  type: "ephemeral",
} as const
const OPENAI_COMPATIBLE_CONTEXT_CACHE_ROLES = new Set<Message["role"]>([
  "system",
  "user",
  "assistant",
  "tool",
])

export const isDashScopeAliyunProvider = (
  providerConfig: ResolvedProviderConfig,
): boolean =>
  providerConfig.name === "dashscope"
  || providerConfig.baseUrl.includes("aliyuncs.com")

export const applyDashScopePreserveThinkingDefault = (
  payload: Record<string, unknown>,
  providerConfig: ResolvedProviderConfig,
): void => {
  if (!isDashScopeAliyunProvider(providerConfig)) {
    return
  }

  if (!Object.hasOwn(payload, "preserve_thinking")) {
    payload.preserve_thinking = true
  }
}

export const applyOpenAICompatibleContextCache = (payload: {
  messages: Array<Message>
  model: string
}): void => {
  if (payload.model.includes("/")) {
    return
  }
  if (!payload.model.toLowerCase().includes("qwen")) {
    return
  }
  let markedSystems = 0
  let lastNonSystem: Message | undefined
  for (const message of payload.messages) {
    if (!isContextCacheMarkerEligible(message)) continue
    if (message.role !== "system") {
      lastNonSystem = message
    } else if (markedSystems < 2) {
      applyContextCacheControl(message)
      markedSystems++
    }
  }
  if (lastNonSystem) applyContextCacheControl(lastNonSystem)
}

const isContextCacheMarkerEligible = (message: Message): boolean => {
  if (!OPENAI_COMPATIBLE_CONTEXT_CACHE_ROLES.has(message.role)) {
    return false
  }

  if (typeof message.content === "string") {
    return message.content.length > 0
  }

  return Array.isArray(message.content) && message.content.length > 0
}

const applyContextCacheControl = (message: Message): void => {
  if (typeof message.content === "string") {
    message.content = [
      {
        type: "text",
        text: message.content,
        cache_control: { ...OPENAI_COMPATIBLE_CONTEXT_CACHE_CONTROL },
      },
    ]
    return
  }

  if (!Array.isArray(message.content)) {
    return
  }

  const lastPart = message.content.at(-1)
  if (!lastPart) {
    return
  }
  setContextCacheControl(lastPart)
}

const setContextCacheControl = (part: ContentPart): void => {
  part.cache_control = { ...OPENAI_COMPATIBLE_CONTEXT_CACHE_CONTROL }
}
