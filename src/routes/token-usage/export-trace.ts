import type { RequestTrace } from "@copilot-api/core/types/token-usage"

// Only allow diagnostic fields. Replace user-controlled IDs and routing names
// with per-export labels so switches remain visible without identifying tenants.
export function exportTrace(trace: RequestTrace) {
  const names = new Map<string, string>()
  const label = (kind: string, value?: string | null) => {
    if (!value) return
    const key = kind + "/" + value
    if (!names.has(key)) names.set(key, kind + "-" + (names.size + 1))
    return names.get(key)
  }
  const { detail } = trace
  return {
    version: detail.version,
    client: detail.client,
    protocol: detail.protocol,
    stream: detail.stream,
    requestedModel: label("model", trace.requested_model),
    actualModel: label("model", trace.actual_model),
    outcome: trace.outcome,
    status: trace.status,
    failure: detail.failure,
    durationMs: trace.duration_ms,
    firstTokenMs: trace.first_token_ms,
    safeguardMs: detail.safeguardMs,
    mapping: detail.mapping && {
      source: label("model", detail.mapping.source),
      targets: detail.mapping.targets.map((target) => label("model", target)),
    },
    attempts: detail.attempts.map((a) => ({
      provider: label("provider", a.provider),
      account: label("account", a.account),
      model: label("model", a.model),
      target: label("model", a.target),
      protocol: a.protocol,
      transport: a.transport,
      startMs: a.startMs,
      durationMs: a.durationMs,
      status: a.status,
      failure: a.failure,
      retry: a.retry,
      cooldownMs: a.cooldownMs,
    })),
    usage: trace.usage.map((u) => ({
      input: u.input_tokens,
      output: u.output_tokens,
      cacheRead: u.cache_read_input_tokens,
      cacheWrite: u.cache_creation_input_tokens,
      total: u.total_tokens,
      tokensPerSecond: u.output_tokens_per_second,
      cost: u.cost && { amount: u.cost.amount, currency: u.cost.currency },
    })),
  }
}
