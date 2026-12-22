# 集群部署

[项目首页](../../../README.zh-CN.md) · [文档目录](README.md) · [English](../en/cluster.md)

用 NGINX 提供一个入口，后面运行两个相同版本的 copilot-api 进程。[本地双节点示例](../../examples/local-data-services/README.md)在 Linux/WSL 宿主机直接运行两个网关，Docker 只运行 PostgreSQL、Redis 和 NGINX。也可以用[原生集群版镜像](docker.md#集群版本)部署网关。

普通单机部署继续使用本地配置和 SQLite，无需这两个服务。下例让副本共享上游凭据；如果只使用 API Key 上游，或有意让各节点独立管理各自的 OAuth 账号，请不设置 `COPILOT_API_SHARED_OAUTH`。不要让两个节点各自刷新同一轮换令牌。

<a id="environment"></a>

## 1. 选择镜像并准备环境变量

两台网关使用相同的共享配置。下面是 Docker 部署的环境文件示例，服务地址应从容器内可访问。本地进程跳过 `COPILOT_API_IMAGE`，按本地示例加载回环地址。通过私有环境文件或密钥管理服务注入实际密钥，完成初始化和导入后再启动网关。

```dotenv
COPILOT_API_IMAGE=ghcr.io/caozhiyuan/copilot-api:<matching-release-tag>-native-cluster
COPILOT_API_POSTGRES_URL=<private-postgresql-primary-url>
COPILOT_API_CONFIG_ENCRYPTION_KEY=<base64-encoded-32-byte-key>
COPILOT_API_REDIS_URL=<private-redis-url>
COPILOT_API_SHARED_OAUTH=1
TZ=Etc/UTC
```

PostgreSQL 保存网关配置、客户端密钥、用量和额度、视频结算任务、按账号和图片哈希隔离的附件链接，以及会话与账号的绑定。绑定记录不含凭据。Redis 共享 RPM、TPM、并发限制、上游冷却、配置版本通知及按客户端密钥缓存的鉴权权限。显式启用共享 OAuth 后，凭据也存入 PostgreSQL，刷新由 Redis 协调。单独配置其中一个后端不能共享全部状态。

使用私网和认证，跨不可信网络时启用并验证 TLS。Redis 逻辑数据库不隔离 Pub/Sub 频道，不要用它分隔无关部署。每台网关有独立的本地数据目录，不要共用可写的 Provider 凭据文件。

<a id="services"></a>

## 2. 准备 PostgreSQL 和 Redis

本地示例用 `manage.sh up` 启动 PostgreSQL 和 Redis，并挂载持久化目录。脚本不初始化网关表结构。宿主机上的迁移命令和两个网关都使用 `connection.env` 中的地址，默认分别为 `127.0.0.1:55432` 和 `127.0.0.1:56379`。不要把后端暴露到公网。

用独立数据库，并通过服务的密钥配置注入 PostgreSQL 连接串，不要写入 Git、Compose 示例、命令历史或日志。为网关创建单独的运行账号，授予数据库连接权限、`copilot_usage` schema 的 USAGE 权限、用量表的数据读写权限、`schema_migrations` 读取权限，以及自增序列的 USAGE 权限。迁移、导入用 schema 所有者或具备相应权限的部署账号。每个网关实例的用量连接池上限为 64。网关连接默认设置 30 秒的 SQL 语句超时和 5 秒的锁等待超时。离线迁移和导入命令不受这两个默认值影响。

同时启用用量、配置和 OAuth 时，每台网关的连接池上限合计 `64 + 4 + 4`。示例设置的是 PostgreSQL 服务端 `max_connections=300`；5 台网关的上限合计已达 360，还没算其他客户端。按实际负载调整，为迁移、监控和管理预留连接。修改后重启 PostgreSQL，并以 `SHOW max_connections;` 核对。Redis 应持久化并禁用淘汰；挂载目录不等于备份。

<a id="migration"></a>

## 3. 初始化表结构并迁移已有数据

**全新部署：** 建表并初始化配置，准备非空的管理员密钥和至少一个客户端密钥。没有旧数据时，跳过 SQLite 历史用量、账号绑定、附件和冷却迁移。**已有部署：** 暂停配置编辑，排空请求，停止所有旧写入进程和凭据刷新进程，安全备份后再导入。

**时区。** 新部署可使用示例中的 `TZ=Etc/UTC`。迁移时，导入进程和所有副本都要沿用旧网关的实际时区。例如，旧网关按北京时间结算，就在运行导入命令前执行 `export TZ=Asia/Shanghai`，并给两个网关进程都设置 `TZ=Asia/Shanghai`。如果使用旧版 Compose 文件，检查 `services.copilot-api.environment` 下是否有 `TZ:`，缺少时补上。日、月额度按本地零点计算，切换时区可能导致网关读不到当期已用额度。

### 用量表和可选的 SQLite 导入

使用和准备运行的网关**同一个 tag 或 commit** 的源码，按该版本要求使用 Bun，并按 lockfile 安装依赖。临时将 `COPILOT_API_POSTGRES_URL` 设为部署账号的连接串。每次部署显式执行一次迁移，不让各网关实例启动时自动迁移：

```sh
bun install --frozen-lockfile
bun scripts/usage-postgres/migrate.ts
```

没有历史用量的新部署可跳过导入。如果要迁移已有数据：

1. 先确认旧网关已把 SQLite schema 升级到当前版本，记录 Usage 数据和各 Client API Key 的额度。停止接入新请求，等在途请求与写入完成后正常关停网关，再做一致性 SQLite 备份。SQLite 写入 WAL 时，不要只复制主数据库文件。
2. 导入进程使用与旧网关相同的时区（`TZ`），保证尚未记入日/月账本的用量落入原来的桶。
3. 对空的 PostgreSQL 用量表运行 SQLite 只读导入：

   ```sh
   bun scripts/usage-postgres/import-sqlite.ts /path/to/copilot-api.sqlite
   ```

导入保留事件 ID，提交前对账事件数、Token 数、成本、额度和视频任务。已被保留策略清理、但已记入账本的历史费用不会丢，尚未记账的费用也会计入。SQLite 快照不会被修改。同一份快照重复导入不会重复写入；已导入过一次的数据库不支持换一份快照重新导入。保留源快照。

### 附件链接、会话绑定和冷却

先停掉所有网关。上述迁移会在原 `copilot_usage` 下安装 v2，不会改写 v1 用量或导入标记。给运行账号授予两张新表的 SELECT、INSERT、DELETE 权限。**在启动新版前**，单独导入旧 SQLite 中的附件链接和会话绑定；已运行 v1 PostgreSQL 的也需要做，因为这两张表以前仍在本地：

```sh
bun scripts/usage-postgres/import-state.ts /path/to/stopped-gateway.sqlite
```

应使用一致且唯一的权威 SQLite 快照。无需清空原有 PG 用量，但两张目标状态表必须是空的。导入会在同一事务内校验行数，相同数据可安全重跑，不输出附件链接或凭据。若之前已在多台上产生了不同的绑定或链接，先离线对账，不要连续导入不同快照。只有明确接受空状态才跳过：老会话可能重新选择账号，历史图片可能因找不到链接而保留内联数据。

切换存储不会自动搬运旧冷却。先排空请求并停止旧网关，对**每个**旧 SQLite 库执行 `SELECT MAX(retry_at_ms) FROM upstream_quota_cooldowns`；确认已过所有到期时间（Unix 毫秒）或没有记录后，再启用 Redis 恢复流量。从 Redis 切回也要先等正在生效的冷却结束，避免绕过上游重置时间。

未设置 `COPILOT_API_REDIS_URL` 时，即使用量已写入 PostgreSQL，冷却仍在本地 SQLite。只设置 Redis 则不会迁移用量、绑定或附件。切换后端须重启。若显式配置的 Redis 不可用，就绪检查会反映故障；需要查询冷却的请求不能继续选路，网关不会回退本地，也不会给已有会话重新绑定账号。

### 初始化配置与客户端密钥

默认不变：单机继续使用原来的 `config.json`，不需要 PostgreSQL。启用 PG 后，**整个配置文档以数据库为准**。网关不会自动迁移、读取、回写或删除各节点的 `config.json`，重启也不会把旧设置合并回来。

准备完整的 `/secure/config.json`，包含管理员密钥和所需的客户端密钥；即便监听回环地址，客户端密钥列表为空也不会放行受保护请求。迁移已有网关时，使用核对过的最新完整配置。用 `openssl rand -base64 32` 生成 32 字节随机密钥，通过私有渠道注入迁移工具和每个副本，不写入日志或配置文档。密钥丢失后，仅有数据库备份无法解密。

```sh
bun scripts/config-postgres/seed.ts /secure/config.json
```

将示例中的 `<matching-release-tag>` 替换为迁移工具对应的版本（升级后不要继续使用旧的 v2.11.0 标签）。用建表账号执行一次。脚本验证文件，创建 `copilot_config.document` 和 `copilot_config.client_api_keys`，不会覆盖已有数据。每个客户端密钥单独一行，只有 bearer 密钥原文加密，数据库读者可以看到带密钥保护的指纹、名称、状态、到期时间、模型白名单和策略。运行账号需要数据库 CONNECT、`copilot_config` 的 USAGE、`document` 的 SELECT/UPDATE，以及 `client_api_keys` 的 SELECT/INSERT/UPDATE/DELETE。所有网关必须连接主库，不能使用只读副本。未初始化、密钥错误或数据库不可用都会阻止正常启动。源配置仅作为受保护的备份保留。

### 升级已有 v2.11.0 集群

本次升级改变 Client API Key 表结构。**不要让新旧版本网关同时连接同一数据库。** 全新初始化的库无需执行这次迁移。

1. 暂停入口流量及控制台配置修改，等待正在处理的请求和用量写入完成，停止**全部**旧网关和后台凭据刷新进程；升级期间禁用自动重启。
2. 一致性备份 PostgreSQL 全库（包括全部网关 schema），验证备份可以恢复，并单独安全保留原配置加密密钥。数据库与 Redis 数据应持久化挂载，但挂载不等于备份。本次迁移不要重新生成加密密钥。
3. 在匹配新版代码的 checkout 中安装锁定的依赖，通过 schema 所有者或有适当权限的部署账号及原有加密密钥执行：

   ```sh
   bun scripts/config-postgres/migrate.ts
   ```

   迁移在一个事务中添加带索引的客户端密钥指纹，将密钥与配置版本分离，保留原有密钥 ID、加密 bearer 原文、权限策略及用量记录。成功后重复执行不会再次迁移；若失败，保持所有网关停止并核对数据库实际状态后再重试。
4. 换回运行账号，只启动新版本；在内网核对就绪状态、密钥鉴权、模型限制、限流及用量后恢复入口流量。

若要回滚 v2.11.0，停止全部新版写入方，向兼容数据库恢复已验证的升级前备份和原加密密钥。仅在切换后尚无新增写入的情况下可以直接回滚；否则先核对和补齐用量、配置、密钥变更及轮换过的 OAuth 凭据。旧版程序不得直接连接已迁移的新结构。

旧实验表的 `encrypted_document` 结构与新版不兼容。初始化脚本不会自动迁移或删除已有数据。请先备份旧库和密钥，再用核对过的最新完整配置文件初始化新库。

<a id="oauth"></a>

## 4. 初始化共享 OAuth 后再启用

如果你管理多个网关副本，请将 OAuth 凭据保存在同一个 PostgreSQL 主库中，**不要使用多个副本都能写入的共享数据目录**。此功能支持 GitHub Copilot、Codex 和 xAI；除非显式启用，否则现有部署仍从本地文件读取凭据。使用此功能仍须遵守各服务商的订阅共享条款。

仅使用上游 API Key 或由各节点独立管理账号时，跳过本节且不设置开关。共享 OAuth 需要用建表账号初始化一次，不会自动复制任何账号。网关运行账号需要 schema 的 USAGE 和表的 SELECT/UPDATE；导入、修复操作还需要相应写权限。

```sh
bun scripts/oauth-postgres.ts init
```

**先停止旧的本地凭据刷新进程，再导入。** 每个账号准备一份仅授权用户可读的 JSON 文件，不要使用整份配置或账号存储文件。Codex 和 xAI 需要现有账号的 `accountId`、`accessToken`、`refreshToken`、`expiresAt`（Unix 时间戳，单位为毫秒），可选 `alias`。GitHub 需要 `accountId`、`login`、`token`，可选 `alias`；网关会自行换取 Copilot bearer token。每个账号导入一次：

```sh
bun scripts/oauth-postgres.ts seed codex /private/codex-account.json
bun scripts/oauth-postgres.ts seed xai /private/xai-account.json
bun scripts/oauth-postgres.ts seed github-copilot /private/copilot-account.json --scope github.com/copilot
```

GitHub 的 scope 由小写企业主机名（默认为 `github.com`）、斜杠和应用名（`copilot` 或 `opencode`）组成。导入时使用与副本配置匹配的 scope。普通配置、客户端 API Key 和上游服务选择仍由共享配置管理，不放入凭据表。多个账号并存时，显式设置 `providers.<provider>.accountId` 来指定默认账号，不要依赖导入顺序。

初始化并按需导入账号后，在**每个网关副本**上显式设置以下变量。不要同时运行使用同一轮换令牌的旧刷新进程，不要挂载本地凭据文件作为回退，也不要使用 `--show-token`；变更凭据请走离线流程。

```dotenv
COPILOT_API_SHARED_OAUTH=1
```

<a id="ingress"></a>

## 5. 启动节点并验证 NGINX 粘性路由

两个节点均使用数据库运行账号和独立的数据目录。先在内网启动第一台，核对每日 Token 数、费用和各密钥预算；用专用测试 Key 发一次请求，确认用量、耗时和费用在重启后仍可查询。对每个已配置的 OAuth 上游使用获授权的账号验证。再启动并检查第二台，最后才切入流量。

### 本地运行两个网关

按[宿主机启动示例](../../examples/local-data-services/README.md#start-two-gateways-on-the-host)在两个终端分别启动网关，监听 `127.0.0.1:4142` 和 `127.0.0.1:4143`，用 `--api-home` 指定不同目录。确认两台就绪后再启动 NGINX。可跳过下面的 Compose 步骤。

### 用 Compose 运行网关

使用容器内可访问的数据库和 Redis 地址。容器内的 `127.0.0.1` 指向网关自身。准备两份私有环境文件，均包含前面的共享变量和 `COPILOT_API_BIND=127.0.0.1`。分别设置 `COPILOT_API_PORT=4142` 和 `4143`，并将 `COPILOT_API_DATA_DIR` 指向已创建的不同目录。容器内部端口保持 4141。

Shell 变量优先于 `--env-file`。完成迁移后，在干净的终端启动，避免宿主机地址、部署账号或旧时区覆盖环境文件。

```sh
docker compose --env-file /secure/gateway-a.env -p gateway-a up -d --wait &&
  curl --noproxy '*' --fail http://127.0.0.1:4142/health &&
  docker compose --env-file /secure/gateway-b.env -p gateway-b up -d --wait &&
  curl --noproxy '*' --fail http://127.0.0.1:4143/health
```

### 验证 NGINX 路由

[NGINX 示例](../../examples/nginx-client-affinity.conf)监听 `127.0.0.1:4141`，把**全部路径**（含 `/console` 和管理 API）转发至 `127.0.0.1:4142` 和 `:4143`。[本地双节点示例](../../examples/local-data-services/README.md#put-nginx-in-front-of-two-gateways)演示在 Linux/WSL 的 host 网络下，将其挂载到 `/etc/nginx/nginx.conf`（不是 `conf.d`）。跨主机时改为各节点的内网地址；启动或重载前运行 `nginx -t`。

该监听入口应保持私有。公网推理请使用独立 HTTPS 入口，只放行计划开放的路径。模板不负责鉴权，客户端密钥由网关校验。粘性路由依次取 `x-api-key`、`x-goog-api-key`、`Authorization: Bearer`；每次只传一个密钥，不要放进 URL 或日志。选中的是**网关节点，不是 OAuth 账号**。后端列表稳定时，同一高流量 Key 会集中到一台节点。模板关闭 SSE 缓冲并转发 WebSocket Upgrade；其 64 MiB 请求体上限不会提高网关或上游的上限。

- 从私网分别访问两台，用专用测试 Key 验证就绪、共享鉴权、限流和用量对账。吊销测试 Key 后，按下文缓存失效间隔验证两台均拒绝受保护请求。
- 通过代理，验证同一个 Key 的重复请求落在同一台健康节点，不同测试 Key 能覆盖两台。不要记录原始 Key。用实际客户端分别测试普通流式请求和 WebSocket。
- 主动停一台做对照。重连可能被分到另一台，必要时重新发送客户端保留的上下文。NGINX 不会迁移正在使用的 WebSocket，也不会自动重放失败的生成请求。两台网关加单套 PG、Redis 不等于完整的高可用部署。

还要分别检查两台的 `/health`，在一台修改测试映射并在另一台读取。模拟上游测试不能验证真实订阅权限。

<a id="operations"></a>

## 6. 日常管理

### 查看和更新共享配置

初始化脚本在 `copilot_config.document` 中创建一行记录。`settings` 列使用 JSONB，只保存[白名单](../../../packages/cluster/src/config/postgres-config-settings.ts)中的普通配置，包括模型映射、图片数量上限和传输超时。数据库读者可以看到模型名称、别名以及完整的 `upstreamTransport` 和 `contextManagement` 对象。两个对象今后新增的子字段也会明文保存，请勿在其中放置凭据。未显式设置的字段查出来是 SQL NULL，即使网关运行时有默认值。

```sql
SELECT revision, created_at, updated_at,
       settings -> 'modelMappings' AS mappings,
       settings ->> 'responsesImageSoftLimit' AS image_limit,
       settings #>> '{upstreamTransport,headersTimeoutMs}' AS headers_timeout_ms
FROM copilot_config.document;
```

其余字段使用 AES-256-GCM 加密后写入 `encrypted_secrets`，包括 Admin Key、Provider 配置、认证信息、自定义提示词和未知顶层字段。Client API Keys 和共享 OAuth 凭据仍独立存储。

**SQL 仅用于查询。** `settings` 和 `revision` 都参与完整性校验，直接修改任一项都会导致校验失败。请通过控制台或 `apply.ts` 保存，网关会同时更新版本号和 `updated_at`，保留 `created_at`。

Client API Key、Provider 设置、模型映射等可通过 Web Console 的结构化接口修改。每个新 HTTP 请求仍在认证前读取 PostgreSQL 主库中的普通配置；普通配置写入带版本检查，不会覆盖另一节点的修改。普通读取不再加载或解密全部客户端密钥。客户端鉴权通过所传密钥的指纹查询 Redis，缓存未命中或不可用时查询 PostgreSQL 的索引记录。缓存只有权限与元数据，不包含 bearer 原文，TTL 为 3,600 秒。无法取得鉴权结果时拒绝请求；缓存命中不代表 PostgreSQL/Redis 故障时依赖普通配置、用量、额度或选路的请求仍能通过。

客户端密钥修改或吊销提交后，网关立即删除受影响的缓存，并在 5 秒后再次删除，以处理并发请求写回旧缓存的情况。这是最终失效机制，并非严格即时吊销。并发请求可能短暂使用旧权限；删除失败或进程在二次删除前退出，旧缓存可能保留到 TTL 到期。不会中途取消已建立的流。若紧急吊销时无法确认缓存失效，暂停入口流量并停止所有网关，在所配置的 Redis 中仅清理 `copilot-api:client-key-auth:v1:` 命名空间，或等待现有缓存全部过期（1 小时）后再恢复流量。不要清空整个共享 Redis 数据库。

在 HTTPS 或回环地址上登录 Web Console，打开**设置 → 安全**可轮换管理员密钥。重新输入当前密钥并输入两次随机生成的新密钥，先将新密钥保存到密码管理器，再提交。旧密钥不再能在任一节点认证新请求，控制台会登出。客户端密钥和 OAuth 凭据不变。若提交结果不明确，先用新密钥尝试登录，不要直接再次轮换。

登录 Web Console 后可在**高级配置 → 可视化表单**中修改非敏感设置，包括图片上传开关和图片数量上限。保存时会校验 PostgreSQL 版本；如有冲突，请重新加载并核对改动。共享模式不开放原始 JSON 和凭据字段。

共享模式关闭原始文档编辑器，避免通过它暴露完整解密内容。高级普通配置操作需要准备完整且核对过的最新目标文档，不包含 `auth.apiKeyConfigs` 或 `auth.apiKeys`。用 `bun scripts/config-postgres/apply.ts --show-revision` 查看当前普通配置版本，再用 `bun scripts/config-postgres/apply.ts /secure/desired.json --revision N` 提交。普通提交保留客户端密钥，并拒绝含密钥数组的文档。出现冲突或网络中断先核对版本及修改，切勿盲目重试。

共享模式下，`/admin/api-keys/server-keys` 的 GET 和 PUT 响应均返回 `apiKeys: []`，管理员密钥也留空。PUT 请求携带 `apiKeys` 数组会返回 HTTP 409，空数组也一样。请使用 `GET /admin/api-keys` 获取列表、`PUT /admin/api-keys` 保存单个密钥、`DELETE /admin/api-keys/:id` 吊销单个密钥。整体替换仅支持离线操作。

如需离线整体替换客户端密钥，先暂停入口，等待请求完成并停止全部网关，准备核对过的完整最新文档，且仅包含一个明确的密钥数组（`auth.apiKeyConfigs` 或旧版 `auth.apiKeys`，空数组代表吊销所有客户端密钥）。密钥编辑不再增加普通配置版本，只检查普通版本无法防止覆盖另一方单独修改的密钥。严禁在网关运行时使用整体替换。使用缓存的集群须向工具传入与所有网关一致的 Redis URL，再执行：

```sh
bun scripts/config-postgres/apply.ts /secure/desired.json --revision N --replace-client-keys
```

工具等待两次缓存失效操作完成。如果提交或失效结果不明确，保持所有网关停止，核对数据库，并仅清理客户端鉴权缓存命名空间或等待缓存全部过期后再启动。重试已经成功的替换不一定能找到之前变化的指纹。暂不提供明文导出或自动轮换加密密钥。

### 配置版本通知

给 PG 模式下的每个网关设置 `COPILOT_API_REDIS_URL`；网关使用 Redis 时，离线整体替换工具也必须设置该变量。建议同一集群用受控的 Redis 端点，跨机器使用 TLS。通知只发**已提交的版本号**，不发配置、密文或密钥。其他节点收到后立即从 PG 主库重新读取配置，更新内存快照，不必等待下一个请求。首次订阅和重连时也会重新读取，重复或乱序通知不会让配置回退。这只刷新配置数据，不会重新登录、取消正在生成的回复或关闭 WebSocket。Redis 通知故障不回滚 PG 写入，新请求仍读取 PG 普通配置；客户端鉴权缓存失效独立于配置版本通知。不配置 Redis 时，空闲节点在下一次请求更新。Redis 的逻辑库编号不能隔离发布订阅频道。频道固定为 `copilot-api:config:revision:v1`；不同集群请用不同 Redis 实例，收到通知不会授权更改 PG。通知不是持久消息，也不依赖 Redis 的 AOF/RDB。

PG 模式不支持本地 CLI 的 auth/provider 命令、Desktop 管理，或在 Web Console 登录、切换、删除节点本地账号。启动设置、后台定时器、Provider 运行时和连接池可能需要协调重启，配置通知只刷新数据。

<a id="recovery"></a>

## 7. 备份、恢复与回滚

**旧 v1 网关不能直接连 v2 库回滚**：它只接受唯一的 v1 迁移记录，连 v2 会导致就绪检查失败。若需要回退旧程序，先停写，向独立数据库恢复已验证的 v1 备份，并对升级后的新增写入完成对账后再开放流量。

PostgreSQL 存储不会自动切回 SQLite。断库时先暂停依赖计费的流量，恢复 PostgreSQL 并核对用量后再开放。每次独立计量在 PostgreSQL 中都有稳定的事件 ID，同一计量事件重放不会重复扣费。但上游没有请求 ID、上一次结果不明时，重新执行的上游调用不保证能去重。用量排队写入，断库或进程退出时仍可能漏记。PG 已产生新写入后，直接切回旧 SQLite 快照会丢用量与额度记录。应先维持单实例和兼容的 PostgreSQL schema；若必须回退数据，要先停写，另行导出和对账。本版不提供反向导入工具。

**后端服务故障时。** 即使 Redis 不可用，网关仍可从 PostgreSQL 读取未过期的 bearer token。凭据过期后，刷新必须依赖 Redis，不会跳过锁或回退到本地文件。Redis 通知只包含修订号；即使通知发送失败，已提交的 PostgreSQL 数据仍是权威记录。请求会重新检查主库，收到通知或重新连接时也会重新加载账号缓存。PostgreSQL 不可用时，网关会停止解析凭据，不会继续信任过期的本地状态。请保持所有副本的系统时钟准确同步。

**处理轮换令牌。** Codex 和 xAI 会先持久化刷新意图，再联系上游。如果请求可能已经发出、但此时网络或进程中断，网关会阻止该账号继续使用，以免再次使用可能已被消耗的令牌。GitHub 的常规令牌交换不涉及轮换，可以重试。`pending: true` 也可能表示刷新仍在进行，请等操作结束，再判断是否卡住：

```sh
bun scripts/oauth-postgres.ts status codex ACCOUNT_ID
# 停止所有刷新进程并等待进行中的操作结束，然后单独为账号重新授权。
# 使用新签发的整套凭据，不要使用旧文件或数据库备份中的凭据。
bun scripts/oauth-postgres.ts repair codex /private/fresh-codex-account.json --revision N
```

修复操作会拒绝过期的修订号，也不会接受用旧的轮换令牌进行替换。GitHub 账号还要传入原来的 `--scope`。重启副本后，再次检查账号状态并发送测试请求。不要手动清锁或编辑密文。恢复 PostgreSQL 备份前，确认上游令牌自备份以来未轮换；若不确定，请重新授权。不要通过切回旧的本地凭据来回滚。

定期验证 PostgreSQL 备份与独立保存的密钥能否恢复。两种存储后端都不会迁移运行中的 WebSocket，两台网关也不等于数据库具备自动故障切换能力。
