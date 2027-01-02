import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { readCodexProjects } from "../src/server/security/projects"

let home: string
let codexHome: string
let project: string
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "remote-projects-")))
  codexHome = join(home, ".codex")
  project = join(home, 'example"with quote')
  if (process.platform === "win32") project = join(home, "example with space")
  await mkdir(codexHome)
  await mkdir(project)
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const trusted = (path: string) =>
  `[projects.${JSON.stringify(path)}]\ntrust_level = "trusted"\n`

test("imports explicit trusted canonical directories with stable IDs and no other config", async () => {
  const rejected = join(home, "untrusted")
  const unspecified = join(home, "unspecified")
  const missing = join(home, "missing")
  const file = join(home, "file")
  await mkdir(rejected)
  await mkdir(unspecified)
  await writeFile(file, "not a directory")
  await writeFile(
    join(codexHome, "config.toml"),
    [
      'model = "ignored-model"',
      'api_key = "secret-value"',
      trusted(project),
      `[projects.${JSON.stringify(rejected)}]\ntrust_level = "untrusted"\n`,
      `[projects.${JSON.stringify(unspecified)}]\n`,
      trusted("relative/project"),
      trusted(missing),
      trusted(file),
    ].join("\n"),
  )
  const first = await readCodexProjects({ HOME: home })
  expect(first).toHaveLength(1)
  expect(first[0].id).toMatch(/^codex-[0-9a-f]{32}$/)
  expect(first[0].name).toBe(basename(project))
  expect(first[0].path).toBe(project)
  expect(JSON.stringify(first)).not.toContain("secret-value")
  expect(
    await readCodexProjects({ CODEX_HOME: codexHome, HOME: "unused" }),
  ).toEqual(first)
  await writeFile(join(codexHome, "config.toml"), trusted(project))
  expect(await readCodexProjects({ CODEX_HOME: codexHome })).toEqual(first)
})

test("deduplicates canonical directories including trusted symbolic link aliases", async () => {
  const alias = join(home, "alias")
  await symlink(
    project,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  )
  await writeFile(
    join(codexHome, "config.toml"),
    trusted(alias) + trusted(project),
  )
  const imports = await readCodexProjects({ CODEX_HOME: codexHome })
  expect(imports).toHaveLength(1)
  expect(imports[0].path).toBe(project)
  await writeFile(join(codexHome, "config.toml"), trusted(project))
  expect(await readCodexProjects({ CODEX_HOME: codexHome })).toEqual(imports)
})

test("revokes imported access on bad or missing config, revoked trust, or oversized input", async () => {
  const env = { CODEX_HOME: codexHome }
  expect(await readCodexProjects(env)).toEqual([])
  await writeFile(join(codexHome, "config.toml"), trusted(project))
  expect(await readCodexProjects(env)).toHaveLength(1)
  await writeFile(
    join(codexHome, "config.toml"),
    trusted(project).replace('"trusted"', '"untrusted"'),
  )
  expect(await readCodexProjects(env)).toEqual([])
  await writeFile(
    join(codexHome, "config.toml"),
    trusted(project) + "\ninvalid = [",
  )
  expect(await readCodexProjects(env)).toEqual([])
  await writeFile(join(codexHome, "config.toml"), "#" + "x".repeat(1024 * 1024))
  expect(await readCodexProjects(env)).toEqual([])
  expect(await readCodexProjects({ CODEX_HOME: "relative" })).toEqual([])
})
