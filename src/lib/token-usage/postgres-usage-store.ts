import { createPostgresUsageStore as createStore } from "@copilot-api/cluster/usage/postgres-usage-store"
import { ApiKeyQuotaLedger } from "~/lib/auth/api-key-quota"
import { VIDEO_USAGE_POLL_INTERVAL_MS } from "~/lib/video-settlement/db"

import { postgresUsageQueryOptions } from "./postgres-queries"

export function createPostgresUsageStore(url: string) {
  return createStore(url, {
    ...postgresUsageQueryOptions,
    quotaBuckets: (id, costNanos, at) => {
      const delta = new ApiKeyQuotaLedger()
      delta.add(id, costNanos, at)
      return delta.snapshot()
    },
    videoUsagePollIntervalMs: VIDEO_USAGE_POLL_INTERVAL_MS,
  })
}
