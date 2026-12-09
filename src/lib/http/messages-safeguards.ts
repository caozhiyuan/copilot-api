import type { Context } from "hono"

import { HTTPError } from "~/lib/http/error"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"

export const DANGEROUS_TOOL_USE = "dangerous_tool_use"
const SAFEGUARDS_BETA = "dangerous-tool-use-2026-09-03"

declare module "hono" {
  interface ContextVariableMap {
    nativeMessagesSafeguards: boolean
  }
}

export function setNativeMessagesSafeguards(
  c: Context,
  supported: boolean,
): void {
  c.set("nativeMessagesSafeguards", supported)
}

export function hasSafeguardsBeta(header: string | undefined): boolean {
  return (
    header?.split(",").some((value) => value.trim() === SAFEGUARDS_BETA)
    ?? false
  )
}

export function removeSafeguardsBeta(
  header: string | undefined,
): string | undefined {
  if (!hasSafeguardsBeta(header)) return header
  return (
    header
      ?.split(",")
      .map((value) => value.trim())
      .filter((value) => value && value !== SAFEGUARDS_BETA)
      .join(",") || undefined
  )
}

export function withoutMessagesSafeguards(
  payload: AnthropicMessagesPayload,
): AnthropicMessagesPayload {
  if (!("safeguards" in payload)) return payload
  const { safeguards, ...upstream } = payload
  if (
    !Array.isArray(safeguards)
    || safeguards.length > 1
    || !safeguards.every(isDangerousToolUseSafeguard)
  ) {
    const message =
      "This route supports at most one dangerous_tool_use safeguard"
    throw new HTTPError(
      message,
      Response.json(
        {
          error: {
            message,
            type: "invalid_request_error",
            code: "unsupported_safeguards",
          },
        },
        { status: 400 },
      ),
      { local: true },
    )
  }
  return upstream
}

export function isDangerousToolUseSafeguard(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object"
    && value !== null
    && "type" in value
    && value.type === DANGEROUS_TOOL_USE
  )
}

export function supportsNativeMessagesSafeguards(endpoint: string): boolean {
  const url = URL.parse(endpoint)
  return (
    url?.origin === "https://api.anthropic.com"
    && url.pathname === "/v1/messages"
  )
}
