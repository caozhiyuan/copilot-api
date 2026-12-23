import type postgres from "postgres"

import type { UsageDatabaseOperations } from "@copilot-api/core/types/token-usage"

export function makePostgresSessionResolver(
  sql: postgres.Sql,
  readCooldowns: UsageDatabaseOperations["readUpstreamQuotaCooldowns"],
): UsageDatabaseOperations["resolveOAuthSessionAccount"] {
  return async (
    provider,
    apiKeyId,
    sessionId,
    preferredAccountIds,
    target,
    now,
    persist = true,
  ) => {
    async function readBinding() {
      const [row] = await sql<Array<{ account_id: string; deleted: boolean }>>`
        SELECT account_id, deleted FROM oauth_session_accounts
        WHERE provider = ${provider} AND api_key_id = ${apiKeyId} AND session_id = ${sessionId!}`
      // A deleted durable affinity must never be treated as a missing binding.
      if (row?.deleted)
        throw new Error("PostgreSQL OAuth session binding was deleted")
      return row?.account_id
    }
    if (sessionId) {
      const bound = await readBinding()
      if (bound !== undefined) return { accountId: bound }
    }
    if (!preferredAccountIds.length) return { accountId: undefined }
    const cooling = new Map(
      (await readCooldowns(provider, target, now)).map(
        ({ credentialId, retryAt }) => [credentialId, retryAt],
      ),
    )
    const preferred = preferredAccountIds.find(
      (account) => !cooling.has(`oauth:${account}`),
    )
    if (preferred === undefined)
      return {
        retryAt: Math.min(
          ...preferredAccountIds.map((account) =>
            cooling.get(`oauth:${account}`)!,
          ),
        ),
      }
    if (!sessionId || !persist) return { accountId: preferred }
    const inserted =
      await sql`INSERT INTO oauth_session_accounts (provider, api_key_id, session_id, account_id)
      VALUES (${provider}, ${apiKeyId}, ${sessionId}, ${preferred})
      ON CONFLICT (provider, api_key_id, session_id) DO NOTHING RETURNING account_id`
    // A separate statement sees the concurrent winner even if the INSERT's snapshot didn't.
    const accountId = inserted.length ? preferred : await readBinding()
    if (accountId === undefined)
      throw new Error("PostgreSQL OAuth session binding was deleted")
    return { accountId }
  }
}
