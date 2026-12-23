import { connect, createServer, type Socket } from "node:net"
import { fileURLToPath } from "node:url"

import postgres from "postgres"
import { migrateUsageDatabase } from "../../scripts/usage-postgres/migrate"

const host = "127.0.0.1"

export async function startTcpRelay(destination: URL, defaultPort: number) {
  const sockets = new Set<Socket>()
  let paused = false
  let rejectedConnections = 0
  const server = createServer((client) => {
    if (paused) {
      rejectedConnections += 1
      client.destroy()
      return
    }
    const upstream = connect(
      Number(destination.port || defaultPort),
      destination.hostname,
    )
    sockets.add(client)
    sockets.add(upstream)
    client.on("error", () => upstream.destroy())
    upstream.on("error", () => client.destroy())
    client.on("close", () => {
      sockets.delete(client)
      upstream.destroy()
    })
    upstream.on("close", () => {
      sockets.delete(upstream)
      client.destroy()
    })
    client.pipe(upstream).pipe(client)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, host, resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No relay port")
  const url = new URL(destination)
  url.hostname = host
  url.port = String(address.port)
  let stopped = false
  return {
    url: url.href,
    get rejectedConnections() {
      return rejectedConnections
    },
    pause() {
      paused = true
      for (const socket of sockets) socket.destroy()
    },
    resume() {
      paused = false
    },
    stop() {
      if (stopped) return
      stopped = true
      server.close()
      for (const socket of sockets) socket.destroy()
    },
  }
}

export interface SnapshotReading {
  revision: number
  modelMappings: Record<string, string | Array<string>>
}

export async function prepareUsageSchema(url: string): Promise<void> {
  // A gateway using the shared primary needs both the config and usage schemas.
  const db = postgres(url, { max: 1, onnotice: () => {} })
  try {
    await migrateUsageDatabase(db)
  } finally {
    await db.end()
  }
}

export async function startGateway(
  home: string,
  url: string,
  key: string,
  redisUrl?: string,
  sharedOAuth = false,
  mockModel = false,
) {
  await prepareUsageSchema(url)
  let reading: SnapshotReading | undefined

  const portProbe = Bun.serve({
    hostname: host,
    port: 0,
    fetch: () => new Response(),
  })
  const base = portProbe.url.origin
  await portProbe.stop(true)

  // Isolate startup from external catalogs; exercise real runServer and HTTP
  // middleware, not an alternate app or mocked configuration layer.
  const gateway = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `globalThis.fetch = (input) => input === "https://models.dev/api.json"
        ? Promise.resolve(Response.json({ "opencode-go": { models: { fixture: { id: "fixture", name: "Fixture" } } } }))
        : ${mockModel} && String(input) === "https://hotpath.fixture.invalid/v1/responses"
          ? Promise.resolve(Response.json({ id: "resp_hotpath_fixture", object: "response", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }))
          : Promise.reject(new Error("Unexpected external request in integration fixture"))
      const { runServer } = await import("./src/start")
      await runServer({ host: ${JSON.stringify(host)}, port: ${new URL(base).port}, verbose: false, proxyEnv: false, showToken: false, consoleSetup: true })
      if (process.send) {
        const { currentSharedSnapshot } = await import("@copilot-api/runtime/config/shared-config-context")
        process.on("message", () => {
          const { revision, config } = currentSharedSnapshot()
          process.send({ revision, modelMappings: config.modelMappings ?? {} })
        })
      }`,
    ],
    {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: {
        COPILOT_API_HOME: home,
        COPILOT_API_SHARED_OAUTH: sharedOAuth ? "1" : "0",
        COPILOT_API_POSTGRES_URL: url,
        COPILOT_API_CONFIG_ENCRYPTION_KEY: key,
        ...(redisUrl ? { COPILOT_API_REDIS_URL: redisUrl } : {}),
      },
      ipc: (message) => {
        reading = message as SnapshotReading
      },
      stdout: "ignore",
      stderr: "pipe",
    },
  )

  const ready = (async () => {
    const until = Date.now() + 10_000
    while (Date.now() < until && gateway.exitCode === null) {
      const res = await fetch(base + "/health", {
        signal: AbortSignal.timeout(1000),
      }).catch(() => null)
      if (res?.ok) {
        await res.body?.cancel()
        return
      }
      await res?.body?.cancel()
      await Bun.sleep(25)
    }
    if (gateway.exitCode !== null) {
      throw new Error(
        "Gateway exited before readiness: " + (await gateway.stderr.text()),
      )
    }
    throw new Error("Timed out waiting for PostgreSQL-backed gateway")
  })()
  return {
    gateway,
    base,
    ready,
    async snapshot(): Promise<SnapshotReading> {
      reading = undefined
      gateway.send("snapshot")
      const until = Date.now() + 1000
      while (Date.now() < until && gateway.exitCode === null) {
        if (reading) return reading
        await Bun.sleep(5)
      }
      throw new Error(
        "Gateway did not report its cached configuration snapshot",
      )
    },
    async stop(): Promise<number> {
      gateway.kill("SIGTERM")
      // Graceful shutdown drains any pending five-second cache invalidation.
      const timeout = setTimeout(() => gateway.kill("SIGKILL"), 10_000)
      try {
        return await gateway.exited
      } finally {
        clearTimeout(timeout)
      }
    },
  }
}
