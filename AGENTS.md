# Repository Guidelines

## Project Layout

- `src/`: Bun/TypeScript API gateway; `routes/` handles HTTP endpoints, `services/` integrates providers, `lib/` holds shared logic, and `lib/types/` defines OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages contracts.
- `tests/`: gateway tests named after the features they cover; `desktop/src/`: shared desktop and Web Console UI; `docs/`: documentation and screenshots; `plugin/`: plugin scripts.
- `packages/core/`: private `@copilot-api/core` workspace package holding browser-safe contract types, config validation, and client presets shared by the gateway and desktop app, with its own `tsconfig.json` and `tests/`.
- `packages/cluster/`: private Node/Bun adapters for PostgreSQL and Redis. Import through package subpaths. Keep backend selection in the host and use shared contracts from core; cluster must not depend on runtime or the gateway. Only the `-native-cluster` Docker image and explicit `bun run build:native:cluster` binary enable shared backends in distributions. Source checkouts retain cluster support for development and migration tooling.
- `packages/runtime/`: private `@copilot-api/runtime` workspace package holding Node-side config, auth/OAuth, catalog, storage, and host utilities shared by the gateway and Electron main process, with its own `tsconfig.json` and `tests/`.
- `packages/remote/`: independent Codex Remote CLI and browser UI workspace with its own build, tests, and typecheck; do not include Remote in gateway or desktop distributions.
- `desktop/`: Electron app workspace package (`copilot-api-desktop`, managed by the root `bun.lock` with `bunfig.toml` isolated linking) with its own ESLint/TypeScript configs; root ESLint excludes both `desktop/` and `plugin/`.

## Commands

Run from the repository root unless noted:

- `bun run dev` / `bun run start`: watch / production API entrypoint, with system CA enabled.
- `bun run build`: package build; `bun run build:desktop`: desktop server bundle.
- `bun run typecheck` / `bun run lint`: gateway type checks and lint with Bun 1.5+.
- `bun run typecheck:all` / `bun run lint:all`: gateway, workspace package (including Remote), and desktop checks.
- `bun run test:packages`: run the core, cluster, and runtime tests; use e.g. `bun run --cwd packages/cluster test` for one package.
- Run a specific test file with `bun test --isolate tests/provider-resolver.test.ts`. Use an explicit path for tests that read changed files at runtime or launch them as subprocesses.
- Run tests affected by uncommitted changes with `bun run test:changed`. Changes in `packages/`, shared root package/config files, or test runner/preload files run the full suite because Bun's changed-test selection can miss workspace imports and shared configuration.
- Run the full gateway, workspace package, desktop, and plugin test suite with `bun run test:full`.
- `bun run test:remote` / `bun run typecheck:remote` / `bun run build:remote`: independent Remote checks and package build.
- `bun run --cwd desktop test`: desktop tests; `bun run --cwd desktop build`: Electron app build.

## Code Style

- Use ES modules, strict TypeScript, and `~/*` imports within `src/`; avoid `any` and derive request/response fields from actual contract types.
- Use `camelCase` for variables/functions, `PascalCase` for types/classes, and descriptive filenames such as `responses-stream-translation.ts`.
- Format gateway files with `bun run lint --fix <files>`; use the desktop package's lint configuration for desktop files.
- ESLint embeds Prettier options, including `semi: false`; do not run standalone `prettier` or `bunx prettier`.

## Minimal Change Principle

When adding new features or modifying existing ones, make only the changes necessary to meet the current requirements.

## Verification

- Use Bun tests named `*.test.ts` in `tests/`, `packages/*/tests/`, or `desktop/tests/`, matching the affected package.
- Use the test scripts above or pass explicit test files or directories to `bun test`. Redirect stdout and stderr to a temporary log file. Inspect and report only the result summary, relevant failures, and changed-code coverage.
- Changed code must reach at least 80% unit test coverage; use `bun test --coverage <test-files>` to inspect coverage.
- Test affected request translation, providers, auth, config, and streaming edge cases; run the relevant tests, lint, and typecheck for code changes, expanding validation for shared behavior.
- For documentation-only changes, verify referenced paths/commands and inspect the diff; application tests are unnecessary.

## Security

Never commit tokens, local credentials, or generated secrets; carefully check auth, proxy, TLS, and token refresh changes, especially in `src/lib/`, `src/auth.ts`, and `packages/runtime/src/auth/github/`.

## Commits and Pull Requests

Use short, imperative Conventional Commit subjects such as `feat: support custom provider auth flow`; PRs should describe the resulting behavior, link relevant issues, list checks and results, and include screenshots for desktop/UI changes.
