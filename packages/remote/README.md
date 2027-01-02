# Copilot Remote

[简体中文](https://github.com/caozhiyuan/copilot-api/blob/dev/packages/remote/README.zh-CN.md)

**Use Codex on your computer from your phone.** Continue conversations, watch live responses, approve tasks and run multiple projects from a browser, using your existing local Codex configuration and model provider. No separate ChatGPT account or gateway is required. Currently supports Codex only. If you have a ChatGPT account, try [OpenAI’s official Codex mobile experience](https://learn.chatgpt.com/docs/mobile) first when available.

<a id="mobile-demo"></a>

Mobile demo (41 seconds, simulated Codex session):

https://github.com/user-attachments/assets/8c1a8851-c362-42cf-a008-91a5a9d98f57

## Requirements

- [Bun](https://bun.sh/) 1.5.0+ (Remote runs on Bun, not Node.js).
- Working [Codex CLI](https://developers.openai.com/codex/cli) with App Server support (target 0.180.x). Configure and test your provider on the computer first.
- Run Remote under the same non-administrator user and OS environment as Codex. Use `--codex <absolute-executable-path>` if the real Codex executable is not on PATH (for example, if Windows resolves a batch shim).

<a id="tailscale-quick-start"></a>

## Quick start: Tailscale (recommended for personal devices)

No manually generated or installed certificates, public IP, or router port forwarding. Tailscale Serve provides HTTPS on your own machine; access stays within your private tailnet.

1. Install [Tailscale](https://tailscale.com/download) on your computer and phone, sign into the same personal tailnet, and restrict access to your trusted devices. Keep MFA enabled. Connect both devices; on Android, you may need to disconnect another VPN first.
2. On your computer, install Remote:

   ```sh
   bun install -g @jeffreycao/copilot-remote
   ```

3. In a terminal on the computer, start [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve). Follow its prompts to enable HTTPS if needed, and copy the `https://...ts.net` URL it prints. Leave this terminal running.

   ```sh
   tailscale serve http://127.0.0.1:4151
   ```

4. Open another terminal. Replace the example URL with the exact HTTPS origin from step 3 (no trailing slash), and the project path with your actual project directory. Set a unique Remote password when prompted (12 or more characters, no whitespace, at most 1024 bytes).

   ```sh
   copilot-remote init --host 127.0.0.1 --loopback-http --public-origin https://my-pc.example.ts.net --project /path/to/project
   codex app-server daemon start
   copilot-remote start --shared-daemon --keep-awake
   ```

   `--shared-daemon` connects Remote to the same daemon as your Codex CLI so you can take over a running task from your phone. `--keep-awake` asks the system to prevent idle sleep while Remote runs. The display can still turn off.

5. On your phone, open that same HTTPS URL, enter the Remote password and choose your project. Codex runs on the computer. No browser-side API key is needed.

Run Remote and Serve where the Tailscale daemon can reach the same `127.0.0.1` listener. If using WSL, ensure you are using the intended network environment. Use **Serve**, never Funnel or a public tunnel. Remote still requires its own password; it does not authenticate via forwarded identity headers. Only the local listener uses HTTP; the phone connects over HTTPS. Stop both processes (Ctrl+C in their terminals) when finished, and do not weaken Host or Origin checks to work around connection errors.

Run `init` once per installation. Next time, repeat the Serve command in step 3 and the last two commands in step 4. If the Codex daemon is already running, `codex app-server daemon start` reuses it.

To install Remote on your phone, open its trusted HTTPS URL in Android Chrome/Edge and use **Install app** or **Add to Home screen**; on iOS use Safari’s Share → **Add to Home Screen**. The CA icon opens Remote in its own window when the browser supports standalone mode. A service worker caches only versioned public JavaScript, CSS and icons; login, conversations, streams and file previews always require the live authenticated connection. Remote does not support offline conversation access. Installation and service workers require a secure context (trust the private CA first if using a self-signed certificate); browser/device policies may affect the install option.

### Continue a CLI conversation on your phone

Run Remote and Codex CLI (0.180+) with the same OS user and `CODEX_HOME`, connected to the same daemon. Native Windows and WSL use separate environments. Check the daemon with `codex app-server daemon version`. Remote itself never starts or stops it.

To run tasks independently on your phone, skip the daemon command and use `copilot-remote start --keep-awake`. This starts an isolated app-server and cannot take over an active CLI task. In either mode, omit `--keep-awake` to keep your usual sleep settings.

Open **History → Resume** to follow a running conversation read-only. **Take control** enables Stop, text steering and supported manual approvals for that turn only. The CLI stays connected. Use one writer at a time. Remote never automatically answers a taken-over prompt. Handle unsupported or missing prompts in the CLI.

Start or resume a goal from the phone to manage its automatic turns until it pauses, ends, changes or Remote restarts. Browser reconnects retain control. While a goal runs, avoid sending CLI input on its thread because the daemon does not identify the client behind each automatic turn.

In both modes, Remote hides Stop and blocks interruption during context compaction. Controls return when compaction finishes.

## Using Remote

- Register multiple directories with repeated `--project` flags, or opt in to `--import-codex-projects` to use existing trusted Codex projects. Imports are refreshed, and removed trust prevents new work. Projects constrain the UI, not Codex's OS sandbox.
- **Send / Steer:** Press Enter to send, Shift+Enter for a newline. Sending text while a turn runs steers that same turn; Stop interrupts it. Start or switch among up to four concurrent parent tasks. Native approvals and follow-up questions appear in the conversation.
- **History:** View saved messages from eligible conversations in the current project/provider, and use Refresh for updated saved progress. In isolated mode, stop work in the original client before resuming. Saved progress may lag. In Recents, open the conversation menu with the **…** button on desktop or long-press a row on the phone. Pin or unpin a conversation to keep important work at the top. **Remove from recents** only removes the Remote entry; use History to resume it. **Archive conversation** also archives it in Codex without deleting native history. Running conversations and active goals can be pinned, but cannot be removed or archived.
- **Ask Codex about other tasks:** On Codex 0.180+, new Remote conversations and unloaded conversations resumed through Remote can use the native `mcp__codex_tui__list_threads` and `mcp__codex_tui__read_thread` tools. Ask for recent tasks or to summarize a previous conversation without opening History. The embedded authenticated loopback MCP transport needs no extra installation or global Codex configuration. Only unarchived conversations of the same authorized project and provider, filtered by Codex’s native current-account rules (API-key mode does not impose an account filter), are eligible; results are bounded and omit raw tool output and attachment data. The list stays root-only; `read_thread` can also read a known spawned subagent ID if its complete parent chain (up to eight parent links) is eligible under the same rules. An already-loaded shared daemon conversation retains its original tool configuration; Remote does not replace a native TUI MCP server or authorize another client’s turn through its own endpoint. Independent mode can see only the progress saved by other clients. The returned conversation text can still contain sensitive information. The bearer credential is held in native thread-scoped MCP configuration and may remain in local Codex state; Remote persists only its hash and listening port. Protect the local Codex and Remote data directories. Keep Remote’s private data directory and its task-tools port file intact across restarts; shared mode refuses to start if a previously registered endpoint cannot be restored.
- **Goals:** Use `/goal` to set an objective, see Codex’s status and elapsed time, or pause, resume and clear it. Turn off Plan mode in **+** before starting or resuming a goal. Codex uses the selected model, reasoning effort and Fast setting for automatic continuation. Pausing a goal does not interrupt its current turn; Stop pauses a phone-managed goal before interrupting it. Requires native goal support.
- **Tools:** Select models and reasoning effort from Codex, type `/` for `/skills` or `/goal` (`$` still opens skills directly), and open **+** for Plan, Fast, images (up to four, 8 MiB total) and Compact context. Plan must be turned off before asking Codex to implement. View verified subagent activity and Markdown, with code-copy buttons.
- **Preview files** by tapping an explicit Markdown file link, local image link, or Codex file citation in an assistant reply. Complete local absolute paths in assistant prose or inline code also work; relative paths still require explicit references. Fenced code never creates file links. The read-only viewer loads the current file from the host, resolving relative paths from the project root. View PNG, JPEG, GIF and WebP images up to 8 MiB at actual size or fit to screen. Common UTF-8 source files, Markdown and logs up to 512 KiB support line references such as `src/app.ts:42` and `src/app.ts#L42`. Only files explicitly referenced by an assistant message in the authorized conversation can be previewed. File contents are sent to the browser on demand; only register projects whose contents you trust the browser to receive.
- **Temporary files** outside the project and **generated images** in Codex's state directory require an explicit path in the corresponding assistant message. Supported locations include `%TEMP%` and `%TMP%` on Windows, `/tmp` and `$TMPDIR` on macOS and Linux, and images in `~/.codex/generated_images/` or a custom `$CODEX_HOME/generated_images/`. Other Codex state files stay private even in registered projects. Native image generation reports its progress and offers a preview when Codex provides a saved image path. Previews read the current file and cannot recover deleted temporary files.
- **View changes:** As soon as Codex reports a diff, the file and line counts update below the latest message. Tap the counts to load the read-only diff. If more edits arrive while you read, tap **Refresh** to see them. After the turn ends, recent diffs stay available under their statuses while the messages remain in the loaded transcript, until the per-conversation memory budget evicts the oldest entries first. Diffs may contain sensitive data and are kept in memory only (up to 256 KiB and 5,000 lines each, and 1 MiB total per loaded conversation). History cannot recover missed updates or diffs from before a restart.
- **Reconnect:** Closing the browser or losing the network does not cancel tasks. Reconnect to the current state; task continuity is not guaranteed after stopping Remote itself. Sign out revokes all Remote browser sessions without stopping Codex tasks.

## Advanced: direct private HTTPS

Use this on an authorized private LAN, Tailscale IPv4 address, or corporate VPN. Corporate use requires explicit IT approval, an approved listener address and firewall rules. Keep network access private. The listener requires an explicit IPv4 (`127.0.0.1`, RFC 1918, or Tailscale `100.64.0.0/10`); public and wildcard bind addresses are rejected.

```sh
copilot-remote init --host 192.168.1.20 --project /path/to/project
codex app-server daemon start
copilot-remote start --shared-daemon --keep-awake
```

Replace the IP and project path. The default port is 4151 (`--port` changes it). HTTPS initialization generates a private server CA and matching certificate locally without OpenSSL or WSL. Use the printed HTTPS URL, and transfer only the printed public server CA certificate (`ca.crt`) to the phone using a trusted method. Verify its SHA-256 certificate fingerprint before installing it as a trusted CA. On Android, use the system CA certificate installation menu; on iOS, install the certificate profile and enable trust for that root in Certificate Trust Settings. On desktop, use the current user's appropriate certificate store. Device policies may prohibit installation. Never ignore browser certificate warnings. Remove the CA from device trust stores when retiring the installation.

Supply `--cert /path/to/fullchain.pem --key /path/to/private-key.pem` instead to use your own valid server certificate. Use `--origin https://remote.example.test:4151` if accessing via a DNS name; the supplied certificate must match that browser hostname. The server private key must stay on the computer. To change certificate/endpoint settings, stop Remote and configure a separate data directory with `COPILOT_REMOTE_HOME`; initialization will not overwrite an existing installation.

### Optional client certificates (mTLS)

For stronger device authentication with direct HTTPS, add `--mtls` at initialization:

```sh
copilot-remote init --host 192.168.1.20 --project /path/to/project --mtls
codex app-server daemon start
copilot-remote start --shared-daemon --keep-awake
```

Set a separate client certificate import password when prompted. Transfer the printed public server CA (`ca.crt`) and the password-protected `phone.p12` to your approved phone, trust the server CA and import `phone.p12` as a client identity through the device's certificate settings. Keep the PKCS#12 bundle and import password private; remove transfer copies after import. The device must present a valid client certificate during HTTPS negotiation **and** enter the Remote password. Never copy a server private key or CA signing key to the phone. To use your own client credentials (including with a custom server certificate), supply a dedicated client trust CA using `--client-ca /path/to/client-ca.pem` instead of `--mtls`.

mTLS requires HTTPS to terminate at Remote, not at Tailscale Serve or another HTTP reverse proxy. For an authorized TCP-only transport to a loopback listener, mTLS permits a distinct external `--origin`, including a different port, whose hostname/IP must match the server certificate. It cannot be combined with `--loopback-http`. A lost client credential requires revoking sessions and replacing the dedicated client CA and client credentials; individual certificate revocation is not provided.

### Other local and proxy access

For local-only browser development, use `--host 127.0.0.1 --loopback-http` without `--public-origin` and visit `http://127.0.0.1:4151`. Use a browser supporting Secure cookies on loopback. An authorized same-machine HTTPS reverse proxy may additionally use `--public-origin` as in the Tailscale example. Set exactly one HTTPS origin including its non-default port, if any; no path or trailing slash. The proxy must preserve Host and Origin, enforce TLS, connect to the loopback HTTP backend only, and restrict access to authorized clients. Never expose the HTTP listener. Sign in separately when switching between origins.

## Security and local configuration

See [Privacy & Security](https://caozhiyuan.github.io/copilot-api/privacy/#remote) for remote access, cleanup and private vulnerability reporting.

- Remote is a single-operator coding tool, not a general-purpose remote terminal or multi-user server. Authenticated users can exercise Codex's actual execution permissions. Keep approved sandbox/approval settings and use the minimum permissions required. Remote does not auto-approve unsupported or credential-seeking requests.
- Remote uses password authentication, Secure/HttpOnly/SameSite=Strict session cookies, exact Host/Origin and CSRF checks. Sign out all sessions on device loss. Shell commands (including arguments and paths), search inputs and model responses can contain sensitive data; do not put secrets in prompts or command lines. Raw tool results and hidden reasoning are not exposed as tool summaries.
- Configuration, password hash, TLS material and a short thread index are private local data. Codex retains conversation history. Keep this data directory under your own user account; do not share it. Defaults: Windows `%LOCALAPPDATA%\copilot-remote`, macOS `~/Library/Application Support/copilot-remote`, Linux/WSL `${XDG_DATA_HOME:-$HOME/.local/share}/copilot-remote`. Override with `COPILOT_REMOTE_HOME`.
- Stop Remote before editing its configuration or changing its password (`copilot-remote passwd`). For automated local setup, `--password-stdin` accepts one line without exposing the password in arguments (two lines with `--mtls`: Remote password followed by the separate import password). Only remove a stale `remote.lock` after confirming Remote is not running.

## Source and release

```sh
bun install --frozen-lockfile
bun run remote --help
```

Remote is an independent npm package; the gateway, Docker, native and Desktop distributions do not include it. Maintainers publish it with the [Remote release workflow](https://github.com/caozhiyuan/copilot-api/blob/dev/.github/workflows/release-remote.yml) and a matching `remote-v<version>` tag. Stable tags publish to `latest`, prereleases to `beta`. Configure npm Trusted Publishing for `release-remote.yml` before publishing; no long-lived npm token is required. See the [Codex App Server protocol](https://developers.openai.com/codex/app-server) for native capabilities.
