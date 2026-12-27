import { $ } from "bun"

const sharedChanges =
  await $`git status --porcelain=v1 --untracked-files=all -- packages/ package.json bun.lock bunfig.toml tsconfig.json tests/setup.ts tests/run-changed-tests.ts`.text()
const args = process.argv.slice(2)

const testCommand =
  sharedChanges ?
    $`bun run test:full ${args}`
  : $`bun test --isolate --parallel=2 --changed tests packages/core/tests packages/cluster/tests packages/runtime/tests packages/remote/tests desktop/tests plugin ${args}`

process.exitCode = (await testCommand.nothrow()).exitCode
