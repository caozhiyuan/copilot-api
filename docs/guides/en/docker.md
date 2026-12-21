# Docker

[Home](../../../README.md) · [Documentation](README.md) · [简体中文](../zh-CN/docker.md)

## Using with Docker

The supplied Compose file uses the current published `ghcr.io/caozhiyuan/copilot-api:latest` image. No local image build is required. It stores gateway state in `/data` and runs the server as the non-root `bun` user.

For a release that publishes a native image, set `COPILOT_API_IMAGE=ghcr.io/caozhiyuan/copilot-api:latest-native` in your `.env`. To pin a release, use its published `v<version>-native` tag.

## Cluster edition

Only the `-native-cluster` Docker image supports shared PostgreSQL and Redis backends. Use `COPILOT_API_IMAGE=ghcr.io/caozhiyuan/copilot-api:v<version>-native-cluster` (or `latest-native-cluster`); the release workflow publishes this variant for Linux amd64 and arm64. To build the same image locally, run `docker build --target native-cluster -t copilot-api:native-cluster .` and set `COPILOT_API_IMAGE=copilot-api:native-cluster`. Set only the backend variables you use; see [multi-instance setup](multi-instance.md) for database provisioning and migration.

For a host-run binary, use `bun run build:native:cluster` from a matching checkout; the output is `dist-native/copilot-api-native-cluster` (with `.exe` on Windows). If upgrading an experimental cluster that used the regular image or binary, switch artifacts **before restarting**, preserving your keys and data and using the [cluster settings](multi-instance.md#shared-services). npm, Desktop, regular Docker images and `bun run build:native` omit the cluster adapters and the PostgreSQL/ioredis drivers. They reject cluster settings rather than starting against local state. Migration tools still run from a matching source checkout.

### Use a locally built native image

In your `.env`, set `COPILOT_API_IMAGE=copilot-api:native`. From the repository root, run the commands below instead of the published-image quick start. Replace `YOUR_GATEWAY_API_KEY` with a strong key. Skip the login command if you already supply a GitHub token.

```sh
docker build --target native -t copilot-api:native .
mkdir -p copilot-data
docker compose run --pull never --rm copilot-api --auth keys --add YOUR_GATEWAY_API_KEY
docker compose run --pull never --rm copilot-api --auth login
docker compose up -d --pull never
```

Do not run `docker compose pull` for a local image.

### Quick start with Docker Compose

Run these commands from the repository root. Replace `YOUR_GATEWAY_API_KEY` with a strong key for clients connecting to this gateway:

```sh
mkdir -p copilot-data
docker compose pull
docker compose run --rm copilot-api --auth keys --add YOUR_GATEWAY_API_KEY
docker compose run --rm copilot-api --auth login
docker compose up -d
docker compose ps
```

If `COPILOT_API_GITHUB_TOKEN` or the legacy `GH_TOKEN` is already available in your environment or a private `.env` file, you can skip `--auth login`. A GitHub token authorizes access to GitHub Copilot; it does not replace the gateway API key configured above.

Before every server or authentication run, the one-shot `data-init` service repairs ownership of the gateway's own state in the mounted data directory: `config.json`, `github_token` (including the enterprise `ent_github_token` and OAuth app subdirectories such as `opencode/github_token`), `codex_credentials.json`, `desktop-config.json`, `copilot-api.sqlite*`, `logs/`, and `cache/`. Other files and directories in the mount are left untouched. This lets the non-root server reuse files written by an earlier root container, including mode `0600` configuration files. The host directory defaults to `./copilot-data`, matching the earlier Docker instructions; Compose mounts it at `/data` and sets `COPILOT_API_HOME` accordingly. Set `COPILOT_API_DATA_DIR` in the environment or your own `.env` to use an existing directory elsewhere.

```dotenv
COPILOT_API_DATA_DIR=/absolute/path/to/copilot-data
```

Create the host directory before the first run. Compose does not auto-create a missing host directory (`create_host_path: false`), so a typo in `COPILOT_API_DATA_DIR` fails fast instead of starting with empty state. The one-shot `data-init` service also refuses unsafe values such as `/`, and refuses to run when the mount contains system directories (`/etc`, `/usr`, and so on), which means the path resolved to a system root.

The local endpoint is `http://127.0.0.1:4141`. To publish the gateway on every host interface after configuring a gateway API key, add this to your `.env`:

```dotenv
COPILOT_API_BIND=0.0.0.0
COPILOT_API_PORT=4141
```

The Compose service also forwards `COPILOT_API_SQLITE_DB_PATH`, `COPILOT_API_ENTERPRISE_URL`, and `COPILOT_API_OAUTH_APP` from the environment or a private `.env` file. SQLite paths are container paths and should stay under the writable `/data` mount, for example:

```dotenv
COPILOT_API_SQLITE_DB_PATH=/data/copilot-api.sqlite
COPILOT_API_ENTERPRISE_URL=company.ghe.com
COPILOT_API_OAUTH_APP=opencode
```

Token and proxy variables can be overridden in the same file. Proxy addresses must be reachable from inside the container. Keep the internal port at `4141` so the health check remains valid.

### One HTTPS endpoint for multiple gateways

For the order of provisioning, SQLite migration, and validation on two replicas, see [Deploy two gateway replicas](multi-instance.md).

The optional [NGINX OSS example](../../examples/nginx-client-affinity.conf) is a standalone `nginx.conf` for two same-host gateway processes. It listens on loopback port 4141, targets loopback ports 4142 and 4143, and keeps the same Client API Key on the same replica while the pool is stable. Mount it at `/etc/nginx/nginx.conf` with Docker host networking on Linux/WSL and run `nginx -t` before starting or reloading. For separate hosts, set the upstreams to their private addresses and ports. This listener also serves the Console and admin API; keep it private. Use a separate HTTPS ingress restricted to inference routes for public access. Never publish the backend gateway, PostgreSQL or Redis ports.

- Configure the same active Client API Keys on every replica (see [shared configuration](postgres-config.md)). NGINX rejects a missing key; **the gateway still authenticates every request**. Use one nonempty, single-token key in a header: `x-api-key` takes priority over `x-goog-api-key`, then `Authorization: Bearer`. Don't send credentials in a URL or log authorization headers or the hash input.
- Only the listed inference and model paths are proxied. The Console, admin API, health endpoints, and provider-prefixed routes aren't exposed. Add individual public routes only if a client needs them. SSE response buffering is off; upgrade forwarding doesn't enable WebSocket support on a gateway that lacks it. The 32 MiB HTTP body limit is a proxy setting, not an increase in provider or WebSocket limits.
- This selects a **gateway replica, not an OAuth account**. One heavily used key stays on one replica. A pool change or failure can remap a key. NGINX does not migrate a live WebSocket, transfer a gateway's upstream pool, or replay a failed generation. Reconnect as a new request; if continuation state was lost, restart from client-held context. Validate shared credentials and refresh for each OAuth provider before sending it traffic; don't share a writable credential directory.
