#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $(id -u) == 0 ]]; then
  echo "Run this script as your normal Linux user. Set COPILOT_SERVICES_DOCKER_SUDO=1 if Docker requires sudo." >&2
  exit 2
fi
state="${COPILOT_SERVICES_STATE_DIR:-$HOME/.local/share/copilot-api-services}"
prefix="${COPILOT_SERVICES_NAME_PREFIX:-copilot-api}"
[[ "$state" == /* && "$state" != *','* && "$prefix" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || {
  echo 'Use an absolute state directory without commas and a valid container name prefix.' >&2
  exit 2
}
pg="$prefix-postgres"
redis="$prefix-redis"
pg_port=${COPILOT_SERVICES_PG_PORT:-55432}
redis_port=${COPILOT_SERVICES_REDIS_PORT:-56379}
pg_max=${COPILOT_SERVICES_PG_MAX_CONNECTIONS:-300}
label=copilot-api.local-data-services
dock() {
  if [[ "${COPILOT_SERVICES_DOCKER_SUDO:-0}" == 1 ]]; then
    sudo docker --host unix:///var/run/docker.sock "$@"
  else
    docker --host unix:///var/run/docker.sock "$@"
  fi
}
for val in "$pg_port" "$redis_port"; do
  [[ "$val" =~ ^[1-9][0-9]{1,4}$ ]] && ((val >= 1024 && val <= 65535)) || exit 2
done
[[ "$pg_port" != "$redis_port" && "$pg_max" =~ ^[1-9][0-9]{1,3}$ ]] || exit 2
owned() { [[ $(dock inspect -f '{{ index .Config.Labels "copilot-api.local-data-services" }}' "$1" 2>/dev/null) == "$state" ]]; }
status() {
  for n in "$pg" "$redis"; do
    if owned "$n"; then
      dock inspect -f '{{.Name}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}} restart={{.HostConfig.RestartPolicy.Name}}' "$n"
      dock port "$n" 2>/dev/null || true
    else printf '%s: not managed here\n' "$n"; fi
  done
}
make_secret() {
  local f=$1
  if [[ ! -e "$f" ]]; then
    (set -o noclobber; openssl rand -hex 24 > "$f")
  fi
  [[ ! -L "$f" && -f "$f" ]] && grep -Eq '^[0-9a-f]{48}$' "$f"
}
ensure() {
  local n=$1 ; shift
  if dock container inspect "$n" >/dev/null 2>&1; then
    owned "$n" || { echo "A container with this name already exists and will not be replaced: $n" >&2; exit 3; }
    if [[ $(dock inspect -f '{{.State.Running}}' "$n") != true ]]; then dock start "$n" >/dev/null; fi
  else
    dock run -d --name "$n" --restart unless-stopped --label "$label=$state" \
      --log-opt max-size=10m --log-opt max-file=3 "$@" >/dev/null
  fi
}
ready() {
  local n=$1
  for _ in $(seq 1 45); do
    [[ $(dock inspect -f '{{.State.Health.Status}}' "$n" 2>/dev/null) == healthy ]] && return
    sleep 2
  done
  echo "Container did not become healthy: $n. Check docker logs and redact credentials before sharing." >&2
  return 1
}
case "${1:-up}" in
 status) status; exit;;
 stop) for n in "$pg" "$redis"; do if owned "$n"; then dock stop "$n" >/dev/null; fi; done; status; exit;;
 up) ;;
 *) echo "Usage: $0 up|status|stop" >&2; exit 2;;
esac
for n in "$pg" "$redis"; do
  if dock container inspect "$n" >/dev/null 2>&1 && ! owned "$n"; then
    echo "A container with this name already exists and will not be replaced: $n" >&2; exit 3
  fi
done
if [[ -L "$state" || -L "$state/secrets" || -L "$state/postgres" || -L "$state/redis" ]]; then exit 3; fi
install -d -m 0700 "$state" "$state/secrets"
mkdir -p -- "$state/postgres" "$state/redis"
make_secret "$state/secrets/postgres-admin"
make_secret "$state/secrets/postgres-runtime"
make_secret "$state/secrets/redis-password"
redis_conf="$state/secrets/redis.conf"
if [[ ! -e "$redis_conf" ]]; then
  (set -o noclobber; {
    printf '%s\n' 'bind 0.0.0.0' 'protected-mode yes' 'dir /data' \
      'appendonly yes' 'appendfsync everysec' 'save ""' 'maxmemory-policy noeviction'
    printf 'requirepass %s\n' "$(cat "$state/secrets/redis-password")"
  } > "$redis_conf")
  chmod 0644 "$redis_conf" # runtime UID can read it; parent directories are mode 0700
fi
[[ -f "$redis_conf" && ! -L "$redis_conf" ]] || exit 3

ensure "$pg" --shm-size 256m \
  --publish "127.0.0.1:$pg_port:5432" \
  --mount "type=bind,src=$state/postgres,dst=/var/lib/postgresql/data" \
  --mount "type=bind,src=$state/secrets/postgres-admin,dst=/run/secrets/postgres-admin,readonly" \
  --mount "type=bind,src=$state/secrets/postgres-runtime,dst=/run/secrets/postgres-runtime,readonly" \
  -e POSTGRES_DB=copilot-gateway -e POSTGRES_PASSWORD_FILE=/run/secrets/postgres-admin \
  --health-cmd 'pg_isready -h 127.0.0.1 -U postgres -d copilot-gateway' \
  --health-interval 5s --health-timeout 4s --health-retries 10 \
  postgres:17 postgres -c "max_connections=$pg_max"
ensure "$redis" \
  --publish "127.0.0.1:$redis_port:6379" \
  --mount "type=bind,src=$state/redis,dst=/data" \
  --mount "type=bind,src=$redis_conf,dst=/usr/local/etc/redis/redis.conf,readonly" \
  --health-cmd 'REDISCLI_AUTH=$(sed -n "s/^requirepass //p" /usr/local/etc/redis/redis.conf) redis-cli ping | grep -qx PONG' \
  --health-interval 5s --health-timeout 4s --health-retries 10 \
  redis:7.4.2 redis-server /usr/local/etc/redis/redis.conf
ready "$pg"
ready "$redis"
# The init account stays separate. The local application login owns only this database.
dock exec -i "$pg" sh -ec '
  export PGPASSWORD="$(cat /run/secrets/postgres-admin)"
  export COPILOT_RUNTIME_PASSWORD="$(cat /run/secrets/postgres-runtime)"
  exec psql -h 127.0.0.1 -U postgres -d copilot-gateway -q -v ON_ERROR_STOP=1
' <<'SQL'
\getenv app_password COPILOT_RUNTIME_PASSWORD
SELECT format('CREATE ROLE copilot_gateway LOGIN PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'copilot_gateway') \gexec
ALTER DATABASE "copilot-gateway" OWNER TO copilot_gateway;
SQL
actual_pg=$(dock port "$pg" 5432/tcp)
actual_redis=$(dock port "$redis" 6379/tcp)
[[ "$actual_pg" =~ ^127\.0\.0\.1:[0-9]+$ && "$actual_redis" =~ ^127\.0\.0\.1:[0-9]+$ ]] || { echo 'Unexpected port bindings' >&2; exit 3; }
env_file="$state/connection.env"
[[ ! -L "$env_file" ]] || exit 3
env_temp=$(mktemp "$state/.connection.XXXXXX")
{
  printf "COPILOT_LOCAL_POSTGRES_URL='postgresql://copilot_gateway:%s@%s/copilot-gateway'\n" \
    "$(cat "$state/secrets/postgres-runtime")" "$actual_pg"
  printf "COPILOT_LOCAL_REDIS_URL='redis://:%s@%s/0'\n" \
    "$(cat "$state/secrets/redis-password")" "$actual_redis"
} > "$env_temp"
mv -Tf -- "$env_temp" "$env_file"
dock exec "$pg" sh -ec '
  PGPASSWORD="$(cat /run/secrets/postgres-runtime)" psql -h 127.0.0.1 -U copilot_gateway -d copilot-gateway -Atqc "SELECT current_database(), current_user, (SELECT rolsuper FROM pg_roles WHERE rolname=current_user); SHOW max_connections;"
'
dock exec "$redis" sh -ec '
  export REDISCLI_AUTH="$(sed -n "s/^requirepass //p" /usr/local/etc/redis/redis.conf)"
  redis-cli ping
  redis-cli CONFIG GET appendonly appendfsync
'
status
printf 'Connection strings (passwords not printed): %s\n' "$env_file"
