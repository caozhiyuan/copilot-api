# Copilot Remote

[English](https://github.com/caozhiyuan/copilot-api/blob/dev/packages/remote/README.md)

**在手机上继续电脑里的 Codex 任务。** 通过浏览器继续会话、实时查看进度、处理审批，并行运行多个项目，沿用电脑已有的 Codex 配置和模型服务。无需额外的 ChatGPT 账号或网关，目前仅支持 Codex。如果你有 ChatGPT 账号，且远程功能可用，建议优先使用 [OpenAI 官方 Codex 远程方案](https://learn.chatgpt.com/docs/mobile)。

<a id="mobile-demo"></a>

手机端演示（英文，41 秒，模拟 Codex 会话）：

https://github.com/user-attachments/assets/8c1a8851-c362-42cf-a008-91a5a9d98f57

## 环境要求

- [Bun](https://bun.sh/) 1.5.0 或更高版本（Remote 使用 Bun 运行，不使用 Node.js）。
- 支持 App Server 的 [Codex CLI](https://developers.openai.com/codex/cli)（目标版本 0.180.x）。先在电脑上配置并验证模型服务可用。
- Remote 与 Codex 使用同一非管理员用户、同一操作系统环境运行。如果真实的 Codex 可执行文件不在 PATH 中（例如 Windows 解析到批处理脚本），可通过 `--codex <绝对路径>` 指定。

<a id="tailscale-quick-start"></a>

## 快速开始：Tailscale（推荐个人使用）

无需手动生成或安装证书、公网 IP、路由器端口映射。Tailscale Serve 在电脑上提供 HTTPS，访问限定在你的私有 tailnet 内。

1. 手机与电脑安装 [Tailscale](https://tailscale.com/download)，登录同一个个人 tailnet，只允许受信任的设备访问，并启用 MFA。如果手机是 Android，可能需要先断开其他 VPN。
2. 在电脑上安装 Remote：

   ```sh
   bun install -g @jeffreycao/copilot-remote
   ```

3. 在电脑终端中启动 [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)。如有提示，按指引启用 HTTPS。复制输出的 `https://...ts.net` 地址，并保持该终端运行。

   ```sh
   tailscale serve http://127.0.0.1:4151
   ```

4. 打开另一个终端，将示例 URL 替换为上一步输出的实际 HTTPS 地址（去掉末尾斜杠），并填写实际项目目录。按提示设置独立的 Remote 登录密码（至少 12 个字符，不含空白字符，最多 1024 字节）。

   ```sh
   copilot-remote init --host 127.0.0.1 --loopback-http --public-origin https://my-pc.example.ts.net --project /path/to/project
   codex app-server daemon start
   copilot-remote start --shared-daemon --keep-awake
   ```

   `--shared-daemon` 让手机和电脑上的 Codex CLI 共用同一个后台服务，方便接管正在运行的任务。`--keep-awake` 会在 Remote 运行期间请求系统阻止电脑因空闲而睡眠，屏幕仍可熄灭。

5. 手机打开同一个 HTTPS 地址，输入 Remote 密码并选择项目。Codex 在电脑上运行，浏览器无需填写 API Key。

确保 Tailscale 服务可以访问 Remote 的 `127.0.0.1` 监听端口；使用 WSL 时请留意网络环境。只使用 **Serve**，不要使用 Funnel 或公开隧道。Remote 仍会校验独立密码，不使用代理转发的身份头认证；仅电脑内部的回环监听使用 HTTP，手机始终通过 HTTPS 访问。使用结束后分别在两个终端按 Ctrl+C 停止。遇到连接问题不要通过关闭 Host 或 Origin 校验来解决。

每次安装只需执行一次 `init`。下次使用时，重新运行第 3 步的 Serve 命令和第 4 步的最后两条命令。若 Codex 后台服务已在运行，`codex app-server daemon start` 会沿用它。

在手机上访问 Remote 的可信 HTTPS 地址后，Android Chrome/Edge 菜单可选择「安装应用」或「添加到主屏幕」，iOS 在 Safari 分享菜单选择「添加到主屏幕」。支持时可通过 CA 图标以独立窗口启动。Service Worker 仅缓存带版本的公共 JS、CSS 和图标，登录、会话、实时流和文件预览始终需要实时认证连接，不支持离线查看会话。安装和 Service Worker 需要安全上下文（自签证书须先信任私有 CA）；系统或浏览器策略可能影响安装入口。

### 在手机上继续 CLI 会话

确保 Remote 与 Codex CLI（0.180+）使用相同的系统用户和 `CODEX_HOME`，并连接到同一个后台服务。原生 Windows 与 WSL 是不同环境。可用 `codex app-server daemon version` 检查服务状态。Remote 本身不会启停该服务。

如果只想在手机上独立运行任务，可跳过启动后台服务的命令，改用 `copilot-remote start --keep-awake`。独立模式无法接管 CLI 正在运行的任务。两种模式下都可以去掉 `--keep-awake`，沿用系统的睡眠设置。

在手机上选择 **History → Resume**，可以只读查看运行中的会话。点击 **Take control** 接管当前回合后，可以停止、追加文本和手动处理支持的审批。回合结束后自动释放。CLI 仍可操作，请一次只从一端发送。Remote 不会自动处理接管的审批。手机未显示或不支持的审批请在 CLI 处理。

手机创建或恢复的 Goal 可连续控制多个自动回合，直到 Goal 暂停、结束、被替换或 Remote 服务重启。手机断线重连不会丢失控制权。daemon 无法标明每个自动回合由哪端发起，执行期间请避免在同一会话中从 CLI 发送消息。

独立模式和共享模式在压缩上下文期间都会隐藏 Stop，并禁止从 Remote 中断。压缩结束后恢复操作。

## 使用 Remote

- 可通过多个 `--project` 参数注册目录，或主动启用 `--import-codex-projects` 导入 Codex 中现有的受信任项目。导入会动态更新，移除信任会阻止新的任务。项目注册是 UI 允许列表，不是操作系统沙箱。
- **Send / Steer**：按 Enter 发送消息，Shift+Enter 换行。运行中发送文本会将其追加到当前 turn，Stop 可中断任务。可以在最多四个并行的主任务之间切换，支持原生审批和问答。
- **History**：浏览当前获授权项目及 Provider 中符合条件的历史会话，Refresh 手动刷新已保存的进度。独立模式下，请先在原客户端停止任务再恢复会话。保存进度可能滞后。电脑端点击最近会话的 **…** 打开菜单，手机端长按会话打开菜单。可置顶或取消置顶；**Remove from recents** 仅移除 Remote 记录，可从 History 恢复；**Archive conversation** 同时在 Codex 归档，但不删除原生历史。运行中或目标活跃的会话可置顶，但不能移除或归档。
- **让 Codex 查询其他任务**：Codex 0.180+ 中，Remote 新建或恢复尚未加载的会话，可使用原生命名的 `mcp__codex_tui__list_threads` 和 `mcp__codex_tui__read_thread` 工具。直接让 AI 查找最近任务或总结之前的对话，无需打开 History。内置的认证回环 MCP 传输无需额外安装或修改 Codex 全局配置。仅包含同一获授权项目和 Provider 下未归档且符合 Codex 原生当前账号规则的会话（API Key 登录时原生不限制账号）；结果有大小上限，不返回原始工具输出或附件数据。列表仍只返回根会话；`read_thread` 也可以按已知 ID 读取子 Agent 会话，但完整父级链（最多八层）都必须符合相同授权规则。共享 daemon 已加载的会话保留原工具配置；不会替换原生 TUI MCP 服务，也不会通过 Remote 自己的端点授权其他客户端回合。独立模式只能读取其他客户端已保存的进度。对话文本仍可能包含敏感信息。Bearer 凭据由原生会话级 MCP 配置持有，可能保留在本地 Codex 状态中；Remote 仅持久化哈希及监听端口；请保护本地 Codex 与 Remote 私有数据目录。重启时请保留 Remote 私有数据目录及其 task-tools 端口文件；共享模式在无法恢复之前注册的端点时拒绝启动。
- **目标**：用 `/goal` 设置目标，查看 Codex 返回的状态与耗时，也可暂停、继续或清除。创建或继续目标前，请先在 **+** 菜单中关闭 Plan 模式。Codex 会按选定的模型、推理等级和 Fast 设置自动继续。暂停目标不会中断当前回合；点击 Stop 会先暂停手机管理的 Goal，再中断当前回合。需要本机 Codex 支持目标功能。
- **工具**：选择 Codex 中可用的模型与思考强度，输入 `/` 选择 `/skills` 或 `/goal`（`$` 仍可直接选技能），在 **+** 菜单使用 Plan、Fast、图片（最多四张、总计 8 MiB）和 Compact context。需要实施方案时关闭 Plan 后再发送。支持查看经过验证的子 Agent 活动、Markdown 渲染和复制代码。
- **预览文件**：点击 AI 回复里的 Markdown 文件链接、本地图片链接或 Codex 文件引用，在独立窗口只读查看宿主机上的当前内容。AI 正文或行内代码中的完整本地绝对路径也可点击；相对路径仍须明确引用，代码块不会产生文件链接。相对路径从会话的项目根目录算起。PNG、JPEG、GIF 和 WebP 图片最大 8 MiB，可切换原图大小。常见 UTF-8 源码、Markdown 和日志等文本最大 512 KiB，`src/app.ts:42` 和 `src/app.ts#L42` 会定位到第 42 行。仅可预览有权访问的会话中 AI 对应消息明确引用的文件。点击预览时内容会传到浏览器，请只授权适合远程查看的项目。
- **临时文件和生成图片**：项目外的临时文件及 Codex 状态目录中的生成图片，仅可在 AI 对应消息明确引用时预览。Windows 支持 `%TEMP%` 和 `%TMP%`，macOS 和 Linux 支持 `/tmp` 和 `$TMPDIR`。还可查看 `~/.codex/generated_images/` 或自定义 `$CODEX_HOME/generated_images/` 中的图片。即使注册为项目，其他 Codex 状态文件也不可预览。原生图片生成会显示进度；Codex 提供已保存图片路径后可点击预览。预览读取点击时的文件，临时文件清理后无法恢复。
- **查看变更**：Codex 报告变更后，最新消息下方会实时显示文件数和增删行数。点统计按钮查看只读 Diff。阅读时有新变更，点 **Refresh** 更新。回合结束后，最近的 Diff 会在状态消息仍位于已加载会话期间保留在消息下方，超出每会话内存预算时优先淘汰最旧的 Diff。代码可能包含敏感信息，仅在内存中保留，每份上限为 256 KiB 和 5,000 行，每个已加载会话合计最多 1 MiB。错过的更新或重启前的 Diff 无法从 History 恢复。
- **重新连接**：关闭浏览器或网络中断不会停止任务，重连后可以查看当前状态；停止 Remote 进程不保证运行中的任务继续。退出登录会撤销所有 Remote 浏览器会话，不会取消 Codex 任务。

## 进阶：私有网络直连 HTTPS

适合经过授权的局域网、Tailscale IPv4 地址或企业 VPN。企业场景需要 IT 明确批准、允许使用的监听地址及防火墙规则，保持访问范围私有。必须显式指定 IPv4（`127.0.0.1`、RFC 1918 私网地址或 Tailscale `100.64.0.0/10`），不支持公网或通配监听地址。

```sh
copilot-remote init --host 192.168.1.20 --project /path/to/project
codex app-server daemon start
copilot-remote start --shared-daemon --keep-awake
```

替换为实际 IP 与项目路径，默认端口为 4151（可通过 `--port` 修改）。HTTPS 初始化会自动生成私有服务端 CA 和匹配的证书，无需 OpenSSL 或 WSL。打开输出的 HTTPS 地址，通过可信渠道仅将输出的公共服务端 CA 证书（`ca.crt`）传输到手机。校验 SHA-256 证书指纹后，将其安装到设备的 CA 信任库：Android 使用系统 CA 证书安装菜单；iOS 安装证书描述文件后在证书信任设置中启用对应根证书信任；电脑使用当前用户的适当证书存储。设备管理策略可能不允许安装证书。不要忽略浏览器证书警告，停止使用时应从设备信任库移除该私有 CA。

也可通过 `--cert /path/to/fullchain.pem --key /path/to/private-key.pem` 使用自己的有效服务端证书。如果通过 DNS 名称连接，使用 `--origin https://remote.example.test:4151`，所提供的证书必须匹配浏览器访问的主机名。服务端私钥必须留在电脑上。若要更换监听地址或证书，请停止 Remote，通过 `COPILOT_REMOTE_HOME` 指定独立数据目录重新配置，初始化不会覆盖现有安装。

### 可选双向 TLS（mTLS）

如需在 HTTPS 直连模式中加强设备认证，可在初始化时添加 `--mtls`：

```sh
copilot-remote init --host 192.168.1.20 --project /path/to/project --mtls
codex app-server daemon start
copilot-remote start --shared-daemon --keep-awake
```

按提示设置单独的客户端证书导入密码。将输出的公共服务端 CA（`ca.crt`）与密码保护的 `phone.p12` 传输到获授权的手机，在设备证书设置中信任服务端 CA，并导入 `phone.p12` 作为客户端身份凭据。保护好证书包和导入密码，导入后删除传输副本。设备需要在 HTTPS 握手时提供有效客户端证书，**同时仍需要 Remote 登录密码**。不要把任何服务端或 CA 签名私钥传到手机。如果使用自己的客户端凭据（包括自定义服务端证书），可改用 `--client-ca /path/to/client-ca.pem` 指定专用客户端信任 CA，不使用 `--mtls`。

mTLS 要求 HTTPS 在 Remote 本身终止，不能使用 Tailscale Serve 或其他 HTTP 反向代理。在获授权的纯 TCP 转发场景中，mTLS 支持回环监听和另一个外部 `--origin`（包括不同端口），证书必须匹配访问地址中的域名或 IP。不能和 `--loopback-http` 一起使用。客户端凭据丢失时应撤销会话并轮换专用客户端 CA 和凭据；不提供单个客户端证书的吊销功能。

### 其他本地与代理访问

仅限本机开发时可使用 `--host 127.0.0.1 --loopback-http`，不设置 `--public-origin`，访问 `http://127.0.0.1:4151`，使用支持回环 Secure Cookie 的浏览器。获得授权的同机 HTTPS 反向代理可参照 Tailscale 示例设置 `--public-origin`。必须使用一个精确的 HTTPS origin（包括非默认端口，不带路径和末尾斜杠）；代理必须保留 Host 和 Origin、强制 TLS、仅连接本机回环 HTTP 后端并限制访问范围。不得暴露 HTTP 监听端口。切换 origin 时需要分别登录。

## 安全与本地配置

查看[隐私与安全](https://caozhiyuan.github.io/copilot-api/zh/privacy/#remote)，了解远程访问权限、数据清理和漏洞私报方式。

- Remote 是面向单个使用者的编程工具，不是通用远程终端或多用户服务器。认证后的用户能够行使 Codex 实际拥有的执行权限。请沿用获批准的沙箱与审批策略，坚持最小权限；Remote 不会自动批准不受支持的操作或凭据请求。
- 使用密码认证、Secure/HttpOnly/SameSite=Strict 会话 Cookie、精确的 Host/Origin 和 CSRF 校验。设备丢失时及时退出所有会话。Shell 命令（包括参数和路径）、搜索内容和模型回复可能包含敏感信息，不要在提示词和命令行中加入秘密。工具摘要不会暴露原始工具结果或隐藏的思考内容。
- 配置、密码哈希、TLS 文件和短会话索引保存在独立的本地数据目录；Codex 保留原生历史。保持目录仅由本人访问，不要共享。Windows：`%LOCALAPPDATA%\copilot-remote`；macOS：`~/Library/Application Support/copilot-remote`；Linux/WSL：`${XDG_DATA_HOME:-$HOME/.local/share}/copilot-remote`。可通过 `COPILOT_REMOTE_HOME` 修改。
- 修改配置或密码（`copilot-remote passwd`）前先停止服务。自动化本地配置可使用 `--password-stdin` 从标准输入读取一行密码（同时使用 `--mtls` 时读取两行：Remote 密码、单独的导入密码），不用把密码放到命令参数中。确认 Remote 进程已退出后，才能清理遗留的 `remote.lock`。

## 源码与发布

```sh
bun install --frozen-lockfile
bun run remote --help
```

Remote 是独立 npm 包，不包含在网关及其 Docker、native 和 Desktop 发行版本内。维护者使用 [Remote 发布工作流](https://github.com/caozhiyuan/copilot-api/blob/dev/.github/workflows/release-remote.yml) 和匹配的 `remote-v<version>` 标签发布，正式版使用 `latest`，预发布版使用 `beta`。发布前需为 `release-remote.yml` 配置 npm Trusted Publishing，无需长期保存 npm Token。原生能力详见 [Codex App Server 协议](https://developers.openai.com/codex/app-server)。
