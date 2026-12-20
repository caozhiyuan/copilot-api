# 部署两个网关节点

用 NGINX 提供一个入口，后面运行两个 copilot-api 进程。PostgreSQL 和 Redis 是独立的私网服务，可以用托管服务，也可以用单独的容器，不需要和网关放进同一个 Compose。普通 Bun 部署即可，Native AOT 是可选项；两台网关使用同一应用版本。

## 共享服务

| 用途 | 网关配置 | 说明 |
| --- | --- | --- |
| 用量、额度账本、Copilot 附件链接和 OAuth 会话绑定 | `COPILOT_API_USAGE_POSTGRES_URL` | 见 [PostgreSQL 用量存储](postgres-usage.md)。会话绑定不包含 OAuth 凭据。 |
| 配置和 Client API Key | `COPILOT_API_CONFIG_POSTGRES_URL`、`COPILOT_API_CONFIG_ENCRYPTION_KEY` | [初始化共享配置](postgres-config.md)只做一次。两台使用同一个主库和加密密钥，密钥与数据库备份分开保存。 |
| 配置刷新和共享 OAuth | `COPILOT_API_CONFIG_REDIS_URL`；启用共享 OAuth 时设置 `COPILOT_API_SHARED_OAUTH=1` | Redis 发送版本通知并协调 OAuth 刷新。GitHub Copilot、Codex、xAI 账号按[共享 OAuth 指南](../shared-oauth.md)导入。仅使用 API Key 的部署不需要共享 OAuth。 |
| Client API Key 的 RPM、TPM 和并发数 | `COPILOT_API_RATE_LIMIT_REDIS_URL` | 两台 Bun 网关使用同一个专用私有 Redis 数据库，且 Client API Key ID 和策略一致。 |
| 上游额度冷却 | `COPILOT_API_COOLDOWN_REDIS_URL` | 独立开关，两台都要配置。不设时，上游冷却仍在各节点的 SQLite 中。 |

使用私网和认证，跨不可信网络时启用并验证 TLS。Redis 逻辑数据库不隔离 Pub/Sub 频道，不要用它分隔无关部署。每台网关有独立的本地数据目录，不要共用可写的 Provider 凭据文件。

## 切换顺序

1. **准备容量和备份。** 将每台网关的连接池上限相加，再为监控、迁移、保留连接和其他客户端留余量。用量、配置和 OAuth 都用 PG 时，每台的池上限合计 `64 + 4 + 4`。这是连接池上限，不代表实际吞吐；生产配置用目标负载压测后再定。
2. **停旧网关并备份。** 停止接入新请求，排空在途请求，停掉写入和 OAuth 刷新进程。用与部署版本相同的工具执行一次 PG 用量迁移。若从 SQLite 切换，从一份一致快照导入，对账用量，并在启动新节点前导入附件及会话绑定状态。仍在生效的本地上游冷却按[用量存储指南](postgres-usage.md)处理，不能当成已共享。
3. **初始化配置和凭据。** 只从权威配置初始化一次，包含管理员密钥和有效的 Client API Key。启用共享 OAuth 时，先把账号导入 PG，再启动两台网关。不要让旧网关同时刷新同一份凭据；轮换令牌变化后，旧备份不能拿来当运行凭据。
4. **先在内网启动第一台。** 查 `/health` 和鉴权，再发一次受控请求核对用量。逐个验证要用的 OAuth Provider。第二台接入相同的共享服务，使用独立的本地状态和内网监听地址或端口。
5. **接入 NGINX。** [粘性路由示例](../../examples/nginx-client-affinity.conf)是完整的 NGINX 配置，只监听 `127.0.0.1:4141`，转发到 `127.0.0.1:4142` 和 `127.0.0.1:4143`。在 Linux/WSL 上用 Docker host 网络挂载到 `/etc/nginx/nginx.conf`（不是 `conf.d`），也可以用 `nginx -c` 指定该文件。跨机器部署时，把两个后端改为各自的内网地址和端口。先用 `nginx -t` 验证，再启动或重载。这个入口也代理控制台和管理 API，不能直接对公网开放；公网推理请使用单独的 HTTPS 入口，并只放行推理路由。管理访问继续走本机、可信内网或隧道，并用 Admin API Key 鉴权。

## 修改共享配置

在已登录的 Web Console 中修改共享配置。Provider 和 Client API Key 有独立页面；**高级配置 → 可视化**可以修改模型映射、图片上传和图片数量限制等设置。表单不开放原始 JSON 或凭据，遇到保存冲突时请刷新并核对改动。全量修改用[带当前版本号的 `apply.ts`](postgres-config.md)，不要用旧的本地备份覆盖已经更新的配置。

## 接流量前的检查

- 从私网分别访问两台，用专用测试 Key 验证就绪、共享鉴权、限流和用量对账。吊销测试 Key 后，确认两台的下一次受保护请求都返回 401。
- 通过代理，验证同一个 Key 的重复请求落在同一台健康节点，不同测试 Key 能覆盖两台。不要记录原始 Key。用实际客户端分别测试普通流式请求和 WebSocket。
- 主动停一台做对照。重连可能被分到另一台，必要时重新发送客户端保留的上下文。NGINX 不会迁移正在使用的 WebSocket，也不会自动重放失败的生成请求。两台网关加单套 PG、Redis 不等于完整的高可用部署。
