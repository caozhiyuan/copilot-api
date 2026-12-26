import {
  getExtraPromptForModel,
  getReasoningEffortForModel,
  supportsAllTurnsReasoningContext,
} from "@copilot-api/runtime/config"
import { getRequestCopilotRuntime } from "@copilot-api/runtime/providers/github-copilot-provider"
import { resolveDefaultMaxOutputTokens } from "~/lib/catalog/model-output-limit"
import { requestContext } from "~/lib/http/request-context"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import type { GoogleGenerateContentRequest } from "~/lib/types/google"
import type { ResponsesPayload } from "~/lib/types/responses"
import { getPromptCacheKey } from "~/lib/utils"
import { translateToOpenAI as toChat } from "~/protocols/messages-chat/translation"
import { translateGoogleToMessages as fromGoogle } from "~/protocols/messages-google/google-to-messages"
import { translateResponsesToMessages as fromResponses } from "~/protocols/messages-responses/messages-adapter"
import { translateAnthropicMessagesToResponsesPayload as toResponses } from "~/protocols/messages-responses/responses-adapter"

// Bind only the current attempt's settings. Protocol converters never read
// the active account, request context or configuration themselves.
export function translateToOpenAI(
  payload: AnthropicMessagesPayload,
  options: Omit<
    NonNullable<Parameters<typeof toChat>[1]>,
    "model" | "promptCacheKey"
  > = {},
) {
  return toChat(payload, {
    ...options,
    model: getRequestCopilotRuntime().models?.data.find(
      (m) => m.id === payload.model,
    ),
    promptCacheKey: getPromptCacheKey(),
  })
}

export function translateAnthropicMessagesToResponsesPayload(
  payload: AnthropicMessagesPayload,
  options: { forwardStructuredOutput?: boolean } = {},
) {
  const safeguardsReview = requestContext.getStore()?.safeguardsReview
  return toResponses(payload, {
    ...options,
    safeguardsReview,
    promptCacheKey: getPromptCacheKey(),
    extraPrompt:
      payload.system && !safeguardsReview ?
        getExtraPromptForModel(payload.model)
      : "",
    reasoningEffort:
      payload.output_config?.effort
      ?? getReasoningEffortForModel(payload.model),
    allTurns: supportsAllTurnsReasoningContext(payload.model),
  })
}

export function translateResponsesToMessages(
  payload: ResponsesPayload,
  options: { model: string; publicModel?: string; toolCallTips?: boolean },
) {
  return fromResponses(payload, {
    ...options,
    sessionAffinity: requestContext.getStore()?.sessionAffinity,
    defaultMaxOutputTokens:
      payload.max_output_tokens ?? resolveDefaultMaxOutputTokens(options.model),
  })
}

export function translateGoogleToMessages(
  payload: GoogleGenerateContentRequest,
  options: { model: string; stream: boolean; supportPdf?: boolean },
) {
  return fromGoogle(payload, {
    ...options,
    defaultMaxOutputTokens: resolveDefaultMaxOutputTokens(options.model),
  })
}
