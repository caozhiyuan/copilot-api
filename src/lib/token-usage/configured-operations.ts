import {
  createUsageDatabaseOperations,
  usageDatabaseOperations,
} from "./operations"
import { sqliteUsageStore } from "./sqlite-usage-store"
import { createRedisQuotaCooldowns } from "@copilot-api/cluster/quota/redis-quota-cooldowns"
import { createPostgresUsageStore } from "./postgres-usage-store"
import { InlineUsageWorker } from "./worker-client"

export function createConfiguredUsageWorker(onTerminate?: () => void) {
  const url = process.env.COPILOT_API_USAGE_POSTGRES_URL
  return new InlineUsageWorker({
    handlers: createConfiguredUsageDatabaseOperations(url),
    postgres: url !== undefined,
    onTerminate,
  })
}

function createConfiguredUsageDatabaseOperations(url: string | undefined) {
  const redisUrl = process.env.COPILOT_API_COOLDOWN_REDIS_URL
  if (url === undefined && redisUrl === undefined)
    return usageDatabaseOperations
  // An explicitly invalid URL must not route usage to a local fallback.
  if (
    url !== undefined
    && (!URL.canParse(url)
      || !["postgres:", "postgresql:"].includes(new URL(url).protocol))
  ) {
    throw new Error("Invalid COPILOT_API_USAGE_POSTGRES_URL")
  }
  const cooldown =
    redisUrl === undefined ? undefined : createRedisQuotaCooldowns(redisUrl)
  const pg = url === undefined ? undefined : createPostgresUsageStore(url)
  const local = createUsageDatabaseOperations(
    sqliteUsageStore,
    cooldown?.readUpstreamQuotaCooldowns,
  )
  const readCooldowns =
    cooldown?.readUpstreamQuotaCooldowns ?? local.readUpstreamQuotaCooldowns
  return {
    ...local,
    ...pg,
    readUpstreamQuotaCooldowns: readCooldowns,
    writeUpstreamQuotaCooldown:
      cooldown?.writeUpstreamQuotaCooldown ?? local.writeUpstreamQuotaCooldown,
    resolveOAuthSessionAccount:
      pg?.sessionResolver(readCooldowns) ?? local.resolveOAuthSessionAccount,
    async checkUsageDatabase(mode?: "readiness") {
      // Metered request admission requires only the ledger. Readiness also
      // checks optional shared cooldowns, which are enforced by routing.
      await Promise.all([
        pg?.ready(),
        mode === "readiness" ? cooldown?.ready() : undefined,
      ])
    },
    async closeUsageDatabase() {
      await Promise.all([
        local.closeUsageDatabase(),
        pg?.close(),
        cooldown?.close(),
      ])
    },
  }
}
