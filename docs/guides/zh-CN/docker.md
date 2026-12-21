# Docker

[项目首页](../../../README.zh-CN.md) · [文档目录](README.md) · [English](../en/docker.md)

<a id="using-with-docker"></a>

## 配合 Docker 使用

仓库提供的 Compose 文件使用当前已发布的 `ghcr.io/caozhiyuan/copilot-api:latest` 镜像，无需在用户机器上构建镜像。它将 gateway 状态保存在 `/data`，并以非 root 的 `bun` 用户运行服务。

如果发行版本已发布原生镜像，可在 `.env` 中设置 `COPILOT_API_IMAGE=ghcr.io/caozhiyuan/copilot-api:latest-native`。如需固定版本，请使用该版本实际发布的 `v<版本号>-native` 标签。

## 集群版本

只有 `-native-cluster` Docker 镜像支持 PostgreSQL 和 Redis 共享后端。设置 `COPILOT_API_IMAGE=ghcr.io/caozhiyuan/copilot-api:v<版本号>-native-cluster`（也可用 `latest-native-cluster`）。发布工作流为 Linux amd64 和 arm64 构建此版本。要本地构建，运行 `docker build --target native-cluster -t copilot-api:native-cluster .`，并设置 `COPILOT_API_IMAGE=copilot-api:native-cluster`。按需设置后端变量；数据库初始化和迁移见[多实例部署](multi-instance.md)。

也可以在对应版本的源码目录运行 `bun run build:native:cluster`，生成宿主机可直接运行的 `dist-native/copilot-api-native-cluster`（Windows 带 `.exe`）。如果实验集群之前用的是普通镜像或二进制，**重启前先换成集群版**，保留原有密钥和数据，并使用[集群配置](multi-instance.md#共享服务)。npm、Desktop、普通 Docker 镜像及 `bun run build:native` 不打包集群适配器和 PostgreSQL/ioredis 驱动，检测到集群设置会拒绝启动，不会回退到本地数据。迁移工具仍在对应版本的源码目录运行。

### 使用本地构建的原生镜像

在 `.env` 中设置 `COPILOT_API_IMAGE=copilot-api:native`，然后在仓库根目录执行以下命令，不用再走下面的远端镜像快速启动流程。将 `YOUR_GATEWAY_API_KEY` 替换为强密钥。如果已配置 GitHub token，可跳过登录命令。

```sh
docker build --target native -t copilot-api:native .
mkdir -p copilot-data
docker compose run --pull never --rm copilot-api --auth keys --add YOUR_GATEWAY_API_KEY
docker compose run --pull never --rm copilot-api --auth login
docker compose up -d --pull never
```

使用本地镜像时，不要执行 `docker compose pull`。

### 使用 Docker Compose 快速启动

在仓库根目录执行以下命令。将 `YOUR_GATEWAY_API_KEY` 替换为客户端访问 gateway 时使用的强密钥：

```sh
mkdir -p copilot-data
docker compose pull
docker compose run --rm copilot-api --auth keys --add YOUR_GATEWAY_API_KEY
docker compose run --rm copilot-api --auth login
docker compose up -d
docker compose ps
```

如果环境变量或用户自己创建的私有 `.env` 中已经设置 `COPILOT_API_GITHUB_TOKEN` 或旧变量 `GH_TOKEN`，可以跳过 `--auth login`。GitHub token 用于访问 GitHub Copilot，不能替代上面配置的 gateway API Key。

每次启动服务或执行认证命令前，一次性的 `data-init` 服务只会修复挂载目录中属于 gateway 自身的状态文件：`config.json`、`github_token`（含企业版的 `ent_github_token`，以及 `opencode/github_token` 这类 OAuth 应用子目录）、`codex_credentials.json`、`desktop-config.json`、`copilot-api.sqlite*`、`logs/` 和 `cache/`。挂载目录中的其他文件和目录不会被改动。因此非 root 服务可以直接复用旧 root 容器写入的数据，包括权限为 `0600` 的配置文件。宿主机目录仍默认使用旧 Docker 文档中的 `./copilot-data`；Compose 将它挂载到 `/data`，并设置对应的 `COPILOT_API_HOME`。如需复用其他位置的已有目录，可在环境变量或用户自己的 `.env` 中设置 `COPILOT_API_DATA_DIR`。

```dotenv
COPILOT_API_DATA_DIR=/absolute/path/to/copilot-data
```

首次运行前请先建好宿主机目录。Compose 不会自动创建缺失的宿主机目录（`create_host_path: false`），因此 `COPILOT_API_DATA_DIR` 写错会直接报错，而不会以空状态启动。一次性的 `data-init` 服务在改归属前会拒绝 `/` 这类危险路径；当挂载内容中出现 `/etc`、`/usr` 等系统目录时（说明路径实际指向了系统根目录）也会直接拒绝运行。

默认本地地址为 `http://127.0.0.1:4141`。配置好 gateway API Key 后，如需监听宿主机所有网卡，可在用户自己的 `.env` 中设置：

```dotenv
COPILOT_API_BIND=0.0.0.0
COPILOT_API_PORT=4141
```

Compose 服务还会从环境变量或用户自己的私有 `.env` 中传入 `COPILOT_API_SQLITE_DB_PATH`、`COPILOT_API_ENTERPRISE_URL` 和 `COPILOT_API_OAUTH_APP`。SQLite 路径是容器内路径，应放在可写的 `/data` 挂载目录下，例如：

```dotenv
COPILOT_API_SQLITE_DB_PATH=/data/copilot-api.sqlite
COPILOT_API_ENTERPRISE_URL=company.ghe.com
COPILOT_API_OAUTH_APP=opencode
```

Token 和代理变量也可以在同一文件中覆盖。代理地址必须能从容器内部访问。容器内部端口保持 `4141`，以便健康检查正常工作。

### 多个网关共用一个 HTTPS 入口

两个网关的初始化、SQLite 迁移和验收顺序见[部署两个网关节点](multi-instance.md)。

可选的 [NGINX 开源版配置示例](../../examples/nginx-client-affinity.conf)是一份完整的 `nginx.conf`，适合同一台机器上的两个网关进程。它只监听本机 4141，转发到本机 4142 和 4143；节点列表稳定时，同一个 Client API Key 会落到同一台网关。在 Linux/WSL 上用 Docker host 网络时，挂载到 `/etc/nginx/nginx.conf`，先执行 `nginx -t` 再启动或重载。跨机器部署时，把后端改为各自的内网地址和端口。此入口也代理控制台和管理 API，不能直接对公网开放。公网推理请使用仅放行推理路由的独立 HTTPS 入口，不要暴露后端网关、PostgreSQL 或 Redis 的端口。

- 每台网关配置相同的有效 Client API Key（见[共享配置](postgres-config.md)）。NGINX 拒绝未带 Key 的请求，**Key 是否有效仍由网关逐次校验**。示例只接受请求头中的单个无空白 Key，优先级为 `x-api-key`、`x-goog-api-key`、`Authorization: Bearer`。不要把密钥放在 URL 里，也不要记录认证头或参与哈希的原始 Key。
- 仅转发示例列出的推理和模型目录接口，不开放 Console、管理 API、健康检查或带 provider 前缀的路径。客户端需要其他接口时逐条添加。已关闭 SSE 响应缓冲；转发 Upgrade 不会让原本不支持 WebSocket 的网关获得该能力。32 MiB 是代理对 HTTP 请求体的限制，不会提高上游或 WebSocket 的限制。
- 这里选的是**网关节点，不是 OAuth 账号**。一个高流量 Key 仍会集中在一台。节点变动或故障后，Key 可能被分配到其他节点。NGINX 不会迁移已建立的 WebSocket、接管另一台的上游连接池，或自动重发失败的生成请求。客户端需要重新连接；续接状态丢失时，从客户端保留的上下文重新发起请求。各 OAuth provider 应分别验证凭据共享和刷新后再接流量，不要让多个节点共用可写的凭据目录。
