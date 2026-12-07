import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, join, relative, resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dir, "..")
const SRC_ROOT = join(REPO_ROOT, "src")
const TESTS_ROOT = join(REPO_ROOT, "tests")
const CORE_ROOT = join(REPO_ROOT, "packages/core/src")
const RUNTIME_ROOT = join(REPO_ROOT, "packages/runtime/src")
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

  test("desktop renderer and desktop/shared never import @copilot-api/runtime", () => {
    const violations: Array<string> = []
    for (const rootDir of [DESKTOP_SRC_ROOT, DESKTOP_SHARED_ROOT]) {
      for (const filePath of collectTsFiles(rootDir)) {
        const from = toRepoRelative(filePath)
        const content = readFileSync(filePath, "utf8")
        for (const specifier of extractImportSpecifiers(content)) {
          if (
            specifier === "@copilot-api/runtime"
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
})
