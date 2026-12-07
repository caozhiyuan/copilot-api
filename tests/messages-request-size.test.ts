import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

process.env.COPILOT_API_HOME = mkdtempSync(
  path.join(tmpdir(), "copilot-api-messages-size-"),
)
process.env.COPILOT_API_SQLITE_DB_PATH = ":memory:"

const { createServer } = await import("~/server")
const { state } = await import("@copilot-api/runtime/state")
const { closeUsageStore } = await import("~/lib/token-usage")
const { createFallbackModel } = await import("~/lib/catalog/provider-model")

const model = "gemini-4-neon"
const originalToken = state.copilotToken
const originalModels = state.models

beforeEach(() => {
  state.copilotToken = "test-token"
  state.models = {
    object: "list",
    data: [
      {
        ...createFallbackModel(model),
        supported_endpoints: ["/chat/completions"],
      },
    ],
  }
})

afterEach(async () => {
  state.copilotToken = originalToken
  state.models = originalModels
  await closeUsageStore()
})

function requestMessages(stream: boolean, imageMiB: number) {
  return createServer().request("/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: "A".repeat(imageMiB * 1024 * 1024),
              },
            },
          ],
        },
      ],
    }),
  })
}

test.each([false, true])(
  "rejects an oversized Copilot request before forwarding (stream=%s)",
  async (stream) => {
    const upstream = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Oversized request should not be sent upstream", {
        status: 500,
      }),
    )
    try {
      const response = await requestMessages(stream, 4)
      expect(response.status).toBe(413)
      expect(response.headers.get("content-type")).toContain("application/json")
      const body = (await response.json()) as {
        error: { message: string }
      }
      expect(body).toMatchObject({
        type: "error",
        error: { type: "request_too_large" },
      })
      expect(body.error.message).toContain("4 MiB")
      expect(upstream).not.toHaveBeenCalled()
    } finally {
      upstream.mockRestore()
    }
  },
)

test.each([false, true])(
  "forwards a smaller request and reports upstream output length (stream=%s)",
  async (stream) => {
    const result = {
      id: "chatcmpl-messages-size",
      model,
      choices: [
        {
          index: 0,
          ...(stream ?
            { delta: { role: "assistant", content: "Partial output" } }
          : { message: { role: "assistant", content: "Partial output" } }),
          finish_reason: "length",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 64 },
    }
    const upstream = spyOn(globalThis, "fetch").mockResolvedValue(
      stream ?
        new Response(`data: ${JSON.stringify(result)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      : Response.json(result),
    )
    try {
      const response = await requestMessages(stream, 3)
      expect(response.status).toBe(200)
      expect(upstream).toHaveBeenCalledTimes(1)
      if (stream) {
        const output = await response.text()
        expect(output).toContain("Partial output")
        expect(output).toContain('"stop_reason":"max_tokens"')
      } else {
        expect(await response.json()).toMatchObject({
          content: [{ text: "Partial output" }],
          stop_reason: "max_tokens",
        })
      }
    } finally {
      upstream.mockRestore()
    }
  },
)
