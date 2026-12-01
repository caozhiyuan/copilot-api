import type { Context } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"

import consola from "consola"
import { ChatCompletionsPayloadTooLargeError } from "~/services/copilot/chat-completions-budget"

import {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "./http-error"

export {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "./http-error"

export async function forwardError(
  c: Context,
  error: unknown,
): Promise<Response> {
  // Undici wraps request-body stream errors in a fetch TypeError on Node.
  if (error instanceof TypeError && error.cause instanceof HTTPError) {
    error = error.cause
  }

  if (
    error instanceof UpstreamHeadersTimeoutError
    || error instanceof UpstreamStreamInactivityTimeoutError
  ) {
    consola.error("Error occurred:", error)
    return c.json(
      {
        error: {
          message: error.message,
          type: "upstream_timeout",
        },
      },
      504,
    )
  }

  if (error instanceof ChatCompletionsPayloadTooLargeError) {
    consola.error("Error occurred:", error)
    return c.json(
      {
        error: {
          code: error.code,
          message: error.message,
          type: "invalid_request_error",
        },
      },
      413,
    )
  }

  if (c.req.raw.signal.aborted || isAbortError(error)) {
    return new Response(null, {
      status: 499,
      statusText: "Client Closed Request",
    })
  }

  consola.error("Error occurred:", error)

  if (error instanceof HTTPError) {
    for (const [name, value] of error.response.headers) {
      const lowerName = name.toLowerCase()
      if (
        lowerName === "retry-after"
        || lowerName === "x-request-id"
        || lowerName === "x-oai-request-id"
        || (error.response.status === 429 && lowerName.startsWith("x-"))
      ) {
        c.header(name, value)
      }
    }

    const errorText = await error.response.text()
    let errorJson: unknown
    try {
      errorJson = JSON.parse(errorText)
    } catch {
      errorJson = errorText
    }
    consola.error("HTTP error:", errorJson)
    if (isUpstreamErrorResponse(errorJson)) {
      if (
        error.response.status === 413
        && (typeof errorJson.error.code !== "string"
          || errorJson.error.code.trim().length === 0)
      ) {
        return c.json(
          {
            ...errorJson,
            error: {
              ...errorJson.error,
              code: "context_length_exceeded",
            },
          },
          413,
        )
      }
      return c.json(errorJson, error.response.status as ContentfulStatusCode)
    }
    return c.json(
      {
        error: {
          message: errorText,
          ...(error.response.status === 413 ?
            { code: "context_length_exceeded", type: "invalid_request_error" }
          : { type: "error" }),
        },
      },
      error.response.status as ContentfulStatusCode,
    )
  }

  return c.json(
    {
      error: {
        message: (error as Error).message,
        type: "error",
      },
    },
    500,
  )
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError"

type UpstreamErrorResponse = Record<string, unknown> & {
  error: Record<string, unknown>
}

const isUpstreamErrorResponse = (
  value: unknown,
): value is UpstreamErrorResponse => {
  if (typeof value !== "object" || value === null || !("error" in value)) {
    return false
  }
  const error = value.error
  return typeof error === "object" && error !== null && !Array.isArray(error)
}
