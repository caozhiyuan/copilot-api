import type postgres from "postgres"

import type { UsageDatabaseOperations } from "@copilot-api/core/types/token-usage"

type AttachmentOperations = Pick<
  UsageDatabaseOperations,
  | "readCopilotChatAttachments"
  | "saveCopilotChatAttachments"
  | "deleteCopilotChatAttachments"
>

export function makePostgresAttachmentOperations(
  sql: postgres.Sql,
): AttachmentOperations {
  return {
    async readCopilotChatAttachments(accountKey, hashes) {
      if (!hashes.length) return []
      return sql<
        Array<{ hash: string; url: string }>
      >`SELECT image_sha256 AS hash, attachment_url AS url
        FROM copilot_chat_attachments WHERE account_key = ${accountKey} AND image_sha256 IN ${sql(hashes)} AND NOT deleted`
    },
    async saveCopilotChatAttachments(accountKey, attachments) {
      if (!attachments.length) return
      const now = Date.now()
      await sql`INSERT INTO copilot_chat_attachments ${sql(
        attachments.map(({ hash, url }) => ({
          account_key: accountKey,
          image_sha256: hash,
          attachment_url: url,
          updated_at_ms: now,
        })),
      )} ON CONFLICT (account_key, image_sha256) WHERE NOT deleted DO NOTHING`
    },
    async deleteCopilotChatAttachments(accountKey, attachments) {
      if (!attachments.length) return
      await sql`UPDATE copilot_chat_attachments AS a
        SET deleted = true, updated_at = clock_timestamp(), updated_by = 'system'
        FROM jsonb_to_recordset(${sql.json(attachments.map(({ hash, url }) => ({ hash, url })))}::jsonb) AS rejected(hash text,url text)
        WHERE a.account_key = ${accountKey} AND a.image_sha256 = rejected.hash AND a.attachment_url = rejected.url AND NOT a.deleted`
    },
  }
}
