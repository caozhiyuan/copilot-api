import { HTTPError } from "@copilot-api/runtime/http/http-error"

export function createInvalidDecisionError(
  message: string,
  code: string,
  param?: string,
): HTTPError {
  return new HTTPError(
    message,
    Response.json(
      {
        error: {
          message,
          type: "invalid_request_error",
          code,
          ...(param ? { param } : {}),
        },
      },
      { status: 400 },
    ),
    { local: true },
  )
}

export function createUpstreamProtocolError(message: string): HTTPError {
  return new HTTPError(
    message,
    Response.json(
      {
        error: {
          message,
          type: "upstream_error",
          code: "invalid_upstream_response",
        },
      },
      { status: 502 },
    ),
  )
}

export function invalidGoogleRequest(message: string): never {
  throw new HTTPError(
    message,
    Response.json(
      { error: { type: "invalid_request_error", message } },
      { status: 400 },
    ),
  )
}

export const createInvalidRequestError = (message: string): HTTPError =>
  new HTTPError(
    message,
    new Response(
      JSON.stringify({
        error: {
          message,
          type: "invalid_request_error",
        },
      }),
      {
        status: 400,
        headers: { "content-type": "application/json" },
      },
    ),
  )
