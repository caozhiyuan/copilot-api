// Check the emitted JS sourcemaps or Bun AOT metafile, not source imports.
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"

const [edition, artifact] = process.argv.slice(2)
assert(edition === "single" || edition === "cluster")
const readJson = <T>(path: string): T =>
  JSON.parse(readFileSync(path, "utf8")) as T
let paths: string[]
let imports: string[]
if (statSync(artifact).isDirectory()) {
  const maps = readdirSync(artifact).filter((f) => f.endsWith(".js.map"))
  assert(maps.includes("main.js.map") && maps.includes("usage-worker.js.map"))
  paths = maps.flatMap(
    (f) => readJson<{ sources: string[] }>(join(artifact, f)).sources,
  )
  const scanner = new Bun.Transpiler({ loader: "js" })
  imports = maps.flatMap((f) =>
    scanner
      .scanImports(
        readFileSync(join(artifact, f.slice(0, -4)), "utf8").replace(
          /^#![^\n]*/u,
          "",
        ),
      )
      .map((i) => i.path),
  )
} else {
  type Input = { imports: Array<{ path: string; external?: boolean }> }
  const { inputs } = readJson<{ inputs: Record<string, Input> }>(artifact)
  paths = Object.keys(inputs)
  imports = Object.values(inputs).flatMap((i) =>
    i.imports.filter((d) => d.external).map((d) => d.path),
  )
}

const sources = paths.map((p) => p.replaceAll("\\", "/"))
const selected = (re: RegExp) => sources.filter((p) => re.test(p))
const shim = selected(/(?:^|\/)packages\/cluster\/src\/single-node\.ts$/u)
const adapters = selected(
  /(?:^|\/)packages\/cluster\/src\/(?!single-node\.ts$)/u,
)
const postgres = selected(/(?:^|\/)node_modules\/postgres\//u)
const redis = selected(/(?:^|\/)node_modules\/ioredis\//u)
if (edition === "single") {
  assert(shim.length > 0, "Single-node package condition was not used")
  const external = imports.filter((p) =>
    /^(?:ioredis|postgres|@copilot-api\/cluster)(?:\/|$)/u.test(p),
  )
  assert.deepEqual([...adapters, ...postgres, ...redis, ...external], [])
} else {
  assert.equal(shim.length, 0)
  assert(
    adapters.length && postgres.length && redis.length,
    "Missing cluster modules",
  )
}
