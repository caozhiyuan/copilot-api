import { execFileSync } from "node:child_process"
import { defineConfig } from "bumpp"

export const RELEASE_VERSION_FILES = [
  "package.json",
  "desktop/package.json",
] as const

export interface BumpOperationLike {
  options: { cwd: string }
  state: { updatedFiles: Array<string> }
  update: (state: { updatedFiles: Array<string> }) => unknown
}

export function runBunLockfileSync(
  cwd: string,
  exec: typeof execFileSync = execFileSync,
): void {
  exec("bun", ["install", "--lockfile-only"], {
    cwd,
    stdio: "inherit",
  })
}

export function syncWorkspaceLockfile(
  operation: BumpOperationLike,
  syncLockfile: (cwd: string) => void = runBunLockfileSync,
): void {
  syncLockfile(operation.options.cwd)
  if (!operation.state.updatedFiles.includes("bun.lock")) {
    operation.update({
      updatedFiles: [...operation.state.updatedFiles, "bun.lock"],
    })
  }
}

export function createBumpConfig(
  syncLockfile: (cwd: string) => void = runBunLockfileSync,
) {
  return defineConfig({
    files: [...RELEASE_VERSION_FILES],
    execute: (operation) => {
      syncWorkspaceLockfile(operation, syncLockfile)
    },
  })
}

export default createBumpConfig()
