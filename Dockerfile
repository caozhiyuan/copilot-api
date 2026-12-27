FROM oven/bun:1.5.0-alpine AS builder
WORKDIR /app

ENV NODE_ENV=production

COPY bunfig.toml package.json bun.lock ./
COPY packages/cluster/package.json ./packages/cluster/
COPY packages/core/package.json ./packages/core/
COPY packages/runtime/package.json ./packages/runtime/
COPY packages/remote/package.json ./packages/remote/
COPY desktop/package.json ./desktop/
COPY website/package.json ./website/
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install --frozen-lockfile

COPY . .
RUN bun run build

FROM builder AS native-builder
RUN bun run compile:native --conditions=copilot-api-single-node \
    --outfile /app/copilot-api-native ./src/main.ts ./src/lib/token-usage/worker.ts

FROM builder AS native-cluster-builder
RUN bun run compile:native \
    --outfile /app/copilot-api-native ./src/main.ts ./src/lib/token-usage/worker.ts

FROM alpine:3.24 AS native-base
WORKDIR /app

ENV NODE_ENV=production \
    NODE_USE_SYSTEM_CA=1 \
    COPILOT_API_HOME=/data

RUN apk add --no-cache ca-certificates libstdc++ && \
    addgroup -S -g 1000 bun && \
    adduser -S -D -u 1000 -G bun bun && \
    install -d -m 700 -o bun -g bun /data

COPY --chmod=755 entrypoint.sh /entrypoint.sh

USER bun
VOLUME ["/data"]
EXPOSE 4141

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
  CMD ["wget", "--spider", "-q", "-T", "4", "-Y", "off", "http://127.0.0.1:4141/health"]

ENTRYPOINT ["/entrypoint.sh"]

FROM native-base AS native
COPY --from=native-builder /app/copilot-api-native ./copilot-api-native

FROM native-base AS native-cluster
COPY --from=native-cluster-builder /app/copilot-api-native ./copilot-api-native

FROM oven/bun:1.5.0-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production \
    NODE_USE_SYSTEM_CA=1 \
    COPILOT_API_HOME=/data

COPY bunfig.toml package.json bun.lock ./
COPY packages/cluster/package.json ./packages/cluster/
COPY packages/core/package.json ./packages/core/
COPY packages/runtime/package.json ./packages/runtime/
COPY packages/remote/package.json ./packages/remote/
COPY desktop/package.json ./desktop/
COPY website/package.json ./website/
RUN bun install --filter "@jeffreycao/copilot-api" --frozen-lockfile --production --ignore-scripts --no-cache

COPY --from=builder /app/dist ./dist
COPY entrypoint.sh /entrypoint.sh

RUN chmod +x /entrypoint.sh && \
    mkdir -p /data && \
    chown bun:bun /data && \
    chmod 700 /data

USER bun
VOLUME ["/data"]
EXPOSE 4141

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
  CMD ["wget", "--spider", "-q", "-T", "4", "-Y", "off", "http://127.0.0.1:4141/health"]

ENTRYPOINT ["/entrypoint.sh"]
