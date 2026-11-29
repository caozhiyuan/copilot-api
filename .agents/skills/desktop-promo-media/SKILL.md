---
name: desktop-promo-media
description: Generate or refresh Copilot API promotional media from a running local Desktop/gateway instance — including a 1280x640 GitHub Social Preview PNG (from docs/hero/copilot-api-hero.svg) and a ~30s sanitized 1280x720 H.264 Desktop demo MP4 (light or dark theme, English or Chinese). Use whenever preparing release showcases for GitHub README, X, Reddit, Linux.do, or V2EX.
---

# Desktop Promo Media

Generate release-ready promotional assets locally without committing large binaries or exposing credentials:

1. **GitHub Social Preview PNG (`1280x640`)** rendered cleanly from `docs/hero/copilot-api-hero.svg` via the workspace Electron runtime.
2. **Desktop Demo Video (`1280x720`, 30fps, H.264 `yuv420p`, `+faststart`)** captured offscreen from the built Desktop renderer (`desktop/out/renderer`) using sanitized read-only data from the running local gateway.

## Prerequisites

- Build the Desktop renderer if `desktop/out/renderer/index.html` is missing or outdated:
  ```sh
  bun run --cwd desktop build
  ```
- Start the local gateway (or open Copilot API Desktop with the server running on its configured port, default `4141`).
- Ensure `ffmpeg` is available on `PATH` (or pass `--ffmpeg <path-to-ffmpeg>`). If `ffmpeg` is not installed globally, install `ffmpeg-static` into a temporary directory outside the repository and pass its binary path via `--ffmpeg`.

## Commands

Run from the repository root:

### 1. Export GitHub Social Preview PNG (`1280x640`)

```sh
bun run .agents/skills/desktop-promo-media/scripts/render-social-preview.mjs \
  --out /tmp/copilot-api-social-preview.png
```

Options:
- `--svg <path>`: Source SVG (default: `docs/hero/copilot-api-hero.svg`)
- `--out <path>`: Output PNG path (default: `<os.tmpdir>/copilot-api-promo/copilot-api-social-preview.png`)
- `--width <px>` / `--height <px>`: Output dimensions (default: `1280` x `640`)

### 2. Record Sanitized Desktop Demo Video (`1280x720` MP4)

```sh
bun run .agents/skills/desktop-promo-media/scripts/record-desktop-demo.mjs \
  --theme light \
  --lang en \
  --out /tmp/copilot-api-demo.mp4
```

Options:
- `--theme light|dark`: Desktop UI theme (default: `light`)
- `--lang en|zh`: UI language and overlay captions (default: `en`)
- `--port <number>`: Override local gateway port (defaults to `lastPort` in `~/.local/share/copilot-api/desktop-config.json` or `4141`)
- `--ffmpeg <path>`: Explicit path to `ffmpeg` executable (defaults to `ffmpeg` on `PATH`)
- `--out <path>`: Output MP4 path (default: `<os.tmpdir>/copilot-api-promo/copilot-api-demo.mp4`)

## Security & Masking Rules

The collector script automatically sanitizes live data in a temporary file (deleted on exit):
- Gateway client keys, admin keys, and provider API keys are masked (`********` / `••••••••••••••••`) with no visible prefix or suffix.
- Auth header on Dashboard is masked (`x-api-key: ********`).
- Local user home directory paths and OS usernames in client integration states are replaced with `~` / `user`.
- Request/trace/session identifiers in token-usage events are replaced with synthetic labels.

Never commit generated `.mp4` files or raw live snapshots into the Git repository.

## Verify Before Publishing

1. Open the exported Social Preview PNG and confirm `1280x640` framing and crisp text.
2. Extract spot-check frames across scenes (Dashboard, Client integrations, Token usage 30-day chart, Subscriptions, API Keys, Create, and Outro) using `ffmpeg -ss <sec> -i <mp4> -frames:v 1 <frame.png>`:
   - Confirm every tab loaded real data (no error boundary or empty failure banners).
   - Confirm API keys, auth headers, emails, and local paths are masked.
   - Confirm `git status` shows no untracked binaries or temporary data inside the repository.

## Where to Use the Outputs

- **GitHub Social Preview**: Upload the `1280x640` PNG manually in repository `Settings -> General -> Social preview`.
- **GitHub README video**: Drag the `.mp4` into the GitHub web editor to generate a hosted `github.com/user-attachments/assets/...` player link rather than committing the binary.
- **X / Reddit / Communities**: Upload the `.mp4` directly as a native video post (compatible with X, Reddit, Linux.do, and V2EX).
