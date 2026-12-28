# Troubleshooting

[Home](../../../README.md) · [Documentation](README.md) · [简体中文](../zh-CN/troubleshooting.md)

<a id="troubleshooting"></a>

## Troubleshooting

### Behind a corporate HTTPS proxy

`npx` trusts system CA certificates automatically. With Bun, set `NODE_USE_SYSTEM_CA=1` before running `bunx --bun`:

```sh
export NODE_USE_SYSTEM_CA=1
```

In Windows PowerShell, use:

```powershell
$env:NODE_USE_SYSTEM_CA = "1"
```

The Desktop app sets it automatically.

### Claude models missing from the Copilot model list

GitHub Copilot can return a different model list depending on the network location the gateway connects from. If your Copilot account has Claude models enabled but `/v1/models` lists no `claude-*` models and requests for them fail (for example with `model_not_supported`), route the gateway's upstream traffic through your proxy and restart it:

```sh
HTTPS_PROXY=http://127.0.0.1:7890 HTTP_PROXY=http://127.0.0.1:7890 npx @jeffreycao/copilot-api@latest start --proxy-env
```

In Windows PowerShell, use:

```powershell
$env:HTTPS_PROXY = "http://127.0.0.1:7890"
$env:HTTP_PROXY = "http://127.0.0.1:7890"
npx @jeffreycao/copilot-api@latest start --proxy-env
```

Replace the address with your proxy. Copilot models load at startup and refresh about every 30 minutes. Reload a remote Codex catalog after changes; [regenerate the catalog file](codex.md#generate-model_catalogjson) only if you use local `model_catalog_json`.

### Client returns 401 or authentication fails

Check the client key first. If the gateway has `auth.apiKeys` configured, use one of those gateway keys instead of `dummy` or an upstream provider key. `/admin/*` endpoints require the separate `auth.adminApiKey`.

### A configured model is absent from the client picker

Check that its provider is enabled and that **Models shown in Coding Agent** (`agentsModels`) allows the model. An empty array hides all models from that provider. Codex, Claude Code, and DeepSeek exclude image-only models; OpenCode can display them. Ordinary and client-specific catalogs apply different filters; see [model discovery](api.md#model-discovery-sources).

### Codex reports `input item does not belong to this connection`

Copilot can reject conversation items from a different account, even on the same GitHub host. To keep working in the original chat, [switch back to the original account](cli.md#github-copilot-accounts). If you stay on the new account, start a **new Codex chat** instead of resuming or forking the old one. Bring over only a summary you are authorized to share with the new account.

If the account has not changed, older items may have expired. Run `/compact` in the affected chat, wait for it to finish, then retry.

### Codex cannot verify encrypted content for an `amsg_` item

An `encrypted content hydration failed` error for an `amsg_` item can come from a Multi-Agent V2 message. For compatibility, enable [`codexMultiAgentV1`](configuration.md#codex-multi-agent-compatibility), apply the gateway settings, and refresh the Codex model catalog. If you use `model_catalog_json`, [regenerate it](codex.md#generate-model_catalogjson).

Start a **new chat**. V1 uses plain-text task messages. It does not repair encrypted history, and a resumed or forked chat can retain V2.

### Codex reports a full context window after many screenshots

Even below the model's token limit, resending inline images after a reconnect can exceed the Copilot Responses WebSocket limit of 16 MiB. Try `/compact` before retrying.

If your organization allows uploading images to GitHub, enable **Upload Copilot Responses images** under **Advanced configuration → Request settings** ([`useCopilotResponsesImageUploads`](configuration.md#protocols-reasoning-and-connections)). The gateway can reuse attachment URLs for supported images from new turns, including tool results. Earlier images without cached URLs stay inline.

### WebSocket requests fail through a proxy

If the model supports HTTP Responses, set `useResponsesApiWebSocket` to `false` in `config.json` and apply the configuration to use HTTP. WebSocket-only models require a proxy or network that permits WebSocket traffic. The gateway does not automatically retry failed WebSocket requests over HTTP. See [connection settings](configuration.md#protocols-reasoning-and-connections).
