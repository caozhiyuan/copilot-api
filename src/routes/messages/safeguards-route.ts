import { getConfig } from "@copilot-api/runtime/config"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { events, type ServerSentEventMessage } from "fetch-event-stream"
import { Context } from "hono"
import { streamSSE, type SSEStreamingApi } from "hono/streaming"

import {
  parseProviderModelAlias,
  type ProviderModelAlias,
} from "~/lib/catalog/provider-model"
import { HTTPError } from "~/lib/http/error"
import {
  generateTraceId,
  requestContext,
  type RequestContext,
} from "~/lib/http/request-context"
import { startRequestTiming } from "~/lib/http/request-events"
import { hasSafeguardsBeta } from "~/lib/http/messages-safeguards"
import {
  forEachWithIdleKeepalive,
  writeRawSSEIfConnected,
  writeSSEIfConnected,
} from "~/lib/http/sse"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import { handleProviderMessagesForProvider } from "~/routes/provider/messages/handler"

import { handleCompletionPayload } from "./handler"
import {
  captureSafeguardsContext,
  evaluateSafeguards,
  isRecord,
  readSafeguardsToolUse,
  SafeguardsInputTooLongError,
  type SafeguardsContext,
  type SafeguardsReviewer,
  type SafeguardsToolUse,
} from "./safeguards"

const MAX_STREAMED_INPUT_LENGTH = 64_000
const REVIEW_MAX_OUTPUT_TOKENS = 4_096
const logger = createHandlerLogger("messages-safeguards")

export const safeguardsRouteDependencies = {
  handleCompletionPayload,
  keepaliveIntervalMs: 10_000,
}

function reportsContextOverflow(code: unknown, message: unknown): boolean {
  return (
    code === "context_length_exceeded"
    || code === "context_window_exceeded"
    || code === "input_too_long"
    || (typeof message === "string"
      && /maximum context length|context window (?:is )?exceeded|prompt is too long|input token count .*exceeds/iu.test(
        message,
      ))
  )
}

async function rejectReviewerResponse(response: Response): Promise<never> {
  const { status } = response
  if (status === 400 || status === 422) {
    const body: unknown = await response.json().catch(() => undefined)
    debugJson(logger, "safeguards.review.response", { status, body })
    if (
      isRecord(body)
      && isRecord(body.error)
      && reportsContextOverflow(body.error.code, body.error.message)
    )
      throw new SafeguardsInputTooLongError()
  } else {
    debugJson(logger, "safeguards.review.response", { status })
    await response.body?.cancel().catch(() => {})
    if (status === 413) throw new SafeguardsInputTooLongError()
  }
  throw new Error("Safeguards reviewer returned an error")
}

function createReviewer(
  target: ProviderModelAlias,
  parent: RequestContext | undefined,
): SafeguardsReviewer {
  const { provider, model } = target
  const parentSession = parent?.sessionAffinity
  const reviewSession =
    parentSession ? `${parentSession}:safeguards` : undefined
  return async (instructions, data, signal) => {
    signal.throwIfAborted()
    const context = new Context(
      new Request("http://localhost/v1/messages", { method: "POST", signal }),
    )
    const payload: AnthropicMessagesPayload = {
      model,
      max_tokens: REVIEW_MAX_OUTPUT_TOKENS,
      output_config: { effort: "low" },
      stream: false,
      system: instructions,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: JSON.stringify(data) }],
        },
      ],
    }
    const { timing, finish } = startRequestTiming()
    const abort = () => finish("cancelled")
    signal.addEventListener("abort", abort, { once: true })
    try {
      const body = await requestContext.run(
        {
          apiKey: parent?.apiKey,
          rateLimitLease: parent?.rateLimitLease,
          traceId: generateTraceId(),
          startTime: Date.now(),
          userAgent: parent?.userAgent ?? "",
          safeguardsReview: true,
          sessionAffinity: reviewSession,
          rootSessionId: parent?.rootSessionId,
          parentSessionId: parent?.parentSessionId,
          requestTiming: timing,
        },
        async () => {
          debugJson(logger, "safeguards.review.request", { provider, payload })
          const response = await (
            provider === GITHUB_COPILOT_PROVIDER ?
              safeguardsRouteDependencies.handleCompletionPayload(
                context,
                payload,
                {
                  isClaudeAutoModel: true,
                  skipClaudeAutoModel: true,
                  skipModelMapping: true,
                  skipProviderAlias: true,
                  skipWebSearch: true,
                  requestId: timing.id,
                },
              )
            : handleProviderMessagesForProvider(context, {
                payload,
                provider,
              })).catch((error: unknown) => {
            if (error instanceof HTTPError) return error.response
            if (
              error instanceof Error
              && reportsContextOverflow(
                "code" in error ? error.code : undefined,
                error.message,
              )
            )
              throw new SafeguardsInputTooLongError()
            throw error
          })
          if (!response.ok) await rejectReviewerResponse(response)
          const body: unknown = await response.json()
          debugJson(logger, "safeguards.review.response", {
            status: response.status,
            body,
          })
          return body
        },
      )
      const message = isRecord(body) ? body : undefined
      if (message?.stop_reason === "model_context_window_exceeded")
        throw new SafeguardsInputTooLongError()
      finish("completed")
      if (!Array.isArray(message?.content)) return ""
      return (message.content as Array<unknown>)
        .flatMap((block) =>
          (
            isRecord(block)
            && block.type === "text"
            && typeof block.text === "string"
          ) ?
            [block.text]
          : [],
        )
        .join("")
    } catch (error) {
      finish("error")
      throw error
    } finally {
      signal.removeEventListener("abort", abort)
    }
  }
}

type Evaluate = (
  tools: Array<SafeguardsToolUse>,
  signal: AbortSignal,
) => ReturnType<typeof evaluateSafeguards>

function replaceBody(
  response: Response,
  body: ConstructorParameters<typeof Response>[0],
): Response {
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function isTruncationStopReason(reason: unknown): boolean {
  return reason === "max_tokens" || reason === "model_context_window_exceeded"
}

async function reviewJson(
  response: Response,
  signal: AbortSignal,
  evaluate: Evaluate,
) {
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined)
  if (!isRecord(body) || !Array.isArray(body.content)) return response
  void response.body?.cancel().catch(() => {})
  const content = body.content as Array<unknown>
  const cutOffIndex =
    isTruncationStopReason(body.stop_reason) ? content.length - 1 : undefined
  const tools = content.flatMap((block, index) => {
    const tool = readSafeguardsToolUse(block)
    if (!tool) return []
    if (index === cutOffIndex) tool.input = null
    return [tool]
  })
  const safeguard_results = await evaluate(tools, signal)
  debugJson(logger, "safeguards.messages.response", { safeguard_results })
  return replaceBody(response, JSON.stringify({ ...body, safeguard_results }))
}

interface StreamedToolUse {
  tool: SafeguardsToolUse
  fragments: string
  stopped: boolean
}

function streamedTools(
  blocks: Map<number, StreamedToolUse>,
  cutOffIndex: number | undefined,
) {
  return [...blocks].map(([index, { tool, fragments, stopped }]) => {
    if (!stopped || index === cutOffIndex) return { ...tool, input: null }
    if (!fragments) return tool
    const input = parseEvent(fragments)
    return { ...tool, input: input ?? null }
  })
}

function parseEvent(
  data: string | undefined,
): Record<string, unknown> | undefined {
  if (!data) return
  try {
    const value: unknown = JSON.parse(data)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

function observeToolBlock(
  blocks: Map<number, StreamedToolUse>,
  event: Record<string, unknown>,
) {
  if (typeof event.index !== "number") return
  if (event.type === "content_block_start") {
    const existing = blocks.get(event.index)
    if (existing) {
      existing.tool.input = null
      existing.fragments = ""
      return
    }
    const tool = readSafeguardsToolUse(event.content_block)
    if (tool) blocks.set(event.index, { tool, fragments: "", stopped: false })
    return
  }
  const current = blocks.get(event.index)
  if (!current) return
  if (event.type === "content_block_stop") current.stopped = true
  if (
    event.type === "content_block_delta"
    && isRecord(event.delta)
    && event.delta.type === "input_json_delta"
    && typeof event.delta.partial_json === "string"
  ) {
    if (
      current.stopped
      || current.fragments.length + event.delta.partial_json.length
        > MAX_STREAMED_INPUT_LENGTH
    ) {
      current.tool.input = null
      current.fragments = ""
    } else if (current.tool.input !== null) {
      current.fragments += event.delta.partial_json
    }
  }
}

function writeEvent(stream: SSEStreamingApi, event: ServerSentEventMessage) {
  if (event.comment !== undefined && event.data === undefined) {
    return writeRawSSEIfConnected(
      stream,
      `${event.comment
        .split(/\r?\n/u)
        .map((line) => `: ${line}`)
        .join("\n")}\n\n`,
    )
  }
  return writeSSEIfConnected(stream, {
    event: event.event,
    id: event.id === undefined ? undefined : String(event.id),
    retry: event.retry,
    data: event.data ?? "",
  })
}

function reviewStream(
  c: Context,
  response: Response,
  evaluate: Evaluate,
): Response {
  const output = streamSSE(c, async (stream) => {
    const disconnect = new AbortController()
    stream.onAbort(() => disconnect.abort())
    const signal = AbortSignal.any([c.req.raw.signal, disconnect.signal])
    const input = response.body?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>(),
      { signal },
    )
    const blocks = new Map<number, StreamedToolUse>()
    let latestBlockIndex: number | undefined
    let terminal:
      | {
          event: ServerSentEventMessage
          data: Record<string, unknown>
          delta: Record<string, unknown>
        }
      | undefined
    let finalized = false
    const keepalive = {
      signal,
      intervalMs: safeguardsRouteDependencies.keepaliveIntervalMs,
      onKeepalive: () => writeRawSSEIfConnected(stream, ": ping\n\n"),
    }

    const flush = async (complete: boolean) => {
      if (!terminal) return true
      const { event, data, delta } = terminal
      terminal = undefined
      finalized = true
      if (!complete) return await writeEvent(stream, event)

      const cutOff =
        isTruncationStopReason(delta.stop_reason) ? latestBlockIndex : undefined
      async function* review() {
        yield await evaluate(streamedTools(blocks, cutOff), signal)
      }
      let connected = false
      await forEachWithIdleKeepalive(review(), {
        ...keepalive,
        onChunk: async (safeguard_results) => {
          const output = { ...data, delta: { ...delta, safeguard_results } }
          debugJson(logger, "safeguards.messages.stream", output)
          connected = await writeEvent(stream, {
            ...event,
            data: JSON.stringify(output),
          })
          return connected
        },
      })
      return connected
    }

    await forEachWithIdleKeepalive(events(new Response(input), signal), {
      ...keepalive,
      onChunk: async (event) => {
        const data = parseEvent(event.data)
        const type = data?.type ?? event.event
        let outgoing = event
        if (data) {
          const delta = data.delta
          if (
            type === "message_delta"
            && isRecord(delta)
            && "safeguard_results" in delta
          ) {
            delete delta.safeguard_results
            outgoing = { ...event, data: JSON.stringify(data) }
          }
          if (
            terminal
            && type !== "ping"
            && !(await flush(type === "message_stop"))
          )
            return false
          if (type === "content_block_start" && typeof data.index === "number")
            latestBlockIndex = data.index
          observeToolBlock(blocks, data)
          if (
            !finalized
            && type === "message_delta"
            && isRecord(delta)
            && typeof delta.stop_reason === "string"
          ) {
            terminal = { event: outgoing, data, delta }
            return true
          }
        } else if (
          terminal
          && event.data
          && type !== "ping"
          && !(await flush(false))
        ) {
          return false
        }
        return await writeEvent(stream, outgoing)
      },
    })
    if (!signal.aborted) await flush(false)
  })
  return replaceBody(response, output.body)
}

export async function handleMessagesWithSafeguards(
  c: Context,
  handle: () => Promise<Response>,
) {
  const beta = c.req.header("anthropic-beta")
  if (!hasSafeguardsBeta(beta)) return await handle()

  const payload = await c.req.json<AnthropicMessagesPayload>()
  if (payload?.safeguards !== undefined)
    debugJson(logger, "safeguards.messages.request", {
      anthropicBeta: beta,
      safeguards: payload.safeguards,
    })
  const context: SafeguardsContext | undefined = captureSafeguardsContext(
    payload,
    beta,
  )
  const parent = requestContext.getStore()
  const response = await handle()
  if (!context || !response.ok || c.get("nativeMessagesSafeguards"))
    return response

  const model = getConfig().claudeSafeguardsModel
  const configuredModel = typeof model === "string" ? model.trim() : ""
  const target =
    !configuredModel ? null
    : configuredModel.includes("/") ? parseProviderModelAlias(configuredModel)
    : { provider: GITHUB_COPILOT_PROVIDER, model: configuredModel }
  const reviewer = target ? createReviewer(target, parent) : undefined
  const evaluate: Evaluate = (tools, signal) =>
    evaluateSafeguards(context, tools, signal, reviewer)
  const contentType = response.headers.get("content-type") ?? ""
  if (response.body && contentType.includes("text/event-stream"))
    return reviewStream(c, response, evaluate)
  return contentType.includes("application/json") ?
      await reviewJson(response, c.req.raw.signal, evaluate)
    : response
}
