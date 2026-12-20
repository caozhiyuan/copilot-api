import { isIP } from "node:net"

import consola from "consola"
import { Redis } from "ioredis"

export const CONFIG_REVISION_CHANNEL = "copilot-api:config:revision:v1"

const DEADLINE_MS = 1_000

export interface ConfigRevisionNotifier {
  publish(revision: number): void
  close(): Promise<void>
}

function isRevision(revision: number): boolean {
  return Number.isSafeInteger(revision) && revision > 0
}

export function createRedisConnection(
  url: string,
  reconnect: boolean,
  commandTimeout?: number,
): Redis {
  const parsed = new URL(url)
  if (
    !parsed.hostname
    || !["redis:", "rediss:"].includes(parsed.protocol)
    || !/^\/?\d*$/.test(parsed.pathname)
  ) {
    throw new Error("Invalid Redis configuration URL")
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "")
  return new Redis({
    host,
    port: parsed.port ? Number(parsed.port) : 6379,
    username: decodeURIComponent(parsed.username) || undefined,
    password: decodeURIComponent(parsed.password) || undefined,
    db: Number(parsed.pathname.slice(1)),
    tls:
      parsed.protocol === "rediss:" ?
        { servername: isIP(host) ? undefined : host }
      : undefined,
    lazyConnect: true,
    connectTimeout: DEADLINE_MS,
    ...(commandTimeout ? { commandTimeout } : {}),
    disconnectTimeout: 0,
    enableReadyCheck: false,
    disableClientInfo: true,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    autoResubscribe: false,
    maxRetriesPerRequest: 0,
    retryStrategy: (attempt) =>
      reconnect ? Math.min(250 * attempt, 5_000) : null,
  })
}

// Redis is an optional invalidation hint, never the authoritative config store.
// Start in the host's background scope, not within a request.
export function createRedisConfigRevisionNotifier(
  url: string,
  onRevision: (revision: number) => Promise<void>,
  channel = CONFIG_REVISION_CHANNEL,
): ConfigRevisionNotifier {
  let closed = false
  let warned = false
  const warn = () => {
    if (warned || closed) return
    warned = true
    consola.warn(
      "Redis configuration notifications unavailable; using PostgreSQL refresh",
    )
  }

  let publisher: Redis | undefined
  let subscriber: Redis | undefined
  let pendingPublication: number | undefined
  let publishing = false
  let pendingRefresh: number | undefined
  let refreshing = false
  let refreshRetryMs = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const commandTimers = new Set<ReturnType<typeof setTimeout>>()

  async function boundCommand(
    client: Redis,
    command: Promise<unknown>,
  ): Promise<void> {
    // Reset a stalled connection rather than filling its command queue.
    const deadline = setTimeout(() => client.disconnect(true), DEADLINE_MS)
    commandTimers.add(deadline)
    deadline.unref()
    try {
      await command
    } finally {
      clearTimeout(deadline)
      commandTimers.delete(deadline)
    }
  }

  function scheduleRefresh(): void {
    if (closed || refreshing || timer || pendingRefresh === undefined) return
    timer = setTimeout(() => {
      timer = undefined
      const revision = pendingRefresh
      pendingRefresh = undefined
      if (revision === undefined) return
      refreshing = true
      void Promise.resolve()
        .then(() => {
          return closed ? undefined : onRevision(revision)
        })
        .then(
          () => {
            refreshRetryMs = 0
          },
          () => {
            if (closed) return
            if (!refreshRetryMs)
              consola.warn("Shared configuration refresh failed; will retry")
            refreshRetryMs = Math.min(refreshRetryMs * 2 || 250, 5_000)
            // Retain an unread hint alongside any newer events. A reconnect
            // hint (0) still takes precedence and forces a primary read.
            queueRefresh(revision)
          },
        )
        .finally(() => {
          refreshing = false
          scheduleRefresh()
        })
    }, refreshRetryMs || 25)
    timer.unref()
  }

  function queueRefresh(revision: number): void {
    pendingRefresh =
      revision === 0 || pendingRefresh === 0 ?
        0
      : Math.max(revision, pendingRefresh ?? 0)
    scheduleRefresh()
  }

  function flushPublication(): void {
    if (closed || publishing || publisher?.status !== "ready") return
    const revision = pendingPublication
    if (revision === undefined) return
    pendingPublication = undefined
    publishing = true
    void boundCommand(publisher, publisher.publish(channel, String(revision)))
      .catch(warn)
      .finally(() => {
        publishing = false
        flushPublication()
      })
  }

  try {
    publisher = createRedisConnection(url, true)
    subscriber = createRedisConnection(url, true)
    publisher.on("error", warn)
    subscriber.on("error", warn)
    publisher.on("ready", flushPublication)
    subscriber.on("ready", () => {
      if (closed || subscriber?.status !== "ready") return
      // Force a read only after SUBSCRIBE succeeds, including after reconnect.
      void boundCommand(subscriber, subscriber.subscribe(channel)).then(() => {
        if (!closed) queueRefresh(0)
      }, warn)
    })
    subscriber.on("message", (receivedChannel, payload: string) => {
      if (
        closed
        || receivedChannel !== channel
        || !/^[1-9]\d{0,15}$/.test(payload)
      )
        return
      const revision = Number(payload)
      if (isRevision(revision) && String(revision) === payload)
        queueRefresh(revision)
    })
    void publisher.connect().catch(warn)
    void subscriber.connect().catch(warn)
  } catch {
    warn()
    publisher?.disconnect()
    subscriber?.disconnect()
  }

  return {
    publish(revision) {
      if (closed || !isRevision(revision) || publisher?.status !== "ready")
        return
      pendingPublication = Math.max(revision, pendingPublication ?? 0)
      flushPublication()
    },
    close() {
      if (!closed) {
        closed = true
        clearTimeout(timer)
        for (const deadline of commandTimers) clearTimeout(deadline)
        commandTimers.clear()
        publisher?.disconnect()
        subscriber?.disconnect()
      }
      return Promise.resolve()
    },
  }
}

/** Best-effort publish from a CLI process that must be able to exit promptly. */
export async function publishConfigRevisionOnce(
  url: string,
  revision: number,
  channel = CONFIG_REVISION_CHANNEL,
): Promise<boolean> {
  if (!isRevision(revision)) return false
  let publisher: Redis | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const client = createRedisConnection(url, false)
    publisher = client
    client.on("error", () => {})
    return await Promise.race([
      client.connect().then(async () => {
        await client.publish(channel, String(revision))
        return true
      }),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), DEADLINE_MS)
      }),
    ])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    publisher?.disconnect()
  }
}
