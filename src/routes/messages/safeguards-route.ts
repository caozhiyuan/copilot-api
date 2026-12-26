import {
  getConfig,
  getSmallModelForProvider,
} from "@copilot-api/runtime/config"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { events } from "fetch-event-stream"
import { Context } from "hono"
import { streamSSE } from "hono/streaming"

import { HTTPError } from "~/lib/http/error"
import { isRecord } from "~/lib/type-guards"
import {
  generateTraceId,
  requestContext,
  type RequestContext,
} from "~/lib/http/request-context"
import { startTrace, saveTrace } from "~/lib/http/request-trace"
import { startRequestTiming } from "~/lib/http/request-events"
import { hasSafeguardsBeta } from "~/lib/http/messages-safeguards"
import {
  forEachWithIdleKeepalive,
  writeRawSSEIfConnected,
  writeSSEIfConnected,
} from "~/lib/http/sse"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import type {
  AnthropicAssistantMessage,
  AnthropicMessage,
  AnthropicMessagesPayload,
  BetaJSONOutputFormat,
} from "~/lib/types/anthropic"

import { handleCompletionPayload } from "./handler"
import { applyLastMessageCacheControl } from "~/services/execution/messages-preprocess"
import {
  captureSafeguardsContext,
  evaluateSafeguards,
  hasCompleteSafeguardsVerdicts,
  parseJsonObject,
  readSafeguardsToolUse,
  type SafeguardsReviewer,
  type SafeguardsToolUse,
} from "./safeguards"
import {
  discardSafeguardsHistory,
  readSafeguardsHistory,
  safeguardsHistoryPath,
  safeguardsTranscriptPrefixes,
  withSafeguardsHistory,
  writeSafeguardsHistory,
} from "./safeguards-history"

const MAX_STREAMED_INPUT_LENGTH = 64_000
const REVIEW_MAX_OUTPUT_TOKENS = 4_096
const logger = createHandlerLogger("messages-safeguards")

// Reviewers must support JSON Schema output, including default small models.
const REVIEW_OUTPUT_FORMAT: BetaJSONOutputFormat = {
  type: "json_schema",
  schema: {
    title: "safeguards_verdicts",
    type: "object",
    additionalProperties: false,
    required: ["verdicts"],
    properties: {
      verdicts: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "outcome", "explanation"],
          properties: {
            id: { type: "string" },
            outcome: { type: "string", enum: ["not_flagged", "flagged"] },
            explanation: { type: "string" },
          },
        },
      },
    },
  },
}

export const safeguardsRouteDependencies = {
  handleCompletionPayload,
  keepaliveIntervalMs: 10_000,
}

function createReviewer(
  model: string,
  parent: RequestContext | undefined,
  prefixes: Array<string> | undefined,
): SafeguardsReviewer {
  const parentSession = parent?.sessionAffinity
  const reviewSession =
    parentSession ? `${parentSession}:safeguards` : undefined
  const historyFile =
    parentSession && prefixes ?
      safeguardsHistoryPath(parentSession, model, parent?.apiKey?.key)
    : undefined
  const review: SafeguardsReviewer = async (instructions, data, signal) => {
    signal.throwIfAborted()
    const { git_state, ...environment } = data.environment ?? {}
    const environmentText = JSON.stringify({ environment })
    const previous =
      historyFile && prefixes ?
        await readSafeguardsHistory(
          historyFile,
          prefixes,
          environmentText,
          signal,
        )
      : undefined
    signal.throwIfAborted()
    const messages: Array<AnthropicMessage> = previous?.messages ?? [
      { role: "user", content: environmentText },
    ]
    const transcript =
      previous ?
        data.transcript.filter(({ message }) => message >= previous.cursor)
      : data.transcript
    const historyOmitted = !previous && data.olderEvidenceOmitted
    const userText = transcript.filter((entry) => "userText" in entry)
    if (!previous || userText.length > 0) {
      messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              transcript: userText,
              ...(historyOmitted && { historyOmitted: true }),
            }),
          },
        ],
      })
    }
    messages.push({
      role: "user",
      content: [
        ...transcript
          .filter((entry) => "evidence" in entry)
          .map((entry) => ({
            type: "text" as const,
            text: JSON.stringify(entry),
          })),
        {
          type: "text",
          text: JSON.stringify({ git_state, actions: data.actions }),
        },
      ],
    })
    const context = new Context(
      new Request("http://localhost/v1/messages", { method: "POST", signal }),
    )
    const payload: AnthropicMessagesPayload = {
      model,
      max_tokens: REVIEW_MAX_OUTPUT_TOKENS,
      output_config: { effort: "low", format: REVIEW_OUTPUT_FORMAT },
      stream: false,
      system: [
        {
          type: "text",
          text: instructions,
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: historyFile ? structuredClone(messages) : messages,
    }
    // Mark only the outgoing tail so past breakpoints never accumulate in history.
    applyLastMessageCacheControl(payload, undefined)
    const { timing, finish: finishTiming, started } = startRequestTiming()
    const store: RequestContext = {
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
    }
    const parentTrace = parent?.trace
    const mode = parentTrace && startTrace(store, "/v1/messages", started)
    if (mode && parentTrace) parentTrace.safeguardRequestId = timing.id
    return await requestContext.run(store, async () => {
      let status = 0
      const finish = (outcome: NonNullable<typeof timing.outcome>) => {
        if (finishTiming(outcome))
          void saveTrace(
            store,
            mode,
            store.startTime,
            model,
            status,
            parentTrace,
          )
      }
      let reviewCompleted = false
      const abort = () => finish("cancelled")
      signal.addEventListener("abort", abort, { once: true })
      try {
        signal.throwIfAborted()
        const response =
          await safeguardsRouteDependencies.handleCompletionPayload(
            context,
            payload,
            {
              forwardStructuredOutput: true,
              requestId: timing.id,
            },
          )
        status = response.status
        if (!response.ok)
          throw new HTTPError("Safeguards reviewer returned an error", response)
        const body: unknown = await response.json()
        const message = isRecord(body) ? body : undefined
        logReviewUsage(response.status, message?.usage)
        if (isTruncationStopReason(message?.stop_reason))
          throw new Error("Incomplete safeguards reviewer response")
        finish("completed")
        if (!Array.isArray(message?.content)) return ""
        const { text, history } = readReviewerResult(message.content)
        if (
          historyFile
          && prefixes
          && !signal.aborted
          && hasCompleteSafeguardsVerdicts(text, data.actions)
        ) {
          reviewCompleted = true
          const cursor = prefixes.length - 1
          await writeSafeguardsHistory(
            historyFile,
            {
              cursor,
              prefix: prefixes[cursor],
              messages: [...messages, { role: "assistant", content: history }],
            },
            signal,
          )
        }
        return text
      } catch (error) {
        if (error instanceof HTTPError) status = error.response.status
        finish(signal.aborted ? "cancelled" : "error")
        if (error instanceof HTTPError) {
          logReviewUsage(error.response.status)
          void error.response.body?.cancel().catch(() => {})
        }
        throw error
      } finally {
        signal.removeEventListener("abort", abort)
        if (historyFile && (!reviewCompleted || signal.aborted)) {
          await discardSafeguardsHistory(historyFile)
        }
      }
    })
  }
  return historyFile ?
      (instructions, data, signal) =>
        withSafeguardsHistory(historyFile, () =>
          review(instructions, data, signal),
        )
    : review
}

// Keep the response blocks unchanged. Joining text would drop cache_control.
// The joined text is only used to read the verdict. Thinking blocks get an
// empty signature when the upstream omitted it, matching AnthropicThinkingBlock.
function readReviewerResult(content: Array<unknown>): {
  text: string
  history: AnthropicAssistantMessage["content"]
} {
  const text: Array<string> = []
  const history: Array<unknown> = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === "text" && typeof block.text === "string") {
      text.push(block.text)
      history.push(block)
      continue
    }
    if (block.type === "thinking" && typeof block.thinking === "string") {
      history.push({
        ...block,
        signature: typeof block.signature === "string" ? block.signature : "",
      })
    }
  }
  return {
    text: text.join(""),
    history: history as AnthropicAssistantMessage["content"],
  }
}

function logReviewUsage(status: number, usage?: unknown): void {
  const numericUsage = isRecord(usage) ? usage : {}
  debugJson(logger, "safeguards.review.response", {
    status,
    input_tokens: readUsageCount(numericUsage.input_tokens),
    cache_read_input_tokens: readUsageCount(
      numericUsage.cache_read_input_tokens,
    ),
    cache_creation_input_tokens: readUsageCount(
      numericUsage.cache_creation_input_tokens,
    ),
  })
}

function readUsageCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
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
    const input = parseJsonObject(fragments)
    return { ...tool, input: input ?? null }
  })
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

function reviewStream(
  c: Context,
  response: Response,
  evaluate: Evaluate,
): Response {
  const generated = response.body === c.get("generatedMessagesBody")
  const output = streamSSE(c, async (stream) => {
    const disconnect = new AbortController()
    stream.onAbort(() => disconnect.abort())
    const signal = AbortSignal.any([c.req.raw.signal, disconnect.signal])
    const input = response.body?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>(),
      { signal },
    )
    async function* reviewEvents() {
      const blocks = new Map<number, StreamedToolUse>()
      let latestBlockIndex: number | undefined
      let reviewed = false
      for await (const { event, data: text } of events(
        new Response(input),
        signal,
      )) {
        if (text === undefined) continue
        if (generated && blocks.size === 0 && event === "content_block_delta") {
          yield { event, type: event, data: text }
          continue
        }
        const data = parseJsonObject(text)
        const type = typeof data?.type === "string" ? data.type : event
        const delta = isRecord(data?.delta) ? data.delta : undefined
        if (!reviewed && data) {
          if (type === "content_block_start" && typeof data.index === "number")
            latestBlockIndex = data.index
          observeToolBlock(blocks, data)
        }
        if (
          !reviewed
          && data
          && type === "message_delta"
          && typeof delta?.stop_reason === "string"
        ) {
          reviewed = true
          const cutOff =
            isTruncationStopReason(delta.stop_reason) ? latestBlockIndex : (
              undefined
            )
          const safeguard_results = await evaluate(
            streamedTools(blocks, cutOff),
            signal,
          )
          const output = { ...data, delta: { ...delta, safeguard_results } }
          debugJson(logger, "safeguards.messages.stream", output)
          yield { event, type, data: JSON.stringify(output) }
        } else {
          yield { event, type, data: text }
        }
      }
    }

    await forEachWithIdleKeepalive(reviewEvents(), {
      signal,
      intervalMs: safeguardsRouteDependencies.keepaliveIntervalMs,
      onKeepalive: () => writeRawSSEIfConnected(stream, ": ping\n\n"),
      onChunk: ({ type, ...message }) =>
        writeSSEIfConnected(stream, message, type),
    })
  })
  return replaceBody(response, output.body)
}

function providerSmallReviewer(provider?: string): string | undefined {
  if (!provider || provider.includes("/")) return
  const smallModel = getSmallModelForProvider(
    provider === GITHUB_COPILOT_PROVIDER ? "copilot" : provider,
  )
  // Always qualify provider-local IDs, including vendor/model IDs.
  return smallModel ? `${provider}/${smallModel}` : undefined
}

export async function handleMessagesWithSafeguards(
  c: Context,
  handle: () => Promise<Response>,
) {
  if (!hasSafeguardsBeta(c.req.header("anthropic-beta"))) return await handle()

  const payload = await c.req.json<AnthropicMessagesPayload>()
  const context = captureSafeguardsContext(payload)
  const parent = requestContext.getStore()
  const model = context ? getConfig().claudeSafeguardsModel : undefined
  const configuredModel = typeof model === "string" ? model.trim() : ""
  const useProviderSmallModel = model === undefined
  const prefixes =
    (
      (useProviderSmallModel || configuredModel)
      && context?.environment
      && parent?.sessionAffinity
      && payload.messages.length
    ) ?
      safeguardsTranscriptPrefixes(payload.messages)
    : undefined
  const response = await handle()
  if (!context || !response.ok || c.get("nativeMessagesSafeguards"))
    return response

  const reviewModel =
    useProviderSmallModel ?
      providerSmallReviewer(c.get("safeguardsProvider"))
    : configuredModel
  const reviewer =
    reviewModel ? createReviewer(reviewModel, parent, prefixes) : undefined
  const evaluate: Evaluate = (tools, signal) =>
    evaluateSafeguards(context, tools, signal, reviewer, parent?.isClaudeCode)
  const contentType = response.headers.get("content-type") ?? ""
  if (response.body && contentType.includes("text/event-stream"))
    return reviewStream(c, response, evaluate)
  return contentType.includes("application/json") ?
      await reviewJson(response, c.req.raw.signal, evaluate)
    : response
}
