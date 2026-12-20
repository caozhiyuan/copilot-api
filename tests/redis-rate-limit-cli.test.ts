import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"

// COPILOT_API_TEST_REDIS_URL must point to an isolated test database.
const url = process.env.COPILOT_API_TEST_REDIS_URL
test.skipIf(!url)(
  "two real CLI gateways share limits while keeping independent homes",
  async () => {
    const home = await mkdtemp(path.join(tmpdir(), "redis-gateways-"))
    const end = Promise.withResolvers<void>()
    let calls = 0
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        calls++
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(
                'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_test"}}\n\n',
              )
            },
            async pull(c) {
              await end.promise
              c.enqueue(
                'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_test","model":"fixture","status":"completed","output":[],"usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}}}\n\n',
              )
              c.close()
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        )
      },
    })
    const id = randomUUID()
    const config = {
      auth: {
        adminApiKey: "fixture-admin",
        apiKeyConfigs: [
          {
            id,
            key: "fixture-client",
            rateLimit: { maxConcurrency: 1, tpm: 5, rpm: 10 },
          },
        ],
      },
      providers: {
        "github-copilot": { enabled: false },
        local: {
          enabled: true,
          type: "openai-responses",
          baseUrl: upstream.url.href + "v1",
          apiKey: "fixture",
        },
      },
    }
    const procs: Bun.Subprocess[] = []
    const headers = {
      Authorization: "Bearer fixture-client",
      "Content-Type": "application/json",
    }
    const infer = (base: string) =>
      fetch(base + "/local/v1/responses", {
        headers,
        method: "POST",
        body: JSON.stringify({ model: "fixture", input: "test", stream: true }),
        signal: AbortSignal.timeout(10000),
      })
    try {
      // Only allow loopback upstream traffic; stub startup catalog/version refreshes.
      const preload = path.join(home, "offline.ts")
      await Bun.write(
        preload,
        `const orig=fetch; globalThis.fetch=(input,init)=>{const u=new URL(input instanceof Request?input.url:String(input)); return u.hostname==="127.0.0.1"?orig(input,init):Promise.resolve(Response.json({"opencode-go":{models:{fixture:{id:"fixture",name:"Fixture"}}}}));}`,
      )
      const endpoints: string[] = []
      for (let i = 0; i < 2; i++) {
        const dir = path.join(home, String(i))
        await Bun.write(path.join(dir, "config.json"), JSON.stringify(config))
        const probe = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: () => new Response(),
        })
        const port = probe.port!
        await probe.stop(true)
        const base = "http://127.0.0.1:" + port
        const proc = Bun.spawn(
          [
            process.execPath,
            "--preload",
            preload,
            "./src/main.ts",
            "start",
            "--port",
            String(port),
            "--host",
            "127.0.0.1",
          ],
          {
            cwd: path.resolve(import.meta.dir, ".."),
            env: {
              ...process.env,
              COPILOT_API_HOME: dir,
              COPILOT_API_RATE_LIMIT_REDIS_URL: url,
            },
            stdout: "inherit",
            stderr: "inherit",
          },
        )
        procs.push(proc)
        for (let attempt = 0; attempt < 200; attempt++) {
          if (proc.exitCode !== null)
            throw new Error("Gateway exited before becoming ready")
          if (
            await fetch(base + "/health").then(
              (r) => r.ok,
              () => false,
            )
          )
            break
          await Bun.sleep(25)
        }
        endpoints.push(base)
      }
      const first = await infer(endpoints[0])
      if (first.status !== 200)
        throw new Error("Fixture inference failed: " + (await first.text()))
      expect(first.status).toBe(200)
      const concurrent = await infer(endpoints[1])
      expect(concurrent.status).toBe(429)
      expect(await concurrent.json()).toMatchObject({
        error: { code: "api_key_concurrency_exceeded" },
      })
      end.resolve()
      expect(await first.text()).toContain("response.completed")
      const tpm = await infer(endpoints[1])
      expect(tpm.status).toBe(429)
      expect(await tpm.json()).toMatchObject({
        error: { code: "api_key_tpm_exceeded" },
      })
      const usage = await fetch(endpoints[1] + "/admin/api-keys/usage", {
        headers: { "x-api-key": "fixture-admin" },
      })
      expect(await usage.json()).toMatchObject([
        {
          id,
          rateLimit: {
            requestsInWindow: 1,
            tokensInWindow: 5,
            activeRequests: 0,
          },
        },
      ])
      expect(calls).toBe(1)
    } finally {
      end.resolve()
      for (const proc of procs) proc.kill()
      await Promise.all(procs.map((p) => p.exited))
      await upstream.stop(true)
      await rm(home, { recursive: true, force: true })
    }
  },
  20000,
)
