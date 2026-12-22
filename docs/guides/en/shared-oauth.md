# Shared provider credentials (opt-in)

[简体中文](../zh-CN/shared-oauth.md)

Use the [native cluster edition](docker.md#cluster-edition) on every gateway that enables shared OAuth.

For multiple gateway replicas you control, keep OAuth credentials in one PostgreSQL primary, **not** in a writable shared data directory. This option covers GitHub Copilot, Codex and xAI. Existing file-backed installations are unchanged unless explicitly enabled. This is not permission to share subscriptions outside their provider terms.

1. Provision the encrypted PostgreSQL configuration first (see the [PostgreSQL config guide](postgres-config.md)). Every replica must use the same `COPILOT_API_POSTGRES_URL`, `COPILOT_API_CONFIG_ENCRYPTION_KEY` (32 random bytes in Base64), and `COPILOT_API_REDIS_URL`. Inject secrets privately; don't put them in Compose examples, Git, support logs or shell arguments. Use private authenticated services and verified TLS on untrusted networks. Protect the encryption key separately from database backups.
2. On a trusted machine with the same environment, run `bun scripts/oauth-postgres.ts init`. It creates an independent encrypted credential table; it imports nothing automatically. Use a provisioning role for DDL. The gateway needs SELECT/UPDATE on the table and USAGE on the schema; seed/repair need appropriate write permissions. Database data directories belong to **one database server**, not to each gateway replica.
3. Stop the old local credential refresher **before** importing. Prepare one private JSON document per account (not a whole config or account-store file). For Codex/xAI copy the existing account fields `accountId, accessToken, refreshToken, expiresAt` (millisecond epoch) and optional `alias`. For GitHub use `accountId, login, token` and optional `alias`; the gateway obtains the derived Copilot bearer itself. Restrict file permissions. Seed once per account:

   ```sh
   bun scripts/oauth-postgres.ts seed codex /private/codex-account.json
   bun scripts/oauth-postgres.ts seed xai /private/xai-account.json
   bun scripts/oauth-postgres.ts seed github-copilot /private/copilot-account.json --scope github.com/copilot
   ```

   GitHub scope is the lowercase enterprise hostname (default `github.com`) and app separated by `/`: `copilot` or `opencode`. Seed the scope that matches the replica configuration. Leave ordinary config, client API keys and provider selection in the shared configuration, not in this table. If multiple accounts exist, set `providers.<provider>.accountId` explicitly to select the default; do not rely on insertion order.
4. Set `COPILOT_API_SHARED_OAUTH=1` on **all** replicas and start them. Never run the old local refresher with the same rotating token at the same time. Do not mount account files on gateway nodes; they are not a fallback. Use the offline procedure for credential changes. `--show-token` is incompatible with this mode.
5. On an authorized test account verify one request against each configured provider on each replica. Code tests use fake upstreams; they do not verify a subscription's entitlement. Originating sessions, live WebSockets, in-memory upstream pools and cooldowns are not migrated. Keep [ingress affinity](docker.md); a dropped socket must reconnect and may need a new session.

**When services fail.** A fresh bearer can be read from PostgreSQL even if Redis is unavailable. Expired credentials require Redis for refresh; there is no unlocked or file fallback. Redis notifications only contain revision numbers. A commit is authoritative in PostgreSQL even if notification fails. Requests recheck the primary; a notification or reconnect also reloads cached account data. Losing PG stops credential resolution instead of trusting stale local state. Use an accurately synchronized clock on all replicas.

**Rotating tokens.** Codex and xAI persist refresh intent before contacting their provider. If the network or worker fails after the refresh may have started, the account is blocked rather than reusing a possibly consumed token. GitHub's ordinary non-rotating token exchange is retryable. A `pending: true` status can also mean an active refresh, so allow the operation to finish before diagnosing it as stuck:

```sh
bun scripts/oauth-postgres.ts status codex ACCOUNT_ID
# Stop/drain all refreshers; reauthorize the account separately. Supply the
# newly issued credential family, not the old file or a database backup.
bun scripts/oauth-postgres.ts repair codex /private/fresh-codex-account.json --revision N
```

Repair rejects stale revisions and replacement with the old rotating token. For GitHub include the original `--scope`. Restart replicas and recheck status and a request. Don't clear locks or edit ciphertext manually. If restoring a PG backup, ensure provider-side tokens have not rotated since the backup; reauthorize if uncertain. Do not switch back to old local credentials as a rollback.
