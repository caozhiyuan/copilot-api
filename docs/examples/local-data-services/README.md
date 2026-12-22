# Local PostgreSQL and Redis on WSL

Run this example in WSL 2 (or Linux) with a local Docker Engine, Bash, OpenSSL, and permission to use Docker. It starts two independent containers. It does not start the gateway, run migrations, or import SQLite data.

| Service | Default host address | Data directory |
| --- | --- | --- |
| PostgreSQL 17, database `copilot-gateway` | `127.0.0.1:55432` | `~/.local/share/copilot-api-services/postgres/` |
| Redis 7.4.2, password required | `127.0.0.1:56379` | `~/.local/share/copilot-api-services/redis/` |

From the repository root, as your normal Linux user:

```bash
bash docs/examples/local-data-services/manage.sh up
bash docs/examples/local-data-services/manage.sh status
bash docs/examples/local-data-services/manage.sh stop
```

If access to the local Docker socket requires sudo, add `COPILOT_SERVICES_DOCKER_SUDO=1` before each command. Do not run the whole script with sudo. The script starts existing managed containers or creates them if absent; it never replaces existing containers, changes their port mappings, or deletes data. The containers use `unless-stopped`, but that does not start WSL when Windows boots.

Connections are written to `~/.local/share/copilot-api-services/connection.env` with mode 0600. Generated passwords stay outside the repository, and PostgreSQL uses a separate application user. Redis uses AOF with an every-second fsync. Bind mounts persist across container replacement, but are not backups.

```bash
source "$HOME/.local/share/copilot-api-services/connection.env"
export COPILOT_API_POSTGRES_URL="$COPILOT_LOCAL_POSTGRES_URL"
export COPILOT_API_REDIS_URL="$COPILOT_LOCAL_REDIS_URL"
# Also supply COPILOT_API_CONFIG_ENCRYPTION_KEY from your secret store.
# After initializing and seeding the shared OAuth store, set this on each replica.
# Omit it for API-key-only deployments or independently managed accounts.
export COPILOT_API_SHARED_OAUTH=1
```

To change defaults **before creating** the containers, set `COPILOT_SERVICES_PG_PORT`, `COPILOT_SERVICES_REDIS_PORT`, or `COPILOT_SERVICES_PG_MAX_CONNECTIONS` (default 300; size as needed). For a separate local instance, use a unique `COPILOT_SERVICES_NAME_PREFIX`, a separate `COPILOT_SERVICES_STATE_DIR`, and unused ports; reuse that prefix and state directory for later commands.

## Put NGINX in front of two gateways

Follow the [two-replica deployment guide](../../guides/en/cluster.md) to migrate data and start two gateways with separate local data directories on `127.0.0.1:4142` and `127.0.0.1:4143`. Open the Console at `http://127.0.0.1:4141/console` after starting the proxy. This example uses Linux/WSL Docker host networking, and the proxy must run in the same host network as the gateways.

When both backend health checks pass, copy the [NGINX template](../nginx-client-affinity.conf) without overwriting an existing configuration. Validate it before starting the proxy. Add `sudo` to the Docker commands if needed.

```bash
curl --noproxy '*' --fail http://127.0.0.1:4142/health
curl --noproxy '*' --fail http://127.0.0.1:4143/health

base="$HOME/.local/share/copilot-api-services"
if [ ! -e "$base/nginx-local.conf" ]; then
  install -m 0644 docs/examples/nginx-client-affinity.conf "$base/nginx-local.conf"
fi
mount="type=bind,src=$base/nginx-local.conf,dst=/etc/nginx/nginx.conf,readonly"
docker run --rm --network host --mount "$mount" nginx:1.28-alpine nginx -t
docker run -d --name copilot-api-local-nginx --network host \
  --log-opt max-size=10m --log-opt max-file=3 --mount "$mount" nginx:1.28-alpine
curl --noproxy '*' --fail http://127.0.0.1:4141/health
```

If the proxy container already exists and is stopped, use `docker start copilot-api-local-nginx` instead of creating it again. Keep this listener on loopback: it also serves the Console and admin API. Never commit `connection.env`, an encryption key, or copies from the state directory.
