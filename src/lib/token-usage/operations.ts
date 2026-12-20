import { closeUsageDatabase, getUsageDb } from "./db"
import { sqliteUsageStore } from "./sqlite-usage-store"
import type { UsageStore } from "./usage-store"
import {
  readUpstreamQuotaCooldowns,
  writeUpstreamQuotaCooldown,
} from "./quota-cooldowns-db"
import type { UsageDatabaseOperations } from "./worker-client"

// The worker serializes these database operations. Callers use store/runtime exports.
export function createUsageDatabaseOperations(
  store: UsageStore,
  sharedReadCooldowns?: UsageDatabaseOperations["readUpstreamQuotaCooldowns"],
): UsageDatabaseOperations {
  return {
    ...store,
    checkUsageDatabase: () => Promise.resolve(),
    readCopilotChatAttachments: async (accountKey, hashes) => {
      const db = await getUsageDb()
      return db
        .prepare<{ hash: string; url: string }>(
          `
      SELECT image_sha256 AS hash, attachment_url AS url
      FROM copilot_chat_attachments
      WHERE account_key = ?
        AND attachment_url IS NOT NULL
        AND image_sha256 IN (SELECT value FROM json_each(?))
    `,
        )
        .all(accountKey, JSON.stringify(hashes))
    },
    saveCopilotChatAttachments: async (accountKey, attachments) => {
      const db = await getUsageDb()
      const upsert = db.prepare(`
      INSERT INTO copilot_chat_attachments (account_key, image_sha256, attachment_url, updated_at_ms)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (account_key, image_sha256) DO UPDATE SET
        attachment_url = excluded.attachment_url, updated_at_ms = excluded.updated_at_ms
      WHERE copilot_chat_attachments.attachment_url IS NULL
    `)
      const now = Date.now()
      for (const { hash, url } of attachments)
        upsert.run(accountKey, hash, url, now)
    },
    deleteCopilotChatAttachments: async (accountKey, attachments) => {
      const db = await getUsageDb()
      const remove = db.prepare(`
      DELETE FROM copilot_chat_attachments
      WHERE account_key = ? AND image_sha256 = ? AND attachment_url = ?
    `)
      for (const { hash, url } of attachments) remove.run(accountKey, hash, url)
    },
    resolveOAuthSessionAccount: async (
      provider,
      apiKeyId,
      sessionId,
      preferredAccountIds,
      target,
      now,
      persist = true,
    ) => {
      const db = await getUsageDb()
      const select =
        sessionId ?
          db.prepare<{ account_id: string }>(`
      SELECT account_id FROM oauth_session_accounts
      WHERE provider = ? AND api_key_id = ? AND session_id = ?
    `)
        : undefined
      const existing =
        sessionId ? select?.get(provider, apiKeyId, sessionId) : undefined
      if (existing || !preferredAccountIds.length) {
        return { accountId: existing?.account_id }
      }
      const cooling = new Map(
        (sharedReadCooldowns ?
          await sharedReadCooldowns(provider, target, now)
        : readUpstreamQuotaCooldowns(db, provider, target, now)
        ).map(({ credentialId, retryAt }) => [credentialId, retryAt]),
      )
      const preferred = preferredAccountIds.find(
        (accountId) => !cooling.has(`oauth:${accountId}`),
      )
      if (preferred === undefined) {
        return {
          retryAt: Math.min(
            ...preferredAccountIds.map(
              (accountId) => cooling.get(`oauth:${accountId}`) ?? Infinity,
            ),
          ),
        }
      }
      if (!persist || !select || !sessionId) return { accountId: preferred }
      db.prepare(
        `
      INSERT INTO oauth_session_accounts (provider, api_key_id, session_id, account_id)
      VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
    `,
      ).run(provider, apiKeyId, sessionId, preferred)
      return {
        accountId: select.get(provider, apiKeyId, sessionId)?.account_id,
      }
    },
    readUpstreamQuotaCooldowns: async (provider, target, now) =>
      readUpstreamQuotaCooldowns(await getUsageDb(), provider, target, now),
    writeUpstreamQuotaCooldown: async (
      provider,
      credentialId,
      target,
      retryAt,
      now,
    ) =>
      writeUpstreamQuotaCooldown(
        await getUsageDb(),
        provider,
        credentialId,
        target,
        retryAt,
        now,
      ),
    pruneTokenUsageEvents: async (cutoffMs) => {
      const db = await getUsageDb()
      db.prepare(
        "DELETE FROM copilot_chat_attachments WHERE updated_at_ms < ?",
      ).run(cutoffMs)
      return store.pruneTokenUsageEvents(cutoffMs)
    },
    closeUsageDatabase,
  }
}

export const usageDatabaseOperations =
  createUsageDatabaseOperations(sqliteUsageStore)
