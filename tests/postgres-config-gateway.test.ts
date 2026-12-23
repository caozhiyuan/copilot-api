import { prepareClusterSchema } from "./fixtures/postgres-cluster-schema"
import { SQL } from "bun"
import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { createPostgresConfigStore } from "@copilot-api/runtime/config/postgres-config-store"
import { startGateway, startTcpRelay } from "./fixtures/postgres-config-gateway"

// Opt in with a test PostgreSQL instance and a role that can create databases.
// A unique temporary database is provisioned and removed for each run.
const testUrl = process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL
test.skipIf(!testUrl)(
  "PG-backed gateways share current auth and mappings and fail closed on DB outage",
  async () => {
    const database = "copilot_config_test_" + randomBytes(8).toString("hex")
    const sql = new SQL({ url: testUrl!, max: 1, connectionTimeout: 3 })
    const destination = new URL(testUrl!)
    destination.pathname = "/" + database
    const encryptionKey = randomBytes(32).toString("base64")
    const [homeA, homeB] = await Promise.all([
      mkdtemp(path.join(tmpdir(), "copilot-pg-a-")),
      mkdtemp(path.join(tmpdir(), "copilot-pg-b-")),
    ])
    const pathA = path.join(homeA, "config.json")
    const pathB = path.join(homeB, "config.json")
    const oldKey = "sk-test-original"
    const survivorKey = "sk-test-survivor"
    const newKey = randomBytes(32).toString("base64url")
    const admin = "sk-test-admin"
    const localOnlyKey = "sk-test-local-shadow"
    const shadow = JSON.stringify({
      auth: {
        adminApiKey: localOnlyKey,
        apiKeyConfigs: [{ id: "local", key: localOnlyKey, enabled: true }],
      },
      modelMappings: { alias: "local-only" },
    })

    const clients: Array<Awaited<ReturnType<typeof startGateway>>> = []
    let relay: Awaited<ReturnType<typeof startTcpRelay>> | undefined
    let databaseCreated = false
    try {
      await sql`CREATE DATABASE ${sql(database)}`
      await prepareClusterSchema(destination.href)
      databaseCreated = true
      const seed = createPostgresConfigStore(destination.href, encryptionKey)
      try {
        await seed.provision({
          auth: {
            adminApiKey: admin,
            apiKeyConfigs: [
              { id: "original", key: oldKey, enabled: true },
              { id: "survivor", key: survivorKey, enabled: true },
            ],
          },
          modelMappings: { alias: "gpt-5-mini" },
          providers: {
            xai: {
              authType: "authorization",
              apiKey: "fixture-xai-key",
              enabled: false,
            },
            codex: { authType: "oauth2", enabled: false },
          },
        })
      } finally {
        await seed.close()
      }

      await writeFile(pathA, shadow)
      relay = await startTcpRelay(destination, 5432)
      clients.push(await startGateway(homeA, relay.url, encryptionKey))
      clients.push(await startGateway(homeB, relay.url, encryptionKey))
      await Promise.all(clients.map(({ ready }) => ready))
      const [nodeA, nodeB] = clients
      if (!nodeA || !nodeB) throw new Error("Both gateways must start")

      function request(
        base: string,
        endpoint: string,
        key?: string,
        method = "GET",
        body?: Record<string, unknown>,
      ): Promise<Response> {
        return fetch(base + endpoint, {
          method,
          headers: {
            ...(key ? { "x-api-key": key } : {}),
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        })
      }

      async function status(
        expected: number,
        ...args: Parameters<typeof request>
      ): Promise<void> {
        const response = await request(...args)
        expect(response.status).toBe(expected)
        if (expected === 503) {
          expect(await response.json()).toMatchObject({
            error: { type: "config_unavailable" },
          })
        } else {
          await response.body?.cancel()
        }
      }

      const protectedPath = "/token-usage"
      const mappings = "/admin/config/model-mappings"
      for (const { base } of clients) {
        await status(200, base, protectedPath, oldKey)
        await status(200, base, protectedPath, survivorKey)
        await status(401, base, protectedPath, localOnlyKey)
        await status(401, base, mappings, localOnlyKey)
        const saved = await request(base, "/admin/api-keys", admin)
        expect(saved.status).toBe(200)
        expect(await saved.json()).toEqual([
          { id: "original", key: oldKey, enabled: true },
          { id: "survivor", key: survivorKey, enabled: true },
        ])
        const page = await request(base, "/admin/api-keys/page", admin)
        expect(page.status).toBe(200)
        const body = (await page.json()) as {
          items: Array<Record<string, unknown>>
          total: number
        }
        expect(body.total).toBe(2)
        expect(body.items.map((item) => item.id)).toEqual([
          "original",
          "survivor",
        ])
        for (const item of body.items) expect(item).not.toHaveProperty("key")
        const detail = await request(
          base,
          "/admin/api-keys/item/original",
          admin,
        )
        expect(await detail.json()).toMatchObject({
          id: "original",
          key: oldKey,
        })
        await status(401, base, "/admin/api-keys/item/original", survivorKey)
        const usage = await request(
          base,
          "/admin/api-keys/usage",
          admin,
          "POST",
          { ids: ["survivor"] },
        )
        expect(await usage.json()).toMatchObject([{ id: "survivor" }])
        const response = await request(base, mappings, admin)
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
          modelMappings: { alias: "gpt-5-mini" },
        })
      }

      // PostgreSQL-backed deployments must isolate Client API Key usage
      // even when the provisioned configuration omits the flag. A client
      // must not be able to select another account via a query parameter.
      const usageDb = new SQL({ url: destination.href, max: 1 })
      try {
        const now = Date.now()
        for (const id of ["original", "survivor"]) {
          await usageDb`INSERT INTO copilot_usage.token_usage_events
            (created_at_ms, created_at_utc, trace_id, source, endpoint, model, total_tokens, api_key_id)
            VALUES (${now}, ${new Date(now).toISOString()}, ${id}, 'fixture', 'responses', 'fixture', 1, ${id})`
        }
      } finally {
        await usageDb.close()
      }
      const serverKeys = "/admin/api-keys/server-keys"
      const usageEvents = "/token-usage/events?period=lifetime"
      const usageIsolation = async (base: string) => {
        const settings = await request(base, serverKeys, admin)
        expect(settings.status).toBe(200)
        expect(await settings.json()).toMatchObject({
          isolateApiKeyUsage: true,
        })
        const page = await request(base, "/admin/api-keys/page", admin)
        expect(await page.json()).toMatchObject({
          isolateApiKeyUsage: true,
          usageIsolationLocked: true,
        })
        const ownEvents = await request(
          base,
          usageEvents + "&api_key_id=survivor",
          oldKey,
        )
        expect(ownEvents.status).toBe(200)
        expect(ownEvents.headers.get("X-API-Key-Usage-Isolated")).toBe("true")
        const events = (await ownEvents.json()) as {
          total: number
          items: Array<{ trace_id: string }>
        }
        expect(events.total).toBe(1)
        expect(events.items.map((event) => event.trace_id)).toEqual([
          "original",
        ])
        // The usage policy must reject before hitting any upstream service.
        await status(403, base, "/usage/codex", oldKey)
        await status(401, base, "/admin" + usageEvents, oldKey)
        const allEvents = await request(base, "/admin" + usageEvents, admin)
        expect(allEvents.status).toBe(200)
        expect(await allEvents.json()).toMatchObject({ total: 2 })
      }
      await usageIsolation(nodeA.base)
      await usageIsolation(nodeB.base)
      // The legacy shared document may explicitly set false. This must not
      // bypass the effective server policy either.
      const legacy = createPostgresConfigStore(destination.href, encryptionKey)
      try {
        const current = await legacy.read()
        await legacy.write(
          {
            ...current.config,
            auth: { adminApiKey: admin, isolateApiKeyUsage: false },
          },
          current.revision,
        )
      } finally {
        await legacy.close()
      }
      await usageIsolation(nodeB.base)
      await status(409, nodeA.base, serverKeys, admin, "PUT", {
        isolateApiKeyUsage: false,
      })
      await usageIsolation(nodeB.base)
      const update = await request(nodeA.base, serverKeys, admin, "PUT", {
        isolateApiKeyUsage: true,
      })
      expect(update.status).toBe(200)
      expect(await update.json()).toMatchObject({ isolateApiKeyUsage: true })
      await usageIsolation(nodeB.base)

      // PG never exposes a decrypted full document or lets admin OAuth actions
      // mutate only one node, but still authenticates before reporting the limit.
      await status(401, nodeA.base, "/admin/config/document", localOnlyKey)
      await status(409, nodeA.base, "/admin/config/document", admin)
      await status(
        409,
        nodeB.base,
        "/admin/config/document/apply",
        admin,
        "POST",
      )
      await status(409, nodeB.base, "/admin/auth/copilot/token", admin, "POST")

      // The visual form can be used by an admin on either node, but is not
      // another way to fetch or replace the full document.
      const editor = "/admin/config/editor"
      await status(401, nodeA.base, editor, oldKey)
      const readForm = async (base: string) => {
        const res = await request(base, editor, admin)
        expect(res.status).toBe(200)
        return (await res.json()) as {
          content: string
          defaultContent: string
          revision: string
          formOnly: true
        }
      }
      const original = await readForm(nodeB.base)
      expect(original.formOnly).toBe(true)
      expect(JSON.parse(original.content)).toEqual({
        modelMappings: { alias: "gpt-5-mini" },
      })
      for (const disallowed of ["auth", "providers", "anthropicApiKey"])
        expect(JSON.parse(original.defaultContent)).not.toHaveProperty(
          disallowed,
        )
      const saveForm = async (
        revision: string,
        changes: Record<string, unknown>,
      ) =>
        (
          await request(nodeA.base, editor, admin, "POST", {
            content: JSON.stringify({
              ...JSON.parse(original.content),
              ...changes,
            }),
            revision,
          })
        ).json()
      for (const invalid of [
        { auth: {} },
        { anthropicApiKey: "not-allowed" },
        { upstreamTransport: { additionalSetting: 1 } },
        { responsesImageSoftLimit: -1 },
      ]) {
        expect(await saveForm(original.revision, invalid)).toMatchObject({
          error: { code: "validation" },
        })
      }
      // JSONB can return the shorter alias first. Reuse the save response
      // directly, as the editor does when saving again without a reload.
      const modelMappings = { longAlias: ["first", "second"], x: "third" }
      const first = (await saveForm(original.revision, { modelMappings })) as {
        revision: string
      }
      expect(first).toMatchObject({ saved: true })
      expect(first.revision).toBeString()
      const changes = {
        modelMappings,
        useCopilotResponsesImageUploads: true,
        responsesImageSoftLimit: 60,
      }
      const second = (await saveForm(first.revision, changes)) as {
        revision: string
      }
      expect(second).toMatchObject({
        saved: true,
        applied: true,
        formOnly: true,
      })
      const latest = await readForm(nodeB.base)
      expect(latest.revision).toBe(second.revision)
      expect(latest.revision).not.toBe(first.revision)
      expect(JSON.parse(latest.content)).toMatchObject(changes)
      expect(
        await saveForm(first.revision, { responsesImageSoftLimit: 50 }),
      ).toMatchObject({ error: { code: "conflict" } })
      expect((await readForm(nodeB.base)).revision).toBe(latest.revision)
      // Existing provider and client key management assertions below also
      // verify the form save preserved fields that the form never received.

      const oauthDelete = await request(
        nodeA.base,
        "/admin/providers/codex",
        admin,
        "DELETE",
      )
      expect(oauthDelete.status).toBe(400)
      expect(await oauthDelete.json()).toMatchObject({
        error: {
          message:
            "Deleting a provider with node-local credentials is not supported in shared config mode.",
        },
      })
      await status(200, nodeA.base, "/admin/providers/xai", admin, "DELETE")
      const providers = await request(nodeB.base, "/admin/providers", admin)
      expect(providers.status).toBe(200)
      expect(await providers.json()).toMatchObject({
        providers: [expect.objectContaining({ name: "codex" })],
      })
      expect(await Bun.file(pathA + ".xai.oauth-revision").exists()).toBe(false)
      await status(200, nodeA.base, "/admin/api-keys/original", admin, "DELETE")
      // Without Redis, B's next request must see A's committed revocation.
      await status(401, nodeB.base, protectedPath, oldKey)
      await status(200, nodeB.base, protectedPath, survivorKey)
      await status(200, nodeA.base, "/admin/api-keys/survivor", admin, "DELETE")
      for (const { base } of clients) {
        await status(401, base, protectedPath, oldKey)
        await status(401, base, protectedPath, survivorKey)
        await status(401, base, protectedPath)
      }

      await status(200, nodeB.base, "/admin/api-keys", admin, "PUT", {
        id: "replacement",
        key: newKey,
        enabled: true,
      })
      await status(200, nodeA.base, mappings, admin, "POST", {
        modelMappings: { alias: ["dash/qwen-plus", "gpt-5-mini"] },
      })
      for (const { base } of clients) {
        await status(200, base, protectedPath, newKey)
        await status(401, base, protectedPath, oldKey)
        const saved = await request(base, "/admin/api-keys", admin)
        expect(saved.status).toBe(200)
        expect(await saved.json()).toEqual([
          { id: "replacement", key: newKey, enabled: true },
        ])
        const response = await request(base, mappings, admin)
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
          modelMappings: { alias: ["dash/qwen-plus", "gpt-5-mini"] },
        })
      }

      const legacyKeys = "/admin/api-keys/server-keys"
      const masked = await request(nodeA.base, legacyKeys, admin)
      expect(masked.status).toBe(200)
      expect(await masked.json()).toEqual({
        adminApiKey: "",
        apiKeys: [],
        isolateApiKeyUsage: true,
      })
      await status(409, nodeA.base, legacyKeys, admin, "PUT", {
        adminApiKey: "should-not-change",
      })
      for (const apiKeys of [[], ["another-key"]]) {
        await status(409, nodeA.base, legacyKeys, admin, "PUT", { apiKeys })
      }
      await status(200, nodeB.base, protectedPath, newKey)
      const exchangeUpdate = await request(
        nodeB.base,
        legacyKeys,
        admin,
        "PUT",
        {
          exchangeRates: { CNY: 7.25, GBP: 0.8 },
        },
      )
      expect(exchangeUpdate.status).toBe(200)
      expect(await exchangeUpdate.json()).toMatchObject({
        adminApiKey: "",
        apiKeys: [],
        exchangeRates: { CNY: 7.25, GBP: 0.8 },
      })

      await status(200, nodeA.base, "/admin/api-keys", admin, "PUT", {
        id: "replacement",
        key: newKey,
        quota: { period: "month", amount: 50, currency: "GBP" },
      })
      const removal = await request(nodeB.base, legacyKeys, admin, "PUT", {
        exchangeRates: null,
      })
      expect(removal.status).toBe(400)
      expect(await removal.text()).toContain("Cannot remove currency 'GBP'")
      const withRates = await readForm(nodeB.base)
      expect(await saveForm(withRates.revision, {})).toMatchObject({
        error: {
          code: "validation",
          message:
            "Cannot remove currency 'GBP' while it is used by an API key spending limit",
        },
      })

      const rotation = "/admin/api-keys/admin-key-rotation"
      const candidateA = randomBytes(32).toString("base64url")
      const candidateB = randomBytes(32).toString("base64url")
      await status(204, nodeA.base, rotation, admin)
      await status(401, nodeA.base, rotation, newKey)
      await status(401, nodeB.base, rotation)
      const rotate = (
        base: string,
        body: { currentKey: string; newKey: string },
        origin = base,
        key = admin,
      ) =>
        fetch(base + rotation, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": key,
            Origin: origin,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        })
      const collision = await rotate(nodeA.base, { currentKey: admin, newKey })
      expect(collision.status).toBe(400)
      expect(await collision.json()).toEqual({
        error: { type: "admin_key_matches_client_key" },
      })
      const attempted = { currentKey: admin, newKey: candidateA }
      const disallowedCases = [
        { body: attempted, origin: "https://example.test", status: 403 },
        { body: { ...attempted, currentKey: "incorrect" }, status: 403 },
        { body: { ...attempted, newKey: "short-value" }, status: 400 },
        { body: attempted, key: newKey, status: 401 },
      ]
      for (const invalid of disallowedCases) {
        const response = await rotate(
          nodeA.base,
          invalid.body,
          invalid.origin,
          invalid.key,
        )
        expect(response.status).toBe(invalid.status)
        const text = await response.text()
        expect(text).not.toContain(admin)
        expect(text).not.toContain(candidateA)
      }

      const inspection = createPostgresConfigStore(
        destination.href,
        encryptionKey,
      )
      let activeAdmin: string
      try {
        const before = await inspection.read()
        const blocker = new SQL({ url: destination.href, max: 1 })
        let attempts: Array<Promise<Response>> = []
        try {
          // Hold only the row lock, not the MVCC reads that authorize each
          // request. Both rotations reach CAS against the same snapshot.
          await blocker.begin(async (tx) => {
            await tx`SELECT 1 FROM copilot_config.document WHERE singleton FOR UPDATE`
            attempts = [
              rotate(nodeA.base, attempted),
              rotate(nodeB.base, { currentKey: admin, newKey: candidateB }),
            ]
            const until = Date.now() + 1500
            while (Date.now() < until) {
              const [row] = await sql<Array<{ waiting: number }>>`
                SELECT count(*)::int AS waiting FROM pg_stat_activity
                WHERE datname = ${database} AND application_name = 'copilot-api-config'
                  AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'
              `
              if (row?.waiting === 2) return
              await Bun.sleep(25)
            }
            throw new Error("Expected both key rotations to reach CAS")
          })
        } finally {
          await blocker.close()
        }
        const outcomes = await Promise.all(attempts)
        expect(outcomes.map((response) => response.status).sort()).toEqual([
          204, 409,
        ])
        activeAdmin = outcomes[0]?.status === 204 ? candidateA : candidateB
        for (const response of outcomes) {
          const body = await response.text()
          expect(response.headers.get("cache-control")).toBe("no-store")
          expect(body).not.toContain(admin)
          expect(body).not.toContain(candidateA)
          expect(body).not.toContain(candidateB)
        }
        const after = await inspection.read()
        expect(after.revision).toBe(before.revision + 1)
        expect(after.config).toEqual({
          ...before.config,
          auth: {
            ...(before.config.auth as object),
            adminApiKey: activeAdmin,
          },
        })
      } finally {
        await inspection.close()
      }
      for (const { base } of clients) {
        await status(401, base, rotation, admin)
        await status(401, base, mappings, admin)
        await status(204, base, rotation, activeAdmin)
        await status(200, base, mappings, activeAdmin)
        await status(200, base, protectedPath, newKey)
      }
      // The mutation and the read-only confirmation both traverse the real
      // gateway; repeating the original write never replaces the winning key.
      const stale = await rotate(nodeA.base, attempted)
      expect(stale.status).toBe(401)
      await stale.body?.cancel()

      // Sever established sockets as well as new connections: a warm process
      // must not authorize with its last loaded snapshot or local config.
      relay.stop()
      await Promise.all(
        clients.map(async ({ base }) => {
          await status(503, base, protectedPath, newKey)
          await status(503, base, mappings, activeAdmin)
          await status(503, base, protectedPath, localOnlyKey)
        }),
      )

      expect(await readFile(pathA, "utf8")).toBe(shadow)
      expect(await Bun.file(pathB).exists()).toBe(false)
    } finally {
      relay?.stop()
      for (const { gateway } of clients) gateway.kill("SIGKILL")
      await Promise.allSettled(
        clients.flatMap(({ gateway, ready }) => [gateway.exited, ready]),
      )
      try {
        if (databaseCreated) {
          await sql`DROP DATABASE ${sql(database)} WITH (FORCE)`
        }
      } finally {
        await sql.close({ timeout: 2 })
        await Promise.all(
          [homeA, homeB].map((home) =>
            rm(home, { recursive: true, force: true }),
          ),
        )
      }
    }
  },
  30_000,
)
