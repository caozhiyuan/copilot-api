import { prepareClusterSchema } from "../../../tests/fixtures/postgres-cluster-schema"
import { test, expect } from "bun:test"
import { randomBytes, randomUUID, createHash } from "node:crypto"
import { SQL, RedisClient } from "bun"
import { createConnection, createServer } from "node:net"

import {
  createOAuthBackend,
  OAUTH_CHANNEL,
} from "../src/auth/shared-oauth-store"
import {
  createCredentialCodec,
  parseCredential,
} from "../src/auth/shared-oauth-document"

const primary = process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL
const redisUrl = process.env.COPILOT_API_TEST_CONFIG_REDIS_URL
const key = randomBytes(32).toString("base64")
const tokens = {
  accountId: "acct",
  accessToken: "fixture-expired",
  refreshToken: "fixture-old",
  expiresAt: 1,
}

test("the encrypted document is bound to its account, scope and revision", () => {
  expect(() => createCredentialCodec("invalid")).toThrow()
  const codec = createCredentialCodec(key)
  const wire = codec.encrypt(tokens, "account/1")
  expect(wire).not.toContain(tokens.refreshToken)
  expect(codec.decrypt(wire, "account/1")).toEqual(tokens)
  expect(() => codec.decrypt(wire, "account/2")).toThrow()
  expect(() => parseCredential("xai", { accountId: "only" })).toThrow()
})

test.skipIf(!primary || !redisUrl)(
  "replicas serialize rotating refresh, survive loss of lease and fence old writes",
  async () => {
    const dbc = new SQL(primary!)
    const name = "oauth_" + randomBytes(8).toString("hex")
    const url = new URL(primary!)
    url.pathname = "/" + name
    const db = new SQL(url.href)
    const settings = {
      postgresUrl: url.href,
      redisUrl: redisUrl!,
      encryptionKey: key,
    }
    const a = createOAuthBackend(settings),
      b = createOAuthBackend(settings)
    const observer = new RedisClient(redisUrl)
    const cmds = new RedisClient(redisUrl)
    const events: string[] = []
    let created = false
    try {
      await dbc`CREATE DATABASE ${dbc(name)}`
      created = true
      await prepareClusterSchema(url.href)
      await b.check()
      a.subscribe()
      b.subscribe()
      await observer.subscribe(OAUTH_CHANNEL, (payload) => events.push(payload))
      await a.seed("codex", tokens)
      await expect(b.seed("codex", tokens)).rejects.toThrow("already present")
      const rows: unknown = await db`SELECT * FROM copilot_config.oauth_account`
      expect(JSON.stringify(rows)).not.toContain(tokens.refreshToken)
      const [seeded] = await db<
        Array<{
          created_at: Date
          updated_at: Date
          created_by: string
          updated_by: string
          deleted: boolean
        }>
      >`SELECT created_at, updated_at, created_by, updated_by, deleted FROM copilot_config.oauth_account WHERE provider='codex'`
      expect(seeded).toMatchObject({
        created_by: "admin",
        updated_by: "admin",
        deleted: false,
      })
      expect(seeded.created_at).toEqual(seeded.updated_at)
      expect(await b.list("codex")).toEqual(["acct"])
      expect(
        await b.resolve(
          "codex",
          "missing",
          () => false,
          (c) => Promise.resolve(c),
        ),
      ).toBeNull()
      let exchanges = 0
      const updated = {
        ...tokens,
        accessToken: "fixture-new",
        refreshToken: "fixture-rotated",
        expiresAt: 2,
      }
      const refresh = async () => {
        exchanges++
        await Bun.sleep(130)
        return updated
      }
      const values = await Promise.all(
        [a, b, a, b].map((store) =>
          store.resolve("codex", "acct", (v) => v.expiresAt === 2, refresh),
        ),
      )
      expect(exchanges).toBe(1)
      expect(values).toEqual([updated, updated, updated, updated])
      expect(await b.read("codex", "acct")).toEqual(updated)
      const [refreshed] = await db<
        Array<{
          created_at: Date
          modified: boolean
          created_by: string
          updated_by: string
        }>
      >`SELECT created_at, updated_at > created_at AS modified, created_by, updated_by FROM copilot_config.oauth_account WHERE provider='codex'`
      expect(refreshed).toMatchObject({
        created_at: seeded.created_at,
        modified: true,
        created_by: "admin",
        updated_by: "system",
      })
      const leaseName = (p: string) =>
        "copilot-api:oauth:lock:v1:"
        + createHash("sha256")
          .update(JSON.stringify([p, "", "acct"]))
          .digest("hex")
      const started = Promise.withResolvers<void>(),
        finish = Promise.withResolvers<void>()
      const caller = a.resolve(
        "codex",
        "acct",
        () => false,
        async (c) => {
          started.resolve()
          await finish.promise
          return { ...c, refreshToken: "fixture-stale" }
        },
      )
      await started.promise
      await cmds.del(leaseName("codex")) // Simulate restart/lease expiry before the provider reply.
      await expect(
        b.resolve(
          "codex",
          "acct",
          () => false,
          () => {
            exchanges++
            return Promise.resolve(updated)
          },
        ),
      ).rejects.toThrow("unknown")
      expect(exchanges).toBe(1)
      expect(await b.status("codex", "acct")).toEqual({
        revision: 2,
        pending: true,
      })
      await expect(b.seed("codex", updated, "", 2)).rejects.toThrow(
        "newly authorized",
      )
      const repaired = { ...updated, refreshToken: "fixture-new-family" }
      await b.seed("codex", repaired, "", 2)
      const successor = randomUUID()
      await cmds.set(leaseName("codex"), successor, "PX", 10000)
      finish.resolve()
      await expect(caller).rejects.toThrow("changed")
      expect(await cmds.get(leaseName("codex"))).toBe(successor)
      await cmds.del(leaseName("codex"))
      expect(await a.read("codex", "acct")).toEqual(repaired)
      const [repairAudit] = await db<
        Array<{
          created_at: Date
          modified: boolean
          created_by: string
          updated_by: string
        }>
      >`SELECT created_at, updated_at > created_at AS modified, created_by, updated_by FROM copilot_config.oauth_account WHERE provider='codex'`
      expect(repairAudit).toMatchObject({
        created_at: seeded.created_at,
        modified: true,
        created_by: "admin",
        updated_by: "admin",
      })
      await a.seed("xai", tokens)
      await expect(
        a.resolve(
          "xai",
          "acct",
          () => false,
          () => Promise.reject(new Error("fixture-provider-secret")),
        ),
      ).rejects.toThrow("unknown")
      await expect(
        b.resolve("xai", "acct", () => false, refresh),
      ).rejects.toThrow("unknown")
      expect(exchanges).toBe(1)
      await db`UPDATE copilot_config.oauth_account SET deleted=true WHERE provider='xai' AND account_id='acct'`
      expect(await a.list("xai")).toEqual([])
      expect(await b.read("xai", "acct")).toBeNull()
      expect(await b.status("xai", "acct")).toBeNull()
      expect(await b.resolve("xai", "acct", () => false, refresh)).toBeNull()
      await expect(b.seed("xai", tokens)).rejects.toThrow("already present")
      await expect(b.seed("xai", repaired, "", 1)).rejects.toThrow(
        "Credential revision changed",
      )
      const [tombstone] = await db<
        Array<{ revision: number; deleted: boolean }>
      >`SELECT revision, deleted FROM copilot_config.oauth_account WHERE provider='xai' AND account_id='acct'`
      expect(tombstone).toEqual({ revision: 1, deleted: true })
      const gh = { accountId: "7", login: "fixture", token: "fixture-github" }
      await a.seed("github-copilot", gh, "github.com/copilot")
      expect(await a.list("github-copilot", "other.example/copilot")).toEqual(
        [],
      )
      await expect(
        a.resolve(
          "github-copilot",
          "7",
          () => false,
          () => Promise.reject(new Error("fixture-provider-secret")),
          "github.com/copilot",
        ),
      ).rejects.toThrow("exchange failed")
      expect(
        await b.status("github-copilot", "7", "github.com/copilot"),
      ).toEqual({ revision: 1, pending: false })
      expect(
        await b.resolve(
          "github-copilot",
          "7",
          () => false,
          (v) => Promise.resolve(v),
          "github.com/copilot",
        ),
      ).toEqual(gh)
      await Bun.sleep(100)
      expect(events.some((x) => x === "2")).toBe(true)
      expect(events.every((x) => /^\d+$/.test(x))).toBe(true)
      const unavailable = createOAuthBackend({
        ...settings,
        redisUrl: "redis://127.0.0.1:1",
      })
      try {
        expect(
          await unavailable.resolve("codex", "acct", () => true, refresh),
        ).toEqual(repaired)
        await expect(
          unavailable.resolve("codex", "acct", () => false, refresh),
        ).rejects.toThrow("Redis")
      } finally {
        await unavailable.close()
      }
    } finally {
      observer.close()
      cmds.close()
      await Promise.all([a.close(), b.close(), db.close()])
      if (created) await dbc`DROP DATABASE ${dbc(name)}`
      await dbc.close()
    }
  },
  20000,
)

test.skipIf(!primary || !redisUrl)(
  "a delayed PostgreSQL claim acknowledgement does not strand a rotating account",
  async () => {
    const admin = new SQL(primary!)
    const name = "oauth_claim_" + randomBytes(8).toString("hex")
    const target = new URL(primary!)
    target.pathname = "/" + name
    const direct = createOAuthBackend({
      postgresUrl: target.href,
      redisUrl: redisUrl!,
      encryptionKey: key,
    })
    // Simulate a slow acknowledgement after real PostgreSQL has committed the
    // intent. This proxy is test-only and sees only synthetic loopback traffic.
    let holdClaim = true
    const listener = createServer((client) => {
      const upstream = createConnection({
        host: target.hostname,
        port: Number(target.port || 5432),
      })
      upstream.on("error", () => client.destroy())
      upstream.on("close", () => client.destroy())
      client.on("error", () => upstream.destroy())
      client.on("close", () => upstream.destroy())
      client.pipe(upstream)
      upstream.on("data", (chunk: Buffer) => {
        if (holdClaim && chunk.includes("UPDATE 1\0")) {
          holdClaim = false
          upstream.pause()
          setTimeout(() => {
            client.write(chunk)
            upstream.resume()
          }, 5_250).unref()
        } else {
          client.write(chunk)
        }
      })
    })
    let delayed: ReturnType<typeof createOAuthBackend> | undefined
    let created = false
    try {
      await admin`CREATE DATABASE ${admin(name)}`
      created = true
      await prepareClusterSchema(target.href)
      await direct.seed("codex", tokens)
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject)
        listener.listen(0, "127.0.0.1", resolve)
      })
      const address = listener.address()
      if (!address || typeof address === "string") throw new Error()
      const viaProxy = new URL(target.href)
      viaProxy.hostname = address.address
      viaProxy.port = String(address.port)
      delayed = createOAuthBackend({
        postgresUrl: viaProxy.href,
        redisUrl: redisUrl!,
        encryptionKey: key,
      })
      let upstreamCalls = 0
      const next = { ...tokens, refreshToken: "fixture-next", expiresAt: 2 }
      const refresh = () => {
        upstreamCalls++
        return Promise.resolve(next)
      }
      await expect(
        delayed.resolve("codex", tokens.accountId, () => false, refresh),
      ).rejects.toThrow("claim confirmation timed out")
      expect(holdClaim).toBe(false)
      expect(upstreamCalls).toBe(0)
      expect(await direct.status("codex", tokens.accountId)).toEqual({
        revision: 1,
        pending: false,
      })
      expect(
        await direct.resolve("codex", tokens.accountId, () => false, refresh),
      ).toEqual(next)
      expect(upstreamCalls).toBe(1)
    } finally {
      await delayed?.close()
      listener.close()
      await direct.close()
      if (created) await admin`DROP DATABASE ${admin(name)}`
      await admin.close()
    }
  },
  20_000,
)

test.skipIf(!primary || !redisUrl)(
  "rotating access tokens are encrypted, expire early, skip PG when warm and are fenced by repair",
  async () => {
    const admin = new SQL(primary!)
    const name = "oauth_cache_" + randomBytes(8).toString("hex")
    const target = new URL(primary!)
    target.pathname = "/" + name
    const settings = {
      postgresUrl: target.href,
      redisUrl: redisUrl!,
      encryptionKey: key,
    }
    const a = createOAuthBackend(settings),
      b = createOAuthBackend(settings)
    const db = new SQL(target.href)
    const cmds = new RedisClient(redisUrl)
    const fresh = (v: { expiresAt: number }) =>
      v.expiresAt > Date.now() + 60_000
    const credential = { ...tokens, expiresAt: Date.now() + 3_600_000 }
    let created = false
    try {
      await admin`CREATE DATABASE ${admin(name)}`
      created = true
      await prepareClusterSchema(target.href)
      for (const provider of ["codex", "xai"] as const) {
        const cache =
          "copilot-api:oauth:access:v1:"
          + createHash("sha256")
            .update(
              JSON.stringify([
                target.pathname,
                provider,
                "",
                credential.accountId,
              ]),
            )
            .digest("hex")
        let refreshes = 0
        const refresh = () => {
          refreshes++
          return Promise.resolve({
            ...credential,
            accessToken: "fixture-refreshed",
          })
        }
        await a.seed(provider, credential)
        expect(
          await a.resolveAccess(provider, credential.accountId, fresh, refresh),
        ).toEqual({
          accountId: credential.accountId,
          accessToken: credential.accessToken,
          expiresAt: credential.expiresAt,
        })
        const wire = await cmds.get(cache)
        expect(wire).toBeTruthy()
        expect(wire).not.toContain(credential.refreshToken)
        const decrypted = createCredentialCodec(key).decrypt(wire!, cache)
        expect(decrypted).not.toHaveProperty("refreshToken")
        expect(decrypted).toMatchObject({
          accessToken: credential.accessToken,
        })
        expect(await cmds.send("PTTL", [cache])).toBeLessThanOrEqual(30_000)
        // An exclusive table lock would make any snapshot query fail. A warm
        // cache lookup on a different replica avoids touching PostgreSQL.
        await db.begin(async (tx) => {
          await tx`LOCK TABLE copilot_config.oauth_account IN ACCESS EXCLUSIVE MODE`
          expect(
            (
              await b.resolveAccess(
                provider,
                credential.accountId,
                fresh,
                refresh,
              )
            )?.accessToken,
          ).toBe(credential.accessToken)
        })
        const repaired = {
          ...credential,
          accessToken: "fixture-repaired",
          refreshToken: "fixture-new-family",
        }
        await b.seed(provider, repaired, "", 1)
        expect(await cmds.get(cache)).toBeNull()
        expect(
          (
            await a.resolveAccess(
              provider,
              credential.accountId,
              fresh,
              refresh,
            )
          )?.accessToken,
        ).toBe(repaired.accessToken)
        await cmds.send("PEXPIRE", [cache, "1"])
        await Bun.sleep(15)
        expect(await cmds.get(cache)).toBeNull()
        expect(
          (
            await b.resolveAccess(
              provider,
              credential.accountId,
              fresh,
              refresh,
            )
          )?.accessToken,
        ).toBe(repaired.accessToken)
        // A restored Redis ciphertext cannot extend its authenticated deadline.
        await cmds.set(
          cache,
          createCredentialCodec(key).encrypt(
            {
              accountId: credential.accountId,
              accessToken: "fixture-replay",
              expiresAt: credential.expiresAt,
              validUntil: Date.now() - 1,
            },
            cache,
          ),
          "PX",
          30_000,
        )
        expect(
          (
            await b.resolveAccess(
              provider,
              credential.accountId,
              fresh,
              refresh,
            )
          )?.accessToken,
        ).toBe(repaired.accessToken)
        expect(refreshes).toBe(0)
      }
      const unavailable = createOAuthBackend({
        ...settings,
        redisUrl: "redis://127.0.0.1:1",
      })
      try {
        expect(
          (
            await unavailable.resolveAccess(
              "codex",
              credential.accountId,
              fresh,
              () => Promise.resolve(credential),
            )
          )?.accessToken,
        ).toBe("fixture-repaired")
      } finally {
        await unavailable.close()
      }
    } finally {
      cmds.close()
      await Promise.all([a.close(), b.close(), db.close()])
      if (created) await admin`DROP DATABASE ${admin(name)}`
      await admin.close()
    }
  },
  20_000,
)

test.skipIf(!primary || !redisUrl)(
  "local access callers wait past the remote lock timeout and observe repairs",
  async () => {
    const admin = new SQL(primary!)
    const name = "oauth_wait_" + randomBytes(8).toString("hex")
    const target = new URL(primary!)
    target.pathname = "/" + name
    const settings = {
      postgresUrl: target.href,
      redisUrl: redisUrl!,
      encryptionKey: key,
    }
    const a = createOAuthBackend(settings)
    const b = createOAuthBackend(settings)
    const release = Promise.withResolvers<void>()
    let created = false
    try {
      await admin`CREATE DATABASE ${admin(name)}`
      created = true
      await prepareClusterSchema(target.href)
      await a.seed("codex", tokens)
      const fresh = (v: { expiresAt: number }) => v.expiresAt > Date.now()
      const updated = {
        ...tokens,
        accessToken: "fixture-refreshed",
        expiresAt: Date.now() + 3600_000,
      }
      let exchanges = 0
      const started = Promise.withResolvers<void>()
      const read = () =>
        a.resolveAccess("codex", tokens.accountId, fresh, async () => {
          exchanges++
          started.resolve()
          await Bun.sleep(5000)
          return updated
        })
      const first = read()
      await started.promise
      const results = await Promise.all([first, read(), read()])
      expect(exchanges).toBe(1)
      for (const result of results)
        expect(result?.accessToken).toBe(updated.accessToken)

      await a.seed("xai", tokens)
      const claimed = Promise.withResolvers<void>()
      const pending = a.resolveAccess(
        "xai",
        tokens.accountId,
        fresh,
        async () => {
          claimed.resolve()
          await release.promise
          return updated
        },
      )
      await claimed.promise
      const repaired = {
        ...updated,
        accessToken: "fixture-repaired",
        refreshToken: "fixture-new-family",
      }
      await b.seed("xai", repaired, "", 1)
      const current = await a.resolveAccess(
        "xai",
        tokens.accountId,
        fresh,
        () => Promise.resolve(updated),
      )
      expect(current?.accessToken).toBe(repaired.accessToken)
      release.resolve()
      await expect(pending).rejects.toThrow("changed")
    } finally {
      release.resolve()
      await Promise.all([a.close(), b.close()])
      if (created) await admin`DROP DATABASE ${admin(name)}`
      await admin.close()
    }
  },
  20_000,
)

test.skipIf(!primary || !redisUrl)(
  "a delayed PostgreSQL access read cannot refill stale credentials after repair",
  async () => {
    const admin = new SQL(primary!)
    const name = "oauth_fill_" + randomBytes(8).toString("hex")
    const target = new URL(primary!)
    target.pathname = "/" + name
    const settings = {
      postgresUrl: target.href,
      redisUrl: redisUrl!,
      encryptionKey: key,
    }
    const a = createOAuthBackend(settings)
    const cmds = new RedisClient(redisUrl)
    const arrived = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const listener = createServer((client) => {
      const upstream = createConnection({
        host: target.hostname,
        port: Number(target.port),
      })
      upstream.on("error", () => client.destroy())
      upstream.on("close", () => client.destroy())
      client.on("error", () => upstream.destroy())
      client.on("close", () => upstream.destroy())
      client.pipe(upstream)
      upstream.on("data", (chunk: Buffer) => {
        if (hold && chunk.includes("SELECT 1\0")) {
          hold = false
          upstream.pause()
          arrived.resolve()
          void release.promise.then(() => {
            client.write(chunk)
            upstream.resume()
          })
        } else client.write(chunk)
      })
    })
    let hold = false
    let delayed: ReturnType<typeof createOAuthBackend> | undefined
    let created = false
    try {
      await admin`CREATE DATABASE ${admin(name)}`
      created = true
      await prepareClusterSchema(target.href)
      const original = { ...tokens, expiresAt: Date.now() + 3600_000 }
      const fresh = () => true
      const refresh = () => Promise.resolve(original)
      await a.seed("codex", original)
      await new Promise<void>((resolve) => {
        listener.listen(0, "127.0.0.1", resolve)
      })
      const address = listener.address()
      if (!address || typeof address === "string") throw new Error()
      const proxy = new URL(target)
      proxy.port = String(address.port)
      delayed = createOAuthBackend({ ...settings, postgresUrl: proxy.href })
      await delayed.check()
      hold = true
      const pending = delayed.resolveAccess(
        "codex",
        original.accountId,
        fresh,
        refresh,
      )
      await arrived.promise
      const updated = {
        ...original,
        refreshToken: "fixture-new",
        accessToken: "fixture-new",
      }
      await a.seed("codex", updated, "", 1)
      release.resolve()
      expect((await pending)?.accessToken).toBe(original.accessToken)
      expect(
        (await a.resolveAccess("codex", original.accountId, fresh, refresh))
          ?.accessToken,
      ).toBe(updated.accessToken)
      expect(
        (
          await delayed.resolveAccess(
            "codex",
            original.accountId,
            fresh,
            refresh,
          )
        )?.accessToken,
      ).toBe(updated.accessToken)
    } finally {
      release.resolve()
      await delayed?.close()
      listener.close()
      cmds.close()
      await a.close()
      if (created) await admin`DROP DATABASE ${admin(name)}`
      await admin.close()
    }
  },
  20_000,
)
