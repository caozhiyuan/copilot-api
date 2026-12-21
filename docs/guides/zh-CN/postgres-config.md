# 用 PostgreSQL 共享网关配置

网关需要使用[原生集群版](docker.md#集群版本)，即使只有一个节点也是如此。

默认不变：单机继续使用原来的 `config.json`，不需要 PostgreSQL。启用 PG 后，**整个配置文档以数据库为准**。网关不会自动迁移、读取、回写或删除各节点的 `config.json`，重启也不会把旧设置合并回来。

## 从已有文件迁移

1. 停止编辑，安全备份一份确认正确的完整配置。保留非空的 `auth.adminApiKey`，并准备 Client API Key。共享模式下即使监听回环地址，没有 Client API Key 也不会放行受保护请求。
2. 准备仅内网访问的 PostgreSQL 主库，初期可以用 Docker 挂载持久卷。跨主机连接启用 TLS。用 `openssl rand -base64 32` 等方式生成 32 字节随机密钥，通过密钥管理工具分别注入 `COPILOT_API_CONFIG_ENCRYPTION_KEY`（密钥）和 `COPILOT_API_POSTGRES_URL`（主库连接串），不要提交、打印或写进共享文档。数据库备份和密钥分开保管；丢失密钥将无法解密。
3. 在同版本源码目录装好 Bun 依赖后，用建表账号执行一次 `bun scripts/config-postgres/seed.ts /secure/config.json`。工具先验证文件，把每个客户端 Key 独立存入 `copilot_config.client_api_keys`。只有 Key 原文加密，授权的控制台仍可复制；名称、启用状态、到期时间、允许的模型和策略字段对数据库角色可读。重复导入会拒绝覆盖；不要把它写成容器的启动命令。
4. 先在同一主库[迁移用量 schema 并授予相应运行权限](postgres-usage.md)。给运行账号授予数据库 CONNECT、schema USAGE、`copilot_config.document` 的 SELECT/UPDATE，以及 `copilot_config.client_api_keys` 的 SELECT/INSERT/UPDATE/DELETE。所有网关注入同一主库连接和同一密钥，不要连只读副本。原文件只作受保护的备份；缺少初始数据、数据库不可用、密钥错误都不能正常启动。
5. 上线验收：在 A 修改一个模型映射，到 B 查看；在 A 撤销一把测试 Key，在 A、B 各发一个新的受保护请求，应都返回 401。

## 用 SQL 查询共享配置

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

旧实验表的 `encrypted_document` 结构与新版不兼容。初始化脚本不会自动迁移或删除已有数据。请先备份旧库和密钥，再用核对过的最新完整配置文件初始化新库。

## 日常管理和边界

Client API Key、Provider 设置、模型映射等可通过 Web Console 的结构化接口修改。每个新 HTTP 请求在认证**之前**读取一次主库，在同一份快照上做认证和路由。写入带版本检查，冲突就重新加载，不用旧文档覆盖别人的更新。主库不可用返回 503，不会退回旧缓存或本机配置；已建立的流不会因撤销 Key 而中途断开。每个请求多一次数据库往返。

登录 Web Console 后可在**高级配置 → 可视化表单**中修改非敏感设置，包括图片上传开关和图片数量上限。保存时会校验 PostgreSQL 版本；如有冲突，请重新加载并核对改动。共享模式不开放原始 JSON 和凭据字段。

共享模式关闭原始文档编辑器，避免通过它暴露完整解密内容。高级设置需准备好**完整且已核对的目标文档**，不要直接拿迁移前的备份覆盖线上改动。用 `bun scripts/config-postgres/apply.ts --show-revision` 看当前版本，然后用 `bun scripts/config-postgres/apply.ts /secure/desired.json --revision N` 提交。出现冲突或网络中断先核对版本及修改，切勿盲目重试。暂不提供明文导出或自动轮换加密密钥。回滚时先停各节点，再切换到人工核对过的文件；旧文件不会含有迁移后的改动。

## 可选：通过 Redis 即时刷新

给 PG 模式下的每个网关设置 `COPILOT_API_REDIS_URL`；导入和更新工具也可使用。建议同一集群用受控的 Redis 端点，跨机器使用 TLS。通知只发**已提交的版本号**，不发配置、密文或密钥。其他节点收到后立即从 PG 主库重新读取配置，更新内存快照，不必等待下一个请求。首次订阅和重连时也会重新读取，重复或乱序通知不会让配置回退。这只刷新配置数据，不会重新登录、取消正在生成的回复或关闭 WebSocket。Redis 故障不回滚 PG 写入，认证仍在每个新请求之前读 PG；不配置 Redis 时，空闲节点在下一次请求更新。Redis 的逻辑库编号不能隔离发布订阅频道。频道固定为 `copilot-api:config:revision:v1`；不同集群请用不同 Redis 实例，收到通知不会授权更改 PG。通知不是持久消息，也不依赖 Redis 的 AOF/RDB。

## 范围

此配置后端不是完整高可用方案。Desktop、本地 CLI 的 auth/provider 命令和 Console 的节点本地账号登录、切换、删除不支持 PG 模式。同一主库还存储用量与额度账本，WebSocket 连接仍是进程本地状态；不要给运行中的多个副本共挂同一套凭据文件。API Key Provider 不需要 OAuth 凭据存储。需要在多个节点使用同一套 GitHub Copilot、Codex 或 xAI 凭据时，另行启用[共享 OAuth 凭据存储](../shared-oauth.md)。启动设置、后台定时器、Provider 运行状态和连接池不会自动在所有机器重建，必要时协调逐台重载或重启。
