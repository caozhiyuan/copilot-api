# PostgreSQL 用量存储

默认仍使用 SQLite。设置网关的 `COPILOT_API_USAGE_POSTGRES_URL` 后，Token 用量事件、Client API Key 已累计费用及视频结算任务写入 PostgreSQL。附件缓存、OAuth 会话账号绑定、上游冷却、配置和凭据继续保存在本地。不需要 Redis，也不需要第二台网关。

## 单机试点

用独立数据库，并通过服务的密钥配置注入 PostgreSQL 连接串，不要写入 Git、Compose 示例、命令历史或日志。为网关创建单独的运行账号，授予数据库连接权限、`copilot_usage` schema 的 USAGE 权限、用量表的数据读写权限、`schema_migrations` 读取权限，以及自增序列的 USAGE 权限。迁移、导入用 schema 所有者或具备相应权限的部署账号。每个网关实例的连接池上限为 64。网关连接默认设置 30 秒的 SQL 语句超时和 5 秒的锁等待超时。离线迁移和导入命令不受这两个默认值影响。

网关直接跑在宿主机时，可用以下独立 Compose 文件在本机启动 PostgreSQL。先创建 `./pgdata`，再把强密码放到受权限保护、不提交到 Git 的 `./secrets/pg_password`，用 `docker compose up -d` 启动。启动网关前另建运行账号，不要用镜像初始化时的超级用户跑网关。[PostgreSQL 镜像文档](https://github.com/docker-library/docs/blob/master/postgres/README.md#docker-secrets)有密码文件和挂载目录的说明。

```yaml
services:
  usage-postgres:
    image: postgres:17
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

宿主机网关的连接串用 localhost 的 55432 端口。若网关和数据库都在同一个私有 Compose 网络里，去掉 `ports`，改用数据库服务名和 5432 端口。不要把 PostgreSQL 暴露到公网。挂载宿主机目录只能让容器重建后保留数据，不等于备份或高可用。另做 PostgreSQL 备份并验证可恢复。

## 迁移与导入

使用和准备运行的网关**同一个 tag 或 commit** 的源码，按该版本要求使用 Bun，并按 lockfile 安装依赖。临时将 `COPILOT_API_USAGE_POSTGRES_URL` 设为部署账号的连接串。每次部署显式执行一次迁移，不让各网关实例启动时自动迁移：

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

## 故障与回滚

PostgreSQL 存储不会自动切回 SQLite。断库时先暂停依赖计费的流量，恢复 PostgreSQL 并核对用量后再开放。每次独立计量在 PostgreSQL 中都有稳定的事件 ID，同一计量事件重放不会重复扣费。但上游没有请求 ID、上一次结果不明时，重新执行的上游调用不保证能去重。用量排队写入，断库或进程退出时仍可能漏记。PG 已产生新写入后，直接切回旧 SQLite 快照会丢用量与额度记录。应先维持单实例和兼容的 PostgreSQL schema；若必须回退数据，要先停写，另行导出和对账。本版不提供反向导入工具。

这一步只是存储试点，不是多实例额度共享或 WebSocket 无感切换。限流计数、请求准入状态和活动连接不会因启用 PostgreSQL 自动共享。等共享状态和路由单独部署并验收后，再考虑多实例；各实例时区必须一致。
