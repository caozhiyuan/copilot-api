# CLI Reference

[Home](../../../README.md) · [Documentation](README.md) · [简体中文](../zh-CN/cli.md)

Use `bun run build:native` for a local single-node binary. To build a binary with PostgreSQL/Redis support, run `bun run build:native:cluster` and start `dist-native/copilot-api-native-cluster start`. See [cluster packaging](docker.md#cluster-edition).

## Command Structure

Use these subcommands after `copilot-api`:

- `start`: Start the gateway with enabled, authenticated GitHub Copilot or other enabled providers. With the default configuration, a first start without an available provider opens provider setup.
- `auth`: Run provider login or configuration without starting the server. Use it for GitHub Copilot sign-in, Codex or xAI OAuth, and third-party provider API key setup.
- `provider`: Enable or disable a provider that is already in `config.json`, without starting the server. `copilot-api provider enable <name>` and `copilot-api provider disable <name>` write the change immediately. Restart a running server to apply it.
- `mcp`: Start the MCP `tool_search` bridge on stdio. `copilot-api mcp` does not start the HTTP gateway.
- `debug`: Display diagnostic information including version, runtime details, file paths, and authentication status. Useful for troubleshooting and support.

## Command Line Options

### Global Options

The following options can be used with any subcommand. When passing them before the subcommand, use the `--key=value` form:

| Option            | Description                                            | Default | Alias |
| ----------------- | ------------------------------------------------------ | ------- | ----- |
| --api-home        | Path to the API home directory (sets COPILOT_API_HOME) | none    | none  |
| --oauth-app       | OAuth app identifier (sets COPILOT_API_OAUTH_APP)      | none    | none  |
| --enterprise-url  | Enterprise URL for GitHub (sets COPILOT_API_ENTERPRISE_URL) | none | none |

### Start Command Options

The following command line options are available for the `start` command:

| Option         | Description                                                                   | Default    | Alias |
| -------------- | ----------------------------------------------------------------------------- | ---------- | ----- |
| --host         | Host to listen on; non-loopback hosts require a configured gateway API key   | 127.0.0.1 | none  |
| --port         | TCP port to listen on. Integers from 1 to 65535 are accepted; other values exit with an error | 4141       | -p    |
| --verbose      | Enable verbose logging                                                        | false      | -v    |
| --github-token | Provide GitHub token directly (must be generated using the `auth` subcommand); prefer `COPILOT_API_GITHUB_TOKEN`, since arguments are visible in the process list | none       | -g    |
| --show-token   | Show GitHub and Copilot tokens on fetch and refresh                           | false      | none  |
| --proxy-env    | Initialize proxy from environment variables                                   | false      | none  |

Passing the GitHub token on the command line exposes it to every local user through the process list, so prefer the `COPILOT_API_GITHUB_TOKEN` environment variable. The gateway checks `--github-token`, `COPILOT_API_GITHUB_TOKEN`, and then the selected local Copilot account.

#### GitHub Copilot upstream URL

Set `GITHUB_COPILOT_PROVIDER_BASE_URL` to override the GitHub Copilot API endpoint selected for your account. If your proxy allows `api.githubcopilot.com`, you can select that host explicitly.

```sh
GITHUB_COPILOT_PROVIDER_BASE_URL=https://api.githubcopilot.com npx @jeffreycao/copilot-api start --proxy-env
```

Use a trusted HTTPS URL. Copilot requests to this endpoint carry authentication tokens.

### Auth Command Options

| Option       | Description               | Default | Alias |
| ------------ | ------------------------- | ------- | ----- |
| --provider   | Provider to log in with or configure (`copilot`, `codex`, `xai`, `opencode-go`, `kimi`, `deepseek`, `dashscope`, `openrouter`, or `custom`) | prompt | none |
| --alias      | Optional account alias for `copilot`, `codex`, or `xai` | none | none |
| --verbose    | Enable verbose logging    | false   | -v    |
| --show-token | Show tokens during sign-in for GitHub Copilot and Codex only; xAI and API key sign-in do not echo credentials | false   | none  |

Use `copilot-api auth login --provider copilot` only when you want to enable the GitHub Copilot provider. Copilot is not required for `codex` or third-party provider-only usage.

#### GitHub Copilot accounts

Save up to three accounts and select one per gateway. When no account is active, signing in selects that account. Signing in again updates the credentials for the same GitHub user. Use the account selector to switch from an active account to another.

```sh
copilot-api auth login --provider copilot --alias work
copilot-api auth copilot --list
copilot-api auth copilot --use work
copilot-api auth copilot --remove other-account
```

Use an alias, `@username`, or GitHub user ID to select or remove an account. Switch away from an active account before removing it. On first use of account management, the existing `github_token` is imported as the active account.

The CLI validates Copilot access before saving the selected account. Restart the gateway or call `POST /admin/config/reload` with your admin key to apply the selection. In the desktop app or the web console (`/console`), open GitHub Copilot from the authorization page and choose **Use** to switch a running local gateway. Switching between saved accounts doesn't require signing in again.

<a id="ghe-login"></a>

##### GitHub Enterprise Cloud on `*.ghe.com`

Use the host where you sign in to GitHub. If that is `github.com`, omit `--enterprise-url`, even if your organization uses SSO. If your enterprise has a dedicated domain, replace `company.ghe.com` below with your actual hostname, **not** the literal wildcard or an API URL.

```sh
npx @jeffreycao/copilot-api@latest --enterprise-url=company.ghe.com auth login --provider copilot --alias work
```

Open the device login URL printed by the CLI, verify the enterprise hostname, and complete sign-in with your organization's identity provider if prompted. Check which account is active (`*`) on that host:

```sh
npx @jeffreycao/copilot-api@latest --enterprise-url=company.ghe.com auth copilot --list
```

If needed, run `auth copilot --use work` with the same `--enterprise-url`. Saved accounts are separate per domain. An existing enterprise token can still start the gateway, but sign in once on that domain to add the account to the list.

Start the gateway with the **same host**. Remove any `COPILOT_API_GITHUB_TOKEN` or `GITHUB_COPILOT_PROVIDER_BASE_URL` overrides intended for another host.

```sh
npx @jeffreycao/copilot-api@latest --enterprise-url=company.ghe.com start
```

You can set `COPILOT_API_ENTERPRISE_URL=company.ghe.com` instead of repeating the flag. To return to GitHub.com, stop the gateway, unset that variable if set, and start again without `--enterprise-url`. Reloading the configuration alone does not change the host.

##### Enterprise Managed Users and Microsoft Entra ID

On GitHub.com, Enterprise Managed User (EMU) accounts, whose usernames end with an underscore and the enterprise's short code (for example, `octocat_example`), use the same device code sign-in:

1. Run `copilot-api auth login --provider copilot --alias work` and open the displayed URL.
2. If GitHub asks you to sign in, enter the managed username and choose **Sign in with your identity provider** ([GitHub documentation](https://docs.github.com/enterprise-cloud@latest/authentication/authenticating-with-single-sign-on/authenticating-with-a-managed-user-account)). Your identity provider, such as Microsoft Entra ID, completes the sign-in.
3. Enter the code, authorize the app, and select the account as shown above.

If your organization requires a registered device, Microsoft Entra ID may show a device registration or enrollment page instead of signing you in. Sign in from a normal browser window on a registered device; private or incognito windows usually can't pass the device check. If that browser is already signed in to GitHub with another account, sign out of GitHub or use another browser profile first.

GitHub Copilot CLI and VS Code can also sign in with Microsoft Entra ID directly ([changelog](https://blog.github.com/changelog/2026-11-17-github-copilot-cli-adds-microsoft-entra-sign-in-as-a-preview/)). That sign-in uses [Enterprise-Managed Authorization](https://docs.github.com/enterprise-cloud@latest/admin/managing-iam/configuring-authentication-for-enterprise-managed-users/about-enterprise-managed-authorization), which GitHub currently limits to those apps, so the gateway can't reuse it. Copilot CLI's Microsoft 365 Copilot license option sends requests to Microsoft 365 instead of GitHub Copilot and isn't supported by the gateway.

#### Codex accounts

The Codex provider stores up to 3 accounts. Add or update an account with `copilot-api auth login --provider codex --alias work`; the newly signed-in account becomes active. List accounts with `copilot-api auth codex --list`, switch with `copilot-api auth codex --use <alias-or-accountId>`, and remove an account that is not in use with `copilot-api auth codex --remove <alias-or-accountId>`. Aliases are case-insensitive and cannot duplicate another account's alias or ID; the account currently in use cannot be removed. Restart a running server after switching or removing an account so it stops using the previous account; a credential refresh never writes a removed account back. Legacy single-account `codex_credentials.json` files remain compatible and upgrade to the multi-account shape on the next credential write.

#### xAI accounts

Sign in with `copilot-api auth login --provider xai --alias work`. Manage accounts with the same operations as Codex, one operation per invocation:

```sh
copilot-api auth xai --list
copilot-api auth xai --use work
copilot-api auth xai --remove other-account
```

`--use` and `--remove` accept an account alias or ID. The active account cannot be removed. Restart the running server after switching accounts.

#### Configure other model providers

Configure common providers directly, for example with `copilot-api auth login --provider deepseek`. API keys are entered through masked prompts. The commands provide these defaults:

| `--provider` | Default protocol | Default base URL |
| --- | --- | --- |
| `deepseek` | `anthropic`, editable | `https://api.deepseek.com/anthropic` |
| `dashscope` | `openai-compatible`, editable | Prefilled by the command, editable |
| `openrouter` | `anthropic` | Prefilled by the command, editable |
| `opencode-go` | `openai-compatible`, with per-model protocol discovery | `https://opencode.ai/zen/go` |
| `kimi` | `openai-compatible`, editable | `https://api.kimi.com/coding` |

Kimi's base URL supports both Anthropic and OpenAI-compatible endpoints. OpenCode Go selects the protocol from model-level models.dev `provider.npm`, then provider-level `npm`: `@ai-sdk/anthropic` uses Messages, `@ai-sdk/openai` uses Responses (Chat Completions for `shape: completions`), and missing or unrecognized packages use OpenAI-compatible.

After configuring and enabling at least one provider, run `copilot-api start` without a GitHub Copilot login.

##### OpenCode Go model discovery and cache

OpenCode Go model listings (`/opencode-go/v1/models` and its entries in `/v1/models`) use the `opencode-go.models` section of [models.dev/api.json](https://models.dev/api.json). At startup the server loads `models-dev-api.json` from `COPILOT_API_HOME` (or the default app data directory). If a valid cache exists, the server starts listening and refreshes the catalog in the background every five minutes. Without a valid cache, startup waits for the first download and fails if it cannot obtain a catalog. Refreshes use `ETag` or `Last-Modified` when available; both validators are saved in `models-dev-api.meta.json` with a checksum of the JSON. A `304` keeps the existing cache, and a failed background refresh keeps the last valid disk or memory catalog. Models marked `status: deprecated` are excluded.

##### Custom providers

Use `copilot-api auth login --provider custom` to add or update another third-party provider from the CLI. Choose manual entry or search the existing models.dev catalog. The catalog selection includes providers with an HTTP API URL using Anthropic Messages, OpenAI-compatible Chat Completions, OpenAI Responses, or Google Gemini; `openrouter`, `github-copilot`, and `opencode-go` are excluded. The selected provider ID, protocol, and API URL prefill editable fields, and models.dev model prices are used for token cost estimates in USD unless a model has explicit pricing in `config.json`. The command then prompts for masked `apiKey` and `authType`; `authType` may be left as the type default or set to `x-api-key` / `x-goog-api-key` / `authorization`. The desktop custom-provider form offers the same catalog selection and manual entry.

#### Manage gateway API keys

Gateway API keys live under `auth.apiKeyConfigs` in `config.json`. Manage them with `copilot-api auth keys` (one operation per invocation): add a key with `--add <key>`, remove one with `--remove <key>`, list all with `--list`, or clear them all with `--clear`. Clients authenticate with any configured key via `x-api-key` or `Authorization: Bearer`. Without keys, loopback listeners start with authentication bypassed and print an info message; non-loopback listeners refuse to start.

Legacy `auth.apiKeys` is migrated automatically on the first configuration read and retained in JSON for reference. Once the new field exists, including an empty array, authentication and CLI commands use only the new field and never reimport old keys. CLI updates preserve other keys' policies. Manage names, expiration, model permissions, and quotas in the Desktop API Keys tab next to Providers.

### Provider Command

`provider` changes the `enabled` flag of a configured provider:

```sh
copilot-api provider enable dashscope
copilot-api provider disable github-copilot
```

The name must already exist in `config.json`. Restart the running server after enabling or disabling a provider.

### MCP Command

`mcp` starts the stdio MCP server that bridges Responses `tool_search`. It is a separate process from `start` and does not listen on the gateway port:

```sh
copilot-api mcp
```

### Debug Command Options

| Option | Description               | Default | Alias |
| ------ | ------------------------- | ------- | ----- |
| --json | Output debug info as JSON | false   | none  |

## Example Usage

Common commands for the npm package (Bun >= 1.4.4 recommended):

```sh
# Start the gateway
bunx --bun @jeffreycao/copilot-api start

# Start on a custom port with verbose logging
bunx --bun @jeffreycao/copilot-api start --port 8080 --verbose

# Run the auth flow
bunx --bun @jeffreycao/copilot-api auth login

# Configure a third-party provider, then run without GitHub Copilot
bunx --bun @jeffreycao/copilot-api auth login --provider dashscope
bunx --bun @jeffreycao/copilot-api start

# Print debug information as JSON
bunx --bun @jeffreycao/copilot-api debug --json

# Or install globally, then force the installed CLI to use Bun
bun add --global @jeffreycao/copilot-api
bun run --bun copilot-api start
```

OpenAI-compatible provider examples after configuring `dashscope`:

```sh
curl http://localhost:4141/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"dashscope/qwen3.6-plus","messages":[{"role":"user","content":"hello"}]}'

curl http://localhost:4141/dashscope/v1/messages \
  -H "content-type: application/json" \
  -d '{"model":"qwen3.6-plus","max_tokens":1024,"messages":[{"role":"user","content":"hello"}]}'
```

For cache behavior, upgrades, and the Node.js alternative, see [Installation and Startup](getting-started.md#using-with-bun).
