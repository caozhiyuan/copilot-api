// Conditional export for single-node builds; never import a driver here.
export const singleNodeBuild = true

function unavailable(): never {
  throw new Error("This backend requires the -native-cluster edition.")
}

// These factories are unreachable from a correctly configured single-node host.
// Fail closed if a future caller accidentally tries to open shared state.
export {
  unavailable as createCredentialCodec,
  unavailable as parseCredential,
  unavailable as openOAuthBackend,
  unavailable as createOAuthBackend,
  unavailable as createRedisConfigRevisionNotifier,
  unavailable as createRedisClientKeyCache,
  unavailable as createRedisConnection,
  unavailable as publishConfigRevisionOnce,
  unavailable as createPostgresConfigStore,
  unavailable as createRedisQuotaCooldowns,
  unavailable as createPostgresUsageQueryReader,
  unavailable as makePostgresUsageQueries,
  unavailable as makePostgresSessionResolver,
  unavailable as createPostgresUsageStore,
}

export class RedisRateLimitStore {
  constructor() {
    unavailable()
  }
}

export class PostgresConfigValidationError extends Error {}
export class PostgresConfigConflictError extends Error {}
export class PostgresConfigWriteOutcomeUnknownError extends Error {}
