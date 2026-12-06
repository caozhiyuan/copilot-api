import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { shouldStartInConsoleSetupMode } from "~/start"

async function waitForPort(port: number): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = connect(port, "127.0.0.1")
      socket.once("error", () => resolve(false))
      socket.once("connect", () => {
        socket.destroy()
        resolve(true)
      })
    })
    if (ok) return
    await Bun.sleep(20)
  }
  throw new Error("Timed out waiting for cold-start gateway listener")
}

describe("Web Console cold-start setup mode", () => {
  test("shouldStartInConsoleSetupMode requires an admin key and allows headless built console or explicit flag", () => {
    expect(
      shouldStartInConsoleSetupMode({
        consoleSetup: true,
        hasBuiltConsoleWeb: true,
        isInteractiveTerminal: false,
        hasAdminApiKey: false,
      }),
    ).toBe(false)

    expect(
      shouldStartInConsoleSetupMode({
        consoleSetup: true,
        hasBuiltConsoleWeb: false,
        isInteractiveTerminal: true,
        hasAdminApiKey: true,
      }),
    ).toBe(true)

    expect(
      shouldStartInConsoleSetupMode({
        consoleSetup: false,
        hasBuiltConsoleWeb: true,
        isInteractiveTerminal: false,
        hasAdminApiKey: true,
      }),
    ).toBe(true)

    expect(
      shouldStartInConsoleSetupMode({
        consoleSetup: false,
        hasBuiltConsoleWeb: true,
        isInteractiveTerminal: true,
        hasAdminApiKey: true,
      }),
    ).toBe(false)

    expect(
      shouldStartInConsoleSetupMode({
        consoleSetup: false,
        hasBuiltConsoleWeb: false,
        isInteractiveTerminal: false,
        hasAdminApiKey: true,
      }),
    ).toBe(false)
  })

  test("starts an unconfigured gateway with --console-setup and completes initial provider setup over /admin/auth", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "copilot-api-cold-start-"))
    const portProbe = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(),
    })
    const port = portProbe.port!
    await portProbe.stop(true)

    const gateway = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `const upstreamFetch = globalThis.fetch
        globalThis.fetch = (input, init) => input === "https://models.dev/api.json"
          ? Promise.resolve(Response.json({ "opencode-go": { models: { fixture: { id: "fixture", name: "Fixture" } } } }))
          : upstreamFetch(input, init)
        const { runServer } = await import("./src/start")
        await runServer({ host: "127.0.0.1", port: ${port}, verbose: false, proxyEnv: false, showToken: false, consoleSetup: true })`,
      ],
      {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        env: {
          COPILOT_API_HOME: home,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 12_000,
        killSignal: "SIGKILL",
      },
    )

    try {
      await waitForPort(port)
      const configRaw = await readFile(path.join(home, "config.json"), "utf8")
      const config = JSON.parse(configRaw) as {
        auth?: { adminApiKey?: string }
      }
      const adminKey = config.auth?.adminApiKey
      expect(adminKey).toBeTruthy()

      const headers = {
        "x-api-key": adminKey!,
        "content-type": "application/json",
      }

      const initialStatus = await fetch(
        `http://127.0.0.1:${port}/admin/auth/status`,
        { headers },
      )
      expect(initialStatus.status).toBe(200)
      expect(await initialStatus.json()).toEqual({
        success: false,
        mode: "none",
        providers: [],
      })

      const setupRes = await fetch(
        `http://127.0.0.1:${port}/admin/auth/providers`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ provider: "deepseek", apiKey: "sk-cold-1" }),
        },
      )
      expect(setupRes.status).toBe(200)
      expect(await setupRes.json()).toEqual({
        success: true,
        mode: "provider",
        providers: ["deepseek"],
      })

      const afterStatus = await fetch(
        `http://127.0.0.1:${port}/admin/auth/status`,
        { headers },
      )
      expect(afterStatus.status).toBe(200)
      expect(await afterStatus.json()).toEqual({
        success: true,
        mode: "provider",
        providers: ["deepseek"],
      })
    } finally {
      gateway.kill("SIGKILL")
      await gateway.exited
      await rm(home, { recursive: true, force: true })
    }
  }, 15_000)
})
