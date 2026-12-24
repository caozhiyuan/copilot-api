CREATE TABLE IF NOT EXISTS copilot_usage.request_traces (
  request_id text PRIMARY KEY,
  trace_id text NOT NULL,
  created_at_ms bigint NOT NULL,
  api_key_id text,
  requested_model text,
  actual_model text,
  provider_name text,
  outcome text NOT NULL,
  status integer,
  duration_ms double precision NOT NULL,
  first_token_ms double precision,
  attempt_count integer NOT NULL,
  detail jsonb NOT NULL,
  created_by text NOT NULL DEFAULT 'system',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL DEFAULT 'system',
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_traces_time ON copilot_usage.request_traces(created_at_ms, request_id);
CREATE INDEX IF NOT EXISTS idx_traces_key ON copilot_usage.request_traces(api_key_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_traces_id ON copilot_usage.request_traces(trace_id, created_at_ms);
