# Copilot Remote

A small, independent browser client for a local Codex App Server. It is intended for a single trusted operator on a personal computer or an **IT-authorized** corporate network. This package does not run an AI gateway or a public relay, or require a ChatGPT account for remote access.

## Requirements

- [Bun](https://bun.sh/) 1.5.0 or later (see the package's `engines`). Remote runs on Bun, not Node.js.
- A working local Codex CLI with App Server support (target: Codex CLI 0.180.x). Configure and test Codex on the host first, using your existing API key/custom provider and your approved sandbox/approval settings.
- The actual native Codex executable must be accessible to the host process. If Windows resolves `codex` to a batch shim rather than the executable, use `--codex C:\path\to\codex.exe`.
- Run Remote as the same **non-administrator** user and in the same OS environment as Codex. For WSL, run Remote and Codex inside WSL.

## Build and run

From this repository:

```sh
bun install --frozen-lockfile
bun run --cwd packages/remote build
bun packages/remote/dist/cli.js init --project /path/to/project
bun packages/remote/dist/cli.js start
```

Once the independent npm package has been published, the equivalent commands are:

```sh
bun install -g @jeffreycao/copilot-remote
copilot-remote init --project /path/to/project
copilot-remote start
```

Open **http://127.0.0.1:4747** on the same computer, enter the independent Remote password (at least 12 characters; use a long unique password), choose a registered project and start a conversation. No browser-side API key is needed. Use multiple `--project` flags to register more directories. Models and reasoning efforts come from the host's Codex model catalog. Mobile and desktop browsers share one active conversation; only one turn runs at a time.

The CLI prompts locally without echoing the password. `--password-stdin` accepts one line from an authorized local secret manager or pipe; do not put the password in a shell argument, source file, or browser configuration.

## Private configuration

Configuration and a Remote-owned thread index are stored below a **separate** local data directory:

- Windows: `%LOCALAPPDATA%\copilot-remote`
- macOS: `~/Library/Application Support/copilot-remote`
- Linux/WSL: `${XDG_DATA_HOME:-$HOME/.local/share}/copilot-remote`
- Override locally with `COPILOT_REMOTE_HOME`.

`config.json` stores the port, expected browser origin, Codex executable and local project registrations, plus a salted scrypt password hash (never the plaintext password). The thread index contains thread IDs, project mappings and short titles. Conversation history remains in Codex's existing local storage.

Stop Remote before editing this configuration or rotating the password with `copilot-remote passwd`. Keep project IDs stable; paths must resolve to the registered directories. Do not share this data directory with another user. On Unix files are created with restrictive permissions; on Windows keep the directory under your own user profile with suitable ACLs. After an unclean shutdown, remove `remote.lock` **only after confirming that no Remote process is running**.

## Personal devices: access through Tailscale Serve

For a personal computer, [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) provides a private HTTPS entry point without exposing the Remote port to the internet.

1. Install Tailscale on your computer and phone (including Windows and Android) and sign in with the same personal account. Enable MFA on the identity provider and approve only your own devices.
2. On the computer, open PowerShell (Administrator if required by your Windows installation; run only Tailscale there, **not** Codex or Remote as administrator). Configure Serve to forward to the loopback backend:

   ```powershell
   tailscale serve --bg http://127.0.0.1:4747
   tailscale serve status
   ```

   Follow the official prompt to enable tailnet HTTPS if needed. Copy the exact HTTPS URL shown by Serve, for example `https://home-pc.example-tailnet.ts.net`. Serve must run where it can reach Remote at the specified loopback address; if Codex/Remote runs in WSL, verify that loopback access from the Tailscale host works first or run Tailscale in the same approved environment.
3. Set that exact HTTPS origin when initializing Remote (use your actual project and URL):

   ```powershell
   copilot-remote init --project "D:\path\to\project" --origin https://home-pc.example-tailnet.ts.net
   copilot-remote start
   ```

   If Remote was already initialized, stop it, change only `origin` in its local `config.json` as described above, and restart; keep the existing password and project registrations. With this origin configured, use the HTTPS URL in both phone and computer browsers. Plain loopback HTTP remains the backend transport, not a second browser origin. Tailscale Serve's HTTP reverse proxy preserves the incoming Host; the browser Origin is checked by Remote. Do not disable either check or use forwarded identity headers as a login substitute.
4. Connect the phone to Tailscale, open the HTTPS URL, and enter the separate Remote password. The Codex process, project files and API key remain on your computer.

Limit access with [Tailscale grants](https://tailscale.com/docs/features/access-control/grants) to your approved phone/device and the computer's HTTPS port (TCP 443 by default); review any existing broad grants or ACLs, as additional allow rules do not override them. No exit node is needed. Android normally allows only one active VPN, so a different VPN app may need to be disconnected before connecting to Tailscale. Do not use Tailscale Funnel or public port forwarding.

When you no longer need this access, turn off the mapping using the corresponding command with `off`:

```powershell
tailscale serve --bg http://127.0.0.1:4747 off
```

Check `tailscale serve status`. If you intentionally want to remove **all** Serve mappings on that device, see `tailscale serve reset` in the [official Serve command reference](https://tailscale.com/docs/reference/tailscale-cli/serve). For corporate systems, use only the access method explicitly approved by IT.

## Corporate devices: access through an authorized VPN and HTTPS proxy

For a corporate computer, obtain explicit IT approval for remote access to the workspace and use the corporate VPN with its normal authentication/MFA. VPN connectivity alone is not authorization to reach the machine. Do not bypass the VPN, its access restrictions, organizational coding-agent policies, or endpoint controls.

Remote **always** listens on `127.0.0.1`. Configure a dedicated internal HTTPS origin (example only):

```sh
copilot-remote init --project /path/to/project --origin https://remote.internal.example
copilot-remote start
```

For an existing setup, stop Remote and change only `origin` locally. An approved internal HTTPS reverse proxy must terminate TLS, preserve the browser's original `Host` and `Origin`, and forward requests to the loopback backend. Use a trusted internal DNS name and certificate recognized by the phone. Restrict the proxy listener/ACL to the explicitly authorized private network; **do not expose it to the internet**. Configure it not to cache responses or log bodies, cookies or credentials; disable buffering for the event stream and allow idle SSE connections. Example location for an IT-managed NGINX already serving the dedicated HTTPS origin:

```nginx
location / {
    proxy_pass http://127.0.0.1:4747;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 120s;
    client_max_body_size 128k;
}
```

Open the configured HTTPS URL from the approved phone after connecting to the corporate VPN. Remote still requires its own password. In HTTPS mode cookies are Secure, HttpOnly, and SameSite=Strict. Session expiry is eight hours, with explicit sign out and sign out of all devices. Every state-changing request validates the origin and an authenticated CSRF token. The client does not trust forwarded identity headers. A stolen authenticated browser session has coding-agent access; sign out/revoke it immediately if a device is lost.

## Security boundaries and limitations

- The browser cannot select an arbitrary directory, forward JSON-RPC, use a generic terminal/file API, change Codex configuration, or access the host's API keys via this service.
- A registered project is a **UI allowlist, not an OS sandbox**. Codex executes as the host user according to its effective local and organization-managed policies. If you configure unrestricted execution, an authenticated Remote user can exercise that power through prompts. Use approved least-privilege Codex policy; never relax permissions for this feature.
- Native command and file-change approval prompts are displayed when their details can be represented completely. The only decisions are accept once and decline; unsupported permissions, credential requests, and other unsupported actions are rejected rather than silently approved. Pending approvals expire. In particular, Remote does not implement human command checkpoint capabilities or automatic review bypasses.
- Closing a browser or losing VPN connectivity does not cancel a running task. Reconnection shows the current snapshot, including outstanding approvals. Use Stop to interrupt a turn. On Remote process restart, select an owned saved conversation to resume its history; active child execution is not guaranteed to survive.
- Only Remote-created sessions can be selected. There is no takeover of already-running Codex CLI/Desktop sessions, no relay, shared-daemon control, multi-user roles, or public server mode.
- The service returns untrusted model/tool output as text. It does not log conversation bodies. Keep credentials and unrelated private files out of prompts, tool output, and project content. A model could still include sensitive content in its responses; use this tool only within the authorized trust boundary.

The App Server is a versioned protocol. See the [official documentation](https://developers.openai.com/codex/app-server). The gateway's existing npm, Docker, native, and Electron releases do not import this package or start its port.
