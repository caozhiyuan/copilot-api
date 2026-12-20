import { createHash, randomUUID } from "node:crypto"
import consola from "consola"

import type {
  ApiKeyRateLimitConfig,
  ApiKeyRateLimitUsage,
  GatewayApiKeyConfig,
} from "@copilot-api/core/types/api-key"
import {
  hasApiKeyRateLimit,
  type ApiKeyRateLimitDecision,
  type ApiKeyRateLimitLease,
  type ApiKeyRateLimitReason,
  type RateLimitStore,
} from "./api-key-rate-limit"
import { rateLimitScript } from "./redis-rate-limit-script"

const MESSAGES = {
  concurrency: "API key concurrent request limit exceeded",
  rpm: "API key request rate limit (RPM) exceeded",
  tpm: "API key token rate limit (TPM) exceeded",
}

type Snapshot = [
  ApiKeyRateLimitReason | "ok",
  number,
  number,
  number,
  number,
  number,
  number,
  number,
]
const unavailable = () => new Error("API key rate limit store is unavailable")

/** Optional Bun server backend; no Redis imports or connections on the default path. */
export class RedisRateLimitStore implements RateLimitStore {
  private client?: Bun.RedisClient
  private closed = false
  private readonly url: string
  private connecting?: Promise<void>
  private readonly timers = new Set<ReturnType<typeof setInterval>>()
  private readonly ttl: number

  constructor(url: string, leaseTtlMs = 60_000) {
    if (typeof Bun === "undefined" || typeof Bun.RedisClient !== "function") {
      throw new Error("Redis rate limits require the Bun gateway runtime")
    }
    if (!/^rediss?:\/\//u.test(url)) {
      throw new Error("Invalid Redis URL for API key rate limits")
    }
    this.ttl = leaseTtlMs
    this.url = url
  }

  private newClient(): Bun.RedisClient {
    try {
      return new Bun.RedisClient(this.url, {
        connectionTimeout: 2000,
        autoReconnect: false,
        enableOfflineQueue: false,
      })
    } catch {
      throw new Error("Invalid Redis URL for API key rate limits")
    }
  }

  close(): void {
    for (const timer of this.timers) clearInterval(timer)
    this.timers.clear()
    this.closed = true
    this.client?.close()
  }

  private async run(
    id: string,
    op: string,
    owner: string,
    ...args: string[]
  ): Promise<unknown> {
    if (this.closed) throw unavailable()
    const client = (this.client ??= this.newClient())
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(unavailable()),
        Math.min(2000, this.ttl / 4),
      )
    })
    try {
      if (!client.connected) {
        this.connecting ??= client.connect().finally(() => {
          if (this.client === client) this.connecting = undefined
        })
        await Promise.race([this.connecting, deadline])
      }
      // Never expose the Client API key or even its admin-visible ID in Redis.
      const hash = createHash("sha256").update(id).digest("hex")
      const tag = `copilot-api:rl:{${hash}}:`
      return await Promise.race([
        deadline,
        client.send("EVAL", [
          rateLimitScript,
          "3",
          tag + "req",
          tag + "tok",
          tag + "leases",
          op,
          owner,
          String(this.ttl),
          ...args,
        ]),
      ])
    } catch {
      if (this.client === client) {
        this.client = undefined
        this.connecting = undefined
        client.close()
      }
      // The client/URL can contain credentials; do not propagate the raw error.
      throw unavailable()
    } finally {
      clearTimeout(timer)
    }
  }

  private async snapshot(
    key: GatewayApiKeyConfig,
    op: string,
    owner: string,
  ): Promise<Snapshot> {
    const { rpm, tpm, maxConcurrency } = key.rateLimit ?? {}
    return (await this.run(
      key.id,
      op,
      owner,
      String(rpm ?? 0),
      String(tpm ?? 0),
      String(maxConcurrency ?? 0),
    )) as Snapshot
  }

  async inspect(key: GatewayApiKeyConfig): Promise<ApiKeyRateLimitUsage> {
    const [
      ,
      ,
      requestsInWindow,
      tokensInWindow,
      activeRequests,
      reqReset,
      tokReset,
    ] = await this.snapshot(key, "inspect", "")
    const { rpm, tpm, maxConcurrency } = key.rateLimit ?? {}
    return {
      requestsInWindow,
      tokensInWindow,
      activeRequests,
      requestsResetAt: reqReset || null,
      tokensResetAt: tokReset || null,
      remainingRequests:
        rpm === undefined ? null : Math.max(0, rpm - requestsInWindow),
      remainingTokens:
        tpm === undefined ? null : Math.max(0, tpm - tokensInWindow),
      remainingConcurrency:
        maxConcurrency === undefined ? null : (
          Math.max(0, maxConcurrency - activeRequests)
        ),
    }
  }

  async acquire(
    key: GatewayApiKeyConfig,
  ): Promise<ApiKeyRateLimitDecision | null> {
    if (!hasApiKeyRateLimit(key.rateLimit)) return null
    const owner = randomUUID()
    const [reason, now, requests, tokens, , reqReset, tokReset, retry] =
      await this.snapshot(key, "admit", owner)
    const reset = (ms: number) =>
      ms ? Math.max(1, Math.ceil((ms - now) / 1000)) : 0
    const { rpm, tpm }: ApiKeyRateLimitConfig = key.rateLimit
    const headers = {
      ...(rpm === undefined ?
        {}
      : {
          limitRequests: rpm,
          remainingRequests: Math.max(0, rpm - requests),
          resetRequestsSec: reset(reqReset),
        }),
      ...(tpm === undefined ?
        {}
      : {
          limitTokens: tpm,
          remainingTokens: Math.max(0, tpm - tokens),
          resetTokensSec: reset(tokReset),
        }),
    }
    if (reason !== "ok")
      return {
        allowed: false,
        reason,
        code: `api_key_${reason}_exceeded`,
        message: MESSAGES[reason],
        retryAfterSec: reset(retry),
        headers,
      }
    return {
      allowed: true,
      headers,
      lease: this.lease(key.id, owner, Math.floor(now / 1000)),
    }
  }

  private lease(
    id: string,
    owner: string,
    second: number,
  ): ApiKeyRateLimitLease {
    const stop = () => {
      clearInterval(timer)
      this.timers.delete(timer)
    }
    const lost = new AbortController()
    let confirmedAt = performance.now()
    const abort = () => {
      stop()
      lost.abort(unavailable())
    }
    let renewing = false
    const timer = setInterval(
      () => {
        if (performance.now() - confirmedAt >= this.ttl) {
          abort()
          return
        }
        if (renewing) return
        const sentAt = performance.now()
        renewing = true
        void this.run(id, "renew", owner)
          .then((updated) => {
            if (!updated) abort()
            else confirmedAt = sentAt
          })
          .catch(abort)
          .finally(() => {
            renewing = false
          })
      },
      Math.floor(this.ttl / 3),
    )
    timer.unref()
    this.timers.add(timer)
    let released: Promise<void> | undefined
    const writes = new Set<Promise<void>>()
    return {
      apiKeyId: id,
      lost: lost.signal,
      settleTokens: (amount) => {
        const n = Math.floor(amount)
        if (!Number.isSafeInteger(n) || n <= 0) return
        const write = this.run(id, "settle", owner, String(n))
          .then(() => {})
          .catch(() => {
            consola.warn("Could not settle tokens in Redis rate limit window")
          })
        writes.add(write)
        void write.finally(() => writes.delete(write))
      },
      release: (options) => {
        if (released) return released
        stop()
        released = Promise.all(writes).then(async () => {
          try {
            await this.run(
              id,
              "release",
              owner,
              options?.refundRequest ? String(second) : "",
            )
          } catch {
            consola.warn(
              "Could not release Redis rate limit lease; it will expire",
            )
          }
        })
        return released
      },
    }
  }
}
