# PostgreSQL 用量存储

网关需要使用[原生集群版](docker.md#集群版本)，即使只有一个节点也是如此。

默认仍使用 SQLite。设置网关的 `COPILOT_API_POSTGRES_URL` 后，Token 用量事件、Client API Key 已累计费用及视频结算任务写入 PostgreSQL。Copilot 图片附件链接（按账号和图片哈希隔离）及 OAuth 会话账号绑定也写入 PG；账号绑定不含 OAuth 凭据。同一连接也启用共享配置，启动前须[初始化配置并设置加密密钥](postgres-config.md)。共享 OAuth 凭据仍须显式启用。不需要 Redis，也不需要第二台网关。

## 单机试点

用独立数据库，并通过服务的密钥配置注入 PostgreSQL 连接串，不要写入 Git、Compose 示例、命令历史或日志。为网关创建单独的运行账号，授予数据库连接权限、`copilot_usage` schema 的 USAGE 权限、用量表的数据读写权限、`schema_migrations` 读取权限，以及自增序列的 USAGE 权限。迁移、导入用 schema 所有者或具备相应权限的部署账号。每个网关实例的用量连接池上限为 64。网关连接默认设置 30 秒的 SQL 语句超时和 5 秒的锁等待超时。离线迁移和导入命令不受这两个默认值影响。

网关直接跑在宿主机时，可用以下独立 Compose 文件在本机启动 PostgreSQL。先创建 `./pgdata`，再把强密码放到受权限保护、不提交到 Git 的 `./secrets/pg_password`，用 `docker compose up -d` 启动。启动网关前另建运行账号，不要用镜像初始化时的超级用户跑网关。[PostgreSQL 镜像文档](https://github.com/docker-library/docs/blob/master/postgres/README.md#docker-secrets)有密码文件和挂载目录的说明。

```yaml
services:
  usage-postgres:
    image: postgres:17
    command: ["postgres", "-c", "max_connections=300"]
    restart: unless-stopped
    environment:
      POSTGRES_DB: copilot-gateway
      POSTGRES_PASSWORD_FILE: /run/secrets/pg_password
    ports:
      - "127.0.0.1:55432:5432"
    volumes:
      - ./pgdata:/var/lib/postgresql/data
    secrets:
      - pg_password
secrets:
  pg_password:
    file: ./secrets/pg_password
```

示例通过 `command` 显式将 PostgreSQL 服务端的 `max_connections` 设为 300。这不是单台网关的连接池上限。请按网关实例数、各连接池上限、数据库资源及其他客户端的连接需求调整，并为管理和监控预留连接。例如，5 台网关同时启用 PostgreSQL 用量、配置和 OAuth 存储时，连接池上限合计为 360，300 无法覆盖全部连接池同时满载。修改后需重启 PostgreSQL；可用 `SHOW max_connections;` 确认生效。

宿主机网关的连接串用 localhost 的 55432 端口。若网关和数据库都在同一个私有 Compose 网络里，去掉 `ports`，改用数据库服务名和 5432 端口。不要把 PostgreSQL 暴露到公网。挂载宿主机目录只能让容器重建后保留数据，不等于备份或高可用。另做 PostgreSQL 备份并验证可恢复。

## 迁移与导入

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

将网关的连接串改为运行账号，先起**一个**实例，核对健康状态、Usage 的历史用量、按日 Token 和费用、各 Client API Key 剩余额度。用专用测试 Key 发一个请求，再核对新事件、响应耗时和费用，重启后确认仍可查到。切换期间不要让 SQLite 和 PostgreSQL 两套网关同时写。

## v1 升级与多实例运行状态

先停掉所有网关。上述迁移会在原 `copilot_usage` 下安装 v2，不会改写 v1 用量或导入标记。给运行账号授予两张新表的 SELECT、INSERT、DELETE 权限。**在启动新版前**，单独导入旧 SQLite 中的附件链接和会话绑定；已运行 v1 PostgreSQL 的也需要做，因为这两张表以前仍在本地：

```sh
bun scripts/usage-postgres/import-state.ts /path/to/stopped-gateway.sqlite
```

应使用一致且唯一的权威 SQLite 快照。无需清空原有 PG 用量，但两张目标状态表必须是空的。导入会在同一事务内校验行数，相同数据可安全重跑，不输出附件链接或凭据。若之前已在多台上产生了不同的绑定或链接，先离线对账，不要连续导入不同快照。只有明确接受空状态才跳过：老会话可能重新选择账号，历史图片可能因找不到链接而保留内联数据。

多实例需在**每个实例**设置 `COPILOT_API_REDIS_URL` 指向同一专用私有 Redis 库，共享上游额度冷却。未设置时即便启用 PG，冷却仍在本地 SQLite，只适合单机。只设置 Redis 不会迁移用量、绑定或附件。两项配置互相独立，切换须重启。Redis 不开放公网，使用持久化、禁用淘汰；只保存临时冷却，不存凭据或附件 URL。显式配置的 Redis 故障时健康检查会降级；需要读取冷却才能选择账号的请求会失败，不退回本地或把故障当成无冷却，已有绑定不会因此改绑。

切换存储不会自动搬运旧冷却。先排空请求并停止旧网关，对**每个**旧 SQLite 库执行 `SELECT MAX(retry_at_ms) FROM upstream_quota_cooldowns`；确认已过所有到期时间（Unix 毫秒）或没有记录后，再启用 Redis 恢复流量。从 Redis 切回也要先等正在生效的冷却结束，避免绕过上游重置时间。

## 故障与回滚

**旧 v1 网关不能直接连 v2 库回滚**：它只接受唯一的 v1 迁移记录，连 v2 会导致就绪检查失败。若需要回退旧程序，先停写，向独立数据库恢复已验证的 v1 备份，并对升级后的新增写入完成对账后再开放流量。

PostgreSQL 存储不会自动切回 SQLite。断库时先暂停依赖计费的流量，恢复 PostgreSQL 并核对用量后再开放。每次独立计量在 PostgreSQL 中都有稳定的事件 ID，同一计量事件重放不会重复扣费。但上游没有请求 ID、上一次结果不明时，重新执行的上游调用不保证能去重。用量排队写入，断库或进程退出时仍可能漏记。PG 已产生新写入后，直接切回旧 SQLite 快照会丢用量与额度记录。应先维持单实例和兼容的 PostgreSQL schema；若必须回退数据，要先停写，另行导出和对账。本版不提供反向导入工具。

这一步只是存储试点，不是多实例额度共享或 WebSocket 无感切换。限流计数、请求准入状态和活动连接不会因启用 PostgreSQL 自动共享。等共享状态和路由单独部署并验收后，再考虑多实例；各实例时区必须一致。
