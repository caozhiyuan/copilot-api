# Copilot Remote

[简体中文](https://github.com/caozhiyuan/copilot-api/blob/dev/packages/remote/README.zh-CN.md)

**Use Codex on your computer from your phone.** Continue conversations, watch live responses, approve tasks and run multiple projects from a browser, using your existing local Codex configuration and model provider. No separate ChatGPT account or gateway is required. Currently supports Codex only. If you have a ChatGPT account, you can also use [OpenAI's official Codex remote solution](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) where available and permitted.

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
   copilot-remote start
   ```

5. On your phone, open that same HTTPS URL, enter the Remote password and choose your project. Your API keys, files and Codex execution remain on the computer. No browser-side API key is needed.

Run Remote and Serve where the Tailscale daemon can reach the same `127.0.0.1` listener. If using WSL, ensure you are using the intended network environment. Use **Serve**, never Funnel or a public tunnel. Remote still requires its own password; it does not authenticate via forwarded identity headers. Only the local listener uses HTTP; the phone connects over HTTPS. Stop both processes (Ctrl+C in their terminals) when finished, and do not weaken Host or Origin checks to work around connection errors.

The `init` command is run once per installation. On later visits, repeat the Serve command and `copilot-remote start` (or `copilot-remote start --keep-awake` to inhibit automatic idle sleep while running, not to keep the display on).

### Continue a CLI conversation on your phone

If your Codex CLI already uses a local daemon (Codex 0.180+), run `copilot-remote start --shared-daemon` under the **same OS user and CODEX_HOME**. After a CLI turn finishes, open **History → Resume** on the phone, then continue the same conversation in the CLI after the Remote turn finishes. Use one writer at a time: an active external turn stays read-only. If both clients submit at the same instant, native Codex can steer the active turn. Answer CLI-originated approval prompts in the CLI. The daemon must already be running (`codex app-server daemon version`); Remote never starts, stops or falls back from it. Without the flag, Remote still starts its own isolated app-server. Native Windows and WSL are separate environments.

In shared mode, start or resume goals in the CLI. Remote can display goals and pause or clear them while the conversation is idle. Approval prompts for turns started by Remote time out after five minutes. Remote leaves CLI prompts to the CLI.

## Using Remote

- Register multiple directories with repeated `--project` flags, or opt in to `--import-codex-projects` to use existing trusted Codex projects. Imports are refreshed, and removed trust prevents new work. Projects constrain the UI, not Codex's OS sandbox.
- **Send / Steer:** Press Enter to send, Shift+Enter for a newline. Sending text while a turn runs steers that same turn; Stop interrupts it. Start or switch among up to four concurrent parent tasks. Native approvals and follow-up questions appear in the conversation.
- **History:** View saved messages from eligible conversations in the current project/provider, and use Refresh for updated saved progress. Resume the same native conversation after stopping work in the original client. Live external CLI/Desktop execution is not taken over; saved progress may lag and active-turn detection is not guaranteed. Archive removes a conversation from the active list without deleting its native history.
- **Goals:** Use `/goal` to set an objective, see Codex’s status and elapsed time, or pause, resume and clear it. Turn off Plan mode in **+** before starting or resuming a goal. Codex uses the selected model, reasoning effort and Fast setting for automatic continuation. Pausing the goal does not interrupt the current turn. Requires native goal support.
- **Tools:** Select models and reasoning effort from Codex, type `/` for `/skills` or `/goal` (`$` still opens skills directly), and open **+** for Plan, Fast, images (up to four, 8 MiB total) and Compact context. Plan must be turned off before asking Codex to implement. View verified subagent activity and Markdown, with code-copy buttons.
- **Reconnect:** Closing the browser or losing the network does not cancel tasks. Reconnect to the current state; task continuity is not guaranteed after stopping Remote itself. Sign out revokes all Remote browser sessions without stopping Codex tasks.

## Advanced: direct private HTTPS

Use this on an authorized private LAN, Tailscale IPv4 address, or corporate VPN. Corporate use requires explicit IT approval, an approved listener address and firewall rules. Keep network access private. The listener requires an explicit IPv4 (`127.0.0.1`, RFC 1918, or Tailscale `100.64.0.0/10`); public and wildcard bind addresses are rejected.

```sh
copilot-remote init --host 192.168.1.20 --project /path/to/project
copilot-remote start
```

Replace the IP and project path. The default port is 4151 (`--port` changes it). HTTPS initialization generates a private server CA and matching certificate locally without OpenSSL or WSL. Use the printed HTTPS URL, and transfer only the printed public server CA certificate (`ca.crt`) to the phone using a trusted method. Verify its SHA-256 certificate fingerprint before installing it as a trusted CA. On Android, use the system CA certificate installation menu; on iOS, install the certificate profile and enable trust for that root in Certificate Trust Settings. On desktop, use the current user's appropriate certificate store. Device policies may prohibit installation. Never ignore browser certificate warnings. Remove the CA from device trust stores when retiring the installation.

Supply `--cert /path/to/fullchain.pem --key /path/to/private-key.pem` instead to use your own valid server certificate. Use `--origin https://remote.example.test:4151` if accessing via a DNS name; the supplied certificate must match that browser hostname. The server private key must stay on the computer. To change certificate/endpoint settings, stop Remote and configure a separate data directory with `COPILOT_REMOTE_HOME`; initialization will not overwrite an existing installation.

### Optional client certificates (mTLS)

For stronger device authentication with direct HTTPS, add `--mtls` at initialization:

```sh
copilot-remote init --host 192.168.1.20 --project /path/to/project --mtls
copilot-remote start
```

Set a separate client certificate import password when prompted. Transfer the printed public server CA (`ca.crt`) and the password-protected `phone.p12` to your approved phone, trust the server CA and import `phone.p12` as a client identity through the device's certificate settings. Keep the PKCS#12 bundle and import password private; remove transfer copies after import. The device must present a valid client certificate during HTTPS negotiation **and** enter the Remote password. Never copy a server private key or CA signing key to the phone. To use your own client credentials (including with a custom server certificate), supply a dedicated client trust CA using `--client-ca /path/to/client-ca.pem` instead of `--mtls`.

mTLS requires HTTPS to terminate at Remote, not at Tailscale Serve or another HTTP reverse proxy. For an authorized TCP-only transport to a loopback listener, mTLS permits a distinct external `--origin`, including a different port, whose hostname/IP must match the server certificate. It cannot be combined with `--loopback-http`. A lost client credential requires revoking sessions and replacing the dedicated client CA and client credentials; individual certificate revocation is not provided.

### Other local and proxy access

For local-only browser development, use `--host 127.0.0.1 --loopback-http` without `--public-origin` and visit `http://127.0.0.1:4151`. Use a browser supporting Secure cookies on loopback. An authorized same-machine HTTPS reverse proxy may additionally use `--public-origin` as in the Tailscale example. Set exactly one HTTPS origin including its non-default port, if any; no path or trailing slash. The proxy must preserve Host and Origin, enforce TLS, connect to the loopback HTTP backend only, and restrict access to authorized clients. Never expose the HTTP listener. Sign in separately when switching between origins.

## Security and local configuration

- Remote is a single-operator coding tool, not a general-purpose remote terminal or multi-user server. Authenticated users can exercise Codex's actual execution permissions. Keep approved sandbox/approval settings and use the minimum permissions required. Remote does not auto-approve unsupported or credential-seeking requests.
- Remote uses password authentication, Secure/HttpOnly/SameSite=Strict session cookies, exact Host/Origin and CSRF checks. Sign out all sessions on device loss. Shell commands (including arguments and paths), search inputs and model responses can contain sensitive data; do not put secrets in prompts or command lines. Raw tool results and hidden reasoning are not exposed as tool summaries.
- Configuration, password hash, TLS material and a short thread index are private local data. Codex retains conversation history. Keep this data directory under your own user account; do not share it. Defaults: Windows `%LOCALAPPDATA%\copilot-remote`, macOS `~/Library/Application Support/copilot-remote`, Linux/WSL `${XDG_DATA_HOME:-$HOME/.local/share}/copilot-remote`. Override with `COPILOT_REMOTE_HOME`.
- Stop Remote before editing its configuration or changing its password (`copilot-remote passwd`). For automated local setup, `--password-stdin` accepts one line without exposing the password in arguments (two lines with `--mtls`: Remote password followed by the separate import password). Only remove a stale `remote.lock` after confirming Remote is not running.

## Source and release

```sh
bun install --frozen-lockfile
bun run --cwd packages/remote build
bun packages/remote/dist/cli.js --help
```

Remote is an independent npm package; the gateway, Docker, native and Desktop distributions do not include it. Maintainers publish it with the [Remote release workflow](https://github.com/caozhiyuan/copilot-api/blob/dev/.github/workflows/release-remote.yml) and a matching `remote-v<version>` tag. Stable tags publish to `latest`, prereleases to `beta`. Configure npm Trusted Publishing for `release-remote.yml` before publishing; no long-lived npm token is required. See the [Codex App Server protocol](https://developers.openai.com/codex/app-server) for native capabilities.
