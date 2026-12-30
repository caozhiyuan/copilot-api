import { CODEX_CLIENT_HEADER } from "~/lib/http/internal-headers"

export function hasCodexClientHeader(headers?: Headers): boolean {
  return headers?.get(CODEX_CLIENT_HEADER)?.trim().toLowerCase() === "codex"
}

export function isCodexClient(headers?: Headers): boolean {
  return (
    hasCodexClientHeader(headers)
    || isCodexUserAgent(headers?.get("user-agent") ?? undefined)
  )
}

export function isCodexUserAgent(userAgent: string | undefined): boolean {
  return /^(?:codex|copilot-remote\/)/iu.test(userAgent?.trim() ?? "")
}

export function isOpencodeUserAgent(userAgent: string | undefined): boolean {
  return /opencode/iu.test(userAgent ?? "")
}
