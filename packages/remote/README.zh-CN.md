# Copilot Remote

[English](https://github.com/caozhiyuan/copilot-api/blob/dev/packages/remote/README.md)

一个轻量、独立的本地 Codex App Server 浏览器客户端。适用于个人电脑，或经过 **IT 明确授权** 的企业网络，由一名受信任的操作者使用。Remote 暂时仅支持 Codex，不运行 AI 网关或公共中继服务，远程访问也不需要 ChatGPT 账号。ChatGPT 用户也可以使用官方 Codex 远程控制方案（以功能可用性及所在组织的政策为准）。

<a id="mobile-demo"></a>

手机端演示（英文，41 秒） · 使用模拟 Codex 会话录制。

https://github.com/user-attachments/assets/8c1a8851-c362-42cf-a008-91a5a9d98f57

## 环境要求

- [Bun](https://bun.sh/) 1.5.0 或更高版本（见软件包的 `engines`）。Remote 运行于 Bun，而非 Node.js。
- 如果希望 Remote 自动生成 TLS 证书，需要 PATH 中有 OpenSSL 1.1.1 或更新版本。仅生成证书时需要 OpenSSL。
- 已正常运行且支持 App Server 的本地 Codex CLI（目标版本：Codex CLI 0.180.x）。请先在宿主机上完成 Codex 配置并验证，使用已有 API Key 或自定义 Provider，以及获准的沙箱和审批设置。
- 宿主进程需要能够访问 Codex 原生可执行文件。如果 Windows 上的 `codex` 解析到批处理转发脚本，而非可执行文件，请使用 `--codex C:\path\to\codex.exe`。
- Remote 与 Codex 应在同一操作系统环境下，以同一个**非管理员**用户运行。使用 WSL 时，请在 WSL 内运行这两个程序。

## 构建和运行

从本仓库构建：

```sh
bun install --frozen-lockfile
bun run --cwd packages/remote build
bun packages/remote/dist/cli.js init --host 127.0.0.1 --project /path/to/project
bun packages/remote/dist/cli.js start
```

独立 npm 包发布后，可使用等效命令：

```sh
bun install -g @jeffreycao/copilot-remote
copilot-remote init --host 127.0.0.1 --project /path/to/project
copilot-remote start
```

按照下文说明信任生成的公开 CA 证书。在同一台电脑上打开 **https://127.0.0.1:4151**，输入独立的 Remote 密码（至少 12 个字符，最多 1024 字节，不能包含空白字符，建议使用较长且唯一的密码），选择已注册的项目并开始会话。浏览器端无须填写 API Key。使用多个 `--project` 参数可注册多个目录，也可以显式开启下文介绍的 Codex 受信任项目导入。模型和推理强度来自宿主机的 Codex 模型目录。

每个浏览器独立选择会话。Remote 通过一个本地 Codex App Server 支持最多四个独立父任务同时执行，每个会话同一时间最多运行一个 turn。Recent conversations（最近会话）显示运行状态、待审批状态以及总运行数。切换项目或会话、启动其他任务、返回正在运行的会话，都不会打断其他任务。Stop、Steer、审批及输入操作始终针对所选会话及其原生 turn；过期的 Stop 或 Steer 操作不会影响替换后的 turn。如果四个任务槽位均已占用，请等待任务完成或停止其中一个，Remote 不会自动排队。并行任务共享宿主机的 CPU、内存和 Provider 配额，请协调同时修改同一文件或工作树的任务。

Remote 在收到 Codex 报告的原生助手消息增量时立即展示。如果 Codex 或其上游 Provider 仅发送完整消息，Remote 会在收到时展示，而不会模拟流式输出。仅在 Codex 报告原生推理活动时显示 Thinking（思考中）；经过核验的推理项完成事件会在实时会话中保留一条 Thought 标记。收到助手消息增量时显示 Responding（回复中）。仅等待模型或单独执行工具时，不显示该活动指示器。待审批和上下文压缩有各自的状态展示。Remote 不展示隐藏的推理文本。经过核验的子 Agent 实时详情也可显示这些状态；已保存的 History 仍为只读，不显示实时状态。仅当 Codex 提供有效的推理项完成时间时展示对应的 Thought 标记，不推断缺失的标记。如果 Codex 报告上下文压缩事件，Remote 显示实际观测到的开始和完成状态。Codex 报告 Token 用量时，Remote 显示当前上下文最新使用的 Token 数及模型报告的上下文窗口，而不是会话累计用量或推测的压缩阈值。按 Enter 发送消息，Shift+Enter 换行；输入法组字期间不会触发发送。

New conversation（新建会话）创建的是尚未发送的草稿，并非最近会话记录或 Codex 线程。仅在发送第一条有效消息后，才创建 Codex 会话并将其加入最近列表。切换会话会清除浏览器中未发送的文字；未实际创建的草稿在内存中有数量上限，不会持久化，也不会显示在最近会话中。重启 Remote 会清除这些草稿。为限制进程内存占用，Remote 每次运行最多保留 64 个已加载的会话状态，其中最多包含 32 个未发送的草稿；较早的空闲草稿可被回收。达到已加载状态上限时，可以归档一个空闲会话，或在运行任务完成后重启 Remote。重启不会删除已经持久化的 Codex 原生会话历史。

在项目侧栏选择 **History**（历史会话），可以查看所选授权项目下当前 Provider 已索引、未归档的父会话，包括 Codex API 明确支持查询的所有非子 Agent 来源类型（`cli`、`appServer`、`vscode`、`exec` 和 `unknown`）。Codex API 不提供通用的自定义来源或全部来源过滤器，因此部分自定义来源的历史可能不会出现。History 也包含符合条件、已在最近会话中的会话。点击 **View**（查看），可只读查看最近最多 50 条已保存消息，不会恢复原生会话、将其加入最近会话或改变当前选中的 Remote 会话。使用 **Refresh**（刷新）手动读取最新保存的进度，不会自动轮询或建立流式连接。 图片显示为 `[Image]`，Remote 请求延迟加载的图片引用，并在必要时缩小分页以保持历史读取的响应大小限制。已保存的进度可能滞后于外部客户端的工作，Remote 无法确认外部 turn 是否仍在运行或已完成。当 Codex 报告活跃工作时，Resume 不可用。选择 Resume（继续会话）会继续同一个原生会话；仅当它尚未出现在最近会话中时，才会添加。Remote 最多显示最近 20 个 turn，历史过大时使用更小的分页。Codex 保留原始会话及其模型和推理强度设置。如果无法确认消息是否成功发送，请先检查会话，再确认是否重发。

在 Remote 中接管同一个历史会话之前，先停止其他 Codex 客户端中该会话的工作：Remote 可以拒绝 App Server 报告的活跃会话，但不能可靠检测所有外部客户端。Remote 中其他独立会话仍可继续运行。Remote 不扫描 rollout 文件，不切换账号或 Provider，也不导入子 Agent 会话。未索引或不受支持的会话可能不会显示。

要从最近会话中移除一个空闲会话，请选择其归档操作并确认。Remote 将归档 Codex 会话，而非永久删除历史；已归档会话从 Remote 列表移除，可使用 Codex 自身的取消归档操作恢复。如果 Codex 确认旧的本地记录不存在已存储会话，则移除该记录仅清理 Remote 列表。

默认使用 HTTPS，包括环回地址。初始化时必须使用 `--host` 显式选择监听 IPv4 地址（仅在本机访问时使用 `127.0.0.1`）；该地址会保存，后续 `start` 读取此配置。默认端口为 4151，可通过 `--port` 修改。不支持公网或通配监听地址。允许的网络地址为 RFC 1918 私有 IPv4 和 Tailscale IPv4 地址范围（`100.64.0.0/10`）；环回地址仅用于本机访问。默认 HTTPS Origin 为配置的地址和端口，也可使用 `--origin` 显式设置（证书必须与该 Origin 匹配）。

CLI 在本地提示输入密码，不显示输入内容。`--password-stdin` 可通过经授权的本地密钥管理器或管道读取一行密码；请勿将密码放在 Shell 命令参数、源码文件或浏览器配置中。

## 会话工具

主会话、历史预览和子代理详情中的助理消息支持 Markdown，包括表格和任务列表。点击代码块上的 **Copy** 可复制代码。宽表格和代码块可横向滚动。只有 HTTP 和 HTTPS 链接可在新标签页打开。Remote 忽略原始 HTML，图片仅显示描述，不自动下载。 [手机端预览](https://github.com/caozhiyuan/copilot-api/blob/dev/docs/screenshots/remote-markdown.png)

打开模型选择器旁的 **+** 菜单。Plan 和 Fast 设置在发送下一条消息时生效。如果新模型支持当前的推理强度，切换模型时会保留该设置，同时开关 Plan 也一样。你也可以在发送前手动选择其他推理强度。Codex 接受消息后，已连接的浏览器会看到新设置。切换会话会清除未发送的设置变更。

- **技能（Skills）**：输入 `/skills` 并按回车，或在词首输入 `$`，即可搜索 Codex 为当前项目启用的技能。选中一项后可继续编辑消息，点击发送才会开始新的 turn。运行中补充消息（Steer）仍只接受文本。
- **运行中补充消息（Steer）**：向当前正在运行的 Codex turn 发送额外的文字消息。Codex 工作时可继续输入，点击普通 Send 按钮或按 Enter，Remote 会自动向当前 turn 发送补充指令，无须切换模式或使用专门的按钮。Stop 仍可独立使用。Remote 使用 Codex 原生的 `turn/steer` 操作并绑定准确的活跃 turn ID，不会为未来的 turn 排队、新建第二个 turn、修改模型或模式，也不会覆盖 Codex 自身配置的中断和审批策略。图片及设置修改只能用于下一条普通消息，不能用于 Steer。如果原 turn 已结束、发生变化或拒绝了补充消息，草稿仍保留；若无法确认消息是否送达，请先检查会话，再显式确认是否重发。
- **Plan 模式**：使用 Codex 内置的规划指令。可在会话中回答后续问题。被标记为秘密输入的问题会被拒绝。希望 Codex 实施方案时，关闭 Plan 模式，再发送一条后续消息。
- **Fast 模式**：在支持的模型上选择优先服务等级。可用性由模型目录决定，仍受 Provider 和组织设置约束。
- **添加图片（Add images）**：支持从文件选择器或剪贴板添加 PNG、JPEG 和 WebP 格式的图片。最多四张图片，总大小不超过 8 MiB，可仅发送图片或同时发送文字。发送前检查缩略图并移除不需要的图片。Remote 将原始文件以内联方式发送给 Codex，宿主机和 Provider 可能保留这些图片。其他浏览器和恢复的历史会话显示图片占位符。
- **手动压缩上下文（Compact context）**：请求 Codex 立即压缩所选空闲会话的上下文，并保留输入框中未发送的文字及图片。新草稿需发送首条消息后才能使用压缩功能。进度和完成状态来自 Codex 事件。

## 可选功能：防止电脑自动休眠

如果希望宿主机保持可供远程访问，可使用以下方式启动本地服务：

```sh
copilot-remote start --keep-awake
# Source checkout:
bun packages/remote/dist/cli.js start --keep-awake
```

该参数**默认关闭**，仅对本次 Remote 进程有效。它请求系统防止自动空闲休眠，而非阻止屏幕休眠。Remote 及其辅助进程退出（包括异常终止）后，操作系统会释放阻止休眠的机制。它不修改系统电源设置，也不阻止手动休眠、关机、合盖策略或低电量保护。保持笔记本电脑唤醒会增加电池消耗，请视情况接入外部电源。

- Windows 通过本地 Windows PowerShell 辅助进程使用原生 [SetThreadExecutionState](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-setthreadexecutionstate) API。
- macOS 使用内置的 `caffeinate -i` 命令，与 Remote 进程生命周期绑定。
- Linux 使用 [systemd-inhibit](https://www.freedesktop.org/software/systemd/man/latest/systemd-inhibit.html) 的空闲休眠阻止机制，需要可访问的 systemd-logind 服务。不同桌面电源管理器可能采用不同的空闲机制。WSL 在支持时可请求 Linux 侧的休眠阻止，但这不会阻止 Windows 宿主机休眠。

缺少所需组件或权限时，Remote 会在本地报告警告，并继续正常提供服务。无须管理员权限，不会覆盖系统策略，也不提供浏览器端电源控制。只在你获准管理的设备上开启，并遵守企业 IT 电源管理策略。

## 可选功能：导入 Codex 中的受信任项目

默认情况下，Remote 仅开放通过 `--project` 显式注册的目录。如需使用本地 Codex 配置中已标记为受信任的项目，可在初始化时显式开启：

```sh
copilot-remote init --host 127.0.0.1 --import-codex-projects
copilot-remote start
```

`--import-codex-projects` 可与一个或多个 `--project` 注册参数组合使用。该设置以 `importCodexProjects` 保存到本地；Remote 停止时可在 `config.json` 中修改。远程访问时请将监听地址替换为下文所述、已获批准的私有 IPv4 地址。

开启后，Remote 从与 Codex 相同的本地绝对 `CODEX_HOME` 目录（默认：`~/.codex`）读取 `config.toml`。仅导入 `[projects."…"]` 中设置了 `trust_level = "trusted"`、已实际存在的绝对项目目录，并根据解析后的真实路径去重。不会导入其他 Codex 设置、凭据或无关的会话 ID。如果配置缺失或无效，不会导入任何项目；已显式手动注册的项目仍可使用。

服务运行期间每五秒刷新已导入项目，并在新建或恢复会话、启动或引导 turn、处理审批前再次检查。移除项目或修改其信任等级会撤销该项目的导入授权；通过 `--project` 独立注册的项目仍受到显式授权。撤销授权会隐藏导入会话及其输出、拒绝待处理审批，并阻止新的 turn；仍可停止正在执行的 turn。除非显式开启导入功能，Codex 本地信任设置**不等于**远程访问授权。经过身份验证的浏览器也不能注册任意路径。

## 本地私有配置

配置、TLS 相关文件以及 Remote 自己管理的会话索引保存在**独立的**本地数据目录中：

- Windows：`%LOCALAPPDATA%\copilot-remote`
- macOS：`~/Library/Application Support/copilot-remote`
- Linux/WSL：`${XDG_DATA_HOME:-$HOME/.local/share}/copilot-remote`
- 可在本地通过 `COPILOT_REMOTE_HOME` 覆盖。

`config.json` 保存监听地址、端口、预期 Origin、获授权 HTTPS 反向代理的可选 `publicOrigin`、TLS 证书和密钥路径（HTTPS 模式）、Codex 可执行文件路径、本地项目注册信息、可选的 Codex 项目导入参数，以及加盐的 scrypt 密码哈希（不会保存明文密码）。会话索引包含线程 ID、项目映射和简短标题。会话历史仍保存在 Codex 原有的本地存储中。

编辑配置或使用 `copilot-remote passwd` 修改密码前，请先停止 Remote。保持项目 ID 不变；路径必须能够解析到已注册的目录。请勿与其他用户共享此数据目录。Unix 系统以受限权限创建文件；Windows 上请将目录保存在自己的用户配置目录中，并设置适当的 ACL。异常退出后，必须**确认没有 Remote 进程正在运行**，才可删除 `remote.lock`。

## HTTPS 与证书信任

其他设备访问时必须使用 HTTPS。只在同一台电脑上调试时，可以初始化一个显式启用 HTTP 的新配置，无须生成证书：

```sh
copilot-remote init --host 127.0.0.1 --loopback-http --project /path/to/project
copilot-remote start
```

在这台电脑上打开 **http://127.0.0.1:4151**。此模式只接受字面地址 127.0.0.1 和配置的端口，不接受局域网地址、域名或转发的 Origin。仍需使用 Remote 密码登录，且执行严格的 Host、Origin 和 CSRF 校验。会话 Cookie 继续使用 Secure、HttpOnly 和 SameSite=Strict；请使用支持环回地址 Secure Cookie 的浏览器，否则使用默认 HTTPS 模式。请勿通过公网隧道暴露本地调试监听端口。

如果在同一台电脑上使用**获授权的 HTTPS 反向代理**，可在初始化时指定唯一的外部浏览器 Origin：

```sh
copilot-remote init --host 127.0.0.1 --loopback-http --public-origin https://remote.example.test --project /path/to/project
copilot-remote start
```

`init` 会将可选的 `publicOrigin` 字段保存到 `config.json` 中，`start` 无须额外参数。也可以在停止 Remote 后，直接在已启用环回 HTTP 的配置中添加或移除该字段。它必须是唯一、规范的 `https://` Origin，不包含路径、末尾斜杠、凭据、查询参数或片段。如果代理使用非默认的 HTTPS 端口，应在 Origin 中注明（无须与本地监听端口相同）。代理须为此 Origin 提供有效的 TLS，通过本机 IPv4 环回 HTTP 连接 Remote，保留原始 Host 和 Origin 标头，并仅允许获授权的客户端访问。建议使用专属域名。Remote 不信任转发的 Host、协议或身份标头。本机浏览器仍可直接访问本地 HTTP 地址，代理客户端使用配置的 HTTPS 地址。Host 和浏览器 Origin 必须对应同一个地址，不能混用。两个地址的主机名不同时，需要分别登录。密码认证、Secure/HttpOnly/SameSite=Strict Cookie、CSRF 校验、会话撤销和 SSE 保持不变。代理的 TLS 和访问策略由部署者负责；不要暴露 HTTP 后端或绕过网络、设备限制。

如果未指定 `--cert` 和 `--key`，初始化时会生成私有 CA 及服务器证书，后者的主体备用名称（SAN）与配置的 HTTPS Origin 匹配。签发后，CA 签名私钥会被销毁。CLI 会输出公开的 `ca.pem` 文件路径及其 SHA-256 指纹。请将服务器私钥安全保存在宿主机，**绝不要传输到浏览器或其他设备**。

使用自动生成的证书时，请通过受信任的传输方式，将**仅有的公开 CA 文件 `ca.pem`** 传输到每个已授权设备。信任证书前，请将其 SHA-256 证书指纹与本地 CLI 输出的值核对。比如在宿主机上，可通过 OpenSSL 显示证书指纹：

```sh
openssl x509 -in /path/to/ca.pem -noout -fingerprint -sha256
```

如果设备要求 DER 编码的 `.crt` 文件，请只转换公开 CA：`openssl x509 -in ca.pem -outform DER -out ca.crt`。证书指纹不会发生变化。

- Windows：打开 Windows 证书导入向导，选择**当前用户**证书存储区，将核验后的 CA 导入**受信任的根证书颁发机构**。
- Android：在系统设置中查找安装 CA 证书的选项（具体入口及是否允许安装取决于操作系统版本、设备及管理策略）。确认指纹后安装核验过的公开 CA 证书，不要安装服务器证书或私钥。使用信任已安装 CA 的浏览器。
- 其他桌面系统：在相应的操作系统或浏览器证书存储区信任核验过的 CA。

安装根 CA 意味着信任其签发的证书。只在你控制的设备或管理员明确允许的设备上安装。受管理设备的策略可能禁止安装 CA。不要忽略证书警告、降级到 HTTP 或绕过这些策略。停用 Remote 安装时，从设备的信任存储区移除私有 CA。

也可使用来自已受信任的组织 CA 或私有 CA 的证书及匹配的私钥。使用 PEM 文件，确保证书有效且未过期，包含完整的必要证书链，私钥匹配，并且 SAN 与预期浏览器 Origin 匹配：

```sh
copilot-remote init --project /path/to/project --host 192.168.1.20 --cert /path/to/fullchain.pem --key /path/to/private-key.pem
copilot-remote start
```

指定的私钥必须保存在宿主机。监听 IP 或 Origin 发生变化时，请先停止 Remote，然后在独立的本地数据目录中重新初始化（设置 `COPILOT_REMOTE_HOME`），或更新本地配置中的监听地址、匹配的 Origin 以及有效的证书和私钥。仅在需要时信任 CA；从客户端信任存储区移除已停用的 CA。

### 可选双向 TLS（客户端证书）

启用 HTTPS 时，初始化增加 `--client-ca /path/to/client-ca.pem` 后，每个连接都必须在 HTTP 请求处理之前出示由指定专用 CA 签发的有效 TLS 客户端证书。Remote 独立密码和会话保护仍然生效。不指定该参数时，原有 HTTPS 和环回 HTTP 部署不变。客户端 CA 文件必须包含有效的 PEM CA 证书，不能与 `--loopback-http` 一起使用。

```sh
copilot-remote init --host 127.0.0.1 --port 4151 --project /path/to/project \
  --client-ca /path/to/client-ca.pem
copilot-remote start
```

如果经过授权的纯 TCP 传输连接到环回监听地址，双向 TLS 还允许显式指定一个不同的 HTTPS `--origin`（包括不同端口），例如 `--origin https://203.0.113.10:8443`。服务器证书必须与此 Origin 匹配，TLS 必须在 Remote 本身终止；在反向代理处终止 TLS 不能代替 Remote 验证浏览器客户端证书。监听地址仍仅允许明确的私有或环回 IPv4，且仅接受配置的 HTTPS Origin。请遵守网络和设备管理策略，该功能不代表获得暴露公司工作站的授权。

使用自己控制的专用客户端 CA，为每个获授权设备签发用于客户端身份验证的证书。将客户端证书及其私钥（通常为有密码保护的 PKCS#12 文件）导入设备证书存储。如果服务器使用私有 CA 签发的证书，还需单独信任已核验的公开服务器 CA。绝不要将服务器私钥或 CA 签名私钥放在客户端设备上。需要替换客户端信任根时，停止 Remote，修改本地配置中的绝对路径 `tls.clientCa`，再重启。设备凭据遗失后，撤销 Remote 浏览器会话并轮换专用 CA，仅向剩余获授权设备签发新证书。Remote 不提供单张证书撤销功能，也不信任 HTTP 标头提供的证书身份。

### 手动生成证书（OpenSSL）

除非需要自行创建或管理证书，否则建议使用初始化时的内置证书生成功能。在 Linux、macOS 或 WSL 中手动生成时，请确认 `openssl version` 显示 OpenSSL 1.1.1 或更新版本（macOS 可能自带 LibreSSL，请使用 PATH 中受信任的 OpenSSL 安装）。将 `IP` 替换为实际的私有监听地址。以下命令请在本地 Shell 中以自己的用户账号运行，而不是在仓库目录中运行：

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

Shell 退出时会删除一次性使用的 CA 签名私钥、CSR 和扩展配置文件，只保留服务器证书（`server.pem`）、服务器私钥（`server-key.pem`）及公开 CA（`ca.pem`）。请保护此目录。如果使用基于 DNS 的 HTTPS Origin，可以在扩展配置文件中改用 `subjectAltName=DNS:your.approved.internal.name`，使用 `-verify_hostname your.approved.internal.name` 代替 `-verify_ip "$IP"` 进行验证，并在初始化时通过 `--origin` 指定对应的 HTTPS Origin。监听地址仍需使用 `--host` 指定准确的私有 IPv4。

在下面的 Linux/macOS 示例中，使用上述命令输出的目录：

```sh
TLS_DIR="$HOME/copilot-remote-tls.REPLACE_ME"
copilot-remote init --host 100.100.10.20 --project /path/to/project \
  --cert "$TLS_DIR/server.pem" --key "$TLS_DIR/server-key.pem"
copilot-remote start
```

如果通过 WSL 为**原生 Windows**生成证书，请在 WSL 的私有 Linux 用户目录中执行上面的 OpenSSL 命令。在 Windows PowerShell 中，在自己的用户配置目录下创建专用目录，并核实 NTFS 权限仅允许当前用户以及获授权的系统或管理员账号访问：

```powershell
$tlsDir = Join-Path $env:LOCALAPPDATA 'copilot-remote-manual-tls'
New-Item -ItemType Directory -Path $tlsDir -Force
icacls $tlsDir
```

然后在 WSL 中，将**仅有的三个生成文件**复制到同一台电脑上经过核验的 Windows 目录。请替换目录后缀以及 Windows 用户名：

```sh
TLS_DIR="$HOME/copilot-remote-tls.REPLACE_ME"
WIN_TLS_DIR='/mnt/c/Users/YOUR_WINDOWS_USER/AppData/Local/copilot-remote-manual-tls'
cp -- "$TLS_DIR/server.pem" "$TLS_DIR/server-key.pem" "$TLS_DIR/ca.pem" "$WIN_TLS_DIR/"
```

复制到 Windows 的服务器私钥受到 NTFS 访问规则保护，而非 Linux 文件权限位。切勿复制 CA 私钥，也不要将证书目录发布到仓库中。回到 PowerShell，使用 Windows 路径初始化 Remote：

```powershell
$tlsDir = Join-Path $env:LOCALAPPDATA 'copilot-remote-manual-tls'
copilot-remote init --host 100.100.10.20 --project "D:\path\to\project" `
  --cert "$tlsDir\server.pem" --key "$tlsDir\server-key.pem"
copilot-remote start
```

将公开 CA 的 SHA-256 证书指纹与本机输出值核对，并按照上文的设备信任说明操作。仅将 `ca.pem` 传输到手机。服务器证书过期或 IP 发生变化时，生成新的证书，并按需更新信任设置。

## 个人设备：通过 Tailscale 直接访问

使用个人电脑的 Tailscale IPv4 地址作为 HTTPS 监听地址，不使用公网地址。

1. 在电脑和手机上安装 Tailscale，登录同一个个人 tailnet，在身份提供商处开启 MFA，并仅批准可信设备。在电脑上运行 `tailscale ip -4`，获取实际的 Tailscale 主机 IP。
2. 使用该地址初始化 Remote（替换示例 IP 和项目路径）。对于 Windows 宿主机：

   ```powershell
   copilot-remote init --project "D:\path\to\project" --host 100.100.10.20
   copilot-remote start
   ```

3. 按上文说明信任生成的公开 CA，或配置已有受信任的证书及私钥。通过电脑防火墙和 [Tailscale grants](https://tailscale.com/docs/features/access-control/grants)，仅允许已授权的手机或设备访问 TCP 4151 端口（或你配置的端口）。检查现有的宽泛访问规则；新增一条允许规则不会覆盖原有规则。Remote 与 Codex 应运行在同一个操作系统环境中，并且该环境应能够使用指定的私有地址。
4. 手机连接 Tailscale 后，打开 `https://100.100.10.20:4151`（使用你自己的 IP 和端口），输入独立的 Remote 密码登录。Codex、项目文件及 API 凭据均保留在电脑上。

无须配置 Exit Node、Tailscale Serve 或 Funnel。Android 通常只支持同时启用一个 VPN，因此个人设备可能需要先断开其他 VPN。切勿通过 Funnel、公开端口转发或任何公共隧道暴露监听端口。不需要远程访问时，请停止 Remote。

## 企业设备：通过获授权的私有 VPN 直接访问

在公司工作空间使用 Remote 前，必须获得 IT 明确批准。手机通过企业 VPN 使用其正常的身份验证及 MFA 接入。能够连接 VPN 并不意味着获准访问工作站。只使用经公司批准并且可到达的宿主机私有 IPv4 地址（如下例所示），由 IT 在网络及宿主机防火墙中批准手机或 VPN 来源与 Remote 的 TCP 端口。

```sh
copilot-remote init --project /path/to/project --host 10.20.30.40
copilot-remote start
```

使用已获准手机信任的证书。如果 IT 允许生成私有 CA，按上文流程设置信任；否则，由 IT 提供受信任的证书及私钥。获授权的手机接入 VPN 后，打开 `https://10.20.30.40:4151`（替换为实际的宿主机地址和端口）。无需使用 HTTPS 反向代理。不要绕过 VPN、终端设备限制、Coding Agent 管理策略或证书要求，也不要在公网暴露任何服务端口。

Remote 仍要求独立密码登录。会话 Cookie 设置了 Secure、HttpOnly 和 SameSite=Strict 属性，会话有效期为八小时。Sign out（退出登录）撤销所有浏览器会话并关闭对应的事件流，但不会停止正在执行的 Codex 任务。所有改变状态的请求都会验证 Origin 与已认证的 CSRF Token。客户端不信任转发的身份标头。被盗用的已认证浏览器会话具有 Coding Agent 访问权限；设备遗失时应立即撤销会话。

## 安全边界与限制

- 浏览器不能选择任意目录、转发 JSON-RPC、使用通用终端或文件 API、修改 Codex 配置，也不能通过本服务获取宿主机的 API Key。
- 已注册项目仅是 **UI 允许列表，不是操作系统沙箱**。Codex 以宿主用户身份，遵循实际生效的本地及组织管理策略执行任务。如果配置了不受限制的执行权限，经过认证的 Remote 用户便可通过提示词行使这些权限。请使用经批准的最小权限 Codex 策略，不要为了远程功能放宽权限。
- 当原生命令及文件修改审批的详情能够完整呈现时，Remote 会展示这些审批提示。仅提供允许一次及拒绝这两种选择；不受支持的权限、凭据请求和其他操作将被拒绝，而非自动批准。待处理审批会过期。特别是，Remote 不实现人工命令检查点功能，也不会绕过自动审核。
- 关闭浏览器或断开 VPN 不会取消正在执行的任务。重新连接后会显示当前快照，包括尚未处理的审批。使用 Stop 中断 turn。Remote 进程重启后，选择其管理的已保存会话可恢复历史；正在执行的子 Agent 任务不保证在重启后继续运行。
- 仅可选择 Remote 创建的会话，或通过获授权 Codex History 列表显式恢复的会话。子 Agent 活动以只读方式展示，其事件及历史均属于当前选定的父会话。状态及有限长度的父 Agent 指派任务预览仅在 Codex 报告时显示；没有报告名称的 Agent 使用简短 ID 标识。模型及推理强度来自 Codex 报告的值（V1 为请求值，V2 为解析后的实际值），可能缺失。点击面板中的 Agent，在 Codex 能验证该子 Agent 属于当前父会话，且其工作目录与已注册项目匹配时，可查看其有限的只读历史。Remote 使用元数据验证及有界的历史读取，不会恢复、发送消息至子线程或控制子线程。一些临时或较早的线程没有可读历史，Remote 会报告这种状态，而不会编造活动。已核验的子 Agent 详情打开时，Remote 通过独立的、限定范围的连接流式展示 Codex 报告的安全子项更新。主会话、子 Agent 详情及只读 History 中的命令执行记录均显示 Codex 报告的原生 Shell 命令（包括参数和路径），最多 4,096 个字符，并在可用时显示执行状态、退出码和耗时。Web 搜索记录显示有界的原生搜索词、页面来源及页内查找关键词（不显示完整 URL），并展示已报告的执行状态；不会包含搜索结果。显示的 Shell 命令与搜索输入可能含敏感信息。可识别的凭据类搜索文本会被省略，但无法可靠识别任意秘密。其他工具摘要仍仅显示文件基本名称、工具名称及报告的完成详情；工具摘要不包含原始命令输出、补丁、MCP 参数及结果和推理内容。Remote 先读取近期原生历史，在子 Agent 结束时校准显示的内容。收到实际原生子 Agent 事件后，不再定期轮询历史。如果原生事件不可用或限定范围的连接断开，正在查看的活跃子 Agent 详情会回退为有界只读历史刷新（通常每四秒一次）。关闭详情或在某个浏览器中切换父会话，会停止该浏览器的限定范围事件流及回退刷新，不影响另一个浏览器中已获授权的事件流。Remote 不会为了启用流式更新而恢复或控制子 Agent。Remote 不接管已经运行的 Codex CLI/Desktop 会话，不提供中继、共享守护进程控制、多用户角色或公开服务器模式。
- 服务将不受信任的模型及工具输出作为文本返回，不记录会话正文日志。执行的 Shell 命令及其参数和路径可能会被已认证的 Remote 查看者看到。请勿将凭据放进命令文本，也不要在提示词、工具输出或项目内容中包含凭据和无关隐私文件，并且仅授权可信设备。模型仍可能在响应中包含敏感内容；请仅在获授权的信任范围内使用本工具。

App Server 协议带有版本，参阅[官方文档](https://developers.openai.com/codex/app-server)。现有网关的 npm、Docker、native 以及 Electron 发布版本不会导入该包，也不会启动其监听端口。

## 独立 npm 发布（维护者）

Remote 在 `packages/remote/package.json` 中维护独立版本号，并使用自己的[发布工作流](../../.github/workflows/release-remote.yml)。更新版本号并检查 Remote 的改动后，为经批准的 commit 创建 `remote-v<version>` 标签（例如 `remote-v0.1.0`）；准备好后推送该特定标签。工作流会拒绝版本号不匹配的标签，验证实际安装的 tarball 后，将完全相同的构建产物发布至 npm。稳定版使用 `latest`；预发布版（例如 `remote-v0.2.0-beta.1`）使用 npm 的 `beta` dist-tag。该标签不会触发网关、Desktop 或 Docker 发布工作流。

首次自动发布前，请为 `@jeffreycao/copilot-remote` 配置 npm Trusted Publishing，指定本 GitHub 仓库及工作流文件名 `release-remote.yml`（参阅 [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)）。如果 npm 要求先发布初始版本才能配置可信发布者，请单独完成这项一次性设置。此工作流不需要长期保存的 npm Token。
