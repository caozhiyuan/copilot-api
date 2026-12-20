import { test, expect } from "bun:test"
import { randomBytes, randomUUID, createHash } from "node:crypto"
import { SQL, RedisClient } from "bun"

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
      await a.provision()
      await b.check()
      a.subscribe()
      b.subscribe()
      await observer.subscribe(OAUTH_CHANNEL, (payload) => events.push(payload))
      await a.seed("codex", tokens)
      await expect(b.seed("codex", tokens)).rejects.toThrow("already present")
      const rows: unknown = await db`SELECT * FROM copilot_config.oauth_account`
      expect(JSON.stringify(rows)).not.toContain(tokens.refreshToken)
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
