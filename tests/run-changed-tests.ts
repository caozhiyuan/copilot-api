import { $ } from "bun"

const runtimeChanges =
  await $`git status --porcelain=v1 --untracked-files=all -- packages/runtime/`.text()
const args = process.argv.slice(2)

const testCommand =
  runtimeChanges ?
    $`bun run test:full ${args}`
  : $`bun test --isolate --parallel=2 --changed tests desktop/tests plugin ${args}`

process.exitCode = (await testCommand.nothrow()).exitCode
