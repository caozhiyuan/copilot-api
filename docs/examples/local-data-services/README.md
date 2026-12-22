# Two local gateways on Linux or WSL 2

Run both gateways directly on the host with Bun. Docker runs PostgreSQL, Redis and NGINX on the same Linux or WSL 2 machine. Use a local Docker Engine, Bash, OpenSSL and curl. The helper script starts only PostgreSQL and Redis. Run migrations, start the gateways and launch NGINX separately as described below.

| Service | Default host address | Data directory |
| --- | --- | --- |
| PostgreSQL 17, database `copilot-gateway` | `127.0.0.1:55432` | `~/.local/share/copilot-api-services/postgres/` |
| Redis 7.4.2, password required | `127.0.0.1:56379` | `~/.local/share/copilot-api-services/redis/` |

From the repository root, as your normal Linux user:

```bash
bash docs/examples/local-data-services/manage.sh up
bash docs/examples/local-data-services/manage.sh status
# When finished, stop the services with:
# bash docs/examples/local-data-services/manage.sh stop
```

If access to the local Docker socket requires sudo, add `COPILOT_SERVICES_DOCKER_SUDO=1` before each command. Do not run the whole script with sudo. The script starts existing managed containers or creates them if absent; it never replaces existing containers, changes their port mappings, or deletes data. The containers use `unless-stopped`, but that does not start WSL when Windows boots.

Connections are written to `~/.local/share/copilot-api-services/connection.env` with mode 0600. Generated passwords stay outside the repository, and PostgreSQL uses a separate application user. Redis uses AOF with an every-second fsync. Bind mounts persist across container replacement, but are not backups.

Use the same loopback URLs for the migration tools and both host processes. Run this block in each terminal from the repository root. For migrations, replace `Etc/UTC` with the old gateway’s time zone before importing and keep it on both gateways.

```bash
source "$HOME/.local/share/copilot-api-services/connection.env"
export COPILOT_API_POSTGRES_URL="$COPILOT_LOCAL_POSTGRES_URL"
export COPILOT_API_REDIS_URL="$COPILOT_LOCAL_REDIS_URL"
export TZ=Etc/UTC
# Also supply COPILOT_API_CONFIG_ENCRYPTION_KEY from your secret store.
```

To change defaults **before creating** the containers, set `COPILOT_SERVICES_PG_PORT`, `COPILOT_SERVICES_REDIS_PORT`, or `COPILOT_SERVICES_PG_MAX_CONNECTIONS` (default 300; size as needed). For a separate local instance, use a unique `COPILOT_SERVICES_NAME_PREFIX`, a separate `COPILOT_SERVICES_STATE_DIR`, and unused ports; reuse that prefix and state directory for later commands.

## Start two gateways on the host

Follow the [migration steps](../../guides/en/cluster.md#migration) once, including dependency installation and configuration seeding. If sharing OAuth accounts, [provision the store and accounts](../../guides/en/cluster.md#oauth) first, then run `export COPILOT_API_SHARED_OAUTH=1` in both gateway terminals. Otherwise leave it unset.

Build the Console once with `bun run build:web`. Open two terminals with the settings above, including the same encryption key. Use a separate data directory per process and leave `COPILOT_API_SQLITE_DB_PATH` unset so each uses its own local database. The first `start` selects the Bun script and the second selects the gateway subcommand.

Terminal A:

```bash
bun run start start --host 127.0.0.1 --port 4142 --api-home "$HOME/.local/share/copilot-api-services/gateway-a"
```

Once A is healthy, start B in the other terminal:

```bash
bun run start start --host 127.0.0.1 --port 4143 --api-home "$HOME/.local/share/copilot-api-services/gateway-b"
```

## Put NGINX in front of two gateways

In a third terminal, wait for both host processes to be ready. NGINX uses Docker host networking to reach them on loopback. Open the Console at `http://127.0.0.1:4141/console` after the proxy passes its health check.

Copy the [NGINX template](../nginx-client-affinity.conf) without overwriting an existing configuration. Validate it before starting the proxy. Add `sudo` to the Docker commands if needed.

```bash
(
  set -e
  wait_for_gateway() {
    curl --noproxy '*' --fail --retry 60 --retry-connrefused --retry-delay 1 --max-time 5 \
      "http://127.0.0.1:$1/health"
  }
  wait_for_gateway 4142
  wait_for_gateway 4143

  base="$HOME/.local/share/copilot-api-services"
  if [ ! -e "$base/nginx-local.conf" ]; then
    install -m 0644 docs/examples/nginx-client-affinity.conf "$base/nginx-local.conf"
  fi
  mount="type=bind,src=$base/nginx-local.conf,dst=/etc/nginx/nginx.conf,readonly"
  docker run --rm --network host --mount "$mount" nginx:1.28-alpine nginx -t
  docker run -d --name copilot-api-local-nginx --network host \
    --log-opt max-size=10m --log-opt max-file=3 --mount "$mount" nginx:1.28-alpine
  wait_for_gateway 4141
)
```

If the proxy container already exists and is stopped, use `docker start copilot-api-local-nginx` instead of creating it again. Keep this listener on loopback: it also serves the Console and admin API. Never commit `connection.env`, an encryption key, or copies from the state directory.
