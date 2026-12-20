# 用 PostgreSQL 共享网关配置

默认不变：单机继续使用原来的 `config.json`，不需要 PostgreSQL。启用 PG 后，**整个配置文档以数据库为准**。网关不会自动迁移、读取、回写或删除各节点的 `config.json`，重启也不会把旧设置合并回来。

## 从已有文件迁移

1. 停止编辑，安全备份一份确认正确的完整配置。保留非空的 `auth.adminApiKey`，并准备 Client API Key。共享模式下即使监听回环地址，没有 Client API Key 也不会放行受保护请求。
2. 准备仅内网访问的 PostgreSQL 主库，初期可以用 Docker 挂载持久卷。跨主机连接启用 TLS。用 `openssl rand -base64 32` 等方式生成 32 字节随机密钥，通过密钥管理工具分别注入 `COPILOT_API_CONFIG_ENCRYPTION_KEY`（密钥）和 `COPILOT_API_CONFIG_POSTGRES_URL`（主库连接串），不要提交、打印或写进共享文档。数据库备份和密钥分开保管；丢失密钥将无法解密。
3. 在同版本源码目录装好 Bun 依赖后，用建表账号执行一次 `bun scripts/config-postgres/seed.ts /secure/config.json`。工具先验证文件，把每个客户端 Key 及其权限单独加密存入 `copilot_config.client_api_keys`，其余配置加密存入 `copilot_config.document`。重复导入会拒绝覆盖；不要把它写成容器的启动命令。
4. 给运行账号授予数据库 CONNECT、schema USAGE、`copilot_config.document` 的 SELECT/UPDATE，以及 `copilot_config.client_api_keys` 的 SELECT/INSERT/UPDATE/DELETE。所有网关注入同一主库连接和同一密钥，不要连只读副本。原文件只作受保护的备份；缺少初始数据、数据库不可用、密钥错误都不能正常启动。
5. 上线验收：在 A 修改一个模型映射，到 B 查看；在 A 撤销一把测试 Key，在 A、B 各发一个新的受保护请求，应都返回 401。

## 已使用 PG 配置的 v1 部署

停止**所有** PG 网关和配置写入工具，分别备份数据库与加密密钥。使用建表账号、原主库连接和原密钥执行 `bun scripts/config-postgres/migrate-client-keys.ts`。迁移在同一事务内搬移客户端 Key（包括禁用状态、权限和额度设置），推进配置版本，并清除旧格式中多余的 Key 副本。重复执行只校验，不再提高版本。给运行账号授予上面的新表权限后再启动新版。Key ID 不变，因此原用量账本不用迁移或重算。

v1 与 v2 不能混跑，也不能直接让旧程序连接新格式。若要退回 v1，先停写，在独立数据库恢复升级前的备份，核对并补齐切换后的变更再接回流量。管理端密钥、上游 Provider Key 和 OAuth 凭据都不迁入客户端 Key 表。

## 日常管理和边界

Client API Key、Provider 设置、模型映射等可通过 Web Console 的结构化接口修改。每个新 HTTP 请求在认证**之前**读取一次主库，在同一份快照上做认证和路由。写入带版本检查，冲突就重新加载，不用旧文档覆盖别人的更新。主库不可用返回 503，不会退回旧缓存或本机配置；已建立的流不会因撤销 Key 而中途断开。每个请求多一次数据库往返。

共享模式关闭原始文档编辑器，避免通过它暴露完整解密内容。高级设置需准备好**完整且已核对的目标文档**，不要直接拿迁移前的备份覆盖线上改动。用 `bun scripts/config-postgres/apply.ts --show-revision` 看当前版本，然后用 `bun scripts/config-postgres/apply.ts /secure/desired.json --revision N` 提交。出现冲突或网络中断先核对版本及修改，切勿盲目重试。暂不提供明文导出或自动轮换加密密钥。回滚时先停各节点，再切换到人工核对过的文件；旧文件不会含有迁移后的改动。

## 可选：通过 Redis 即时刷新

给 PG 模式下的每个网关设置 `COPILOT_API_CONFIG_REDIS_URL`；导入和更新工具也可使用。建议同一集群用受控的 Redis 端点，跨机器使用 TLS。通知只发**已提交的版本号**，不发配置、密文或密钥。其他节点收到后立即从 PG 主库重新读取配置，更新内存快照，不必等待下一个请求。首次订阅和重连时也会重新读取，重复或乱序通知不会让配置回退。这只刷新配置数据，不会重新登录、取消正在生成的回复或关闭 WebSocket。Redis 故障不回滚 PG 写入，认证仍在每个新请求之前读 PG；不配置 Redis 时，空闲节点在下一次请求更新。Redis 的逻辑库编号不能隔离发布订阅频道。频道固定为 `copilot-api:config:revision:v1`；不同集群请用不同 Redis 实例，收到通知不会授权更改 PG。通知不是持久消息，也不依赖 Redis 的 AOF/RDB。

## 范围

此项只共享配置，不是完整高可用。Desktop、本地 CLI 的 auth/provider 命令和 Console 的节点本地账号登录、切换、删除不支持 PG 模式。OAuth 凭据与刷新、用量与额度、分布式限流、会话和 WebSocket 都是独立事项；不要给运行中的多个副本共挂同一套凭据文件。仅共享配置建议先用 API Key Provider。启动设置、后台定时器、Provider 运行状态和连接池不会自动在所有机器重建，必要时协调逐台重载或重启。
