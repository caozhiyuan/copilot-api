import type { Context } from "hono"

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
  const upstream = { ...payload }
  delete upstream.safeguards
  return upstream
}

export function supportsNativeMessagesSafeguards(endpoint: string): boolean {
  const url = URL.parse(endpoint)
  return (
    url?.origin === "https://api.anthropic.com"
    && url.pathname === "/v1/messages"
  )
}
