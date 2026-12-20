# Deploy two gateway replicas

Run two copilot-api processes behind one NGINX endpoint. PostgreSQL and Redis are separate private services. They may be managed services or independent containers; they do not need to share a Compose file with the gateways. A normal Bun deployment is sufficient. A native AOT build is optional; use the same application version on both replicas.

## Shared services

| Purpose | Gateway settings | Notes |
| --- | --- | --- |
| Usage, quota accounting, Copilot attachment links, and OAuth session bindings | `COPILOT_API_USAGE_POSTGRES_URL` | [Migrate usage and runtime state](postgres-usage.md). Session bindings do not contain OAuth tokens. |
| Configuration and Client API Keys | `COPILOT_API_CONFIG_POSTGRES_URL`, `COPILOT_API_CONFIG_ENCRYPTION_KEY` | [Seed shared configuration](postgres-config.md) once. Both replicas use the same primary and encryption key. Keep the key separate from the database backup. |
| Configuration refresh and shared OAuth | `COPILOT_API_CONFIG_REDIS_URL`, `COPILOT_API_SHARED_OAUTH=1` for shared OAuth | Redis carries revision notifications and coordinates OAuth refresh. [Provision shared OAuth credentials](../shared-oauth.md) for GitHub Copilot, Codex, or xAI. API-key-only deployments do not need the OAuth store. |
| Client RPM, TPM, and concurrency | `COPILOT_API_RATE_LIMIT_REDIS_URL` | Use the same dedicated private Redis database on both Bun replicas and use the same key IDs and policies. |
| Upstream quota cooldowns | `COPILOT_API_COOLDOWN_REDIS_URL` | Enable this separately on both replicas. Without it, upstream cooldowns remain in each replica's local SQLite store. |

Use authenticated private connections and verified TLS across untrusted networks. Redis logical databases do not isolate Pub/Sub channels; do not use them to separate unrelated deployments. Give each gateway its own local data directory. Do not mount the same writable provider credential files into both gateways.

## Roll out in order

1. **Prepare capacity and backups.** Add the connection-pool limits of every replica, then allow room for monitoring, migrations, reserved connections, and other clients. With usage, config, and OAuth PostgreSQL storage all enabled, the per-replica pool limits total `64 + 4 + 4`. Those are pool ceilings, not a throughput guarantee. Benchmark the target workload before choosing production limits.
2. **Quiesce the old gateway and back up its data.** Stop new requests, drain in-flight work, and stop writers and OAuth refreshers. Run the PostgreSQL usage migration once with the deployed version's tooling. If upgrading from SQLite, import from one consistent snapshot, reconcile usage totals, and import attachment and session binding state before starting the new replicas. Follow the [cooldown cutover instructions](postgres-usage.md) rather than carrying over an active local cooldown as if it were shared.
3. **Provision configuration and credentials.** Seed the authoritative configuration only once, including the Admin API Key and valid Client API Keys. If using shared OAuth, provision each account in PostgreSQL before enabling it on both replicas. Do not restart the old local refresher alongside the shared deployment; once a rotating token has changed, local backups are not safe runtime credentials.
4. **Bring up the first replica privately.** Check `/health`, verify authentication, and confirm that a controlled request writes the expected usage record. Verify each OAuth provider you intend to use. Start the second replica with the same shared-service settings, different local state, and its own private listen address or port.
5. **Put NGINX in front.** The standalone [NGINX affinity example](../../examples/nginx-client-affinity.conf) listens only on `127.0.0.1:4141` and forwards to `127.0.0.1:4142` and `127.0.0.1:4143`. Mount it at `/etc/nginx/nginx.conf` (not under `conf.d`) with Docker host networking on Linux/WSL, or use it with `nginx -c`. For replicas on separate machines, set the two upstreams to their private addresses and ports. Check it with `nginx -t` before starting or reloading. Do not expose this listener publicly: it also proxies the Console and admin API. Use a separate HTTPS listener that permits only inference routes for public access. Keep admin access on loopback, a trusted private connection, or a tunnel, and authenticate with the Admin API Key.

## Editing shared settings

For shared settings, use the authenticated Web Console. Provider settings and Client API Keys have dedicated pages. **Advanced configuration → Visual** supports fields such as model mappings, image uploads, and image limits. Raw JSON and credentials are not exposed in this form. If a save conflicts with a newer change, reload and reconcile it. For full-document changes, use [`apply.ts` with the current revision](postgres-config.md#what-can-change-online); do not apply a stale local backup over newer edits.

## Verify before sending traffic

- Hit each replica directly over the private network. Verify readiness and use a dedicated test Client API Key to check shared authentication, limits, and usage reconciliation. Revoke the test key and confirm that both replicas reject the next protected request.
- From the proxy, use temporary test keys to check that repeated requests with the same key reach the same healthy replica and that both replicas can receive traffic. Do not log the key itself. Check ordinary streaming and a WebSocket connection with the clients you use.
- Take one replica offline in a controlled test. A reconnect can be routed to a different replica and may require client-held context. NGINX does not move a live WebSocket or automatically replay a failed generation. Two gateways with one PostgreSQL and one Redis service are not full high availability.
