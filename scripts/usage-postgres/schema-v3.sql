-- Preserve accounting identities and historical business timestamps. This
-- migration runs with the old gateways stopped, in the migration transaction.
ALTER TABLE copilot_usage.token_usage_events
  ADD COLUMN created_by text NOT NULL DEFAULT 'system',
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN updated_by text NOT NULL DEFAULT 'system',
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN deleted boolean NOT NULL DEFAULT false;

ALTER TABLE copilot_usage.api_key_quota_usage
  ADD COLUMN created_by text NOT NULL DEFAULT 'system',
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN updated_by text NOT NULL DEFAULT 'system',
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN deleted boolean NOT NULL DEFAULT false;

ALTER TABLE copilot_usage.api_key_video_jobs
  ADD COLUMN created_by text NOT NULL DEFAULT 'system',
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN updated_by text NOT NULL DEFAULT 'system',
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN deleted boolean NOT NULL DEFAULT false;

ALTER TABLE copilot_usage.oauth_session_accounts
  ADD COLUMN created_by text NOT NULL DEFAULT 'system',
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN updated_by text NOT NULL DEFAULT 'system',
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN deleted boolean NOT NULL DEFAULT false;

ALTER TABLE copilot_usage.copilot_chat_attachments
  ADD COLUMN created_by text NOT NULL DEFAULT 'system',
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN updated_by text NOT NULL DEFAULT 'system',
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN deleted boolean NOT NULL DEFAULT false;

UPDATE copilot_usage.token_usage_events
SET created_at = to_timestamp(created_at_ms / 1000.0),
    updated_at = to_timestamp(created_at_ms / 1000.0);

-- An old attachment has a last-update time, not an original creation time.
-- Use its earliest known timestamp for both fields.
UPDATE copilot_usage.copilot_chat_attachments
SET created_at = to_timestamp(updated_at_ms / 1000.0),
    updated_at = to_timestamp(updated_at_ms / 1000.0);

ALTER TABLE copilot_usage.copilot_chat_attachments
  ADD COLUMN row_id bigint GENERATED ALWAYS AS IDENTITY,
  DROP CONSTRAINT copilot_chat_attachments_pkey,
  ADD PRIMARY KEY (row_id);
CREATE UNIQUE INDEX copilot_chat_attachments_active_key
  ON copilot_usage.copilot_chat_attachments(account_key, image_sha256)
  WHERE NOT deleted;

DROP INDEX copilot_usage.token_usage_events_api_key;
CREATE INDEX token_usage_events_api_key
  ON copilot_usage.token_usage_events(api_key_id, created_at_ms) WHERE NOT deleted;
DROP INDEX copilot_usage.token_usage_events_request_id;
CREATE INDEX token_usage_events_request_id
  ON copilot_usage.token_usage_events(request_id) WHERE NOT deleted;
DROP INDEX copilot_usage.token_usage_events_created_at_ms;
CREATE INDEX token_usage_events_created_at_ms
  ON copilot_usage.token_usage_events(created_at_ms) WHERE NOT deleted;
DROP INDEX copilot_usage.token_usage_events_model;
CREATE INDEX token_usage_events_model
  ON copilot_usage.token_usage_events(model) WHERE NOT deleted;
DROP INDEX copilot_usage.token_usage_events_trace_id;
CREATE INDEX token_usage_events_trace_id
  ON copilot_usage.token_usage_events(trace_id) WHERE NOT deleted;
DROP INDEX copilot_usage.token_usage_events_session_id;
CREATE INDEX token_usage_events_session_id
  ON copilot_usage.token_usage_events(session_id) WHERE NOT deleted;
DROP INDEX copilot_usage.token_usage_events_user_id;
CREATE INDEX token_usage_events_user_id
  ON copilot_usage.token_usage_events(user_id) WHERE NOT deleted;
DROP INDEX copilot_usage.api_key_video_jobs_due;
CREATE INDEX api_key_video_jobs_due
  ON copilot_usage.api_key_video_jobs(provider_name, next_poll_at_ms)
  WHERE NOT deleted AND next_poll_at_ms IS NOT NULL;
DROP INDEX copilot_usage.copilot_chat_attachments_updated;
CREATE INDEX copilot_chat_attachments_updated
  ON copilot_usage.copilot_chat_attachments(updated_at_ms) WHERE NOT deleted;

-- The configuration and accounting stores now share the PostgreSQL URL.
-- When initialization has not yet seeded configuration, the provisioners
-- create these tables in their current form instead.
DO $$
BEGIN
  IF to_regclass('copilot_config.document') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_schema = 'copilot_config' AND table_name = 'document'
                        AND column_name = 'deleted') THEN
    ALTER TABLE copilot_config.document
      ADD COLUMN created_by text NOT NULL DEFAULT 'system',
      ADD COLUMN updated_by text NOT NULL DEFAULT 'system',
      ADD COLUMN deleted boolean NOT NULL DEFAULT false;
  END IF;
  IF to_regclass('copilot_config.client_api_keys') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_schema = 'copilot_config' AND table_name = 'client_api_keys'
                        AND column_name = 'deleted') THEN
    ALTER TABLE copilot_config.client_api_keys
      ADD COLUMN created_by text NOT NULL DEFAULT 'system',
      ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN updated_by text NOT NULL DEFAULT 'system',
      ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN deleted boolean NOT NULL DEFAULT false;
    ALTER TABLE copilot_config.client_api_keys
      ADD COLUMN row_id bigint GENERATED ALWAYS AS IDENTITY,
      DROP CONSTRAINT client_api_keys_pkey,
      DROP CONSTRAINT client_api_keys_key_fingerprint_key,
      ADD PRIMARY KEY (row_id);
    CREATE UNIQUE INDEX client_api_keys_active_id
      ON copilot_config.client_api_keys(id) WHERE NOT deleted;
    CREATE UNIQUE INDEX client_api_keys_active_fingerprint
      ON copilot_config.client_api_keys(key_fingerprint) WHERE NOT deleted;
  END IF;
  IF to_regclass('copilot_config.oauth_account') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_schema = 'copilot_config' AND table_name = 'oauth_account'
                        AND column_name = 'deleted') THEN
    ALTER TABLE copilot_config.oauth_account
      ADD COLUMN created_by text NOT NULL DEFAULT 'system',
      ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN updated_by text NOT NULL DEFAULT 'system',
      ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN deleted boolean NOT NULL DEFAULT false;
  END IF;
END $$;
