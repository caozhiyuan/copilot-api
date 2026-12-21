import type { UpstreamQuotaTarget } from "@copilot-api/runtime/http/request-context-store"
import type { SqliteDatabase } from "~/lib/storage/sqlite"

import type { UpstreamQuotaCooldown } from "@copilot-api/core/types/token-usage"

export type { UpstreamQuotaCooldown } from "@copilot-api/core/types/token-usage"

export function readUpstreamQuotaCooldowns(
  db: SqliteDatabase,
  provider: string,
  target: UpstreamQuotaTarget,
  now: number,
): Array<UpstreamQuotaCooldown> {
  return db
    .prepare<UpstreamQuotaCooldown>(
      `
      SELECT credential_id AS credentialId, MAX(retry_at_ms) AS retryAt
      FROM upstream_quota_cooldowns
      WHERE provider = ? AND retry_at_ms > ?
        AND (model = '' OR model = ?)
        AND (service_tier = '' OR service_tier = ?)
      GROUP BY credential_id
    `,
    )
    .all(provider, now, target.model ?? "", target.serviceTier ?? "")
}

export function writeUpstreamQuotaCooldown(
  db: SqliteDatabase,
  provider: string,
  credentialId: string,
  target: UpstreamQuotaTarget,
  retryAt: number,
  now: number,
): void {
  db.prepare(
    `
    INSERT INTO upstream_quota_cooldowns
      (provider, credential_id, model, service_tier, retry_at_ms)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (provider, credential_id, model, service_tier) DO UPDATE
    SET retry_at_ms = MAX(upstream_quota_cooldowns.retry_at_ms, excluded.retry_at_ms)
  `,
  ).run(
    provider,
    credentialId,
    target.model ?? "",
    target.serviceTier ?? "",
    retryAt,
  )
  db.prepare(
    "DELETE FROM upstream_quota_cooldowns WHERE provider = ? AND retry_at_ms <= ?",
  ).run(provider, now)
}
