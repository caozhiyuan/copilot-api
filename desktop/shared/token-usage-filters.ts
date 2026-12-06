import type { TokenUsageUpstreamCredential } from '@copilot-api/shared/types/token-usage'

export function tokenUsageFilterArgs(
  apiKeyId?: string,
  upstreamCredential?: TokenUsageUpstreamCredential,
): [apiKeyId?: string, upstreamCredential?: TokenUsageUpstreamCredential] {
  if (upstreamCredential) return [apiKeyId, upstreamCredential]
  return apiKeyId === undefined ? [] : [apiKeyId]
}

export function setTokenUsageQueryFilters(
  params: URLSearchParams,
  apiKeyId?: string,
  upstreamCredential?: TokenUsageUpstreamCredential,
): void {
  if (typeof apiKeyId === 'string' && apiKeyId)
    params.set('api_key_id', apiKeyId)
  if (
    typeof upstreamCredential?.provider === 'string'
    && typeof upstreamCredential.credential === 'string'
  ) {
    params.set('upstream_provider', upstreamCredential.provider)
    params.set('upstream_credential', upstreamCredential.credential)
  }
}
