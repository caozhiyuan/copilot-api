import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import {
  ConfigUnavailableError,
  usesSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import type { Context } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"

import consola from "consola"

import {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "@copilot-api/runtime/http/http-error"

export {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "@copilot-api/runtime/http/http-error"

export async function forwardError(
  c: Context,
  error: unknown,
): Promise<Response> {
  if (error instanceof ConfigUnavailableError)
    return c.json(
      { error: { type: "config_unavailable", message: error.message } },
      503,
    )
  if (
    usesSharedConfig()
    && error instanceof ConfigEditorError
    && error.code === "conflict"
  )
    return c.json(
      { error: { type: "config_conflict", message: error.message } },
      409,
    )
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
      return c.json(errorJson, error.response.status as ContentfulStatusCode)
    }
    return c.json(
      {
        error: {
          message: errorText,
          type: "error",
        },
      },
      error.response.status as ContentfulStatusCode,
    )
  }

  return c.json(
    {
      error: {
        message: getErrorMessage(error),
        type: "error",
      },
    },
    500,
  )
}

function getErrorMessage(error: unknown): string {
  try {
    if (typeof error === "object" && error !== null && "message" in error) {
      const { message } = error
      if (typeof message === "string") return message
    }
    return String(error)
  } catch {
    return "Unknown error"
  }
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
