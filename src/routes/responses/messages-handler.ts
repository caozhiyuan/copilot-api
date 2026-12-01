import { events } from "fetch-event-stream"
import type { Context } from "hono"
import { streamSSE } from "hono/streaming"

import { COMPACT_REQUEST } from "~/lib/http/compact"
import { HTTPError } from "~/lib/http/error"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import { writeSSEIfConnected } from "~/lib/http/sse"
import type { SubagentMarker } from "~/lib/http/subagent"
import type { AnthropicResponse } from "~/lib/types/anthropic"
import type {
  ResponseErrorEvent,
  ResponsesPayload,
} from "~/lib/types/responses"
import { handleCompletionPayload } from "~/routes/messages/handler"
import { isCodexUserAgent } from "~/routes/models/codex-models"
import { ChatCompletionsPayloadTooLargeError } from "~/services/copilot/chat-completions-budget"

import { createResponsesStreamTerminalTracker } from "./stream-failure"
import {
  responsesResultToStreamEvents,
  translateMessagesStream,
} from "./messages-stream-translation"
import {
  ResponsesMessagesTranslationError,
  translateAnthropicToResponses,
  translateResponsesToMessages,
  type MessagesResponseTranslationContext,
} from "./messages-translation"

const logger = createHandlerLogger("responses-messages-handler")

export const responsesMessagesDependencies = {
  handleCompletionPayload,
}

export async function handleResponsesViaMessages(
  c: Context,
  options: {
    payload: ResponsesPayload
    publicModel: string
    targetModel: string
    subagentMarker?: SubagentMarker | null
    requestId?: string
    sessionId?: string
  },
): Promise<Response> {
  try {
    if (
      isCodexUserAgent(c.req.header("user-agent"))
      && options.targetModel.toLowerCase().includes("mimo-v2.6")
    ) {
      throw new ResponsesMessagesTranslationError(
        "MiMo v2.6 cannot return valid Codex custom tool responses. Please switch models.",
      )
    }

    const translation = translateResponsesToMessages(
      { ...options.payload, model: options.publicModel },
      {
        model: options.targetModel,
        publicModel: options.publicModel,
        toolCallTips: isCodexUserAgent(c.req.header("user-agent")),
      },
    )
    const context: MessagesResponseTranslationContext = translation

    debugJson(logger, "Translated Messages request:", {
      payload: translation.messagesPayload,
      publicModel: options.publicModel,
      targetModel: options.targetModel,
      userAgent: c.req.header("user-agent") ?? "",
    })

    const messagesResponse =
      await responsesMessagesDependencies.handleCompletionPayload(
        c,
        translation.messagesPayload,
        {
          compactType: translation.compaction ? COMPACT_REQUEST : undefined,
          skipClaudeAutoModel: true,
          skipModelMapping: true,
          skipWebSearch: true,
          usageEndpoint: "responses",
          subagentMarker: options.subagentMarker,
          requestId: options.requestId,
          sessionId: options.sessionId,
        },
      )

    if (!messagesResponse.ok) {
      if (messagesResponse.status === 413) {
        const message = await extractPayloadTooLargeMessage(messagesResponse)
        return createResponsesContextLengthExceededResponse(c, {
          message,
          model: options.publicModel,
          stream: Boolean(options.payload.stream),
          upstreamHeaders: messagesResponse.headers,
        })
      }
      return messagesResponse
    }

    const contentType = messagesResponse.headers.get("content-type") ?? ""
    if (contentType.includes("text/event-stream")) {
      if (!translation.messagesPayload.stream) {
        throw new ResponsesMessagesTranslationError(
          "Messages API returned a stream for a non-streaming Responses request",
          502,
        )
      }
      return streamTranslatedMessagesEvents(c, messagesResponse, context)
    }

    const body = await messagesResponse.json()
    if (!isAnthropicResponse(body)) {
      throw new ResponsesMessagesTranslationError(
        "Messages API returned an invalid response body",
        502,
      )
    }
    const result = translateAnthropicToResponses(body, context)
    debugJson(logger, "Translated Responses result:", result)

    if (!translation.messagesPayload.stream) {
      return c.json(result)
    }
    return streamSSE(c, async (stream) => {
      for (const event of responsesResultToStreamEvents(result)) {
        await writeSSEIfConnected(stream, {
          event: event.type,
          data: JSON.stringify(event),
        })
      }
    })
  } catch (error) {
    if (error instanceof ResponsesMessagesTranslationError) {
      return c.json(
        {
          error: {
            message: error.message,
            type: "invalid_request_error",
          },
        },
        error.status as 400 | 502,
      )
    }
    if (error instanceof ChatCompletionsPayloadTooLargeError) {
      return createResponsesContextLengthExceededResponse(c, {
        message: error.message,
        model: options.publicModel,
        stream: Boolean(options.payload.stream),
      })
    }
    const httpError = unwrapHttpError(error)
    if (httpError && httpError.response.status === 413) {
      const message = await extractPayloadTooLargeMessage(httpError.response)
      return createResponsesContextLengthExceededResponse(c, {
        message,
        model: options.publicModel,
        stream: Boolean(options.payload.stream),
        upstreamHeaders: httpError.response.headers,
      })
    }
    throw error
  }
}

const unwrapHttpError = (error: unknown): HTTPError | null => {
  if (error instanceof HTTPError) return error
  if (error instanceof TypeError && error.cause instanceof HTTPError) {
    return error.cause
  }
  return null
}

const extractPayloadTooLargeMessage = async (
  response: Response,
): Promise<string> => {
  const text = (await response.text()).trim()
  if (!text) {
    return "Request payload exceeds the upstream size limit. Compact the conversation or start a new one."
  }
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } }
    if (
      typeof parsed?.error?.message === "string"
      && parsed.error.message.trim().length > 0
    ) {
      return parsed.error.message.trim()
    }
  } catch {
    // Upstream 413 bodies are often plain text ("Request Entity Too Large").
  }
  return text
}

const createResponsesContextLengthExceededResponse = (
  c: Context,
  options: {
    message: string
    model: string
    stream: boolean
    upstreamHeaders?: Headers
  },
): Response => {
  if (options.upstreamHeaders) {
    for (const [name, value] of options.upstreamHeaders) {
      const lowerName = name.toLowerCase()
      if (lowerName === "x-request-id" || lowerName === "x-oai-request-id") {
        c.header(name, value)
      }
    }
  }

  if (!options.stream) {
    return c.json(
      {
        error: {
          code: "context_length_exceeded",
          message: options.message,
          param: "input",
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  const errorEvent: ResponseErrorEvent = {
    code: "context_length_exceeded",
    message: options.message,
    param: null,
    sequence_number: 0,
    type: "error",
  }
  const terminalTracker = createResponsesStreamTerminalTracker(options.model)
  terminalTracker.observe(errorEvent)
  const failed = terminalTracker.finalize()

  return streamSSE(c, async (stream) => {
    await writeSSEIfConnected(
      stream,
      { event: errorEvent.type, data: JSON.stringify(errorEvent) },
      errorEvent.type,
    )
    if (failed) {
      await writeSSEIfConnected(stream, failed.sse, "response.failed")
    }
  })
}

function streamTranslatedMessagesEvents(
  c: Context,
  response: Response,
  context: MessagesResponseTranslationContext,
): Response {
  return streamSSE(c, async (stream) => {
    for await (const event of translateMessagesStream(
      events(response),
      context,
    )) {
      debugJson(logger, "Translated Responses stream event:", event)
      await writeSSEIfConnected(stream, {
        event: event.type,
        data: JSON.stringify(event),
      })
    }
  })
}

function isAnthropicResponse(value: unknown): value is AnthropicResponse {
  return (
    typeof value === "object"
    && value !== null
    && "type" in value
    && value.type === "message"
    && "content" in value
    && Array.isArray(value.content)
  )
}
