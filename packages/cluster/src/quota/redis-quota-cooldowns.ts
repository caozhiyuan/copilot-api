import { Redis } from "ioredis"

import type { UsageDatabaseOperations } from "@copilot-api/core/types/token-usage"

type RedisQuotaCooldowns = Pick<
  UsageDatabaseOperations,
  "readUpstreamQuotaCooldowns" | "writeUpstreamQuotaCooldown"
> & {
  ready: () => Promise<void>
  close: () => Promise<void>
}

const timeoutMs = 2_000
const unavailable = () => new Error("Redis quota cooldown store is unavailable")

// Each scope holds one sorted set, with retry timestamps as scores. Keep the
// scope until its longest cooldown expires, and never shorten a member's score.
const writeCooldown = `
  redis.call('ZADD', KEYS[1], 'GT', ARGV[1], ARGV[2])
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[3])
  local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  if latest[2] then
    redis.call('PEXPIREAT', KEYS[1], math.ceil(tonumber(latest[2])))
  end
  return 1
`

function scopeKey(provider: string, model: string, tier: string): string {
  const scope = Buffer.from(JSON.stringify([provider, model, tier])).toString(
    "base64url",
  )
  return `copilot-api:quota-cooldowns:v1:${scope}`
}

export function createRedisQuotaCooldowns(url: string): RedisQuotaCooldowns {
  let client: Redis
  try {
    const parsed = new URL(url)
    if (
      !parsed.hostname
      || !/^\/?\d*$/.test(parsed.pathname)
      || (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:")
    ) {
      throw unavailable()
    }
    client = new Redis(url, {
      connectTimeout: timeoutMs,
      commandTimeout: timeoutMs,
      socketTimeout: timeoutMs,
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: 0,
      retryStrategy: (attempt) => Math.min(attempt * 100, timeoutMs),
    })
  } catch {
    throw unavailable()
  }
  // Replace ioredis's default error output; errors can contain connection details.
  client.on("error", () => {})

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      await initialConnection
      return await operation()
    } catch {
      throw unavailable()
    }
  }

  async function waitForConnection(): Promise<void> {
    if (client.status === "ready") return
    if (client.status === "end") throw unavailable()
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => finish(false), timeoutMs)
      const onReady = () => finish(true)
      const onEnd = () => finish(false)
      function finish(connected: boolean): void {
        clearTimeout(timeout)
        client.off("ready", onReady)
        client.off("end", onEnd)
        if (connected) resolve()
        else reject(unavailable())
      }
      client.once("ready", onReady)
      client.once("end", onEnd)
    })
  }

  // Give the first operations a bounded chance to connect without requiring
  // a health probe. During later outages, normal operations fail immediately.
  const initialConnection = waitForConnection().catch(() => undefined)

  async function ready(): Promise<void> {
    await waitForConnection()
    await run(() => client.ping())
  }

  return {
    ready,
    close: () => {
      client.disconnect()
      return Promise.resolve()
    },
    readUpstreamQuotaCooldowns: (provider, target, now) =>
      run(async () => {
        const model = target.model ?? ""
        const tier = target.serviceTier ?? ""
        const keys = new Set([
          scopeKey(provider, "", ""),
          scopeKey(provider, model, ""),
          scopeKey(provider, "", tier),
          scopeKey(provider, model, tier),
        ])
        const results = await Promise.all(
          [...keys].map((key) =>
            client.zrangebyscore(key, `(${now}`, "+inf", "WITHSCORES"),
          ),
        )
        const retryByCredential = new Map<string, number>()
        for (const result of results) {
          for (let i = 0; i < result.length; i += 2) {
            const credentialId = result[i]
            const retryAt = Number(result[i + 1])
            retryByCredential.set(
              credentialId,
              Math.max(
                retryByCredential.get(credentialId) ?? -Infinity,
                retryAt,
              ),
            )
          }
        }
        return Array.from(retryByCredential, ([credentialId, retryAt]) => ({
          credentialId,
          retryAt,
        }))
      }),
    writeUpstreamQuotaCooldown: (
      provider,
      credentialId,
      target,
      retryAt,
      now,
    ) =>
      run(async () => {
        const key = scopeKey(
          provider,
          target.model ?? "",
          target.serviceTier ?? "",
        )
        await client.eval(writeCooldown, 1, key, retryAt, credentialId, now)
      }),
  }
}
