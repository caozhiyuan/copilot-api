import { createHash, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import postgres from "postgres"
import { z } from "zod"

import {
  createCredentialCodec,
  parseCredential,
  type SharedCredential,
  type SharedProvider,
} from "./shared-oauth-document"
import {
  createRedisConfigRevisionNotifier,
  createRedisConnection,
  type ConfigRevisionNotifier,
} from "../config/config-revision-notifier"

export const OAUTH_CHANNEL = "copilot-api:oauth:changed:v1"
const UNKNOWN =
  "OAuth refresh outcome unknown; stop writers and provision newly authorized credentials."
const BUSY = "OAuth refresh in progress; retry shortly."
type Entry = { revision: number; ciphertext: string; owner: string | null }
type Key = [SharedProvider, string, string]
const WAIT_MS = 4_000
const DB_TIMEOUT_MS = 5_000
const LEASE_MS = 30_000
const ACCESS_TTL_MS = 30_000
const ACCESS_BUFFER_MS = 60_000
const FENCE_MS = 60_000
type RotatingProvider = Exclude<SharedProvider, "github-copilot">
const cachedAccess = z
  .object({
    accountId: z.string(),
    accessToken: z.string().min(1),
    expiresAt: z.number().positive(),
    validUntil: z.number().positive(),
  })
  .strict()
const fillIfCurrent =
  "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('set',KEYS[1],ARGV[2],'PX',ARGV[3]) end"
const unlock =
  "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end"
function lockKey(key: Key) {
  return (
    "copilot-api:oauth:lock:v1:"
    + createHash("sha256").update(JSON.stringify(key)).digest("hex")
  )
}
export interface OAuthBackendOptions {
  postgresUrl: string
  redisUrl: string
  encryptionKey: string
}
export const openOAuthBackend = () =>
  createOAuthBackend({
    postgresUrl: process.env.COPILOT_API_POSTGRES_URL ?? "",
    redisUrl: process.env.COPILOT_API_REDIS_URL ?? "",
    encryptionKey: process.env.COPILOT_API_CONFIG_ENCRYPTION_KEY ?? "",
  })

export function createOAuthBackend(options: OAuthBackendOptions) {
  if (
    !URL.canParse(options.postgresUrl)
    || !["postgres:", "postgresql:"].includes(
      new URL(options.postgresUrl).protocol,
    )
  )
    throw new Error("Shared OAuth requires a PostgreSQL configuration URL")
  const codec = createCredentialCodec(options.encryptionKey)
  let redis: ReturnType<typeof createRedisConnection>
  try {
    redis = createRedisConnection(options.redisUrl, true, 1500)
  } catch {
    throw new Error("Shared OAuth requires a Redis configuration URL")
  }
  const sql = postgres(options.postgresUrl, {
    max: 4,
    connect_timeout: 3,
    idle_timeout: 20,
    connection: {
      application_name: "copilot-api-oauth",
      statement_timeout: 4000,
      lock_timeout: 2000,
    },
    onnotice: () => {},
  })
  redis.on("error", () => {})
  const connecting = redis.connect().catch(() => {})
  let notifier: ConfigRevisionNotifier | undefined
  const active = new Map<string, { key: Key; row: Entry; document?: unknown }>()
  const inflight = new Map<string, Promise<unknown>>()
  const localClaims = new Map<string, Promise<void>>()

  // SQL drivers can include bound parameters in errors. Never expose driver errors.
  async function db<T>(
    fn: () => Promise<T>,
    { awaitOutcome = false } = {},
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (awaitOutcome) return await fn()
      return await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error()), DB_TIMEOUT_MS)
          timer.unref()
        }),
      ])
    } catch {
      throw new Error(
        "Shared OAuth PostgreSQL operation not confirmed; check the primary database and current revision.",
      )
    } finally {
      clearTimeout(timer)
    }
  }
  async function redisOp<T>(fn: () => Promise<T>) {
    try {
      await connecting
      return await fn()
    } catch {
      throw new Error(
        "Shared OAuth refresh requires an available Redis lock service.",
      )
    }
  }
  function accessKey(key: Key) {
    return (
      "copilot-api:oauth:access:v1:"
      + createHash("sha256")
        .update(JSON.stringify([new URL(options.postgresUrl).pathname, ...key]))
        .digest("hex")
    )
  }
  // Called inside the authoritative write transaction, after acquiring the
  // row lock. This both evicts cached access and cancels any pending PG fills.
  async function fenceAccess(key: Key) {
    if (key[0] === "github-copilot") return
    const marker = "blocked:" + randomUUID()
    await redisOp(() => redis.set(accessKey(key), marker, "PX", FENCE_MS))
    return marker
  }
  async function releaseFence(key: Key, marker: string | undefined) {
    if (marker)
      await redisOp(() => redis.eval(unlock, 1, accessKey(key), marker)).catch(
        () => {},
      )
  }
  async function snapshot(key: Key) {
    const [provider, scope, id] = key
    const [row] = await db(
      () => sql<
        Entry[]
      >`SELECT revision, ciphertext, owner FROM copilot_config.oauth_account
      WHERE NOT deleted AND provider=${provider} AND scope=${scope} AND account_id=${id} AND NOT pg_is_in_recovery()`,
    )
    const cacheKey = JSON.stringify(key)
    if (!row) {
      active.delete(cacheKey)
      return null
    }
    const old = active.get(cacheKey)
    if (
      old?.row.revision !== row.revision
      || old.row.ciphertext !== row.ciphertext
      || old.row.owner !== row.owner
    )
      active.set(cacheKey, { key, row })
    if (active.size > 128) {
      const first = active.keys().next().value
      if (first !== undefined) active.delete(first)
    }
    return row
  }
  function decode<P extends SharedProvider>(provider: P, key: Key, row: Entry) {
    const cached = active.get(JSON.stringify(key))
    const same =
      cached?.row.revision === row.revision
      && cached.row.ciphertext === row.ciphertext
    const raw =
      same && cached.document !== undefined ?
        cached.document
      : codec.decrypt(row.ciphertext, JSON.stringify([...key, row.revision]))
    const value = parseCredential(provider, raw)
    if (same) cached.document = raw
    return value
  }
  async function settle<P extends SharedProvider>(
    provider: P,
    key: Key,
    fresh: (v: SharedCredential<P>) => boolean,
    refresh: (v: SharedCredential<P>) => Promise<SharedCredential<P>>,
  ): Promise<SharedCredential<P> | null> {
    const [p, s, id] = key
    const lock = lockKey(key)
    const end = Date.now() + WAIT_MS
    while (true) {
      const row = await snapshot(key)
      if (!row) return null
      // Wait only for the exact local owner observed in PG. Re-read after it
      // finishes so a concurrent repair always wins over an old refresh.
      const pending = row.owner && localClaims.get(row.owner)
      if (pending) {
        await pending
        continue
      }
      if (!row.owner) {
        const current = decode(provider, key, row)
        if (fresh(current)) return current
      }
      const owner = randomUUID()
      const acquired = await redisOp(() =>
        redis.set(lock, owner, "PX", LEASE_MS, "NX"),
      )
      if (!acquired) {
        if (Date.now() >= end) throw new Error(BUSY)
        await delay(75)
        continue
      }
      const claim = Promise.withResolvers<void>()
      localClaims.set(owner, claim.promise)
      try {
        const latest = await snapshot(key)
        if (!latest) return null
        const current = decode(provider, key, latest)
        if (!latest.owner && fresh(current)) return current
        // Once a rotating refresh might have left the process, no replica may
        // consume the same token, even after Redis restart or lease expiry.
        // GitHub exchanges are non-rotating and may safely replace a stale owner.
        if (latest.owner && p !== "github-copilot") throw new Error(UNKNOWN)
        const clearUnsentClaim = () =>
          db(
            () => sql`UPDATE copilot_config.oauth_account SET owner=NULL, updated_at=clock_timestamp(), updated_by='system'
            WHERE NOT deleted AND provider=${p} AND scope=${s} AND account_id=${id} AND revision=${latest.revision} AND owner=${owner}`,
            { awaitOutcome: true },
          )
        const claimStarted = performance.now()
        let marker: string | undefined
        const claimed = await db(
          () =>
            sql.begin(async (tx) => {
              const rows =
                await tx`UPDATE copilot_config.oauth_account SET owner=${owner}, updated_at=clock_timestamp(), updated_by='system'
            WHERE NOT deleted AND provider=${p} AND scope=${s} AND account_id=${id} AND revision=${latest.revision}
            AND owner IS NOT DISTINCT FROM ${latest.owner} RETURNING revision`
              if (rows.length) marker = await fenceAccess(key)
              return rows
            }),
          // Wait for SQL to settle instead of releasing Redis while an UPDATE
          // is still queued. The database enforces statement and lock timeouts.
          { awaitOutcome: true },
        ).catch(async (error: unknown) => {
          // A lost acknowledgement could disguise a committed claim. No
          // provider request has been sent, so clear only this attempt's owner.
          await clearUnsentClaim()
          throw error
        })
        await releaseFence(key, marker)
        if (!claimed.length) continue
        if (performance.now() - claimStarted >= DB_TIMEOUT_MS) {
          await clearUnsentClaim()
          throw new Error(
            "OAuth refresh claim confirmation timed out; retry shortly.",
          )
        }

        let next: SharedCredential<P>
        try {
          next = parseCredential(provider, await refresh(current))
          if (next.accountId !== id) throw new Error()
        } catch {
          if (p === "github-copilot") {
            await db(
              () => sql`UPDATE copilot_config.oauth_account SET owner=NULL, updated_at=clock_timestamp(), updated_by='system'
              WHERE NOT deleted AND provider=${p} AND scope=${s} AND account_id=${id} AND owner=${owner}`,
            )
            throw new Error("GitHub Copilot token exchange failed.")
          }
          throw new Error(UNKNOWN)
        }
        const revision = latest.revision + 1
        const ciphertext = codec.encrypt(
          next,
          JSON.stringify([...key, revision]),
        )
        const result = await db(
          () => sql`UPDATE copilot_config.oauth_account SET ciphertext=${ciphertext}, revision=${revision}, owner=NULL, updated_at=clock_timestamp(), updated_by='system'
          WHERE NOT deleted AND provider=${p} AND scope=${s} AND account_id=${id} AND revision=${latest.revision} AND owner=${owner} RETURNING revision`,
        )
        if (!result.length)
          throw new Error(
            "OAuth account changed before refresh committed; reload it.",
          )
        notifier?.publish(revision)
        return next
      } finally {
        // Lease expiry or Redis failover must not release a successor's lock.
        await redisOp(() => redis.eval(unlock, 1, lock, owner)).catch(() => {})
        localClaims.delete(owner)
        claim.resolve()
      }
    }
  }

  return {
    async provision() {
      await db(() =>
        sql.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(1223121005, 2)`
          await tx`CREATE SCHEMA IF NOT EXISTS copilot_config`
          await tx`CREATE TABLE IF NOT EXISTS copilot_config.oauth_account (
          provider text NOT NULL CHECK(provider IN ('github-copilot','codex','xai')), scope text NOT NULL, account_id text NOT NULL,
          revision integer NOT NULL CHECK(revision>0), ciphertext text NOT NULL, owner uuid,
          created_by text NOT NULL DEFAULT 'system', created_at timestamptz NOT NULL DEFAULT now(),
          updated_by text NOT NULL DEFAULT 'system', updated_at timestamptz NOT NULL DEFAULT now(),
          deleted boolean NOT NULL DEFAULT false,
          PRIMARY KEY(provider,scope,account_id))`
        }),
      )
    },
    async check() {
      await db(async () => {
        const rows =
          await sql`SELECT pg_is_in_recovery() AS standby, EXISTS (SELECT 1 FROM copilot_config.oauth_account WHERE NOT deleted) AS seeded`
        if (rows[0]?.standby) throw new Error()
      })
    },
    subscribe() {
      notifier ??= createRedisConfigRevisionNotifier(
        options.redisUrl,
        async () => {
          // Catch up the small working set on publish/reconnect. Request checks
          // always hit the primary independently; missed notifications are safe.
          for (const { key } of [...active.values()]) {
            const latest = await snapshot(key)
            if (latest) decode(key[0], key, latest)
          }
        },
        OAUTH_CHANNEL,
      )
    },
    async list(provider: SharedProvider, scope = "") {
      const rows = await db(
        () => sql<
          { account_id: string }[]
        >`SELECT account_id FROM copilot_config.oauth_account
        WHERE NOT deleted AND provider=${provider} AND scope=${scope} AND NOT pg_is_in_recovery() ORDER BY account_id COLLATE "C"`,
      )
      return rows.map((r) => r.account_id)
    },
    async status(provider: SharedProvider, accountId: string, scope = "") {
      const row = await snapshot([provider, scope, accountId])
      return row ?
          { revision: row.revision, pending: row.owner !== null }
        : null
    },
    async read<P extends SharedProvider>(p: P, id: string, scope = "") {
      const key: Key = [p, scope, id]
      const row = await snapshot(key)
      return row ? decode(p, key, row) : null
    },
    async resolve<P extends SharedProvider>(
      p: P,
      id: string,
      fresh: (v: SharedCredential<P>) => boolean,
      refresh: (v: SharedCredential<P>) => Promise<SharedCredential<P>>,
      scope = "",
    ): Promise<SharedCredential<P> | null> {
      const key: Key = [p, scope, id]
      const name = JSON.stringify(key)
      let task = inflight.get(name)
      if (!task) {
        task = settle(p, key, fresh, refresh)
        inflight.set(name, task)
      }
      try {
        return (await task) as SharedCredential<P> | null
      } finally {
        if (inflight.get(name) === task) inflight.delete(name)
      }
    },
    async resolveAccess(
      p: RotatingProvider,
      id: string,
      fresh: (
        v: Pick<SharedCredential<RotatingProvider>, "expiresAt">,
      ) => boolean,
      refresh: (
        v: SharedCredential<RotatingProvider>,
      ) => Promise<SharedCredential<RotatingProvider>>,
      scope = "",
    ) {
      const key: Key = [p, scope, id]
      const cache = accessKey(key)
      const started = Date.now()
      let ticket: string | undefined
      try {
        const wire = await redisOp(() => redis.get(cache))
        if (wire !== null) {
          const { validUntil, ...value } = cachedAccess.parse(
            codec.decrypt(wire, cache),
          )
          if (
            value.accountId === id
            && validUntil > Date.now()
            && value.expiresAt > Date.now() + ACCESS_BUFFER_MS
            && fresh(value)
          )
            return value
        } else {
          const candidate = "pending:" + randomUUID()
          if (
            await redisOp(() =>
              redis.set(cache, candidate, "PX", ACCESS_TTL_MS, "NX"),
            )
          )
            ticket = candidate
        }
      } catch {
        // Redis is an optional acceleration for fresh access tokens. Only
        // authoritative PostgreSQL credentials may be used on cache failure.
      }
      try {
        // A new access lookup must not join a previous snapshot that
        // predates the cache fence of a committed credential mutation.
        const current = await settle(p, key, fresh, refresh)
        if (!current) return null
        const value = {
          accountId: current.accountId,
          accessToken: current.accessToken,
          expiresAt: current.expiresAt,
        }
        if (ticket) {
          const validUntil = Math.min(
            started + ACCESS_TTL_MS,
            value.expiresAt - ACCESS_BUFFER_MS,
          )
          const ttl = validUntil - Date.now()
          if (ttl > 0)
            await redisOp(() =>
              redis.eval(
                fillIfCurrent,
                1,
                cache,
                ticket,
                codec.encrypt({ ...value, validUntil }, cache),
                ttl,
              ),
            ).catch(() => {})
        }
        return value
      } finally {
        if (ticket)
          await redisOp(() => redis.eval(unlock, 1, cache, ticket)).catch(
            () => {},
          )
      }
    },
    async seed(
      p: SharedProvider,
      input: unknown,
      scope = "",
      expected?: number,
    ) {
      const value = parseCredential(p, input)
      // Derived routing endpoints and exchange tokens must come from the provider, not an import.
      if ("exchange" in value) delete value.exchange
      const id = value.accountId
      const key: Key = [p, scope, id]
      const revision = expected === undefined ? 1 : expected + 1
      if (!Number.isSafeInteger(revision) || revision < 1)
        throw new Error("Invalid revision")
      if (expected !== undefined && p !== "github-copilot") {
        const old = await snapshot(key)
        if (!old || old.revision !== expected)
          throw new Error("Credential revision changed.")
        const previous = decode("codex", key, old)
        if (
          previous.refreshToken === parseCredential("codex", input).refreshToken
        )
          throw new Error(
            "Repair requires newly authorized credentials, not the previous refresh token.",
          )
      }
      const ciphertext = codec.encrypt(
        value,
        JSON.stringify([...key, revision]),
      )
      let marker: string | undefined
      const result = await db(
        () =>
          sql.begin(async (tx) => {
            const rows =
              expected === undefined ?
                await tx`INSERT INTO copilot_config.oauth_account(provider,scope,account_id,revision,ciphertext,created_by,updated_by)
          VALUES (${p},${scope},${id},1,${ciphertext},'admin','admin') ON CONFLICT DO NOTHING RETURNING revision`
              : await tx`UPDATE copilot_config.oauth_account SET revision=${revision},ciphertext=${ciphertext},owner=NULL,updated_at=clock_timestamp(),updated_by='admin'
          WHERE NOT deleted AND provider=${p} AND scope=${scope} AND account_id=${id} AND revision=${expected} RETURNING revision`
            if (rows.length) marker = await fenceAccess(key)
            return rows
          }),
        { awaitOutcome: true },
      )
      await releaseFence(key, marker)
      if (!result.length)
        throw new Error(
          "Account already present or revision changed; no credentials overwritten.",
        )
      notifier?.publish(revision)
      return revision
    },
    async close() {
      await notifier?.close()
      redis.disconnect()
      active.clear()
      await db(() => sql.end({ timeout: 1 }))
    },
  }
}
export type OAuthBackend = ReturnType<typeof createOAuthBackend>
