import type {
  ChatCompletionsPayload,
  Message,
  TextPart,
} from "~/lib/types/chat-completions"

const COPILOT_GEMINI_MODEL_PATTERN = /^gemini(?:[-.]|$)/iu

export const isCopilotGeminiModel = (model: string): boolean =>
  COPILOT_GEMINI_MODEL_PATTERN.test(model.trim())

const collapseAssistantTextContent = (
  content: Message["content"],
): Message["content"] => {
  if (!Array.isArray(content)) {
    return content
  }

  const textParts = content.filter(
    (part): part is TextPart => part.type === "text",
  )
  if (textParts.length !== content.length) {
    return content
  }

  return textParts.map((part) => part.text).join("")
}

/**
 * GitHub Copilot's /chat/completions translator for Gemini models silently
 * drops assistant messages whose content is an array of text parts, and
 * silently drops assistant text content whenever `tool_calls` is present on
 * the same message. Collapsing text-only arrays and splitting non-empty
 * commentary text into a preceding assistant message while keeping reasoning
 * fields and thought signatures (`reasoning_opaque`) attached to the
 * `tool_calls` message preserves both commentary and reasoning continuity.
 */
export const normalizeCopilotGeminiAssistantMessages = (
  payload: ChatCompletionsPayload,
): boolean => {
  if (
    !isCopilotGeminiModel(payload.model)
    || !Array.isArray(payload.messages)
  ) {
    return false
  }

  let changed = false
  const normalizedMessages: Array<Message> = []

  for (const message of payload.messages) {
    if (message.role !== "assistant") {
      normalizedMessages.push(message)
      continue
    }

    const collapsedContent = collapseAssistantTextContent(message.content)
    const contentChanged = collapsedContent !== message.content
    const hasToolCalls =
      Array.isArray(message.tool_calls) && message.tool_calls.length > 0

    if (
      hasToolCalls
      && typeof collapsedContent === "string"
      && collapsedContent.trim().length > 0
    ) {
      const textMessage: Message = {
        role: "assistant",
        content: collapsedContent,
        ...(message.name !== undefined ? { name: message.name } : {}),
        ...(message.copilot_cache_control !== undefined ?
          { copilot_cache_control: message.copilot_cache_control }
        : {}),
      }
      const toolCallMessage: Message = {
        ...message,
        role: "assistant",
        content: "",
      }
      delete toolCallMessage.copilot_cache_control

      normalizedMessages.push(textMessage, toolCallMessage)
      changed = true
      continue
    }

    if (contentChanged) {
      normalizedMessages.push({
        ...message,
        content: collapsedContent,
      })
      changed = true
      continue
    }

    normalizedMessages.push(message)
  }

  if (changed) {
    payload.messages = normalizedMessages
  }

  return changed
}
