# Copilot Remote

[简体中文](https://github.com/caozhiyuan/copilot-api/blob/dev/packages/remote/README.zh-CN.md)

A small, independent browser client for a local Codex App Server. It is intended for a single trusted operator on a personal computer or an **IT-authorized** corporate network. This package currently supports Codex only. It does not run an AI gateway or a public relay, or require a ChatGPT account for remote access. ChatGPT users can also use the official Codex remote control solution when available and permitted by their organization.

<a id="mobile-demo"></a>

Mobile demo (41 seconds) · Recorded with a simulated Codex session.

https://github.com/user-attachments/assets/8c1a8851-c362-42cf-a008-91a5a9d98f57

## Requirements

- [Bun](https://bun.sh/) 1.5.0 or later (see the package's `engines`). Remote runs on Bun, not Node.js.
- OpenSSL 1.1.1 or newer on PATH if you want Remote to generate its own TLS certificates. OpenSSL is needed only for certificate generation.
- A working local Codex CLI with App Server support (target: Codex CLI 0.180.x). Configure and test Codex on the host first, using your existing API key/custom provider and your approved sandbox/approval settings.
- The actual native Codex executable must be accessible to the host process. If Windows resolves `codex` to a batch shim rather than the executable, use `--codex C:\path\to\codex.exe`.
- Run Remote as the same **non-administrator** user and in the same OS environment as Codex. For WSL, run Remote and Codex inside WSL.

## Build and run

From this repository:

```sh
bun install --frozen-lockfile
bun run --cwd packages/remote build
bun packages/remote/dist/cli.js init --host 127.0.0.1 --project /path/to/project
bun packages/remote/dist/cli.js start
```

Once the independent npm package has been published, the equivalent commands are:

```sh
bun install -g @jeffreycao/copilot-remote
copilot-remote init --host 127.0.0.1 --project /path/to/project
copilot-remote start
```

Trust the generated public CA as described below. Open **https://127.0.0.1:4151** on the same computer, enter the unique Remote password (at least 12 characters, no whitespace, up to 1024 bytes), choose a registered project and start a conversation. No browser-side API key is needed. Use multiple `--project` flags to register more directories, or explicitly enable the trusted Codex project import described below. Models and reasoning efforts come from the host's Codex model catalog.

Each browser independently selects its conversation. Remote supports up to four simultaneous parent tasks through one local Codex App Server, with at most one active turn per conversation. Recent conversations show running and pending approval status, and the overall running count. Switch projects or conversations, start another task, or return to a running task without interrupting the others. Stop, Steer, approval and input actions always target the selected conversation and its native turn; stale Stop or Steer clicks cannot act on a replacement turn. There is no automatic queue: when all four slots are occupied, wait for one to finish or stop it. Parallel tasks share the host's CPU, memory and provider limits; coordinate tasks that edit the same files or working tree.

Remote displays native assistant message deltas as Codex sends them. If Codex or its upstream provider only sends a completed message, Remote displays it when received rather than simulating streaming. Thinking appears only when Codex reports native reasoning activity; a verified reasoning item completion leaves a plain Thought marker in the live conversation. Responding indicates observed assistant message deltas. Ordinary waiting or tool-only execution does not display an activity indicator. Approval and context compaction have their own displays. Remote never displays hidden reasoning text. The same indicators can appear in a verified live subagent detail; saved History remains read-only without a live indicator. A saved reasoning item shows Thought only when Codex provides a valid recorded completion time; Remote does not infer missing Thought markers. If Codex reports context compaction, Remote displays the observed start and completion. When Codex reports token usage, Remote shows the latest active context token count and reported model context window, not accumulated session usage or an estimated compaction threshold. Press Enter to send a message or Shift+Enter to insert a newline; input method composition does not trigger sending.

New conversation opens an unsent draft, not a recent conversation or a Codex thread. Only the first valid message creates the Codex conversation and adds it to the recent list. Switching away clears the browser's unsent text; unmaterialized drafts are bounded in memory and are never persisted or shown in Recents. Restarting Remote clears them. To bound process memory, Remote retains up to 64 loaded conversation states per run, including up to 32 unsent drafts; old idle drafts can be reclaimed. At the loaded-state limit, archive an idle conversation or restart Remote after the running tasks finish. Persisted native history is not deleted by a restart.

Select **History** in the project sidebar to browse indexed, non-archived parent conversations for the current provider in the selected authorized project, including all explicitly queryable non-subagent Codex source kinds (`cli`, `appServer`, `vscode`, `exec`, and `unknown`). The Codex API does not offer a general custom-source or all-sources filter, so some custom-origin histories may not appear. History also includes eligible conversations already in Recents. Select **View** to inspect up to 50 recent saved messages without resuming the conversation, adding it to Recents, or changing your selected Remote conversation. Use **Refresh** to read the latest saved progress again; there is no automatic polling or streaming. Images appear as `[Image]`; Remote requests deferred image references and retries with smaller pages if necessary to stay within history response limits. Saved progress may lag external work, and Remote does not verify whether the external turn is still running or has completed. Resume is unavailable when Codex reports active work. Select Resume to continue the same native conversation; it is added to Recents only if it is not already there. Remote displays up to the latest 20 turns, with smaller pages for large histories. Codex retains the original conversation and its model and effort settings. If delivery is uncertain, check the conversation before confirming a resend.

Before adopting the same history in Remote, stop work on that conversation in another Codex client first: Remote can reject activity reported by its App Server, but cannot reliably detect every external client. Other independent Remote conversations may continue running. It does not scan rollout files, change accounts or providers, or import subagent conversations. Unindexed or unsupported conversations may not appear.

To remove an idle conversation from Recent conversations, use its archive action and confirm. Remote archives the Codex conversation rather than permanently deleting its history; archived conversations are removed from the Remote list and can be recovered using Codex's own unarchive controls. If Codex confirms an old local entry has no stored conversation, removing that entry only cleans up the Remote list.

HTTPS is the default, including on loopback. You must explicitly select the listener IPv4 using `--host` during initialization (use `127.0.0.1` for local-only access); the address is persisted, and subsequent `start` reads it. The default port is 4151; `--port` changes it. Public or wildcard listen addresses are not supported. The allowed network addresses are RFC 1918 private IPv4 and the Tailscale IPv4 range (`100.64.0.0/10`); loopback is for local access only. The expected HTTPS origin defaults to the configured host and port, and may be set explicitly with `--origin` (the certificate must match that origin).

The CLI prompts locally without echoing the password. `--password-stdin` accepts one line from an authorized local secret manager or pipe; do not put the password in a shell argument, source file, or browser configuration.

## Conversation tools

Assistant messages in the main conversation, saved history and subagent details render Markdown, including tables and task lists. Use **Copy** on a code block to copy its contents. Wide tables and code blocks scroll horizontally. Only HTTP and HTTPS links open in a new tab. Remote skips raw HTML and shows image descriptions without downloading images. [Mobile preview](https://github.com/caozhiyuan/copilot-api/blob/dev/docs/screenshots/remote-markdown.png)

Open **+** beside the model selector. Plan and Fast changes take effect with your next message. Switching models keeps the current reasoning effort if the new model supports it, including when you toggle Plan at the same time. You can choose another effort before sending. After Codex accepts the message, connected browsers see the new settings. Switching conversations clears unsent changes.

- **Skills**: type `/skills` and press Enter, or type `$` at the start of a word, to search the skills Codex has enabled for the selected project. Pick one, finish your message, then send. Picking a skill does not start a turn. Skill selection is available for a new turn, not while steering a running one.
- **Steer** sends an additional text message into the currently running Codex turn. Keep typing while Codex works, then use the normal Send button or press Enter. Remote automatically steers the running turn; no separate mode or button is needed. Stop remains available separately. Remote uses Codex's native `turn/steer` operation with the exact active turn ID. It does not queue messages for a future turn, create a second turn, change the model or mode, or override Codex's configured interruption and approval behavior. Images and settings changes are available for the next ordinary message, not for steering. If the turn has ended, changed, or rejected the steer, the draft stays available; check the conversation before explicitly resending if delivery could not be confirmed.
- **Plan mode** uses Codex's built-in planning instructions. Answer follow-up questions in the conversation. Questions marked secret are declined. Turn Plan off and send a follow-up when you want Codex to implement the plan.
- **Fast mode** selects the priority service tier on supported models. The model catalog determines availability. Provider and organization settings still apply.
- **Add images** accepts PNG, JPEG and WebP from the file picker or clipboard. Attach up to four images totaling 8 MiB, with or without text. Review the thumbnails and remove any unwanted images before sending. Remote sends the original files inline to Codex. The host and provider may retain them. Other browsers and resumed conversations show an image placeholder.
- **Compact context** asks Codex to compact the selected idle conversation immediately. It leaves unsent text and images in the composer. New drafts need a first message before compaction is available. Progress and completion follow Codex events.

## Optional: keep the computer awake

If you need the host to remain available for remote access, start the local service with:

```sh
copilot-remote start --keep-awake
# Source checkout:
bun packages/remote/dist/cli.js start --keep-awake
```

The flag is **off by default** and applies only to this Remote process. It requests prevention of automatic idle sleep, not display sleep. The operating system releases the inhibitor when Remote and its helper exit, including unexpected termination. It does not change any system power settings or prevent manual sleep, shutdown, a lid-close policy, or critical-battery actions. Keeping a laptop awake consumes more battery; use external power when appropriate.

- Windows uses the native [SetThreadExecutionState](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-setthreadexecutionstate) API through the local Windows PowerShell helper.
- macOS uses the built-in `caffeinate -i` command, tied to Remote's process lifetime.
- Linux uses [systemd-inhibit](https://www.freedesktop.org/software/systemd/man/latest/systemd-inhibit.html) with an idle-only inhibitor and requires an accessible systemd-logind service. Desktop power managers may use different idle mechanisms. WSL can request a Linux-side inhibitor if supported; this does not prevent the Windows host from sleeping.

If a helper or permission is unavailable, Remote reports a local warning and keeps serving normally. No administrator privilege, policy override, or browser-side power control is required. Only enable this on a device you are authorized to manage, and respect corporate IT power policies.

## Optional: import trusted Codex projects

By default, Remote exposes only the directories that you explicitly register with `--project`. To also use projects already marked trusted in your local Codex configuration, opt in at initialization:

```sh
copilot-remote init --host 127.0.0.1 --import-codex-projects
copilot-remote start
```

You can combine `--import-codex-projects` with one or more `--project` registrations. This setting is persisted locally as `importCodexProjects`; it can be changed in `config.json` while Remote is stopped. For remote access, substitute the approved private listener IPv4 as described below.

When enabled, Remote reads `config.toml` from the same absolute local `CODEX_HOME` as Codex (default: `~/.codex`). It imports only existing absolute project directories in `[projects."…"]` with `trust_level = "trusted"`, deduplicated by resolved real path. It does not import other Codex settings, credentials, or unrelated session IDs. Missing or invalid configuration yields no imported projects; explicit manual registrations remain available.

Imported projects are refreshed every five seconds while the service runs and checked again before creating/resuming a conversation, starting or steering a turn, or resolving an approval. Removing a project or changing its trust level removes imported authorization to that project; separately registered `--project` entries are still explicitly permitted. Revocation hides the imported conversation and its output, declines pending approvals, and prevents new turns; an in-progress turn can still be stopped. Codex's local trust setting is **not** remote authorization unless you explicitly opted in, and the authenticated browser cannot register arbitrary paths.

## Private configuration

Configuration, TLS material and a Remote-owned thread index are stored below a **separate** local data directory:

- Windows: `%LOCALAPPDATA%\copilot-remote`
- macOS: `~/Library/Application Support/copilot-remote`
- Linux/WSL: `${XDG_DATA_HOME:-$HOME/.local/share}/copilot-remote`
- Override locally with `COPILOT_REMOTE_HOME`.

`config.json` stores the listen address, port, expected origin, optional `publicOrigin` for an authorized HTTPS reverse proxy, TLS certificate/key locations (in HTTPS mode), Codex executable and local project registrations and optional Codex project-import flag, plus a salted scrypt password hash (never the plaintext password). The thread index contains thread IDs, project mappings and short titles. Conversation history remains in Codex's existing local storage.

Stop Remote before editing this configuration or rotating the password with `copilot-remote passwd`. Keep project IDs stable; paths must resolve to the registered directories. Do not share this data directory with another user. On Unix files are created with restrictive permissions; on Windows keep the directory under your own user profile with suitable ACLs. After an unclean shutdown, remove `remote.lock` **only after confirming that no Remote process is running**.

## HTTPS and certificate trust

Network access from another device must always use HTTPS. For development on the same computer, a new configuration can opt in to HTTP without generating certificates:

```sh
copilot-remote init --host 127.0.0.1 --loopback-http --project /path/to/project
copilot-remote start
```

Open **http://127.0.0.1:4151** on that computer. This mode accepts only the literal IPv4 loopback address with the configured port, not a LAN address, a hostname or a forwarded origin. It still requires the Remote password, an exact Host/Origin and CSRF validation. Session cookies remain Secure, HttpOnly and SameSite=Strict; use a browser that supports Secure cookies on loopback, or use the default HTTPS mode. Do not expose this local development listener through a public tunnel.

For an **authorized HTTPS reverse proxy on the same computer**, add one explicit external browser origin:

```sh
copilot-remote init --host 127.0.0.1 --loopback-http --public-origin https://remote.example.test --project /path/to/project
copilot-remote start
```

The optional `publicOrigin` field in `config.json` is persisted by `init`; `start` needs no additional argument. You can also add or remove this field in an existing loopback HTTP configuration while Remote is stopped. It must be a single canonical `https://` origin without a path, trailing slash, credentials, query or fragment. Include a non-default HTTPS port if the proxy uses one (it does not need to match the local listener port). The proxy must enforce valid TLS for this origin, connect to Remote exclusively over local IPv4 loopback HTTP, preserve the original Host and Origin headers, and restrict access to authorized clients. Use a dedicated hostname. Remote does not trust forwarded host, protocol or identity headers. You can use either the local HTTP URL on the same computer or the configured HTTPS URL through the proxy. The Host and browser Origin must match the same URL; you cannot mix them. When the URLs use different hostnames, sign in separately in each. Password authentication, Secure/HttpOnly/SameSite=Strict cookies, CSRF checks, session revocation and SSE all remain active. The operator is responsible for the proxy's TLS and access policy; do not expose the HTTP backend or bypass network or device restrictions.

If you omit `--cert` and `--key`, initialization generates a private CA and a server certificate whose subject alternative name (SAN) matches the configured HTTPS origin. The CA signing key is destroyed after issuance. The CLI prints the path to the public `ca.pem` file and its SHA-256 fingerprint. Keep the server's private key local and protected; **never transfer it to a browser or another device**.

For the generated certificate, transfer **only the public `ca.pem`** to each authorized device using a trusted transfer mechanism. Verify its SHA-256 certificate fingerprint against the value printed locally by the CLI before trusting it. On the host, for example, OpenSSL can display the certificate fingerprint:

```sh
openssl x509 -in /path/to/ca.pem -noout -fingerprint -sha256
```

If a device requires a DER-encoded `.crt` file, convert only the public CA: `openssl x509 -in ca.pem -outform DER -out ca.crt`. Its certificate fingerprint is unchanged.

- Windows: open the Windows certificate import wizard, use the **Current User** store and import the verified CA into **Trusted Root Certification Authorities**.
- Android: use system Settings to locate the CA certificate installation option (the location and whether it is permitted depend on the OS version, device and management policy). Confirm the fingerprint and install the verified public CA certificate, not the server certificate or private key. Use a browser that trusts the installed CA.
- Other desktop systems: trust the verified CA in the appropriate operating system or browser certificate store.

Installing a root CA grants trust for certificates issued by it. Install it only on devices you control or whose administrators explicitly approve it. Managed-device policy may prohibit CA installation. Never ignore certificate warnings, downgrade to HTTP, or bypass these policies. Remove the private CA from device trust stores when you retire the Remote installation.

Alternatively, supply a certificate and its matching private key from an already trusted organization/private CA. Use PEM files with a valid, unexpired certificate, the complete required chain, matching key and SAN for the expected browser origin:

```sh
copilot-remote init --project /path/to/project --host 192.168.1.20 --cert /path/to/fullchain.pem --key /path/to/private-key.pem
copilot-remote start
```

The supplied key must remain on the host. If the listen IP or origin changes, stop Remote before reinitializing in a separate local data directory (set `COPILOT_REMOTE_HOME`), or update the local configuration with the new listen address, matching origin and valid certificate/key. Keep the CA trusted only as long as necessary; remove any retired CA from client trust stores.

### Optional mutual TLS (client certificates)

With HTTPS enabled, pass `--client-ca /path/to/client-ca.pem` at initialization to require a valid TLS client certificate issued by that dedicated CA on **every** connection, before the HTTP request is processed. The Remote password and session protections remain required. Without this option, existing HTTPS and loopback HTTP installations are unchanged. The client CA must contain valid PEM CA certificates; it cannot be combined with `--loopback-http`.

```sh
copilot-remote init --host 127.0.0.1 --port 4151 --project /path/to/project \
  --client-ca /path/to/client-ca.pem
copilot-remote start
```

For an authorized TCP-only transport to a loopback listener, mTLS also permits one explicit external HTTPS `--origin` (including a different port), for example `--origin https://203.0.113.10:8443`. The server certificate must match that origin. TLS must terminate at Remote itself; a TLS-terminating proxy cannot substitute for browser client certificate authentication. The listener remains bound to the explicit private or loopback IPv4 address, and only the configured HTTPS origin is accepted. Follow your network and device policies; this does not grant permission to expose a company workstation.

Use a dedicated client CA under your control and issue a client-authentication certificate to each approved device. Import the client certificate and its private key (typically a password-protected PKCS#12 file) into the device's certificate store. If you use a privately issued server certificate, also trust its verified public CA separately. Never place the server private key or CA signing key on a client device. To replace the client trust root, stop Remote and change the absolute `tls.clientCa` path in its local configuration, then restart. If a client credential is lost, revoke Remote browser sessions and rotate the dedicated CA, issuing new certificates only to remaining authorized devices. Remote does not provide individual certificate revocation or trust certificate identity from HTTP headers.

### Manual certificate generation (OpenSSL)

Use the built-in generation on initialization unless you need to create or manage the certificate yourself. For manual generation on Linux, macOS or WSL, ensure `openssl version` reports OpenSSL 1.1.1 or newer (macOS may ship LibreSSL; use a trusted OpenSSL installation on PATH). Replace `IP` with the actual private listener address. Run the commands below in a local shell under your own user account, not in the repository:

```sh
(
  set -eu
  umask 077
  IP=100.100.10.20
  TLS_DIR="$(mktemp -d "$HOME/copilot-remote-tls.XXXXXXXX")"
  cd "$TLS_DIR"
  trap 'rm -f ca-key.pem server.csr extensions.cnf' EXIT

  openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
    -subj "/CN=Copilot Remote Local CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout ca-key.pem -out ca.pem

  openssl req -new -newkey rsa:2048 -nodes -sha256 \
    -subj "/CN=Copilot Remote" -keyout server-key.pem -out server.csr

  cat > extensions.cnf <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
subjectAltName=IP:${IP}
EOF

  openssl x509 -req -sha256 -days 365 -in server.csr \
    -CA ca.pem -CAkey ca-key.pem -set_serial "0x$(openssl rand -hex 16)" \
    -extfile extensions.cnf -out server.pem

  chmod 600 server-key.pem
  openssl verify -CAfile ca.pem -purpose sslserver -verify_ip "$IP" server.pem
  openssl x509 -in ca.pem -noout -fingerprint -sha256
  printf 'TLS files: %s\n' "$TLS_DIR"
)
```

The shell removes the one-use CA signing key, CSR and extension file on exit; only the server certificate (`server.pem`), private server key (`server-key.pem`) and public CA (`ca.pem`) remain. Keep this directory private. For a DNS-based HTTPS origin instead, use `subjectAltName=DNS:your.approved.internal.name` in the extension file, verify with `-verify_hostname your.approved.internal.name` instead of `-verify_ip "$IP"`, and initialize with the corresponding HTTPS origin using `--origin`. The listener still requires the exact private IPv4 address with `--host`.

Use the directory printed by the commands in the following Linux/macOS example:

```sh
TLS_DIR="$HOME/copilot-remote-tls.REPLACE_ME"
copilot-remote init --host 100.100.10.20 --project /path/to/project \
  --cert "$TLS_DIR/server.pem" --key "$TLS_DIR/server-key.pem"
copilot-remote start
```

To generate for **native Windows** via WSL, run the OpenSSL commands above in WSL's private Linux home directory. On Windows (PowerShell), create a dedicated directory under your user profile, and verify its NTFS permissions restrict access to your user and authorized system/administrator accounts:

```powershell
$tlsDir = Join-Path $env:LOCALAPPDATA 'copilot-remote-manual-tls'
New-Item -ItemType Directory -Path $tlsDir -Force
icacls $tlsDir
```

Then in WSL, copy **only** the three resulting files into that verified Windows directory on the same computer. Replace the directory suffix and Windows username:

```sh
TLS_DIR="$HOME/copilot-remote-tls.REPLACE_ME"
WIN_TLS_DIR='/mnt/c/Users/YOUR_WINDOWS_USER/AppData/Local/copilot-remote-manual-tls'
cp -- "$TLS_DIR/server.pem" "$TLS_DIR/server-key.pem" "$TLS_DIR/ca.pem" "$WIN_TLS_DIR/"
```

The NTFS access rules, not Linux mode bits, protect the copied Windows key. Never copy a CA private key or publish certificate directories in a repository. Return to PowerShell and initialize Remote using the Windows paths:

```powershell
$tlsDir = Join-Path $env:LOCALAPPDATA 'copilot-remote-manual-tls'
copilot-remote init --host 100.100.10.20 --project "D:\path\to\project" `
  --cert "$tlsDir\server.pem" --key "$tlsDir\server-key.pem"
copilot-remote start
```

Verify the public CA's SHA-256 certificate fingerprint against the locally printed value and follow the device trust instructions above. Transfer only `ca.pem` to the phone. When the leaf expires or the IP changes, generate a new certificate and rotate trust as needed.

## Personal devices: direct access through Tailscale

Use your computer's personal Tailscale IPv4 address as the HTTPS listener, not a public address.

1. Install Tailscale on the computer and phone, sign in to the same personal tailnet, enable MFA with your identity provider, and approve only trusted devices. On the computer, run `tailscale ip -4` to find its actual Tailscale machine IP.
2. Initialize Remote with that address (replace the example IP and project path). For a Windows host:

   ```powershell
   copilot-remote init --project "D:\path\to\project" --host 100.100.10.20
   copilot-remote start
   ```

3. Trust the generated public CA as described above (or configure your already-trusted certificate/key). Restrict the computer firewall and [Tailscale grants](https://tailscale.com/docs/features/access-control/grants) to the authorized phone/device and TCP port 4151 (or your configured port). Review existing broad access rules; an additional allow rule does not override them. Run Remote in the same OS environment as Codex, with a private address available to that environment.
4. Connect the phone to Tailscale and open `https://100.100.10.20:4151` (use your own IP and port). Sign in with the separate Remote password. Codex, project files and API credentials remain on the computer.

No exit node, Tailscale Serve or Funnel is needed. Android normally supports only one active VPN, so disconnecting another VPN may be necessary on personal devices. Never expose the listener using Funnel, public port forwarding or any public tunnel. Stop Remote when remote access is no longer needed.

## Corporate devices: direct access through an authorized private VPN

Obtain explicit IT approval to use Remote with the company workspace, and connect the phone via the corporate VPN with its normal authentication/MFA. VPN connectivity alone is not authorization to reach a workstation. Use only a company-approved, reachable private IPv4 address of the host (example below); have IT authorize the phone/VPN source and Remote TCP port in the network and host firewall.

```sh
copilot-remote init --project /path/to/project --host 10.20.30.40
copilot-remote start
```

Use a certificate trusted by the approved phone; if IT permits a generated private CA, follow the trust procedure above. Otherwise have IT provide a trusted certificate and key. Connect the authorized phone to the VPN and open `https://10.20.30.40:4151` (substitute the actual host address and port). An HTTPS reverse proxy is not required. Do not bypass VPN, endpoint restrictions, coding-agent policies or certificate requirements; do not expose any service port publicly.

Remote still requires its separate password. Session cookies are Secure, HttpOnly and SameSite=Strict. Session expiry is eight hours. The Sign out action revokes all browser sessions and closes their event streams; it does not stop a running Codex task. Every state-changing request validates the origin and an authenticated CSRF token. The client does not trust forwarded identity headers. A stolen authenticated browser session has coding-agent access; revoke it immediately if a device is lost.

## Security boundaries and limitations

- The browser cannot select an arbitrary directory, forward JSON-RPC, use a generic terminal/file API, change Codex configuration, or access the host's API keys via this service.
- A registered project is a **UI allowlist, not an OS sandbox**. Codex executes as the host user according to its effective local and organization-managed policies. If you configure unrestricted execution, an authenticated Remote user can exercise that power through prompts. Use approved least-privilege Codex policy; never relax permissions for this feature.
- Native command and file-change approval prompts are displayed when their details can be represented completely. The only decisions are accept once and decline; unsupported permissions, credential requests, and other unsupported actions are rejected rather than silently approved. Pending approvals expire. In particular, Remote does not implement human command checkpoint capabilities or automatic review bypasses.
- Closing a browser or losing VPN connectivity does not cancel a running task. Reconnection shows the current snapshot, including outstanding approvals. Use Stop to interrupt a turn. On Remote process restart, select an owned saved conversation to resume its history; active child execution is not guaranteed to survive.
- Only Remote-created or explicitly resumed conversations from the authorized Codex History list can be selected. Subagent activity is displayed read-only from events and history belonging to the selected parent conversation; status and bounded parent-issued assignment previews are shown only when reported by Codex; a short ID identifies agents without a reported name. Model and reasoning effort are the values reported by Codex (requested for V1, resolved for V2) and may be absent. Select an agent in this panel to inspect its bounded read-only history when Codex can verify the child belongs to the active parent and its working directory matches the registered project. Remote uses metadata validation and bounded history reads, never resumes, sends to, or controls a child thread. Some ephemeral or older threads have no readable history; Remote reports this instead of inventing activity. While a verified child detail is open, Remote streams safe child item updates reported by Codex on a separate, scoped connection. Command execution rows in the main conversation, subagent details and read-only History show the native shell command, including parameters and paths, up to 4,096 characters, with reported execution status, exit code and duration when available. Web search rows show bounded native search queries, page origins and find patterns (not full URLs), plus the reported lifecycle; search results are never included. Treat displayed shell commands and search inputs as potentially sensitive. Recognizable credential-like search text is omitted, but arbitrary secrets cannot be reliably detected. Other read-only subagent and History tool summaries retain file basenames, tool names and reported completion details; raw command output, patches, MCP arguments and results, and reasoning are not included in the tool summaries. It reads the recent native history first and reconciles it when the child finishes. Once native child events are observed, there is no periodic history polling. If native events are unavailable or the scoped connection disconnects, a visible active child detail falls back to bounded read-only history refresh (normally every four seconds). Closing the detail or switching the parent in a browser stops that browser's scoped stream and fallback refresh, without closing another browser's authorized feed. No child is resumed or controlled to enable streaming. There is no takeover of already-running Codex CLI/Desktop sessions, no relay, shared-daemon control, multi-user roles, or public server mode.
- The service returns untrusted model/tool output as text. It does not log conversation bodies. Executed shell commands, including their parameters and paths, may be visible to authenticated Remote viewers. Do not place credentials in command text. Keep credentials and unrelated private files out of prompts, tool output, and project content, and authorize only trusted devices. A model could still include sensitive content in its responses; use this tool only within the authorized trust boundary.

The App Server is a versioned protocol. See the [official documentation](https://developers.openai.com/codex/app-server). The gateway's existing npm, Docker, native, and Electron releases do not import this package or start its port.

## Independent npm releases (maintainers)

Remote has its own package version in `packages/remote/package.json` and its own [release workflow](../../.github/workflows/release-remote.yml). Update that version and review the Remote changes, then tag the approved commit with `remote-v<version>` (for example, `remote-v0.1.0`) and push that specific tag when ready. The workflow rejects a mismatched tag, verifies the installed tarball, and publishes that exact artifact to npm. Stable releases use `latest`; a prerelease such as `remote-v0.2.0-beta.1` uses the `beta` npm dist-tag. This tag does not trigger the gateway, Desktop, or Docker release workflows.

Before the first automated release, configure npm Trusted Publishing for `@jeffreycao/copilot-remote` with this GitHub repository and workflow filename `release-remote.yml` (see [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)). If npm requires an initial publication before configuring the trusted publisher, complete that one-time setup separately. No persistent npm token is required by this workflow.
