import type { Context } from "hono"
import { setPluginRequestModel } from "~/lib/http/request-events"
import {
  fromClaudeDiscoveryModelId,
  isClaudePrintUserAgent,
} from "~/lib/catalog/claude-models"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import { applyClaudeNoToolsEffort } from "~/services/execution/messages-preprocess"
import {
  executeMessages,
  type CompletionPayloadOptions,
} from "~/services/execution/messages"
import { bindMessagesExecution } from "./http-execution"

export async function handleCompletion(c: Context) {
  const anthropicPayload = await c.req.json<AnthropicMessagesPayload>()
  setPluginRequestModel(anthropicPayload.model, anthropicPayload.stream)
  anthropicPayload.model = fromClaudeDiscoveryModelId(anthropicPayload.model)
  const userAgent = c.req.header("user-agent")
  applyClaudeNoToolsEffort(anthropicPayload, userAgent)

  return await handleCompletionPayload(c, anthropicPayload, {
    omitTrailingThinkingSignature: isClaudePrintUserAgent(userAgent),
  })
}

export function handleCompletionPayload(
  c: Context,
  payload: AnthropicMessagesPayload,
  options: CompletionPayloadOptions = {},
): Promise<Response> {
  return executeMessages(bindMessagesExecution(c), payload, options)
}
