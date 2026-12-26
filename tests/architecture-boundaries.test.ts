import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, join, relative, resolve } from "node:path"

import bumpConfig, {
  createBumpConfig,
  RELEASE_VERSION_FILES,
  runBunLockfileSync,
  syncWorkspaceLockfile,
} from "../bump.config"

const REPO_ROOT = resolve(import.meta.dir, "..")
const SRC_ROOT = join(REPO_ROOT, "src")
const TESTS_ROOT = join(REPO_ROOT, "tests")
const CLUSTER_ROOT = join(REPO_ROOT, "packages/cluster/src")
const CLUSTER_TESTS_ROOT = join(REPO_ROOT, "packages/cluster/tests")
const CORE_ROOT = join(REPO_ROOT, "packages/core/src")
const CORE_TESTS_ROOT = join(REPO_ROOT, "packages/core/tests")
const RUNTIME_ROOT = join(REPO_ROOT, "packages/runtime/src")
const RUNTIME_TESTS_ROOT = join(REPO_ROOT, "packages/runtime/tests")
const DESKTOP_SRC_ROOT = join(REPO_ROOT, "desktop/src")
const DESKTOP_SHARED_ROOT = join(REPO_ROOT, "desktop/shared")
const DESKTOP_ELECTRON_ROOT = join(REPO_ROOT, "desktop/electron")
const DESKTOP_TESTS_ROOT = join(REPO_ROOT, "desktop/tests")

const IMPORT_PATTERN =
  /(?:import|export)\s+(?:type\s+)?(?:[^;"']*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g

function collectTsFiles(dir: string): Array<string> {
  const results: Array<string> = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(fullPath))
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      results.push(fullPath)
    }
  }
  return results
}

function toRepoRelative(filePath: string): string {
  return relative(REPO_ROOT, filePath).replaceAll("\\", "/")
}

function extractImportSpecifiers(content: string): Array<string> {
  const specifiers: Array<string> = []
  for (const match of content.matchAll(IMPORT_PATTERN)) {
    const specifier = match[1] ?? match[2]
    if (specifier) specifiers.push(specifier)
  }
  return specifiers
}

function resolveCandidateFile(
  candidateBase: string,
  knownFiles: Set<string>,
): string | null {
  const candidates = [
    candidateBase,
    `${candidateBase}.ts`,
    `${candidateBase}.tsx`,
    join(candidateBase, "index.ts"),
    join(candidateBase, "index.tsx"),
  ]

  for (const candidate of candidates) {
    const rel = toRepoRelative(candidate)
    if (knownFiles.has(rel)) {
      return rel
    }
  }

  return null
}

function resolveInternalImport(
  fromFile: string,
  specifier: string,
  knownFiles: Set<string>,
  aliasRoot?: string,
): string | null {
  let candidateBase: string
  if (aliasRoot && specifier.startsWith("~/")) {
    candidateBase = join(aliasRoot, specifier.slice(2))
  } else if (specifier.startsWith(".")) {
    candidateBase = resolve(dirname(fromFile), specifier)
  } else {
    return null
  }

  return resolveCandidateFile(candidateBase, knownFiles)
}

function buildImportGraph(
  rootDir: string,
  aliasRoot?: string,
): Map<string, Set<string>> {
  const absoluteFiles = collectTsFiles(rootDir)
  const fileSet = new Set(absoluteFiles.map(toRepoRelative))
  const graph = new Map<string, Set<string>>()

  for (const filePath of absoluteFiles) {
    const from = toRepoRelative(filePath)
    const content = readFileSync(filePath, "utf8")
    const deps = new Set<string>()
    for (const specifier of extractImportSpecifiers(content)) {
      const resolved = resolveInternalImport(
        filePath,
        specifier,
        fileSet,
        aliasRoot,
      )
      if (resolved && resolved !== from) {
        deps.add(resolved)
      }
    }
    graph.set(from, deps)
  }

  return graph
}

function findStronglyConnectedComponents(
  graph: Map<string, Set<string>>,
): Array<Array<string>> {
  let index = 0
  const stack: Array<string> = []
  const onStack = new Set<string>()
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const components: Array<Array<string>> = []

  const visit = (node: string) => {
    indices.set(node, index)
    lowlink.set(node, index)
    index += 1
    stack.push(node)
    onStack.add(node)

    for (const neighbor of graph.get(node) ?? []) {
      if (!indices.has(neighbor)) {
        visit(neighbor)
        lowlink.set(node, Math.min(lowlink.get(node)!, lowlink.get(neighbor)!))
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(lowlink.get(node)!, indices.get(neighbor)!))
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component: Array<string> = []
      while (stack.length > 0) {
        const current = stack.pop()!
        onStack.delete(current)
        component.push(current)
        if (current === node) break
      }
      if (component.length > 1) {
        components.push(component.sort())
      }
    }
  }

  for (const node of [...graph.keys()].sort()) {
    if (!indices.has(node)) {
      visit(node)
    }
  }

  return components
}

function findCoreImportViolations(
  filePath: string,
  content: string,
): Array<string> {
  const from = toRepoRelative(filePath)
  const violations: Array<string> = []
  for (const specifier of extractImportSpecifiers(content)) {
    if (
      isBuiltin(specifier)
      || specifier.startsWith("node:")
      || specifier.startsWith("~/")
      || specifier === "@copilot-api/cluster"
      || specifier.startsWith("@copilot-api/cluster/")
      || specifier === "@copilot-api/runtime"
      || specifier.startsWith("@copilot-api/runtime/")
    ) {
      violations.push(`${from} -> ${specifier}`)
      continue
    }
    if (specifier.startsWith(".")) {
      const target = toRepoRelative(resolve(dirname(filePath), specifier))
      if (!target.startsWith("packages/core/src/")) {
        violations.push(`${from} -> ${specifier}`)
      }
    }
  }
  return violations
}

describe("architecture boundaries", () => {
  const srcGraph = buildImportGraph(SRC_ROOT, SRC_ROOT)
  const coreGraph = buildImportGraph(CORE_ROOT)
  const runtimeGraph = buildImportGraph(RUNTIME_ROOT)

  test("src has no circular dependencies", () => {
    expect(findStronglyConnectedComponents(srcGraph)).toEqual([])
  })

  test("services never import HTTP routes", () => {
    const violations: Array<string> = []
    for (const [from, deps] of srcGraph) {
      if (!from.startsWith("src/services/")) continue
      for (const to of deps) {
        if (to.startsWith("src/routes/")) violations.push(`${from} -> ${to}`)
      }
    }
    expect(violations).toEqual([])
  })

  test("execution stays independent of Hono and other routes cannot call the Messages handler", () => {
    const violations: Array<string> = []
    for (const [from, deps] of srcGraph) {
      if (from.startsWith("src/services/execution/")) {
        const content = readFileSync(join(REPO_ROOT, from), "utf8")
        for (const specifier of extractImportSpecifiers(content)) {
          if (specifier === "hono" || specifier.startsWith("hono/")) {
            violations.push(`${from} -> ${specifier}`)
          }
        }
      }
      if (
        !from.startsWith("src/routes/messages/")
        && deps.has("src/routes/messages/handler.ts")
      ) {
        violations.push(`${from} -> src/routes/messages/handler.ts`)
      }
    }
    expect(violations).toEqual([])
  })

  test("protocols only import conversion helpers, contracts and constants", () => {
    const helpers = new Set([
      "src/lib/catalog/provider-model.ts",
      "src/lib/cli/tool-search.ts",
      "src/lib/http/protocol-errors.ts",
      "src/lib/type-guards.ts",
    ])
    const violations: Array<string> = []
    for (const [from, deps] of srcGraph) {
      if (!from.startsWith("src/protocols/")) continue
      for (const to of deps) {
        if (
          !to.startsWith("src/protocols/")
          && !to.startsWith("src/lib/types/")
          && !helpers.has(to)
        ) {
          violations.push(`${from} -> ${to}`)
        }
      }
      for (const specifier of extractImportSpecifiers(
        readFileSync(join(REPO_ROOT, from), "utf8"),
      )) {
        if (
          specifier.startsWith(".")
          || specifier.startsWith("~/")
          || specifier.startsWith("@copilot-api/core/types/")
          || [
            "@copilot-api/runtime/http/compact",
            "node:crypto",
            "consola",
          ].includes(specifier)
        )
          continue
        violations.push(`${from} -> ${specifier}`)
      }
    }
    expect(violations).toEqual([])
  })

  test("src/lib/types only imports internal modules from src/lib/types", () => {
    const violations: Array<string> = []
    for (const [from, deps] of srcGraph) {
      if (!from.startsWith("src/lib/types/")) continue
      for (const to of deps) {
        if (!to.startsWith("src/lib/types/")) {
          violations.push(`${from} -> ${to}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  test("src/lib never imports from src/routes", () => {
    const violations: Array<string> = []
    for (const [from, deps] of srcGraph) {
      if (!from.startsWith("src/lib/")) continue
      for (const to of deps) {
        if (to.startsWith("src/routes/")) {
          violations.push(`${from} -> ${to}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  test("src/lib never imports from src/services", () => {
    const violations: Array<string> = []
    for (const [from, deps] of srcGraph) {
      if (!from.startsWith("src/lib/")) continue
      for (const to of deps) {
        if (to.startsWith("src/services/")) {
          violations.push(`${from} -> ${to}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  test("packages/core has no circular dependencies", () => {
    expect(findStronglyConnectedComponents(coreGraph)).toEqual([])
  })

  test("packages/core/src/types only imports internal modules from packages/core/src/types", () => {
    const violations: Array<string> = []
    for (const [from, deps] of coreGraph) {
      if (!from.startsWith("packages/core/src/types/")) continue
      for (const to of deps) {
        if (!to.startsWith("packages/core/src/types/")) {
          violations.push(`${from} -> ${to}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  test("packages/core stays browser-safe and never imports src, desktop, runtime, or node built-ins", () => {
    const violations: Array<string> = []
    for (const filePath of collectTsFiles(CORE_ROOT)) {
      const content = readFileSync(filePath, "utf8")
      violations.push(...findCoreImportViolations(filePath, content))
    }
    expect(violations).toEqual([])
  })

  test("packages/core built-in check flags bare built-ins, node: built-ins, and @copilot-api/runtime", () => {
    const sampleFile = join(CORE_ROOT, "sample.ts")
    const violations = findCoreImportViolations(
      sampleFile,
      [
        'import path from "path"',
        'import { readFile } from "fs/promises"',
        'import { randomUUID } from "node:crypto"',
        'import { PATHS } from "@copilot-api/runtime/storage/paths"',
        'import { z } from "zod"',
        'import { isValidCostAmount } from "./currency"',
      ].join("\n"),
    )
    expect(violations).toEqual([
      "packages/core/src/sample.ts -> path",
      "packages/core/src/sample.ts -> fs/promises",
      "packages/core/src/sample.ts -> node:crypto",
      "packages/core/src/sample.ts -> @copilot-api/runtime/storage/paths",
    ])
  })

  test("cluster adapters depend on shared contracts, not on their hosts", () => {
    expect(
      findStronglyConnectedComponents(buildImportGraph(CLUSTER_ROOT)),
    ).toEqual([])
    const violations: Array<string> = []
    for (const path of collectTsFiles(CLUSTER_ROOT)) {
      for (const specifier of extractImportSpecifiers(
        readFileSync(path, "utf8"),
      )) {
        if (
          specifier.startsWith("~/")
          || specifier === "@copilot-api/runtime"
          || specifier.startsWith("@copilot-api/runtime/")
          || (specifier.startsWith(".")
            && !toRepoRelative(resolve(dirname(path), specifier)).startsWith(
              "packages/cluster/src/",
            ))
        )
          violations.push(`${toRepoRelative(path)} -> ${specifier}`)
      }
    }
    expect(violations).toEqual([])
  })

  test("packages/runtime has no circular dependencies", () => {
    expect(findStronglyConnectedComponents(runtimeGraph)).toEqual([])
  })

  test("packages/runtime never imports from src or desktop", () => {
    const violations: Array<string> = []
    for (const filePath of collectTsFiles(RUNTIME_ROOT)) {
      const from = toRepoRelative(filePath)
      const content = readFileSync(filePath, "utf8")
      for (const specifier of extractImportSpecifiers(content)) {
        if (specifier.startsWith("~/")) {
          violations.push(`${from} -> ${specifier}`)
          continue
        }
        if (specifier.startsWith(".")) {
          const target = toRepoRelative(resolve(dirname(filePath), specifier))
          if (!target.startsWith("packages/runtime/src/")) {
            violations.push(`${from} -> ${specifier}`)
          }
        }
      }
    }
    expect(violations).toEqual([])
  })

  test("desktop never imports from root src/ or root tests/ anywhere", () => {
    const violations: Array<string> = []
    for (const rootDir of [
      DESKTOP_SRC_ROOT,
      DESKTOP_SHARED_ROOT,
      DESKTOP_ELECTRON_ROOT,
      DESKTOP_TESTS_ROOT,
    ]) {
      for (const filePath of collectTsFiles(rootDir)) {
        const from = toRepoRelative(filePath)
        const content = readFileSync(filePath, "utf8")
        for (const specifier of extractImportSpecifiers(content)) {
          if (specifier.startsWith("~/")) {
            violations.push(`${from} -> ${specifier}`)
            continue
          }
          if (specifier.startsWith(".")) {
            const target = toRepoRelative(resolve(dirname(filePath), specifier))
            if (target.startsWith("src/") || target.startsWith("tests/")) {
              violations.push(`${from} -> ${specifier}`)
            }
          }
        }
      }
    }
    expect(violations).toEqual([])
  })

  test("desktop electron and desktop/shared never import from desktop/src, and desktop/shared never imports desktop/electron", () => {
    const violations: Array<string> = []
    for (const rootDir of [DESKTOP_ELECTRON_ROOT, DESKTOP_SHARED_ROOT]) {
      for (const filePath of collectTsFiles(rootDir)) {
        const from = toRepoRelative(filePath)
        const content = readFileSync(filePath, "utf8")
        for (const specifier of extractImportSpecifiers(content)) {
          if (specifier.startsWith(".")) {
            const target = toRepoRelative(resolve(dirname(filePath), specifier))
            if (
              target.startsWith("desktop/src/")
              || (rootDir === DESKTOP_SHARED_ROOT
                && target.startsWith("desktop/electron/"))
            ) {
              violations.push(`${from} -> ${specifier}`)
            }
          }
        }
      }
    }
    expect(violations).toEqual([])

    const desktopNodeTsconfig = JSON.parse(
      readFileSync(join(REPO_ROOT, "desktop/tsconfig.node.json"), "utf8"),
    ) as { include?: Array<string> }
    expect(desktopNodeTsconfig.include ?? []).not.toContain("src/**/*")
  })

  test("desktop renderer and desktop/shared never import runtime or cluster adapters", () => {
    const violations: Array<string> = []
    for (const rootDir of [DESKTOP_SRC_ROOT, DESKTOP_SHARED_ROOT]) {
      for (const filePath of collectTsFiles(rootDir)) {
        const from = toRepoRelative(filePath)
        const content = readFileSync(filePath, "utf8")
        for (const specifier of extractImportSpecifiers(content)) {
          if (
            specifier === "@copilot-api/cluster"
            || specifier.startsWith("@copilot-api/cluster/")
            || specifier === "@copilot-api/runtime"
            || specifier.startsWith("@copilot-api/runtime/")
          ) {
            violations.push(`${from} -> ${specifier}`)
          }
        }
      }
    }
    expect(violations).toEqual([])
  })

  test("src, tests, and desktop do not keep pure @copilot-api re-export shims", () => {
    const pureReexportPattern =
      /^export\s+(?:type\s+)?\*\s+from\s+["']@copilot-api\/[^"']+["'];?$/
    const violations: Array<string> = []
    for (const rootDir of [
      SRC_ROOT,
      TESTS_ROOT,
      DESKTOP_SRC_ROOT,
      DESKTOP_SHARED_ROOT,
      DESKTOP_ELECTRON_ROOT,
      DESKTOP_TESTS_ROOT,
    ]) {
      for (const filePath of collectTsFiles(rootDir)) {
        const nonEmptyLines = readFileSync(filePath, "utf8")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
        if (
          nonEmptyLines.length === 1
          && pureReexportPattern.test(nonEmptyLines[0])
        ) {
          violations.push(toRepoRelative(filePath))
        }
      }
    }
    expect(violations).toEqual([])
  })

  test("workspace package exports are all consumed inside the monorepo", () => {
    const importedSpecifiers = new Set<string>()
    for (const rootDir of [
      SRC_ROOT,
      TESTS_ROOT,
      CLUSTER_ROOT,
      CLUSTER_TESTS_ROOT,
      CORE_ROOT,
      CORE_TESTS_ROOT,
      RUNTIME_ROOT,
      RUNTIME_TESTS_ROOT,
      DESKTOP_SRC_ROOT,
      DESKTOP_SHARED_ROOT,
      DESKTOP_ELECTRON_ROOT,
      DESKTOP_TESTS_ROOT,
    ]) {
      for (const filePath of collectTsFiles(rootDir)) {
        for (const specifier of extractImportSpecifiers(
          readFileSync(filePath, "utf8"),
        )) {
          importedSpecifiers.add(specifier)
        }
      }
    }

    const unusedExports: Array<string> = []
    const packages = [
      ["packages/cluster/package.json", "@copilot-api/cluster"],
      ["packages/core/package.json", "@copilot-api/core"],
      ["packages/runtime/package.json", "@copilot-api/runtime"],
    ] as const
    for (const [packagePath, packageName] of packages) {
      const packageJson = JSON.parse(
        readFileSync(join(REPO_ROOT, packagePath), "utf8"),
      ) as { exports?: Record<string, string> }
      for (const subpath of Object.keys(packageJson.exports ?? {})) {
        const specifier = `${packageName}/${subpath.replace(/^\.\//, "")}`
        if (!importedSpecifiers.has(specifier)) {
          unusedExports.push(`${packageName}: ${subpath}`)
        }
      }
    }
    expect(unusedExports).toEqual([])
  })

  test("root and desktop packages stay version-aligned and share unified dependency pins", () => {
    const readPackageJson = (relPath: string) =>
      JSON.parse(readFileSync(join(REPO_ROOT, relPath), "utf8")) as {
        version?: string
        private?: boolean
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }

    const rootPkg = readPackageJson("package.json")
    const desktopPkg = readPackageJson("desktop/package.json")
    const clusterPkg = readPackageJson("packages/cluster/package.json")
    const corePkg = readPackageJson("packages/core/package.json")
    const runtimePkg = readPackageJson("packages/runtime/package.json")

    expect(rootPkg.version).toBeTruthy()
    expect(desktopPkg.version).toBe(rootPkg.version)
    expect(clusterPkg.private).toBe(true)
    expect(corePkg.private).toBe(true)
    expect(runtimePkg.private).toBe(true)

    const packages = [
      ["package.json", rootPkg],
      ["packages/cluster/package.json", clusterPkg],
      ["packages/core/package.json", corePkg],
      ["packages/runtime/package.json", runtimePkg],
      ["desktop/package.json", desktopPkg],
    ] as const
    const seenVersions = new Map<string, Map<string, Array<string>>>()

    for (const [pkgPath, pkg] of packages) {
      for (const field of ["dependencies", "devDependencies"] as const) {
        for (const [dep, version] of Object.entries(pkg[field] ?? {})) {
          let versions = seenVersions.get(dep)
          if (!versions) {
            versions = new Map()
            seenVersions.set(dep, versions)
          }
          const holders = versions.get(version) ?? []
          holders.push(`${pkgPath}:${field}`)
          versions.set(version, holders)
        }
      }
    }

    const mismatches: Array<string> = []
    for (const [dep, versions] of seenVersions) {
      if (versions.size > 1) {
        const detail = [...versions.entries()]
          .map(([ver, holders]) => `${ver} (${holders.join(", ")})`)
          .join(" vs ")
        mismatches.push(`${dep}: ${detail}`)
      }
    }
    expect(mismatches).toEqual([])
  })

  test("bump.config targets root and desktop package.json and adds bun.lock to updatedFiles", () => {
    expect(bumpConfig.files).toEqual([...RELEASE_VERSION_FILES])
    expect(typeof bumpConfig.execute).toBe("function")

    const execCalls: Array<{
      command: string
      args: Array<string>
      cwd: string
    }> = []
    runBunLockfileSync(REPO_ROOT, ((
      command: string,
      args: Array<string>,
      options: { cwd: string },
    ) => {
      execCalls.push({ command, args, cwd: options.cwd })
      return ""
    }) as unknown as typeof import("node:child_process").execFileSync)
    expect(execCalls).toEqual([
      {
        command: "bun",
        args: ["install", "--lockfile-only"],
        cwd: REPO_ROOT,
      },
    ])

    const invokedCwds: Array<string> = []
    const updates: Array<Array<string>> = []
    const state = { updatedFiles: ["package.json", "desktop/package.json"] }
    const operation = {
      options: { cwd: REPO_ROOT },
      state,
      update: (next: { updatedFiles: Array<string> }) => {
        state.updatedFiles = next.updatedFiles
        updates.push(next.updatedFiles)
      },
    }

    const customConfig = createBumpConfig((cwd) => invokedCwds.push(cwd))
    expect(typeof customConfig.execute).toBe("function")
    if (typeof customConfig.execute === "function") {
      void customConfig.execute(
        operation as unknown as Parameters<typeof customConfig.execute>[0],
      )
    }
    expect(invokedCwds).toEqual([REPO_ROOT])
    expect(state.updatedFiles).toEqual([
      "package.json",
      "desktop/package.json",
      "bun.lock",
    ])
    expect(updates).toHaveLength(1)

    // Calling again when bun.lock is already tracked does not duplicate it.
    syncWorkspaceLockfile(operation, (cwd) => invokedCwds.push(cwd))
    expect(invokedCwds).toEqual([REPO_ROOT, REPO_ROOT])
    expect(updates).toHaveLength(1)
  })
})
