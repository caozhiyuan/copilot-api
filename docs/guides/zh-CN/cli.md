# 命令行参考

[项目首页](../../../README.zh-CN.md) · [文档目录](README.md) · [English](../en/cli.md)

本机单节点二进制使用 `bun run build:native` 构建。需要 PostgreSQL/Redis 时运行 `bun run build:native:cluster`，再用 `dist-native/copilot-api-native-cluster start` 启动。详见[集群版打包](docker.md#集群版本)。

<a id="command-structure"></a>

## 命令结构

在 `copilot-api` 后加上子命令，即可执行对应操作：

- `start`：启动网关。已启用并完成登录的 GitHub Copilot 会自动接入，也可以只使用其他已启用的模型服务。首次使用默认配置且没有可用服务时，会提示你配置。
- `auth`：仅执行 provider 登录或配置流程，不启动服务。可用于 GitHub Copilot 登录、Codex 或 xAI 账号登录，以及其他模型服务的 API Key 配置。
- `provider`：启用或禁用 `config.json` 里已经存在的 provider，不启动服务。`copilot-api provider enable <name>` 和 `copilot-api provider disable <name>` 会立刻写入配置。正在运行的服务需要重启后才会生效。
- `mcp`：在 stdio 上启动 MCP `tool_search` 桥。`copilot-api mcp` 不会启动 HTTP gateway。
- `debug`：显示诊断信息，包括版本、运行时详情、文件路径以及认证状态，便于排障与支持。

<a id="command-line-options"></a>

## 命令行选项

### 全局选项

以下选项可用于任意子命令。若在子命令之前传入，请使用 `--key=value` 形式：

| 选项 | 说明 | 默认值 | 别名 |
| --- | --- | --- | --- |
| --api-home | API home 目录路径（设置 `COPILOT_API_HOME`） | 无 | 无 |
| --oauth-app | OAuth app 标识符（设置 `COPILOT_API_OAUTH_APP`） | 无 | 无 |
| --enterprise-url | GitHub Enterprise URL（设置 `COPILOT_API_ENTERPRISE_URL`） | 无 | 无 |

### Start 命令选项

以下是 `start` 命令可用的命令行选项：

| 选项 | 说明 | 默认值 | 别名 |
| --- | --- | --- | --- |
| --host | 监听主机；非回环地址要求已配置网关 API Key | 127.0.0.1 | 无 |
| --port | 监听的 TCP 端口。只接受 1 到 65535 的整数，其他值会报错并退出 | 4141 | -p |
| --verbose | 启用详细日志 | false | -v |
| --github-token | 直接提供 GitHub token（必须通过 `auth` 子命令生成）；建议使用 `COPILOT_API_GITHUB_TOKEN`，命令行参数会出现在进程列表中 | 无 | -g |
| --show-token | 在获取和刷新时显示 GitHub 与 Copilot token | false | 无 |
| --proxy-env | 从环境变量初始化代理 | false | 无 |

命令行参数会出现在本机进程列表中，建议通过 `COPILOT_API_GITHUB_TOKEN` 环境变量传入 GitHub token。网关依次检查 `--github-token`、`COPILOT_API_GITHUB_TOKEN` 和本地选中的 Copilot 账号。

#### GitHub Copilot 上游地址

设置 `GITHUB_COPILOT_PROVIDER_BASE_URL` 后，网关会优先使用指定的 GitHub Copilot API 地址。如果代理允许访问 `api.githubcopilot.com`，可以显式指定该域名。

```sh
GITHUB_COPILOT_PROVIDER_BASE_URL=https://api.githubcopilot.com npx @jeffreycao/copilot-api start --proxy-env
```

发往该地址的 Copilot 请求会携带认证令牌，请使用可信的 HTTPS 地址。

### Auth 命令选项

| 选项 | 说明 | 默认值 | 别名 |
| --- | --- | --- | --- |
| --provider | 要登录或配置的 provider（`copilot`、`codex`、`xai`、`opencode-go`、`kimi`、`deepseek`、`dashscope`、`openrouter` 或 `custom`） | 交互选择 | 无 |
| --alias | `copilot`、`codex` 或 `xai` 账号的可选别名 | 无 | 无 |
| --verbose | 启用详细日志 | false | -v |
| --show-token | 登录时显示令牌，仅适用于 GitHub Copilot 和 Codex；xAI 和 API Key 登录不回显凭据 | false | 无 |

只有在需要启用 GitHub Copilot provider 时，才需要执行 `copilot-api auth login --provider copilot`。使用 `codex` 或第三方 provider-only 模式不要求配置 Copilot。

#### GitHub Copilot 账号

最多保存 3 个账号，每个网关同时使用 1 个。没有当前账号时，登录的账号会自动启用。重新登录同一个 GitHub 用户会更新凭据。已有当前账号时，通过账号列表手动切换。

```sh
copilot-api auth login --provider copilot --alias work
copilot-api auth copilot --list
copilot-api auth copilot --use work
copilot-api auth copilot --remove other-account
```

切换和移除时可使用别名、`@用户名` 或 GitHub 用户 ID。要移除当前账号，请先切换到其他账号。首次管理账号时，已有的 `github_token` 会导入为当前账号。

CLI 会先验证 Copilot 授权，再保存所选账号。重启网关或用管理员密钥调用 `POST /admin/config/reload` 即可应用。在桌面端或 Web 控制台（`/console`）打开授权页的 GitHub Copilot 账号列表，点击 **使用** 即可切换运行中的本地网关。在已保存的账号之间切换无需重新登录。

<a id="ghe-login"></a>

##### 使用 GitHub Enterprise Cloud 专属域名 `*.ghe.com` 登录

请以实际登录 GitHub 的域名为准。如果在 `github.com` 登录，即使组织使用单点登录（SSO），也无需传入 `--enterprise-url`。如果企业使用专属域名，请将下面的 `company.ghe.com` 替换为实际域名，**不要**填写通配符或 API 地址。

```sh
npx @jeffreycao/copilot-api@latest --enterprise-url=company.ghe.com auth login --provider copilot --alias work
```

打开 CLI 显示的设备登录网址，核对企业域名，按提示通过组织的身份提供商完成登录。查看该域名下的当前账号（标有 `*`）：

```sh
npx @jeffreycao/copilot-api@latest --enterprise-url=company.ghe.com auth copilot --list
```

如需切换，请使用相同的 `--enterprise-url` 运行 `auth copilot --use work`。各域名的账号列表相互独立。已有的企业 token 仍可用于启动网关，但要将账号加入列表，需要在对应域名下登录一次。

使用**同一个域名**启动网关。如果之前为其他域名设置过 `COPILOT_API_GITHUB_TOKEN` 或 `GITHUB_COPILOT_PROVIDER_BASE_URL`，请先取消设置。

```sh
npx @jeffreycao/copilot-api@latest --enterprise-url=company.ghe.com start
```

也可以设置环境变量 `COPILOT_API_ENTERPRISE_URL=company.ghe.com`，无需每次传入该参数。要切回 GitHub.com，请停止网关，取消设置该环境变量（如已设置），然后不带 `--enterprise-url` 重新启动。仅重新加载配置不会更改域名。

##### Enterprise Managed Users 与 Microsoft Entra ID

在 GitHub.com 上，Enterprise Managed User（EMU）账号的用户名以下划线和企业短代码结尾（例如 `octocat_example`），同样使用设备码登录：

1. 运行 `copilot-api auth login --provider copilot --alias work`，打开显示的网址。
2. 如果 GitHub 要求登录，输入托管用户名，然后选择 **Sign in with your identity provider**（[GitHub 文档](https://docs.github.com/enterprise-cloud@latest/authentication/authenticating-with-single-sign-on/authenticating-with-a-managed-user-account)），由 Microsoft Entra ID 等身份提供商完成登录。
3. 输入设备码并授权，再按上文选择该账号。

如果组织要求使用已注册的设备，Microsoft Entra ID 可能会显示设备注册页面，而不是完成登录。请在已注册的设备上使用普通浏览器窗口登录；隐私或无痕窗口通常无法通过设备检查。如果该浏览器已用其他账号登录 GitHub，请先退出 GitHub，或改用其他浏览器配置文件。

GitHub Copilot CLI 和 VS Code 也可以直接用 Microsoft Entra ID 登录（[更新日志](https://blog.github.com/changelog/2026-11-17-github-copilot-cli-adds-microsoft-entra-sign-in-as-a-preview/)）。这种登录方式使用 [Enterprise-Managed Authorization](https://docs.github.com/enterprise-cloud@latest/admin/managing-iam/configuring-authentication-for-enterprise-managed-users/about-enterprise-managed-authorization)，GitHub 目前只允许这些应用使用，网关无法复用。Copilot CLI 的 Microsoft 365 Copilot 许可证选项会把请求发送到 Microsoft 365，而不是 GitHub Copilot，网关不支持该选项。

#### Codex 账号

Codex provider 最多保存 3 个账号。使用 `copilot-api auth login --provider codex --alias work` 新增或更新账号，新登录账号会成为当前账号；使用 `copilot-api auth codex --list` 查看账号，使用 `copilot-api auth codex --use <alias-or-accountId>` 手动切换，使用 `copilot-api auth codex --remove <alias-or-accountId>` 移除未在使用的账号。别名不区分大小写，且不能与其他账号的别名或账号 ID 重复；正在使用的账号无法移除。切换或移除账号后需要重启正在运行的服务，使其停止使用旧账号；凭据刷新不会把已移除的账号写回。旧版单账号 `codex_credentials.json` 会自动兼容，并在下一次写入凭据时升级为多账号格式。

#### xAI 账号

使用 `copilot-api auth login --provider xai --alias work` 登录 xAI。账号管理方式与 Codex 相同，每次选择一种操作：

```sh
copilot-api auth xai --list
copilot-api auth xai --use work
copilot-api auth xai --remove other-account
```

`--use` 和 `--remove` 接受账号别名或账号 ID。正在使用的账号不能移除；切换账号后请重启正在运行的服务。

#### 配置其他模型服务

常用服务可以直接通过 `--provider` 配置，例如 `copilot-api auth login --provider deepseek`。命令会提示输入 API Key，并提供以下默认值；输入密钥时不会显示明文。

| `--provider` | 默认协议 | 默认地址 |
| --- | --- | --- |
| `deepseek` | `anthropic`，可更改 | `https://api.deepseek.com/anthropic` |
| `dashscope` | `openai-compatible`，可更改 | 使用命令预填的地址，可更改 |
| `openrouter` | `anthropic` | 使用命令预填的地址，可更改 |
| `opencode-go` | `openai-compatible`，模型可自动选择其他协议 | `https://opencode.ai/zen/go` |
| `kimi` | `openai-compatible`，可更改 | `https://api.kimi.com/coding` |

Kimi 的同一个基础地址支持 Anthropic 和 OpenAI 兼容接口。OpenCode Go 按 models.dev 中的模型级 `provider.npm` 选择协议，缺失时使用 provider 级 `npm`：`@ai-sdk/anthropic` 使用 Messages，`@ai-sdk/openai` 使用 Responses（模型设置 `shape: completions` 时使用 Chat Completions）；缺失或无法识别时使用 OpenAI 兼容协议。

配置并启用至少一个服务后，即可运行 `copilot-api start`，无需登录 GitHub Copilot。

##### OpenCode Go 模型列表与缓存

OpenCode Go 的模型列表（`/opencode-go/v1/models` 及 `/v1/models` 中的对应条目）来自 [models.dev/api.json](https://models.dev/api.json) 的 `opencode-go.models`。服务启动时先读取 `COPILOT_API_HOME`（或默认应用数据目录）下的 `models-dev-api.json`。有有效缓存时，服务立即开始监听并在后台刷新目录，此后每五分钟刷新一次；没有有效缓存时，启动会等待首次下载，获取目录失败则启动失败。刷新时有 `ETag` 或 `Last-Modified` 就使用条件请求，并将两个校验值连同 JSON 校验和保存到 `models-dev-api.meta.json`。收到 `304` 则保留现有缓存；后台刷新失败时继续使用上一份有效的磁盘或内存目录。`status: deprecated` 的模型不会出现在列表中。

##### 自定义模型服务

使用 `copilot-api auth login --provider custom` 可以通过 CLI 新增或更新其他第三方 provider。先选择手动填写，或搜索现有的 models.dev 目录。目录仅列出具有 HTTP API URL、使用 Anthropic Messages、OpenAI 兼容 Chat Completions、OpenAI Responses 或 Google Gemini 协议的 provider；不包含 `openrouter`、`github-copilot` 和 `opencode-go`。选中后会将 provider ID、协议和 API URL 预填到可编辑字段中。若 `config.json` 没有为模型显式配置价格，则使用 models.dev 的模型价格以 USD 估算 token 费用。随后输入掩码显示的 `apiKey` 和 `authType`；`authType` 可保持 type 默认值，也可选择 `x-api-key` / `x-goog-api-key` / `authorization`。桌面端的自定义 provider 表单同样支持目录选择和手动填写。

#### 管理网关 API Key

网关 API Key 存放在 `config.json` 的 `auth.apiKeyConfigs` 中，可通过 `copilot-api auth keys` 管理（每次只执行一种操作）：`--add <key>` 添加、`--remove <key>` 删除、`--list` 列出全部、`--clear` 清空。客户端通过 `x-api-key` 或 `Authorization: Bearer` 使用任意已配置的 Key 认证。未配置任何 Key 时，回环监听会以“不校验认证”的方式启动并输出一条 info 级别提示；非回环监听则拒绝启动。

旧 `auth.apiKeys` 在首次读取配置时自动迁移到新字段，旧字段保留在 JSON 中供参考。新字段存在后（包括空数组），鉴权和 CLI 只使用新字段，旧字段不会再次导入。CLI 增删 Key 会保留其他 Key 的名称、权限和额度配置。详细设置可在 Desktop 的 Providers 旁边的 API Keys 标签页管理。

### Provider 命令

`provider` 修改已配置 provider 的 `enabled` 标志：

```sh
copilot-api provider enable dashscope
copilot-api provider disable github-copilot
```

名称必须已经存在于 `config.json`。启用或禁用后，需要重启正在运行的服务。

### MCP 命令

`mcp` 启动 Responses `tool_search` 的 stdio MCP 服务。它和 `start` 是分开的进程，不会监听 gateway 端口：

```sh
copilot-api mcp
```

### Debug 命令选项

| 选项 | 说明 | 默认值 | 别名 |
| --- | --- | --- | --- |
| --json | 以 JSON 输出调试信息 | false | 无 |

<a id="example-usage"></a>

## 使用示例

npm 包常用命令（推荐 Bun >= 1.4.4）：

```sh
# 基础启动
bunx --bun @jeffreycao/copilot-api start

# 自定义端口并开启详细日志
bunx --bun @jeffreycao/copilot-api start --port 8080 --verbose

# 执行认证流程
bunx --bun @jeffreycao/copilot-api auth login

# 配置第三方 provider，然后不依赖 GitHub Copilot 启动
bunx --bun @jeffreycao/copilot-api auth login --provider dashscope
bunx --bun @jeffreycao/copilot-api start

# 以 JSON 格式输出调试信息
bunx --bun @jeffreycao/copilot-api debug --json

# 也可以全局安装，再强制使用 Bun 运行已安装 CLI
bun add --global @jeffreycao/copilot-api
bun run --bun copilot-api start
```

配置 `dashscope` 后的 OpenAI 兼容 provider 调用示例：

```sh
curl http://localhost:4141/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"dashscope/qwen3.6-plus","messages":[{"role":"user","content":"hello"}]}'

curl http://localhost:4141/dashscope/v1/messages \
  -H "content-type: application/json" \
  -d '{"model":"qwen3.6-plus","max_tokens":1024,"messages":[{"role":"user","content":"hello"}]}'
```

缓存、升级及 Node.js 运行方式详见[安装与启动](getting-started.md#using-with-bun)。
