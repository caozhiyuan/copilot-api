import type { Context } from "hono"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import {
  executeMessagesTarget as executeTarget,
  executeMessagesTargetWithSearch as executeTargetWithSearch,
  type CompletionPayloadOptions,
  type MessagesExecution,
  type MessagesTargetOptions,
} from "~/services/execution/messages"
import {
  handleProviderMessagesForProvider,
  providerMessagesHandlerDependencies,
} from "~/routes/provider/messages/handler"
import { responsesUtilsDependencies } from "~/services/execution/responses/utils"
import {
  handleWithChatCompletions,
  handleWithMessagesApi,
  handleWithResponsesApi,
} from "./api-flows"
import { tryHandleWebSearch } from "./web-search/fulfill"

export const messagesFlowHandlers = {
  handleWithChatCompletions,
  handleWithMessagesApi,
  handleWithResponsesApi,
}

// Bind HTTP state and response writers once per request, including its retries.
export function bindMessagesExecution(c: Context): MessagesExecution {
  return {
    clientSignal: c.req.raw.signal,
    anthropicBeta: c.req.header("anthropic-beta"),
    resetSafeguards: () => c.set("nativeMessagesSafeguards", false),
    selectCopilot: () => c.set("safeguardsProvider", GITHUB_COPILOT_PROVIDER),
    resolveProviderConfig:
      providerMessagesHandlerDependencies.resolveProviderConfig,
    isWebSocketEnabled:
      responsesUtilsDependencies.isResponsesApiWebSocketEnabled,
    search: (payload, logger, usageEndpoint) =>
      tryHandleWebSearch(c, payload, {
        logger,
        forwardToProvider: (ctx, body, provider) =>
          handleProviderMessagesForProvider(ctx, {
            payload: body,
            provider,
            usageEndpoint,
          }),
      }),
    provider: (options) => handleProviderMessagesForProvider(c, options),
    messages: (payload, options) =>
      messagesFlowHandlers.handleWithMessagesApi(c, payload, options),
    responses: (payload, options) =>
      messagesFlowHandlers.handleWithResponsesApi(c, payload, options),
    chat: (payload, options) =>
      messagesFlowHandlers.handleWithChatCompletions(c, payload, options),
  }
}

export function executeMessagesTarget(
  c: Context,
  payload: AnthropicMessagesPayload,
  options?: MessagesTargetOptions,
): Promise<Response> {
  return executeTarget(bindMessagesExecution(c), payload, options)
}

export function executeMessagesTargetWithSearch(
  c: Context,
  payload: AnthropicMessagesPayload,
  options?: CompletionPayloadOptions,
): Promise<Response> {
  return executeTargetWithSearch(bindMessagesExecution(c), payload, options)
}
