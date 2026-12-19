export function isCodexUserAgent(userAgent: string | undefined): boolean {
  return /^codex/iu.test(userAgent?.trim() ?? "")
}

export function isOpencodeUserAgent(userAgent: string | undefined): boolean {
  return /opencode/iu.test(userAgent ?? "")
}
