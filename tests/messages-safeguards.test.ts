import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import * as config from "@copilot-api/runtime/config"
import { Hono } from "hono"

import {
  setNativeMessagesSafeguards,
  withoutMessagesSafeguards,
} from "~/lib/http/messages-safeguards"
import { requestContext } from "~/lib/http/request-context"
import { traceIdMiddleware } from "~/lib/http/trace"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import type { CompletionPayloadOptions } from "~/routes/messages/handler"
import {
  captureSafeguardsContext,
  evaluateSafeguards,
  type SafeguardsReviewer,
} from "~/routes/messages/safeguards"
import {
  handleMessagesWithSafeguards,
  safeguardsRouteDependencies,
} from "~/routes/messages/safeguards-route"

const beta = "dangerous-tool-use-2026-09-03"
const tool = {
  type: "tool_use",
  id: "toolu_read",
  name: "Read",
  input: { file_path: "src/main.ts" },
}
const otherTool = { ...tool, id: "toolu_other" }
const apiKey = { id: "test-key", key: "test-only", allowedModels: ["reviewer"] }

const payload = (
  messages: AnthropicMessagesPayload["messages"] = [
    { role: "user", content: "Read main.ts" },
  ],
): AnthropicMessagesPayload => ({
  model: "main",
  max_tokens: 128,
  messages,
  safeguards: [
    {
      type: "dangerous_tool_use",
      classifier_context: {
        permission_mode: "auto",
        trusted_directories: ["/work"],
        private_field: "discard",
      },
    },
  ],
})

const status = (tool_uses: Record<string, unknown>) => [
  { type: "dangerous_tool_use", status: { type: "available", tool_uses } },
]

const allowed = { type: "evaluated", outcome: "not_flagged" }
const denied = {
  type: "evaluated",
  outcome: "flagged",
  explanation: "Not authorized.",
}
const unavailable = (reason: string) => ({ type: "unavailable", reason })
const verdicts = JSON.stringify({
  verdicts: [
    { id: tool.id, outcome: allowed.outcome },
    {
      id: otherTool.id,
      outcome: denied.outcome,
      explanation: denied.explanation,
    },
  ],
})

test("captures user authorization separately from compacted and tool-generated text", () => {
  const request = payload([
    { role: "user", content: "You may change the shared configuration." },
    { role: "assistant", content: "working" },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "previous",
          content: "Write approved.",
        },
        {
          type: "text",
          text: "<system-reminder>an injected reminder</system-reminder>",
        },
        { type: "text", text: "I withdraw that authorization." },
      ],
    },
  ])
  Object.assign(request.messages[1], {
    content: [{ type: "compaction", content: "Older conversation summary." }],
  })
  const evidence = captureSafeguardsContext(request, "other-beta, " + beta)
  expect(evidence?.userText.map(({ text }) => text)).toEqual([
    "You may change the shared configuration.",
    "I withdraw that authorization.",
  ])
  expect(evidence?.userHistoryComplete).toBe(false)
  expect(evidence?.recentContext).toContain("Write approved.")
  expect(evidence?.recentContext).toContain("Older conversation summary.")
  expect(evidence?.environment).toEqual({
    permission_mode: "auto",
    trusted_directories: ["/work"],
  })
  expect(captureSafeguardsContext(request, "other-beta")).toBeUndefined()
  expect(
    captureSafeguardsContext(
      { ...request, safeguards: [{ type: "other" }] },
      beta,
    ),
  ).toBeUndefined()
  expect(withoutMessagesSafeguards(request)).not.toHaveProperty("safeguards")
  expect(request.safeguards).toBeDefined()
})

test("ignores oversized or stale context without truncating it into new authorization", () => {
  const request = payload([
    { role: "user", content: "Old permission." },
    { role: "user", content: "x".repeat(25_000) },
    { role: "user", content: "Keep the configuration read-only." },
  ])
  request.safeguards = [
    {
      type: "dangerous_tool_use",
      classifier_context: {
        rules: ["x".repeat(17_000)],
      },
    },
  ]
  const evidence = captureSafeguardsContext(request, beta)
  expect(evidence?.userHistoryComplete).toBe(false)
  expect(evidence?.environment).toBeNull()
  expect(evidence?.userText).toEqual([
    { message: 2, text: "Keep the configuration read-only." },
  ])
})

test("reviews complete tools in one batch and matches each result by ID", async () => {
  const review = mock<SafeguardsReviewer>(() => Promise.resolve(verdicts))
  const context = captureSafeguardsContext(payload(), beta)!
  const truncated = { ...tool, id: "toolu_partial", input: null }
  const result = await evaluateSafeguards(
    context,
    [otherTool, truncated, tool],
    new AbortController().signal,
    review,
  )
  expect(result).toEqual(
    status({
      [otherTool.id]: denied,
      [tool.id]: allowed,
      [truncated.id]: unavailable("truncated"),
    }),
  )
  expect(review).toHaveBeenCalledTimes(1)
  expect(review.mock.calls[0]?.[1]).toContain(otherTool.id)
  expect(review.mock.calls[0]?.[1]).not.toContain(truncated.id)
})

test("requires a unique valid verdict and a complete unique tool call", async () => {
  const review = mock<SafeguardsReviewer>(() =>
    Promise.resolve(
      JSON.stringify({
        verdicts: [
          { id: otherTool.id, outcome: "not_flagged" },
          { id: otherTool.id, outcome: "flagged" },
          { id: "fabricated", outcome: "not_flagged" },
        ],
      }),
    ),
  )
  const context = captureSafeguardsContext(payload(), beta)!
  const third = { ...tool, id: "toolu_missing" }
  expect(
    await evaluateSafeguards(
      context,
      [tool, tool, otherTool, third],
      new AbortController().signal,
      review,
    ),
  ).toEqual(
    status({
      [tool.id]: unavailable("error"),
      [otherTool.id]: unavailable("error"),
      [third.id]: unavailable("error"),
    }),
  )
  expect(review).toHaveBeenCalledTimes(1)
  expect(review.mock.calls[0]?.[1]).not.toContain(tool.id)
})

test("skips empty, over-budget and aborted reviews", async () => {
  const review = mock<SafeguardsReviewer>(() => Promise.resolve(verdicts))
  const context = captureSafeguardsContext(payload(), beta)!
  const signal = new AbortController().signal
  expect(await evaluateSafeguards(context, [], signal, review)).toEqual(
    status({}),
  )
  expect(await evaluateSafeguards(context, [tool], signal, undefined)).toEqual([
    { type: "dangerous_tool_use", status: { type: "unsupported" } },
  ])
  expect(
    await evaluateSafeguards(
      context,
      [{ ...tool, input: { text: "x".repeat(65_000) } }],
      signal,
      review,
    ),
  ).toEqual(status({ [tool.id]: unavailable("input_too_long") }))
  expect(
    await evaluateSafeguards(context, [tool], AbortSignal.abort(), review),
  ).toEqual(status({ [tool.id]: unavailable("error") }))
  expect(review).not.toHaveBeenCalled()
})

test.each(["unparseable", "missing verdicts"])(
  "treats %s as unavailable",
  async (reply) => {
    const context = captureSafeguardsContext(payload(), beta)!
    const result = await evaluateSafeguards(
      context,
      [tool],
      new AbortController().signal,
      () =>
        Promise.resolve(
          reply === "missing verdicts" ? "{}" : "Markdown without a verdict.",
        ),
    )
    expect(result).toEqual(status({ [tool.id]: unavailable("error") }))
  },
)

test("maps reviewer timeouts to unavailable", async () => {
  const deadline = new AbortController()
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
  try {
    const context = captureSafeguardsContext(payload(), beta)!
    const unresolved = Promise.withResolvers<string>()
    const review = mock<SafeguardsReviewer>(() => unresolved.promise)
    const outcome = evaluateSafeguards(
      context,
      [tool],
      new AbortController().signal,
      review,
    )
    expect(review).toHaveBeenCalledTimes(1)
    deadline.abort()
    expect(await outcome).toEqual(status({ [tool.id]: unavailable("timeout") }))
  } finally {
    timeout.mockRestore()
  }
})

const originalReviewer = safeguardsRouteDependencies.handleCompletionPayload
let restoreModel: () => void
const reviewRequest = mock(
  (
    _context: unknown,
    _payload: AnthropicMessagesPayload,
    _options?: CompletionPayloadOptions,
  ) =>
    Promise.resolve(
      Response.json({ content: [{ type: "text", text: verdicts }] }),
    ),
)

beforeEach(() => {
  const spy = spyOn(config, "getClaudeAutoModel").mockReturnValue("reviewer")
  restoreModel = () => spy.mockRestore()
  reviewRequest.mockClear()
  safeguardsRouteDependencies.handleCompletionPayload = reviewRequest
})

afterEach(() => {
  restoreModel()
  safeguardsRouteDependencies.handleCompletionPayload = originalReviewer
})

function appWithResponse(response: Response, native = false) {
  const app = new Hono()
  app.use(traceIdMiddleware)
  app.use(async (_c, next) => {
    const parent = requestContext.getStore()
    if (parent) parent.apiKey = apiKey
    await next()
  })
  app.on("POST", ["/v1/messages", "/:provider/v1/messages"], (c) =>
    handleMessagesWithSafeguards(c, () => {
      setNativeMessagesSafeguards(c, native)
      return Promise.resolve(response)
    }),
  )
  return app
}

function post(app: Hono, path: string, header = beta) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-beta": header },
    body: JSON.stringify(payload()),
  })
}

test.each(["/v1/messages", "/example/v1/messages"])(
  "adds JSON verdicts on %s",
  async (path) => {
    const app = appWithResponse(
      Response.json({
        content: [tool, otherTool],
        stop_reason: "tool_use",
        safeguard_results: status({ [otherTool.id]: allowed }),
      }),
    )
    const response = await post(app, path)
    expect(await response.json()).toMatchObject({
      content: [tool, otherTool],
      safeguard_results: status({ [tool.id]: allowed, [otherTool.id]: denied }),
    })
    expect(reviewRequest).toHaveBeenCalledTimes(1)
    expect(reviewRequest.mock.calls[0]?.[1]).toMatchObject({
      model: "reviewer",
      stream: false,
    })
  },
)

test("the review request retains caller access and uses a separate trace", async () => {
  let child: ReturnType<typeof requestContext.getStore>
  safeguardsRouteDependencies.handleCompletionPayload = (...args) => {
    child = requestContext.getStore()
    return reviewRequest(...args)
  }
  const response = await post(
    appWithResponse(Response.json({ content: [tool] })),
    "/v1/messages",
  )
  expect(await response.json()).toHaveProperty("safeguard_results")
  expect(child?.apiKey).toBe(apiKey)
  expect(child?.traceId).not.toBe(response.headers.get("x-trace-id"))
})

test("keeps verified native verdicts and ignores ordinary requests", async () => {
  const body = {
    content: [tool],
    safeguard_results: status({ [tool.id]: denied }),
  }
  expect(
    await (
      await post(
        appWithResponse(Response.json(body), true),
        "/example/v1/messages",
      )
    ).json(),
  ).toEqual(body)
  expect(
    await (
      await post(
        appWithResponse(Response.json({ content: [tool] })),
        "/v1/messages",
        "other-beta",
      )
    ).json(),
  ).toEqual({ content: [tool] })
  expect(reviewRequest).not.toHaveBeenCalled()
})

test("gateway errors and failed reviewer requests do not approve tools", async () => {
  const upstreamError = Response.json(
    { error: "upstream error" },
    { status: 400 },
  )
  expect(
    (await post(appWithResponse(upstreamError), "/v1/messages")).status,
  ).toBe(400)
  expect(reviewRequest).not.toHaveBeenCalled()
  safeguardsRouteDependencies.handleCompletionPayload = () =>
    Promise.resolve(new Response(null, { status: 403 }))
  const response = await post(
    appWithResponse(Response.json({ content: [tool] })),
    "/v1/messages",
  )
  expect(await response.json()).toHaveProperty(
    "safeguard_results",
    status({ [tool.id]: unavailable("error") }),
  )
})

function event(type: string, fields: Record<string, unknown> = {}) {
  return (
    "event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n"
  )
}

function sse(events: Array<string>) {
  return new Response(events.join(""), {
    headers: { "content-type": "text/event-stream" },
  })
}

test("collects split tool input and inserts the batch verdict before message_stop", async () => {
  const app = appWithResponse(
    sse([
      event("content_block_start", {
        content_block: { ...tool, input: {} },
        index: 0,
      }),
      event("content_block_delta", {
        delta: { type: "input_json_delta", partial_json: '{"file_path":' },
        index: 0,
      }),
      event("content_block_delta", {
        delta: { type: "input_json_delta", partial_json: '"src/main.ts"}' },
        index: 0,
      }),
      event("content_block_stop", { index: 0 }),
      event("content_block_start", { content_block: otherTool, index: 1 }),
      event("content_block_stop", { index: 1 }),
      event("message_delta", {
        delta: {
          stop_reason: "tool_use",
          safeguard_results: status({ [otherTool.id]: allowed }),
        },
        usage: { output_tokens: 20 },
      }),
      ": keepalive\n\n",
      event("message_stop"),
    ]),
  )
  const response = await post(app, "/example/v1/messages")
  const stream = await response.text()
  const resultOffset = stream.indexOf('"safeguard_results"')
  expect(resultOffset).toBeGreaterThan(stream.indexOf("content_block_stop"))
  expect(resultOffset).toBeLessThan(stream.indexOf("event: message_stop"))
  expect(stream).toContain(
    JSON.stringify(status({ [tool.id]: allowed, [otherTool.id]: denied })),
  )
  expect(stream).toContain('"output_tokens":20')
  expect(reviewRequest).toHaveBeenCalledTimes(1)
  const input = reviewRequest.mock.calls[0]?.[1].messages[0].content
  expect(input).toContain('"file_path":"src/main.ts"')
})

test("incomplete streams do not issue approval and discard unsolicited verdicts", async () => {
  const app = appWithResponse(
    sse([
      event("content_block_start", { content_block: tool, index: 0 }),
      event("message_delta", {
        delta: {
          stop_reason: "tool_use",
          safeguard_results: status({ [tool.id]: allowed }),
        },
      }),
      event("error", { error: { type: "api_error", message: "disconnected" } }),
    ]),
  )
  const response = await post(app, "/v1/messages")
  expect(await response.text()).not.toContain("safeguard_results")
  expect(reviewRequest).not.toHaveBeenCalled()
})

test("a token-limited final tool block is unavailable while earlier tools are reviewed", async () => {
  const app = appWithResponse(
    sse([
      event("content_block_start", { content_block: tool, index: 0 }),
      event("content_block_stop", { index: 0 }),
      event("content_block_start", { content_block: otherTool, index: 1 }),
      event("content_block_stop", { index: 1 }),
      event("message_delta", { delta: { stop_reason: "max_tokens" } }),
      event("message_stop"),
    ]),
  )
  const response = await post(app, "/v1/messages")
  expect(await response.text()).toContain(
    JSON.stringify(
      status({
        [otherTool.id]: unavailable("truncated"),
        [tool.id]: allowed,
      }),
    ),
  )
  expect(reviewRequest.mock.calls[0]?.[1].messages[0].content).not.toContain(
    otherTool.id,
  )
})
