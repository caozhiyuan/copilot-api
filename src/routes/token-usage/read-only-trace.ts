import type {
  RequestTrace,
  TraceSummary,
} from "@copilot-api/core/types/token-usage"

// Even the requested model can identify an internal Safeguard reviewer.
export function readOnlySummary(row: TraceSummary): TraceSummary {
  return {
    request_id: row.request_id,
    trace_id: row.trace_id,
    created_at_ms: row.created_at_ms,
    requested_model: null,
    actual_model: null,
    usage_models: row.usage_models,
    provider_name: null,
    outcome: row.outcome,
    status: row.status,
    duration_ms: row.duration_ms,
    first_token_ms: row.first_token_ms,
    attempt_count: row.attempt_count,
  }
}

export function readOnlyTrace(trace: RequestTrace): RequestTrace {
  const { detail } = trace
  return {
    ...readOnlySummary(trace),
    detail: {
      version: detail.version,
      client: detail.client,
      protocol: detail.protocol,
      stream: detail.stream,
      safeguardMs: detail.safeguardMs,
      safeguardStartMs: detail.safeguardStartMs,
      safeguardRequestId: detail.safeguardRequestId,
      failure: detail.failure,
      attempts: detail.attempts.map(
        ({ startMs, durationMs, status, failure }) => ({
          startMs,
          durationMs,
          status,
          failure,
        }),
      ),
    },
    usage: trace.usage.map((u) => ({
      model: detail.client === "Safeguard" ? "" : u.model,
      input_tokens: u.input_tokens,
      output_tokens: u.output_tokens,
      cache_read_input_tokens: u.cache_read_input_tokens,
      cache_creation_input_tokens: u.cache_creation_input_tokens,
      total_tokens: u.total_tokens,
      output_tokens_per_second: u.output_tokens_per_second,
      cost: u.cost,
    })),
  }
}
