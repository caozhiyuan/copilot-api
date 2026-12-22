import consola from "consola"
import type { Redis } from "ioredis"
import { z } from "zod"

import { isValidCostAmount } from "@copilot-api/core/currency"
import type { GatewayApiKeyConfig } from "@copilot-api/core/types/api-key"

import { createRedisConnection } from "./config-revision-notifier"

const PREFIX = "copilot-api:client-key-auth:v1:"
const TTL_SECONDS = 3600
const DEADLINE_MS = 1000
const INVALIDATION_DELAY_MS = 5000

type ClientKeyRecord = Omit<GatewayApiKeyConfig, "key">

export interface RedisClientKeyCache {
  read(fingerprint: string): Promise<ClientKeyRecord | null>
  write(fingerprint: string, record: ClientKeyRecord): Promise<void>
  invalidate(fingerprints: string[]): Promise<void>
  close(options?: { drain?: boolean }): Promise<void>
}

const unavailable = () => new Error("Redis client key cache is unavailable")
const cacheKey = (fingerprint: string) => {
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw unavailable()
  return PREFIX + fingerprint
}

const nonEmptyString = z
  .string()
  .refine((value) => value.trim() === value && value.length > 0)
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)

// Nullable fields distinguish intentional absence of a restriction from a
// missing or truncated cache payload. Strict nested schemas reject extensions.
const payloadSchema = z.strictObject({
  id: z.string().regex(/^[\w-]{1,128}$/),
  name: nonEmptyString.nullable(),
  enabled: z.boolean().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  allowedModels: z.array(nonEmptyString).nullable(),
  quota: z
    .strictObject({
      period: z.enum(["day", "month", "lifetime"]),
      amount: z.number().refine(isValidCostAmount),
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .nullable(),
    })
    .nullable(),
  rateLimit: z
    .strictObject({
      rpm: positiveInteger.nullable(),
      tpm: positiveInteger.nullable(),
      maxConcurrency: positiveInteger.nullable(),
    })
    .nullable(),
})

function encode(record: ClientKeyRecord): string {
  const { id, name, enabled, expiresAt, allowedModels, quota, rateLimit } =
    record
  return JSON.stringify(
    payloadSchema.parse({
      id,
      name: name ?? null,
      enabled: enabled ?? null,
      expiresAt: expiresAt ?? null,
      allowedModels: allowedModels ?? null,
      quota:
        quota === undefined ? null : (
          {
            period: quota.period,
            amount: quota.amount,
            currency: quota.currency ?? null,
          }
        ),
      rateLimit:
        rateLimit === undefined ? null : (
          {
            rpm: rateLimit.rpm ?? null,
            tpm: rateLimit.tpm ?? null,
            maxConcurrency: rateLimit.maxConcurrency ?? null,
          }
        ),
    }),
  )
}

function decode(value: string): ClientKeyRecord {
  const { id, name, enabled, expiresAt, allowedModels, quota, rateLimit } =
    payloadSchema.parse(JSON.parse(value))
  return {
    id,
    ...(name !== null && { name }),
    ...(enabled !== null && { enabled }),
    ...(expiresAt !== null && { expiresAt }),
    ...(allowedModels !== null && { allowedModels }),
    ...(quota !== null && {
      quota: {
        period: quota.period,
        amount: quota.amount,
        ...(quota.currency !== null && { currency: quota.currency }),
      },
    }),
    ...(rateLimit !== null && {
      rateLimit: {
        ...(rateLimit.rpm !== null && { rpm: rateLimit.rpm }),
        ...(rateLimit.tpm !== null && { tpm: rateLimit.tpm }),
        ...(rateLimit.maxConcurrency !== null && {
          maxConcurrency: rateLimit.maxConcurrency,
        }),
      },
    }),
  }
}

export function createRedisClientKeyCache(url: string): RedisClientKeyCache {
  let client: Redis
  try {
    client = createRedisConnection(url, true, DEADLINE_MS)
  } catch {
    throw unavailable()
  }
  // ioredis errors can disclose command arguments or connection credentials.
  client.on("error", () => {})
  let closed = false
  let delayedFailure = false
  const pending = new Map<ReturnType<typeof setTimeout>, Promise<void>>()

  let initialTimeout: ReturnType<typeof setTimeout> | undefined
  const initialConnection = Promise.race([
    client.connect().catch(() => undefined),
    new Promise<void>((resolve) => {
      initialTimeout = setTimeout(resolve, DEADLINE_MS)
      initialTimeout.unref()
    }),
  ]).finally(() => clearTimeout(initialTimeout))

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      await initialConnection
      if (closed || client.status !== "ready") throw unavailable()
      return await operation()
    } catch {
      throw unavailable()
    }
  }

  async function remove(keys: string[]): Promise<void> {
    await run(() => client.del(...keys))
  }

  const warn = () => consola.warn("Redis client key cache invalidation failed")

  function scheduleSecondDelete(keys: string[]) {
    let timer: ReturnType<typeof setTimeout>
    const completion = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        void remove(keys)
          .catch(() => {
            delayedFailure = true
            warn()
          })
          .finally(() => {
            pending.delete(timer)
            resolve()
          })
      }, INVALIDATION_DELAY_MS)
      timer.unref()
    })
    pending.set(timer!, completion)
  }

  return {
    read(fingerprint) {
      return run(async () => {
        const value = await client.get(cacheKey(fingerprint))
        return value === null ? null : decode(value)
      })
    },
    write(fingerprint, record) {
      return run(async () => {
        await client.set(
          cacheKey(fingerprint),
          encode(record),
          "EX",
          TTL_SECONDS,
        )
      })
    },
    async invalidate(fingerprints) {
      const keys = [...new Set(fingerprints.map(cacheKey))]
      if (keys.length === 0) return
      try {
        await remove(keys)
      } catch {
        warn()
        throw unavailable()
      } finally {
        // A concurrent miss may write its pre-commit snapshot after the
        // initial delete. Also retry after an unsuccessful initial delete.
        if (!closed) scheduleSecondDelete(keys)
      }
    },
    async close(options) {
      // Management commands and graceful gateway shutdown drain the second
      // deletion. Other callers may explicitly close without draining.
      if (options?.drain) {
        for (const timer of pending.keys()) timer.ref()
        await Promise.all(pending.values())
      }
      closed = true
      for (const timer of pending.keys()) clearTimeout(timer)
      pending.clear()
      client.disconnect()
      if (options?.drain && delayedFailure) throw unavailable()
    },
  }
}
