import { getConfig } from "@copilot-api/runtime/config"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { events, type ServerSentEventMessage } from "fetch-event-stream"
import { Context } from "hono"
import { streamSSE, type SSEStreamingApi } from "hono/streaming"

import {
  parseProviderModelAlias,
  type ProviderModelAlias,
} from "~/lib/catalog/provider-model"
import {
  generateTraceId,
  requestContext,
  type RequestContext,
} from "~/lib/http/request-context"
import { hasSafeguardsBeta } from "~/lib/http/messages-safeguards"
import {
  forEachWithIdleKeepalive,
  writeRawSSEIfConnected,
  writeSSEIfConnected,
} from "~/lib/http/sse"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import { handleProviderMessagesForProvider } from "~/routes/provider/messages/handler"

import { handleCompletionPayload } from "./handler"
import {
  captureSafeguardsContext,
  evaluateSafeguards,
  isRecord,
  readSafeguardsToolUse,
  type SafeguardsContext,
  type SafeguardsReviewer,
  type SafeguardsToolUse,
} from "./safeguards"

const MAX_STREAMED_INPUT_LENGTH = 64_000

export const safeguardsRouteDependencies = {
  handleCompletionPayload,
  keepaliveIntervalMs: 10_000,
}

function createReviewer(
  { provider, model }: ProviderModelAlias,
  parent: RequestContext | undefined,
): SafeguardsReviewer {
  return async (instructions, input, signal) => {
    const context = new Context(
      new Request("http://localhost/v1/messages", { method: "POST", signal }),
    )
    const payload: AnthropicMessagesPayload = {
      model,
      max_tokens: 4096,
      stream: false,
      system: instructions,
      messages: [{ role: "user", content: input }],
    }
    // Use the caller's access and accounting with a separate upstream request context.
    const response = await requestContext.run(
      {
        apiKey: parent?.apiKey,
        rateLimitLease: parent?.rateLimitLease,
        traceId: generateTraceId(),
        startTime: Date.now(),
        userAgent: "copilot-api-safeguards",
        safeguardsReview: true,
        sessionAffinity: parent?.sessionAffinity,
        rootSessionId: parent?.rootSessionId,
        parentSessionId: parent?.parentSessionId,
      },
      () =>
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
              requestId: crypto.randomUUID(),
            },
          )
        : handleProviderMessagesForProvider(context, { payload, provider }),
    )
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error("Safeguards reviewer returned an error")
    }
    const body: unknown = await response.json()
    if (!isRecord(body) || !Array.isArray(body.content)) return ""
    return (body.content as Array<unknown>)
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
  const tools = content.flatMap((block, index) => {
    const tool = readSafeguardsToolUse(block)
    if (!tool) return []
    if (body.stop_reason === "max_tokens" && index === content.length - 1)
      tool.input = null
    return [tool]
  })
  const safeguard_results = await evaluate(tools, signal)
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
        delta.stop_reason === "max_tokens" ? latestBlockIndex : undefined
      async function* review() {
        yield await evaluate(streamedTools(blocks, cutOff), signal)
      }
      let connected = false
      await forEachWithIdleKeepalive(review(), {
        ...keepalive,
        onChunk: async (safeguard_results) => {
          connected = await writeEvent(stream, {
            ...event,
            data: JSON.stringify({
              ...data,
              delta: { ...delta, safeguard_results },
            }),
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

  const context: SafeguardsContext | undefined = captureSafeguardsContext(
    await c.req.json<AnthropicMessagesPayload>(),
    beta,
  )
  const parent = requestContext.getStore()
  const response = await handle()
  if (!context || !response.ok || c.get("nativeMessagesSafeguards"))
    return response

  const configuredModel = getConfig().claudeSafeguardsModel
  const target =
    typeof configuredModel === "string" ?
      parseProviderModelAlias(configuredModel)
    : null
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
