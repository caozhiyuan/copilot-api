import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, mkdir, realpath, stat, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

import {
  acquireLock,
  changePassword,
  createConfig,
  loadConfig,
  validateConfig,
} from "../src/server/config"
import { hashPassword } from "../src/server/http"

let home: string
let project: string
let root: string
let passwordHash: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "copilot-remote-config-")))
  home = join(root, "remote")
  project = join(root, "project")
  await mkdir(project)
  passwordHash = await hashPassword("test-local-password")
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test("secure local HTTPS, canonical project, exclusive initialization and rotation", async () => {
  const { config, generated } = await createConfig(home, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
  })
  expect(config.origin).toBe("https://127.0.0.1:4747")
  expect(config.host).toBe("127.0.0.1")
  if (!generated) throw new Error("Expected generated TLS certificate")
  expect(config.tls).toEqual({ cert: generated.cert, key: generated.key })
  expect(generated.ca).toBeDefined()
  expect(config.projects[0]?.path).toBe(project)
  expect(await loadConfig(home)).toEqual(config)
  if (process.platform !== "win32") {
    expect((await stat(join(home, "config.json"))).mode & 0o777).toBe(0o600)
    expect((await stat(home)).mode & 0o777).toBe(0o700)
  }
  await expect(
    createConfig(home, { paths: [project], host: "127.0.0.1", passwordHash }),
  ).rejects.toThrow()
  const replacement = await hashPassword("new-local-password")
  await changePassword(home, replacement)
  expect(await loadConfig(home)).toEqual({
    ...config,
    passwordHash: replacement,
  })
})

test("refuses cleartext network origins, mismatched port, unknown executable and duplicate projects", async () => {
  const { config } = await createConfig(home, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
  })
  for (const origin of [
    "http://192.0.2.1:4747",
    "http://localhost:4747",
    "https://127.0.0.1:1234",
    "https://192.168.1.20:4747",
    "https://remote.example/path",
    "https://remote.example?token=x",
  ]) {
    await expect(validateConfig({ ...config, origin })).rejects.toThrow()
  }
  for (const host of [
    "0.0.0.0",
    "::",
    "0",
    "8.8.8.8",
    "100.128.1.2",
    "172.32.1.2",
  ]) {
    await expect(
      validateConfig({ ...config, host, origin: `https://${host}:4747` }),
    ).rejects.toThrow()
  }
  for (const host of [
    "10.10.0.2",
    "172.31.2.3",
    "192.168.1.10",
    "100.64.2.3",
    "100.127.2.3",
  ]) {
    expect(
      (
        await validateConfig({
          ...config,
          host,
          origin: `https://${host}:4747`,
        })
      ).host,
    ).toBe(host)
  }
  await expect(validateConfig({ ...config, host: undefined })).rejects.toThrow(
    "explicit",
  )
  await expect(validateConfig({ ...config, tls: undefined })).rejects.toThrow(
    "TLS",
  )
  await expect(
    validateConfig({ ...config, tls: { ...config.tls, key: "relative.pem" } }),
  ).rejects.toThrow("TLS")
  await expect(
    validateConfig({ ...config, codexPath: "arbitrary-relative-executable" }),
  ).rejects.toThrow()
  await expect(
    validateConfig({
      ...config,
      projects: [...config.projects, ...config.projects],
    }),
  ).rejects.toThrow()
  expect(
    (
      await validateConfig({
        ...config,
        origin: "https://remote.internal.example:4747",
      })
    ).origin,
  ).toBe("https://remote.internal.example:4747")
})

test("requires both explicit PEM files and allows a certificate supplied by the operator", async () => {
  const { config } = await createConfig(home, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
  })
  const second = join(root, "supplied")
  await expect(
    createConfig(second, {
      paths: [project],
      host: "127.0.0.1",
      passwordHash,
      cert: config.tls.cert,
    }),
  ).rejects.toThrow("both --cert and --key")
  const result = await createConfig(second, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
    ...config.tls,
  })
  expect(result.generated).toBeUndefined()
  expect(result.config.tls).toEqual(config.tls)
})

test("Codex project import is explicitly opt-in; an empty manual allowlist otherwise fails", async () => {
  const { config } = await createConfig(home, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
  })
  expect(config.importCodexProjects).toBe(false)
  await expect(validateConfig({ ...config, projects: [] })).rejects.toThrow(
    "explicitly enable",
  )
  await expect(
    validateConfig({ ...config, importCodexProjects: "true" }),
  ).rejects.toThrow("boolean")
  const second = join(root, "import")
  const imported = await createConfig(second, {
    paths: [],
    importCodexProjects: true,
    host: "127.0.0.1",
    passwordHash,
    ...config.tls,
  })
  expect(imported.config.projects).toEqual([])
  expect(imported.config.importCodexProjects).toBe(true)
  expect((await loadConfig(second)).importCodexProjects).toBe(true)
})

test("exclusive process lock prevents parallel gateway instances and password changes", async () => {
  const release = await acquireLock(home)
  try {
    await expect(acquireLock(home)).rejects.toThrow("already running")
  } finally {
    await release()
  }
  const again = await acquireLock(home)
  await again()
})
