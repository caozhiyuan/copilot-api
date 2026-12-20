CREATE TABLE copilot_usage.oauth_session_accounts (
  provider TEXT COLLATE "C" NOT NULL,
  api_key_id TEXT COLLATE "C" NOT NULL,
  session_id TEXT COLLATE "C" NOT NULL,
  account_id TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (provider, api_key_id, session_id)
);

CREATE TABLE copilot_usage.copilot_chat_attachments (
  account_key TEXT COLLATE "C" NOT NULL,
  image_sha256 TEXT COLLATE "C" NOT NULL,
  attachment_url TEXT COLLATE "C" NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (account_key, image_sha256)
);
CREATE INDEX copilot_chat_attachments_updated ON copilot_usage.copilot_chat_attachments(updated_at_ms);
