import type { ConsolaInstance } from "consola"
import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import type { ResponsesPayload } from "~/lib/types/responses"
import {
  filterReasoningForTransport,
  applyDefaultReasoningSummary,
  normalizeResponsesReasoningContext,
  applyResponsesApiContextManagement,
  compactInputByLatestCompaction,
  replayMessagesCompactionForResponses,
} from "./utils"

export interface ResponsesExecution {
  headers: Headers
  signal: AbortSignal
  json(body: object, status?: 200 | 400): Response
  viaMessages(options: {
    payload: ResponsesPayload
    publicModel: string
    targetModel: string
    subagentMarker?: SubagentMarker | null
    requestId?: string
    sessionId?: string
  }): Promise<Response>
  stream(
    produce: (write: WriteEvent) => Promise<void>,
    abort?: AbortController,
  ): Response
}

export type WriteEvent = (
  message: { data: string; event?: string; id?: string },
  type?: string,
) => Promise<boolean>

export function prepareNativeReasoning(
  payload: ResponsesPayload,
  logger: ConsolaInstance,
) {
  filterReasoningForTransport(payload, false)
  applyDefaultReasoningSummary(payload)
  const normalizedReasoningContext = normalizeResponsesReasoningContext(payload)
  if (normalizedReasoningContext) {
    logger.debug(
      `Normalized reasoning context from ${normalizedReasoningContext.from} to ${normalizedReasoningContext.to} for model ${payload.model}`,
    )
  }
}

export function compactNativeInput(
  payload: ResponsesPayload,
  maxPromptTokens?: number,
) {
  // Smaller than the client compaction threshold, use server-side compaction to maintain cache hit rate
  const shouldCompactInput = applyResponsesApiContextManagement(
    payload,
    maxPromptTokens,
    {
      compactThresholdRatio: 0.8,
      source: "responses",
    },
  )
  if (shouldCompactInput) {
    compactInputByLatestCompaction(payload)
  }
  replayMessagesCompactionForResponses(payload)
}
