import type { TokenUsageUpstreamCredential } from '@copilot-api/core/types/token-usage'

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

export interface TraceQuery {
  apiKeyId?: string
  period?: string
  page?: number
  traceId?: string
  outcome?: string
  requestId?: string
  export?: boolean
}

export function tracePath(query: TraceQuery, readOnly = false) {
  const params = new URLSearchParams()
  if (!readOnly) setTokenUsageQueryFilters(params, query.apiKeyId)
  const base = readOnly ? '/token-usage/traces' : '/admin/token-usage/traces'
  if (query.requestId !== undefined) {
    if (!/^[\da-f-]{36}$/iu.test(query.requestId))
      throw new Error('Invalid request ID')
    if (!readOnly && query.export) params.set('export', '1')
    return base + '/' + query.requestId + '?' + params.toString()
  }
  params.set('period', query.period ?? 'today')
  params.set('page', String(query.page ?? 1))
  if (query.traceId) params.set('trace_id', query.traceId)
  if (query.outcome) params.set('outcome', query.outcome)
  return base + '?' + params.toString()
}
