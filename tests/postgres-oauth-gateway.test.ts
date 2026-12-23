import { prepareClusterSchema } from "./fixtures/postgres-cluster-schema"
import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { startGateway } from "./fixtures/postgres-config-gateway"

const primary = process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL
const redis = process.env.COPILOT_API_TEST_CONFIG_REDIS_URL
test.skipIf(!primary || !redis)(
  "offline import/repair and real gateway processes share account metadata without exposing tokens",
  async () => {
    const admin = new Bun.SQL(primary!)
    const name = "oauth_gateway_" + randomBytes(8).toString("hex")
    const dest = new URL(primary!)
    dest.pathname = "/" + name
    const key = randomBytes(32).toString("base64")
    const folder = await mkdtemp(path.join(tmpdir(), "oauth-gateway-"))
    const file = path.join(folder, "synthetic.json")
    const env = {
      COPILOT_API_POSTGRES_URL: dest.href,
      COPILOT_API_REDIS_URL: redis!,
      COPILOT_API_CONFIG_ENCRYPTION_KEY: key,
    }
    const gateways: Array<Awaited<ReturnType<typeof startGateway>>> = []
    const secret = "only-synthetic-secret"
    async function command(script: string, ...args: string[]) {
      const child = Bun.spawn(
        [process.execPath, `scripts/cluster-postgres/${script}.ts`, ...args],
        { env, stdout: "pipe", stderr: "pipe" },
      )
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        child.stdout.text(),
        child.stderr.text(),
      ])
      expect(stdout + stderr).not.toContain(secret)
      return { exit, stdout, stderr }
    }
    const cli = (...args: string[]) => command("oauth", ...args)
    let created = false
    try {
      await admin`CREATE DATABASE ${admin(name)}`
      created = true
      await prepareClusterSchema(dest.href)
      const configFile = path.join(folder, "config.json")
      await writeFile(
        configFile,
        JSON.stringify({
          auth: {
            adminApiKey: "fixture-admin",
            apiKeyConfigs: [
              { id: "one", key: "fixture-client", enabled: true },
            ],
          },
          providers: {
            "github-copilot": { enabled: false },
            xai: {
              enabled: true,
              authType: "oauth2",
              accountId: "fixture-account",
            },
          },
        }),
        { mode: 0o600 },
      )
      expect((await command("config-seed", configFile)).exit).toBe(0)
      expect(
        (await command("config-apply", "--show-revision")).stdout.trim(),
      ).toBe("1")
      const removed = await cli("init")
      expect(removed.exit).toBe(1)
      expect(removed.stderr).toContain("Usage:")
      expect(removed.stderr).not.toContain(" init")
      const example = {
        accountId: "fixture-account",
        accessToken: secret,
        refreshToken: "fixture-refresh-family-1",
        expiresAt: 9999999999999,
        alias: "first label",
      }
      await writeFile(file, JSON.stringify(example), { mode: 0o600 })
      expect((await cli("seed", "xai", file)).exit).toBe(0)
      expect((await cli("seed", "xai", file)).exit).toBe(1)
      expect((await cli("status", "xai", "fixture-account")).stdout).toContain(
        '"revision":1',
      )
      for (const id of ["a", "b"])
        gateways.push(
          await startGateway(
            path.join(folder, id),
            dest.href,
            key,
            redis,
            true,
          ),
        )
      await Promise.all(gateways.map((g) => g.ready))
      for (const node of ["a", "b"])
        for (const filename of [
          "config.json",
          "github_token",
          "codex_credentials.json",
          "xai_credentials.json",
        ])
          expect(
            await Bun.file(path.join(folder, node, filename)).exists(),
          ).toBe(false)
      async function accounts(base: string) {
        const r = await fetch(base + "/admin/auth/oauth/xai/accounts", {
          headers: { "x-api-key": "fixture-admin" },
        })
        expect(r.status).toBe(200)
        const text = await r.text()
        expect(text).not.toContain(secret)
        return text
      }
      for (const g of gateways)
        expect(await accounts(g.base)).toContain("first label")
      const blocked = await fetch(
        gateways[0].base + "/admin/auth/oauth/xai/sessions",
        { method: "POST", headers: { "x-api-key": "fixture-admin" } },
      )
      expect(blocked.status).toBe(409)
      await writeFile(
        file,
        JSON.stringify({
          ...example,
          refreshToken: "fixture-new-family",
          alias: "second label",
        }),
      )
      expect((await cli("repair", "xai", file, "--revision", "1")).exit).toBe(0)
      for (const g of gateways)
        expect(await accounts(g.base)).toContain("second label")
    } finally {
      await Promise.all(gateways.map((g) => g.stop()))
      if (created) await admin`DROP DATABASE ${admin(name)}`
      await admin.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
  30000,
)
