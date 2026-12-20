import type { Context } from "hono"
import { streamSSE } from "hono/streaming"
import { writeSSEIfConnected } from "~/lib/http/sse"
import type { ResponsesExecution } from "~/services/execution/responses/native"
import { handleResponsesViaMessages } from "./messages-handler"

export function bindResponsesExecution(c: Context): ResponsesExecution {
  return {
    headers: c.req.raw.headers,
    signal: c.req.raw.signal,
    json: (body, status) => c.json(body, status),
    viaMessages: (options) => handleResponsesViaMessages(c, options),
    stream: (produce, abort) =>
      streamSSE(c, async (stream) => {
        if (abort) stream.onAbort(() => abort.abort())
        await produce((message, type) =>
          writeSSEIfConnected(stream, message, type),
        )
      }),
  }
}
