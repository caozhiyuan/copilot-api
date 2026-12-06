# Desktop App Guidelines

Extends the repository root [`AGENTS.md`](../AGENTS.md) for the Electron + React app in `desktop/`.

## Project Layout

- `electron/`: main process (`main.ts`), preload (`preload.ts`), server lifecycle (`server-manager.ts`), and IPC handlers in `electron/ipc/` wired by `electron/ipc-handlers.ts`.
- `shared/`: dependency-free modules shared by main and renderer (`default-settings.ts`, `client-integrations.ts`, `server-logs.ts`).
- `src/`: React 18 + Tailwind CSS v4 renderer (`pages/`, `components/`, `hooks/`, `contexts/`, `lib/`, `locales/`, `types/ipc.ts`).
- `tests/`: Bun unit/DOM tests (`*.test.ts`) and `tests/helpers/dom.ts`; `assets/`, `build/`, and `scripts/` hold icons, packaging files, and `ensure-electron.mjs`.

## Commands

Run from `desktop/` (or `bun run --cwd desktop <script>` from root):

- `bun run build:server` / `bun run dev`: bundle gateway into `../dist/` / start `electron-vite dev`.
- `bun run build` / `bun run typecheck`: build `out/` / typecheck `tsconfig.node.json` and `tsconfig.web.json`.
- `bun run lint` / `bun run lint:fix`: desktop ESLint + embedded Prettier (`bunx eslint --cache --fix <files>` for specific files; never run standalone `prettier`).
- `bun test tests/<file>.test.ts` / `bun run test`: run desktop tests (redirect output to a temp log file per root rules).
- `bun run package` (`package:mac`, `package:win`, `package:linux`): build server + app and package into `release/`.

## Conventions

- **IPC**: Keep main handlers (`electron/ipc/*.ts`, or `electron/main.ts` for `update:*`), `electron/preload.ts` (`electronAPI`, returning `ipcRenderer.off` cleanups), and `src/types/ipc.ts` in sync.
- **Imports & TS**: `desktop/` is a Bun workspace member sharing the root `bun.lock` (`bunfig.toml` `linker = "isolated"`). Never import root `../src/...` or `~/*` from anywhere in `desktop/`: renderer (`src/`) and `shared/` import browser-safe shared code from `@copilot-api/core/*`, and `electron/` / `tests/` import shared Node modules from `@copilot-api/runtime/*` or `@copilot-api/core/*`. `tsconfig.node.json` and `tsconfig.web.json` cover desktop-only directories with globs.
- **Settings & Reload**: Persist desktop settings via `runSettingsTransaction` (`electron/settings-transaction.ts`) and reload running servers via `saveAndRefreshConfig`.
- **Theme & i18n**: Use the semantic tokens in `src/index.css` (`.dark` class) and keep `src/locales/en.ts` and `zh.ts` in parity (`useLanguage().t` in renderer, `tMain` in main).
- **Platform & Packaging**: Keep `koffi` lazy-loaded (`electron/windows-environment.ts`) and unpacked (`asarUnpack`); resolve packaged files via `app.isPackaged ? process.resourcesPath : ...` matching `build.extraResources`.

## Verification & Security

- For React UI tests, use `createTestDom()` (`tests/helpers/dom.ts`), stub `window.electronAPI`, wrap interactions in `act(...)`, and call `cleanup()` in `afterEach`.
- Run targeted tests, `bun run typecheck`, `bun run lint`, and `bun run build` after code changes; verify light/dark themes and `en`/`zh` locales for UI changes.
- Preserve `contextIsolation: true`, `nodeIntegration: false`, narrow `contextBridge` APIs, main-process IPC input validation, and proxy/TLS handling (`electron-proxy.ts`, `bindElectronFetch`).
