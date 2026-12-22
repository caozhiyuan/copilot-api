# 共享上游账号凭据（可选）

[English](../en/shared-oauth.md)

每个启用共享 OAuth 的网关都必须运行[原生集群版](docker.md#集群版本)。

如果你管理多个网关副本，请将 OAuth 凭据保存在同一个 PostgreSQL 主库中，**不要使用多个副本都能写入的共享数据目录**。此功能支持 GitHub Copilot、Codex 和 xAI；除非显式启用，否则现有部署仍从本地文件读取凭据。使用此功能仍须遵守各服务商的订阅共享条款。

1. 先按 [PostgreSQL 配置指南](postgres-config.md)初始化加密配置。所有副本的 `COPILOT_API_POSTGRES_URL`、`COPILOT_API_CONFIG_ENCRYPTION_KEY`（32 个随机字节，经 Base64 编码）和 `COPILOT_API_REDIS_URL` 必须一致。通过私有环境变量或密钥管理服务注入凭据，不要将其写入 Compose 示例、Git、排障日志或命令行参数。后端服务应限制在私网并启用身份验证；经过不可信网络时，使用 TLS 并验证证书。加密密钥与数据库备份应分开保管。
2. 在使用相同环境变量的可信机器上运行 `bun scripts/oauth-postgres.ts init`。该命令创建独立的加密凭据表，不会自动导入数据。用有 DDL 权限的账号建表。网关运行账号需要表的 SELECT、UPDATE 和 schema 的 USAGE 权限；导入和修复凭据另需相应的写权限。数据库数据目录只能由**一个数据库服务进程**使用，不能挂载给各网关副本。
3. **先停止旧的本地凭据刷新进程，再导入。** 每个账号准备一份仅授权用户可读的 JSON 文件，不要使用整份配置或账号存储文件。Codex 和 xAI 需要现有账号的 `accountId`、`accessToken`、`refreshToken`、`expiresAt`（Unix 时间戳，单位为毫秒），可选 `alias`。GitHub 需要 `accountId`、`login`、`token`，可选 `alias`；网关会自行换取 Copilot bearer token。每个账号导入一次：

   ```sh
   bun scripts/oauth-postgres.ts seed codex /private/codex-account.json
   bun scripts/oauth-postgres.ts seed xai /private/xai-account.json
   bun scripts/oauth-postgres.ts seed github-copilot /private/copilot-account.json --scope github.com/copilot
   ```

   GitHub 的 scope 由小写企业主机名（默认为 `github.com`）、斜杠和应用名（`copilot` 或 `opencode`）组成。导入时使用与副本配置匹配的 scope。普通配置、客户端 API Key 和上游服务选择仍由共享配置管理，不放入凭据表。多个账号并存时，显式设置 `providers.<provider>.accountId` 来指定默认账号，不要依赖导入顺序。
4. 在**所有**副本上设置 `COPILOT_API_SHARED_OAUTH=1`，然后启动网关。不要同时运行使用同一轮换令牌的旧刷新进程。网关节点不需要挂载账号文件，也不会回退读取它们；变更凭据须使用离线流程。此模式不支持 `--show-token`。
5. 用获授权的测试账号，在每个副本上向每个已配置的上游各发一次请求。代码测试使用模拟上游，不能验证订阅权限。原会话、活动 WebSocket、内存中的上游连接池及冷却状态不会随凭据迁移。请保留[入口的粘性路由](docker.md)；连接中断时必须重连，也可能需要新建会话。

**后端服务故障时。** 即使 Redis 不可用，网关仍可从 PostgreSQL 读取未过期的 bearer token。凭据过期后，刷新必须依赖 Redis，不会跳过锁或回退到本地文件。Redis 通知只包含修订号；即使通知发送失败，已提交的 PostgreSQL 数据仍是权威记录。请求会重新检查主库，收到通知或重新连接时也会重新加载账号缓存。PostgreSQL 不可用时，网关会停止解析凭据，不会继续信任过期的本地状态。请保持所有副本的系统时钟准确同步。

**处理轮换令牌。** Codex 和 xAI 会先持久化刷新意图，再联系上游。如果请求可能已经发出、但此时网络或进程中断，网关会阻止该账号继续使用，以免再次使用可能已被消耗的令牌。GitHub 的常规令牌交换不涉及轮换，可以重试。`pending: true` 也可能表示刷新仍在进行，请等操作结束，再判断是否卡住：

```sh
bun scripts/oauth-postgres.ts status codex ACCOUNT_ID
# 停止所有刷新进程并等待进行中的操作结束，然后单独为账号重新授权。
# 使用新签发的整套凭据，不要使用旧文件或数据库备份中的凭据。
bun scripts/oauth-postgres.ts repair codex /private/fresh-codex-account.json --revision N
```

修复操作会拒绝过期的修订号，也不会接受用旧的轮换令牌进行替换。GitHub 账号还要传入原来的 `--scope`。重启副本后，再次检查账号状态并发送测试请求。不要手动清锁或编辑密文。恢复 PostgreSQL 备份前，确认上游令牌自备份以来未轮换；若不确定，请重新授权。不要通过切回旧的本地凭据来回滚。
