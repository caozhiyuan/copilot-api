import { $ } from "bun"

const workspacePackageChanges =
  await $`git status --porcelain=v1 --untracked-files=all -- packages/`.text()
const args = process.argv.slice(2)

const testCommand =
  workspacePackageChanges ?
    $`bun run test:full ${args}`
  : $`bun test --isolate --parallel=2 --changed tests packages/core/tests packages/cluster/tests packages/runtime/tests desktop/tests plugin ${args}`

process.exitCode = (await testCommand.nothrow()).exitCode
