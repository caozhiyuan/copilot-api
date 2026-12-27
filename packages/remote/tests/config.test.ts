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

test("secure defaults, canonical project, exclusive initialization and rotation", async () => {
  const config = await createConfig(home, { paths: [project], passwordHash })
  expect(config.origin).toBe("http://127.0.0.1:4747")
  expect(config.projects[0]?.path).toBe(project)
  expect(await loadConfig(home)).toEqual(config)
  if (process.platform !== "win32") {
    expect((await stat(join(home, "config.json"))).mode & 0o777).toBe(0o600)
    expect((await stat(home)).mode & 0o777).toBe(0o700)
  }
  await expect(
    createConfig(home, { paths: [project], passwordHash }),
  ).rejects.toThrow()
  const replacement = await hashPassword("new-local-password")
  await changePassword(home, replacement)
  expect(await loadConfig(home)).toEqual({
    ...config,
    passwordHash: replacement,
  })
})

test("refuses cleartext network origins, mismatched port, unknown executable and duplicate projects", async () => {
  const config = await createConfig(home, { paths: [project], passwordHash })
  for (const origin of [
    "http://192.0.2.1:4747",
    "http://localhost:1234",
    "https://remote.example/path",
    "https://remote.example?token=x",
  ]) {
    await expect(validateConfig({ ...config, origin })).rejects.toThrow()
  }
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
        origin: "https://remote.internal.example",
      })
    ).origin,
  ).toBe("https://remote.internal.example")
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
