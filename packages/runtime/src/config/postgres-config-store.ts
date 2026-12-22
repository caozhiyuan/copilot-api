import {
  createPostgresConfigStore as createClusterConfigStore,
  type PostgresConfigStore,
} from "@copilot-api/cluster/config/postgres-config-store"

import { normalizeApiKeyRecords } from "./api-key-config"

export {
  PostgresConfigConflictError,
  PostgresConfigValidationError,
  PostgresConfigWriteOutcomeUnknownError,
  type PostgresConfigSnapshot,
  type PostgresConfigStore,
} from "@copilot-api/cluster/config/postgres-config-store"

export function createPostgresConfigStore(
  url: string,
  encryptionKey: string,
): PostgresConfigStore {
  return createClusterConfigStore(url, encryptionKey, normalizeApiKeyRecords)
}
