export const CODEX_CLIENT_HEADER = "x-codex-client"
export const FULL_MODEL_CATALOG_HEADER = "x-full-model-catalog"

export function stripInternalRequestHeaders(headers: Headers): Headers {
  const forwarded = new Headers(headers)
  forwarded.delete(CODEX_CLIENT_HEADER)
  forwarded.delete(FULL_MODEL_CATALOG_HEADER)
  return forwarded
}
