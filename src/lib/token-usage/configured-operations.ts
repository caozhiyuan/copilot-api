import {
  createUsageDatabaseOperations,
  usageDatabaseOperations,
} from "./operations"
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
  if (url === undefined) return usageDatabaseOperations
  // An explicitly invalid URL must not route usage to a local fallback.
  if (
    !URL.canParse(url)
    || !["postgres:", "postgresql:"].includes(new URL(url).protocol)
  ) {
    throw new Error("Invalid COPILOT_API_USAGE_POSTGRES_URL")
  }
  const store = createPostgresUsageStore(url)
  const handlers = createUsageDatabaseOperations(store)
  return {
    ...handlers,
    checkUsageDatabase: () => store.ready(),
    async closeUsageDatabase() {
      try {
        await handlers.closeUsageDatabase()
      } finally {
        await store.close()
      }
    },
  }
}
