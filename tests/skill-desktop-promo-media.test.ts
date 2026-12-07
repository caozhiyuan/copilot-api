import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { invalidateConfigCache } from "@copilot-api/runtime/config"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"

import {
  buildElectronRecorderSource,
  collectSanitizedSnapshot,
  computeCacheHitRate,
  maskManagedKeys,
  maskPathsDeep,
  maskProviderManagement,
  parseDemoArgs,
  resolveClientDataDir,
  runDesktopDemo,
  sanitizeEvents,
  sanitizeSessions,
} from "../.agents/skills/desktop-promo-media/scripts/record-desktop-demo.mjs"
import {
  buildSocialPreviewRunnerSource,
  findElectronBinary,
  parseSocialPreviewArgs,
  runSocialPreview,
} from "../.agents/skills/desktop-promo-media/scripts/render-social-preview.mjs"

let tempDir: string

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-promo-skill-test-"))
})

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe("desktop-promo-media social preview helpers", () => {
  test("parses default and overridden CLI args", () => {
    const defaults = parseSocialPreviewArgs([], tempDir)
    expect(defaults.svg).toBe(
      path.join(tempDir, "docs", "hero", "copilot-api-hero.svg"),
    )
    expect(defaults.width).toBe(1280)
    expect(defaults.height).toBe(640)

    const custom = parseSocialPreviewArgs(
      [
        "--svg",
        "custom.svg",
        "--out",
        "preview.png",
        "--width",
        "1600",
        "--height",
        "800",
      ],
      tempDir,
    )
    expect(custom.svg).toBe(path.resolve("custom.svg"))
    expect(custom.out).toBe(path.resolve("preview.png"))
    expect(custom.width).toBe(1600)
    expect(custom.height).toBe(800)
  })

  test("resolves platform-specific Electron binary paths and throws when missing", () => {
    const winBin = path.join(
      tempDir,
      "desktop",
      "node_modules",
      "electron",
      "dist",
      "electron.exe",
    )
    expect(findElectronBinary(tempDir, "win32", (p) => p === winBin)).toBe(
      winBin,
    )

    const macBin = path.join(
      tempDir,
      "desktop",
      "node_modules",
      "electron",
      "dist",
      "Electron.app",
      "Contents",
      "MacOS",
      "Electron",
    )
    expect(findElectronBinary(tempDir, "darwin", (p) => p === macBin)).toBe(
      macBin,
    )

    const linuxBin = path.join(
      tempDir,
      "desktop",
      "node_modules",
      "electron",
      "dist",
      "electron",
    )
    expect(findElectronBinary(tempDir, "linux", (p) => p === linuxBin)).toBe(
      linuxBin,
    )

    expect(() => findElectronBinary(tempDir, "linux", () => false)).toThrow(
      /Electron binary not found/,
    )
  })

  test("builds social preview runner source and orchestrates runSocialPreview", () => {
    const svgPath = path.join(tempDir, "hero.svg")
    const outPath = path.join(tempDir, "nested", "social.png")
    fs.writeFileSync(svgPath, "<svg></svg>", "utf8")

    const src = buildSocialPreviewRunnerSource({
      svgPath,
      outPath,
      width: 1280,
      height: 640,
      userDataDir: path.join(tempDir, "ud"),
    })
    expect(src).toContain("const SVG_HEIGHT = 608")
    expect(src).toContain("force-device-scale-factor")

    let spawnedArgs: string[] = []
    const result = runSocialPreview(["--svg", svgPath, "--out", outPath], {
      repoRoot: tempDir,
      findElectronBinary: () => "mock-electron",
      spawnSync: (cmd: string, args: string[]) => {
        spawnedArgs = [cmd, ...args]
        expect(fs.existsSync(args[0])).toBe(true)
        return { status: 0 }
      },
    })
    expect(result).toEqual({ out: outPath, width: 1280, height: 640 })
    expect(spawnedArgs[0]).toBe("mock-electron")

    expect(() =>
      runSocialPreview(["--svg", path.join(tempDir, "missing.svg")]),
    ).toThrow(/SVG file not found/)

    expect(() =>
      runSocialPreview(["--svg", svgPath, "--out", outPath], {
        repoRoot: tempDir,
        findElectronBinary: () => "mock-electron",
        spawnSync: () => ({ status: 2 }),
      }),
    ).toThrow(/failed with code 2/)
  })
})

describe("desktop-promo-media demo recorder helpers", () => {
  test("parses demo CLI arguments and ignores unsupported theme/lang", () => {
    const defaults = parseDemoArgs([])
    expect(defaults.theme).toBe("light")
    expect(defaults.lang).toBe("en")
    expect(defaults.ffmpeg).toBe("ffmpeg")

    const custom = parseDemoArgs([
      "--theme",
      "dark",
      "--lang",
      "zh",
      "--port",
      "5151",
      "--ffmpeg",
      "/usr/bin/ffmpeg",
      "--out",
      "demo.mp4",
    ])
    expect(custom).toEqual({
      theme: "dark",
      lang: "zh",
      port: 5151,
      ffmpeg: "/usr/bin/ffmpeg",
      out: path.resolve("demo.mp4"),
    })

    const ignored = parseDemoArgs(["--theme", "neon", "--lang", "fr"])
    expect(ignored.theme).toBe("light")
    expect(ignored.lang).toBe("en")
  })

  test("resolves OS-specific client integration directories", () => {
    expect(resolveClientDataDir("/home/alice", "win32")).toContain("AppData")
    expect(resolveClientDataDir("/Users/alice", "darwin")).toContain(
      "Application Support",
    )
    expect(resolveClientDataDir("/home/alice", "linux")).toContain(".config")
  })

  test("strictly masks secrets, local paths, and session identifiers", () => {
    const fakeHome = path.join(tempDir, "alice")
    const maskedPaths = maskPathsDeep(
      {
        configPath: path.join(fakeHome, ".codex", "config.toml"),
        list: [`owned by alice in ${fakeHome}`],
        count: 3,
      },
      fakeHome,
    ) as { configPath: string; list: string[]; count: number }
    expect(JSON.stringify(maskedPaths)).not.toContain("alice")
    expect(maskedPaths.configPath).toContain("~")
    expect(maskedPaths.count).toBe(3)

    const keys = maskManagedKeys([
      { id: "k1", name: "dev", key: "sk-live-secret-123456" },
      { id: "k2", name: "", key: "sk-live-secret-abcdef" },
    ]) as Array<{ id: string; name: string; key: string }>
    expect(keys[0].key).toBe("••••••••••••••••")
    expect(keys[1].name).toBe("key-2")
    expect(JSON.stringify(keys)).not.toContain("sk-live")

    const pm = maskProviderManagement({
      providers: [
        { name: "deepseek", enabled: true, apiKey: "sk-secret-ds" },
        { name: "codex", enabled: true },
        "raw-entry",
      ],
    }) as { providers: Array<{ apiKey?: string } | string> }
    expect((pm.providers[0] as { apiKey?: string }).apiKey).toBe("••••••••")
    expect(JSON.stringify(pm)).not.toContain("sk-secret-ds")
    const nullPm = maskProviderManagement({ providers: null }) as {
      providers: unknown
    }
    expect(nullPm.providers).toBeNull()

    const events = sanitizeEvents({
      items: [
        {
          session_id: "real-sess-99",
          user_id: "u-real",
          trace_id: "t-real",
          request_id: "r-real",
        },
        { session_id: "", user_id: "u-2", trace_id: "t-2", request_id: "r-2" },
      ],
    }) as {
      items: Array<{
        session_id: string
        user_id: string
        trace_id: string
        request_id: string
      }>
    }
    expect(events.items[0]).toEqual({
      session_id: "session-01",
      user_id: "",
      trace_id: "trace-1",
      request_id: "req-1",
    })
    expect(events.items[1].session_id).toBe("")
    expect(sanitizeEvents(null)).toBeNull()

    const sessions = sanitizeSessions({
      items: [{ session_id: "real-sess-abc" }],
    }) as { items: Array<{ session_id: string }> }
    expect(sessions.items[0].session_id).toBe("session-01")
    expect(sanitizeSessions(undefined)).toBeUndefined()

    expect(
      computeCacheHitRate({
        input_tokens: 45,
        cache_read_input_tokens: 955,
      }),
    ).toBe("95.5")
    expect(
      computeCacheHitRate({ input_tokens: 0, cache_read_input_tokens: 0 }),
    ).toBeNull()
    expect(computeCacheHitRate(null)).toBeNull()
  })

  test("collects sanitized snapshot and builds recorder source", async () => {
    const fakeHome = path.join(tempDir, "tester")
    const stateDir = path.join(fakeHome, ".local", "share", "copilot-api")
    fs.mkdirSync(stateDir, { recursive: true })
    fs.mkdirSync(path.join(tempDir, "desktop"), { recursive: true })
    fs.writeFileSync(
      path.join(tempDir, "desktop", "package.json"),
      JSON.stringify({ version: "2.9.99" }),
    )
    fs.writeFileSync(
      path.join(stateDir, "desktop-config.json"),
      JSON.stringify({ lastPort: 4141, serverRuntime: "bun" }),
    )
    fs.writeFileSync(
      path.join(stateDir, "config.json"),
      JSON.stringify({
        auth: {
          adminApiKey: "admin-super-secret",
          apiKeyConfigs: [
            {
              id: "k1",
              name: "dev",
              key: "client-super-secret",
              enabled: true,
            },
          ],
          isolateApiKeyUsage: true,
        },
      }),
    )

    const snapshot = await collectSanitizedSnapshot(
      { theme: "light", lang: "en", port: 4141 },
      {
        repoRoot: tempDir,
        home: fakeHome,
        normalizeApiKeyRecords: (
          cfgs: unknown,
        ): Array<Record<string, unknown>> =>
          Array.isArray(cfgs) ? (cfgs as Array<Record<string, unknown>>) : [],
        getDesktopProviderManagementConfig: () =>
          Promise.resolve({
            providers: [
              { name: "github-copilot", enabled: true },
              {
                name: "deepseek",
                enabled: false,
                apiKey: "provider-secret-key",
              },
            ],
          }),
        loadProviderModelOptions: () => Promise.resolve({}),
        createClientIntegrations: () => ({
          getState: () =>
            Promise.resolve({
              configPath: path.join(fakeHome, ".claude", "settings.json"),
            }),
          getModels: (client: string) =>
            Promise.resolve([{ id: `${client}-model` }]),
        }),
        fetch: (url: string) => {
          if (url.endsWith("/models")) {
            return Promise.resolve({
              ok: true,
              json: () => Promise.resolve({ data: [{ id: "m1" }] }),
            })
          }
          if (url.includes("/admin/token-usage?")) {
            return Promise.resolve({
              ok: true,
              json: () =>
                Promise.resolve({
                  totals: { input_tokens: 100, cache_read_input_tokens: 900 },
                }),
            })
          }
          if (url.includes("/admin/api-keys/usage")) {
            return Promise.resolve({
              ok: true,
              json: () => Promise.resolve([{ id: "k1", usedAmount: 1 }]),
            })
          }
          return Promise.resolve({
            ok: false,
            json: () => Promise.resolve(null),
          })
        },
      },
    )

    const serialized = JSON.stringify(snapshot)
    expect(serialized).not.toContain("admin-super-secret")
    expect(serialized).not.toContain("client-super-secret")
    expect(serialized).not.toContain("provider-secret-key")
    expect(serialized).not.toContain("tester")
    expect(snapshot.version).toBe("2.9.99")
    expect(snapshot.modelCount).toBe(1)
    expect(snapshot.cacheRate).toBe("90.0")
    expect(snapshot.serverAuthInfo.headerValue).toBe("********")

    const recorderSource = buildElectronRecorderSource({
      snapshotPath: path.join(tempDir, "snap.json"),
      ffmpegPath: "ffmpeg",
      outMp4: path.join(tempDir, "out.mp4"),
      rendererHtml: path.join(tempDir, "index.html"),
      preloadJs: path.join(tempDir, "preload.js"),
      iconPng: path.join(tempDir, "icon.png"),
      userDataDir: path.join(tempDir, "ud"),
    })
    expect(recorderSource).toContain("force-device-scale-factor")
    expect(recorderSource).toContain("yuv420p")
  })

  test("smoke tests collectSanitizedSnapshot with real runtime and desktop imports", async () => {
    const fakeHome = path.join(tempDir, "real-imports-tester")
    const stateDir = path.join(fakeHome, ".local", "share", "copilot-api")
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(
      path.join(stateDir, "desktop-config.json"),
      JSON.stringify({ lastPort: 4141, serverRuntime: "bun" }),
    )
    fs.writeFileSync(
      path.join(stateDir, "config.json"),
      JSON.stringify({
        auth: {
          adminApiKey: "admin-real-secret",
          apiKeyConfigs: [
            {
              id: "k-real",
              name: "real-key",
              key: "client-real-secret",
              enabled: true,
            },
          ],
        },
        providers: {
          deepseek: {
            enabled: true,
            apiKey: "provider-real-secret",
            models: { "deepseek-chat": {} },
          },
        },
      }),
    )

    const originalPaths = { ...PATHS }
    const originalFetch = globalThis.fetch
    const stubFetch = () =>
      Promise.resolve(
        new Response(null, {
          status: 404,
        }),
      )

    reconfigurePaths({ homeDir: stateDir })
    invalidateConfigCache()
    globalThis.fetch = stubFetch as unknown as typeof fetch

    try {
      const snapshot = (await collectSanitizedSnapshot(
        { theme: "light", lang: "en", port: 4141 },
        {
          home: fakeHome,
          createClientIntegrations: () => ({
            getState: () =>
              Promise.resolve({
                configPath: path.join(fakeHome, ".claude", "settings.json"),
              }),
            getModels: () => Promise.resolve([]),
          }),
          fetch: () =>
            Promise.resolve({
              ok: false,
              json: () => Promise.resolve(null),
            }),
        },
      )) as {
        managedApiKeys: Array<{ id: string; name: string; key: string }>
        providerManagement: { providers: Array<{ name: string }> }
        providerModelOptions: Record<string, Array<string>>
      }

      const serialized = JSON.stringify(snapshot)
      expect(serialized).not.toContain("admin-real-secret")
      expect(serialized).not.toContain("client-real-secret")
      expect(serialized).not.toContain("provider-real-secret")
      expect(snapshot.managedApiKeys).toHaveLength(1)
      expect(snapshot.managedApiKeys[0]).toMatchObject({
        id: "k-real",
        name: "real-key",
        key: "••••••••••••••••",
      })
      expect(Array.isArray(snapshot.providerManagement.providers)).toBe(true)
      expect(snapshot.providerModelOptions).toHaveProperty("github-copilot")
      expect(snapshot.providerModelOptions).toHaveProperty("deepseek")
    } finally {
      Object.assign(PATHS, originalPaths)
      invalidateConfigCache()
      globalThis.fetch = originalFetch
    }
  })

  test("orchestrates runDesktopDemo and validates build outputs", async () => {
    const outMp4 = path.join(tempDir, "out", "demo.mp4")

    let missingErr: unknown
    try {
      await runDesktopDemo(["--out", outMp4], { repoRoot: tempDir })
    } catch (err) {
      missingErr = err
    }
    expect((missingErr as Error).message).toMatch(
      /Desktop build output not found/,
    )

    fs.mkdirSync(path.join(tempDir, "desktop", "out", "renderer"), {
      recursive: true,
    })
    fs.mkdirSync(path.join(tempDir, "desktop", "out", "preload"), {
      recursive: true,
    })
    fs.writeFileSync(
      path.join(tempDir, "desktop", "out", "renderer", "index.html"),
      "<html></html>",
    )
    fs.writeFileSync(
      path.join(tempDir, "desktop", "out", "preload", "index.js"),
      "",
    )

    const okResult = await runDesktopDemo(
      ["--theme", "light", "--lang", "en", "--out", outMp4],
      {
        repoRoot: tempDir,
        findElectronBinary: () => "mock-electron",
        collectSnapshot: () =>
          Promise.resolve({ version: "2.9.29", theme: "light" }),
        spawnSync: () => ({ status: 0 }),
      },
    )
    expect(okResult).toEqual({ out: outMp4, theme: "light", lang: "en" })

    let failErr: unknown
    try {
      await runDesktopDemo(["--out", outMp4], {
        repoRoot: tempDir,
        findElectronBinary: () => "mock-electron",
        collectSnapshot: () =>
          Promise.resolve({ version: "2.9.29", theme: "light" }),
        spawnSync: () => ({ status: 1 }),
      })
    } catch (err) {
      failErr = err
    }
    expect((failErr as Error).message).toMatch(/failed with code 1/)
  })
})
