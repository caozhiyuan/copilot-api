import type { ConsolaInstance } from "consola"

import {
  readResponsesStreamEvent,
  type ResponsesStreamChunk,
} from "~/lib/http/responses-stream-event"
import type {
  ResponseStreamEvent,
  ResponsesResult,
  ResponsesStream,
} from "~/lib/types/responses"

import { debugJson } from "~/lib/logger"
import { toEarlyStreamHttpError } from "~/services/upstream-failover"

interface ResponsesStreamCollection {
  outputItemsByIndex: Map<number, ResponsesResult["output"][number]>
}

export const collectResponsesStreamResult = async ({
  errorMessagePrefix = "Responses stream",
  parseEvent = parseResponsesStreamEvent,
  upstreamResponse,
  logger,
}: {
  errorMessagePrefix?: string
  parseEvent?: typeof readResponsesStreamEvent
  upstreamResponse: ResponsesStream
  logger: ConsolaInstance
}): Promise<ResponsesResult> => {
  const state = createResponsesStreamCollection()

  for await (const chunk of upstreamResponse) {
    const result = collectResponsesStreamChunk({
      chunk,
      errorMessagePrefix,
      logger,
      parseEvent,
      state,
    })
    if (result) {
      return result
    }
  }

  throw new Error(`${errorMessagePrefix} ended without a terminal event`)
}

const collectResponsesStreamChunk = ({
  chunk,
  errorMessagePrefix,
  logger,
  parseEvent,
  state,
}: {
  chunk: ResponsesStreamChunk
  errorMessagePrefix: string
  logger: ConsolaInstance
  parseEvent: typeof readResponsesStreamEvent
  state: ResponsesStreamCollection
}): ResponsesResult | undefined => {
  debugJson(logger, "Received responses stream chunk:", chunk)
  if (chunk.event === "ping" || !chunk.data || chunk.data === "[DONE]") {
    return
  }

  const parsed = parseEvent(chunk)
  if (!parsed) {
    return
  }

  if (parsed.type === "error") {
    const httpError = toEarlyStreamHttpError(
      parsed,
      `${errorMessagePrefix} failed`,
    )
    if (httpError) {
      throw httpError
    }
    throw new Error(
      getStreamErrorMessage(parsed) ?? `${errorMessagePrefix} failed`,
    )
  }

  if (parsed.type === "response.failed") {
    const response = parsed.response
    if (!response) {
      throw new Error("Responses stream ended without a response")
    }
    throw new Error(response.error?.message ?? `${errorMessagePrefix} failed`)
  }

  return collectResponsesStreamEvent(parsed, state)
}

const parseResponsesStreamEvent = (
  chunk: ResponsesStreamChunk,
): ResponseStreamEvent | null => {
  try {
    return readResponsesStreamEvent(chunk)
  } catch {
    return null
  }
}

const createResponsesStreamCollection = (): ResponsesStreamCollection => ({
  outputItemsByIndex: new Map(),
})

const collectResponsesStreamEvent = (
  event: ResponseStreamEvent,
  state: ResponsesStreamCollection,
): ResponsesResult | undefined => {
  switch (event.type) {
    case "response.completed":
    case "response.incomplete": {
      const response = event.response
      if (!response) {
        throw new Error("Responses stream ended without a response")
      }
      const output = [...state.outputItemsByIndex.entries()]
        .sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
        .map(([, item]) => item)
      return {
        ...response,
        copilot_usage: response.copilot_usage ?? event.copilot_usage,
        output: output.length > 0 ? output : response.output,
      }
    }
    case "response.output_item.done":
      state.outputItemsByIndex.set(event.output_index, event.item)
      break
  }
}

const getStreamErrorMessage = (
  event: Extract<ResponseStreamEvent, { type: "error" }>,
): string | undefined => {
  return event.error?.message ?? event.message ?? undefined
}
