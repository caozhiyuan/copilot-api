import { expect, test } from "bun:test"

import { readResponsesStreamEvent } from "~/lib/http/responses-stream-event"
import { createCodexResponsesWebSocketStreamChunk } from "~/services/codex/create-responses"
import { createResponsesWebSocketStreamChunk } from "~/services/copilot/create-responses"
import { createResponsesStreamTerminalTracker } from "~/services/execution/responses/stream-failure"
import { getResponsesStreamTerminalDisposition } from "~/services/responses-websocket-helpers"

const normalEvent =
  '{ "type" : "response.output_text.delta", "id": "evt-1", "delta": "hello\\nworld" }'
const completedEvent =
  '{ "type" : "response.completed", "id": "evt-2", "response": { "usage": null } }'

for (const [name, decode] of [
  ["Codex", createCodexResponsesWebSocketStreamChunk],
  ["Copilot", createResponsesWebSocketStreamChunk],
] as const) {
  test(`${name} forwards normal websocket event JSON without re-encoding`, () => {
    const delta = decode(normalEvent)
    expect(delta).toMatchObject({
      data: normalEvent,
      event: "response.output_text.delta",
      id: "evt-1",
    })
    const parsed = readResponsesStreamEvent(delta)
    expect(parsed).toMatchObject({ type: "response.output_text.delta" })
    expect(readResponsesStreamEvent(delta)).toBe(parsed)
    expect(getResponsesStreamTerminalDisposition(delta)).toBe("continue")

    const completed = decode(completedEvent)
    expect(completed.data).toBe(completedEvent)
    expect(getResponsesStreamTerminalDisposition(completed)).toBe("reuse")

    expect(decode("[DONE]")).toEqual({ data: "[DONE]" })
    const invalid = decode("not json")
    expect(invalid.data).toBe("not json")
    expect(() => readResponsesStreamEvent(invalid)).toThrow(SyntaxError)
    expect(getResponsesStreamTerminalDisposition(invalid)).toBe("continue")
  })
}

test("Codex websocket errors retain the top-level message", () => {
  const raw =
    '{ "type": "error", "error": { "message": "quota exceeded" }, "status_code": 429 }'
  const chunk = createCodexResponsesWebSocketStreamChunk(raw)
  expect(chunk.event).toBe("error")
  expect(JSON.parse(chunk.data ?? "") as unknown).toEqual(
    readResponsesStreamEvent(chunk),
  )
  expect(readResponsesStreamEvent(chunk)).toMatchObject({
    error: { message: "quota exceeded" },
    message: "quota exceeded",
    status_code: 429,
    type: "error",
  })
  expect(getResponsesStreamTerminalDisposition(chunk)).toBe("discard")
})

test("Copilot websocket errors retain top-level code and message", () => {
  const raw =
    '{"type":"error","error":{"code":"rate_limit","message":"slow down"}}'
  const chunk = createResponsesWebSocketStreamChunk(raw)
  expect(chunk.event).toBe("error")
  expect(JSON.parse(chunk.data ?? "") as unknown).toEqual(
    readResponsesStreamEvent(chunk),
  )
  expect(readResponsesStreamEvent(chunk)).toMatchObject({
    code: "rate_limit",
    error: { code: "rate_limit", message: "slow down" },
    message: "slow down",
    type: "error",
  })
  expect(getResponsesStreamTerminalDisposition(chunk)).toBe("discard")
})

const overflow =
  "Your input exceeds the context window of this model. Please adjust your input and try again."

test("Copilot context overflow reaches Codex as a terminal context error", () => {
  const chunk = createResponsesWebSocketStreamChunk(
    JSON.stringify({
      type: "error",
      error: { code: "invalid_request_body", message: overflow },
    }),
  )
  const event = readResponsesStreamEvent(chunk)
  const error = { code: "context_length_exceeded", message: overflow }
  expect(event).toMatchObject({ ...error, error })
  expect(JSON.parse(chunk.data ?? "") as unknown).toEqual(event)
  const tracker = createResponsesStreamTerminalTracker("gpt-test")
  tracker.observe(event)
  expect(JSON.parse(tracker.finalize()!.sse.data) as unknown).toMatchObject({
    type: "response.failed",
    response: { error },
  })
})

test("normalizes flat and already terminal Copilot overflow events", () => {
  const error = { code: "invalid_request_body", message: overflow }
  const expected = { ...error, code: "context_length_exceeded" }
  const decode = (event: object) =>
    readResponsesStreamEvent(
      createResponsesWebSocketStreamChunk(JSON.stringify(event)),
    )
  expect(decode({ type: "error", ...error })).toMatchObject(expected)
  expect(
    decode({ type: "response.failed", response: { error } }),
  ).toMatchObject({
    response: { error: expected },
  })
})

test.each([
  { code: "invalid_request_body", message: "Invalid input" },
  { code: "rate_limit_exceeded", message: overflow },
])("does not reclassify other Copilot errors: %j", (error) => {
  const chunk = createResponsesWebSocketStreamChunk(
    JSON.stringify({ type: "error", error }),
  )
  expect(readResponsesStreamEvent(chunk)).toMatchObject({ ...error, error })
})

test("Copilot websocket image limit errors are reported as invalid_prompt", () => {
  const message =
    "Exceeded maximum number of images (50) allowed in the request."
  const chunk = createResponsesWebSocketStreamChunk(
    JSON.stringify({
      type: "error",
      error: { code: "invalid_request_body", message },
    }),
  )
  expect(JSON.parse(chunk.data ?? "") as unknown).toEqual(
    readResponsesStreamEvent(chunk),
  )
  expect(readResponsesStreamEvent(chunk)).toMatchObject({
    code: "invalid_prompt",
    error: { code: "invalid_prompt", message },
    message,
    type: "error",
  })
})

test("terminal disposition uses decoded event metadata and retains raw fallback", () => {
  expect(
    getResponsesStreamTerminalDisposition({
      data: "not json",
      event: "response.failed",
    }),
  ).toBe("discard")
  expect(
    getResponsesStreamTerminalDisposition({
      data: "not json",
      event: "response.incomplete",
    }),
  ).toBe("reuse")
  expect(
    getResponsesStreamTerminalDisposition({
      data: '{"type":"response.failed"}',
    }),
  ).toBe("discard")
  expect(
    getResponsesStreamTerminalDisposition({
      data: '{"type":"response.completed"}',
    }),
  ).toBe("reuse")
  expect(getResponsesStreamTerminalDisposition({ data: "not json" })).toBe(
    "continue",
  )
})
