import type { ConsolaInstance } from "consola"
import { HTTPError } from "~/lib/http/error"
import { recordResponsesFirstToken } from "~/lib/http/first-token"
import { buildForwardedProviderResponseHeaders } from "~/lib/http/proxy-response"
import {
  readResponsesStreamEvent,
  type ResponsesStreamChunk,
} from "~/lib/http/responses-stream-event"
import { debugJson } from "~/lib/logger"
import { logCodexRateLimitsEvent } from "~/lib/providers/codex-rate-limit"
import {
  normalizeOptionalToken,
  normalizeResponsesUsage,
  type UsageTokens,
} from "~/lib/token-usage"
import type {
  ResponsesResult,
  ResponsesStream,
  ResponseStreamEvent,
} from "~/lib/types/responses"
import {
  peekResponsesStreamForFailover,
  type EarlyStreamHttpError,
} from "~/services/upstream-failover"
import type { ResponsesExecution } from "./native"
import { createResponsesStreamTerminalTracker } from "./stream-failure"
import {
  createCopilotResponsesSseMessage,
  createStreamIdTracker,
} from "./stream-id-sync"

type RecordUsage = (usage: UsageTokens) => void | Promise<void>
type Options = {
  publicModel: string
  recordUsage: RecordUsage
  logger: ConsolaInstance
} & (
  | { source: "copilot"; peek: boolean; localError: boolean }
  | {
      source: "provider" | "codex"
      provider: string
      streamAbort?: AbortController
    }
)

export function settleResponsesUsage(
  record: RecordUsage,
  result: Pick<ResponsesResult, "usage" | "copilot_usage"> | undefined,
  copilot: boolean,
) {
  if (!result) return record({})
  const usage = normalizeResponsesUsage(result.usage)
  if (copilot)
    usage.total_nano_aiu = normalizeOptionalToken(
      result.copilot_usage?.total_nano_aiu,
    )
  return record(usage)
}

function earlyFailure(error: EarlyStreamHttpError) {
  const headers = buildForwardedProviderResponseHeaders(error.headers)
  headers.set("content-type", "application/json; charset=UTF-8")
  return Response.json(
    { error: { message: error.message, ...error.error } },
    {
      status: error.statusCode,
      headers,
    },
  )
}

function parse(chunk: ResponsesStreamChunk, options: Options) {
  try {
    return readResponsesStreamEvent(chunk)
  } catch (error) {
    if (options.source === "copilot") throw error
    options.logger.error("provider.responses.parse_chunk_error", {
      provider: options.provider,
      error,
    })
    return null
  }
}

export async function streamNativeResponses(
  execution: ResponsesExecution,
  source: ResponsesStream,
  options: Options,
): Promise<Response> {
  // Only peek Copilot WS when failover is possible. HTTP and single-target
  // streams must flush headers and heartbeat events without waiting for data.
  if (options.source === "copilot" && options.peek) {
    const prepared = await peekResponsesStreamForFailover(source)
    if ("error" in prepared) return earlyFailure(prepared.error)
    source = prepared.stream
  }
  const iterator = source[Symbol.asyncIterator]()
  let first:
    | { chunk: ResponsesStreamChunk; event: ResponseStreamEvent | null }
    | undefined
  if (options.source !== "copilot") {
    try {
      const next = await iterator.next()
      if (next.done) {
        throw new HTTPError(
          `Empty stream from ${options.provider} responses`,
          new Response("", { status: 502 }),
        )
      }
      const event = parse(next.value, options)
      if (event?.type === "error") {
        return earlyFailure({
          statusCode: event.status_code ?? 500,
          headers: new Headers(event.headers),
          message: event.message,
          error: event.error,
        })
      }
      first = { chunk: next.value, event }
    } finally {
      if (!first) await iterator.return?.()
    }
  }

  const { logger } = options
  const copilot = options.source === "copilot"
  return execution.stream(
    async (write) => {
      const ids = createStreamIdTracker()
      const terminal = createResponsesStreamTerminalTracker(options.publicModel)
      let result: Pick<ResponsesResult, "usage" | "copilot_usage"> | undefined

      const emit = async (
        chunk: ResponsesStreamChunk,
        event = parse(chunk, options),
      ) => {
        debugJson(logger, "Responses stream chunk:", chunk)
        if (options.source === "codex") logCodexRateLimitsEvent(event)
        terminal.observe(event)
        recordResponsesFirstToken(event)
        if (
          !copilot
          && event
          && "response" in event
          && typeof event.response.id === "string"
          && event.response.id
        ) {
          ids.responseId = event.response.id
        }
        if (
          event?.type === "response.completed"
          || event?.type === "response.incomplete"
          || event?.type === "response.failed"
        ) {
          result = {
            usage: event.response.usage,
            copilot_usage: event.copilot_usage,
          }
        }
        const message =
          copilot ?
            createCopilotResponsesSseMessage(chunk, event, ids)
          : {
              data: chunk.data ?? "",
              event:
                options.source === "codex" && event ? event.type : chunk.event,
            }
        await write(message, event?.type)
      }

      try {
        if (first) await emit(first.chunk, first.event)
        for (
          let next = await iterator.next();
          !next.done;
          next = await iterator.next()
        ) {
          await emit(next.value)
        }
      } finally {
        try {
          await iterator.return?.()
          const failure = terminal.finalize(ids.responseId)
          if (
            failure
            && (await write(failure.sse))
            && !(options.source === "copilot" && options.localError)
          ) {
            logger.warn(
              `Responses stream ended without a terminal event; sent response.failed (${failure.code}: ${failure.message})`,
            )
          }
        } finally {
          await settleResponsesUsage(options.recordUsage, result, copilot)
        }
      }
    },
    options.source === "copilot" ? undefined : options.streamAbort,
  )
}
