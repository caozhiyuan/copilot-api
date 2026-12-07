FROM oven/bun:1.4.4-alpine AS builder
WORKDIR /app

ENV NODE_ENV=production

COPY bunfig.toml package.json bun.lock ./
COPY packages/core/package.json ./packages/core/
COPY packages/runtime/package.json ./packages/runtime/
COPY desktop/package.json ./desktop/
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install --frozen-lockfile

COPY . .
RUN bun run build

FROM oven/bun:1.4.4-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production \
    NODE_USE_SYSTEM_CA=1 \
    COPILOT_API_HOME=/data

COPY bunfig.toml package.json bun.lock ./
COPY packages/core/package.json ./packages/core/
COPY packages/runtime/package.json ./packages/runtime/
COPY desktop/package.json ./desktop/
RUN bun install --filter "@jeffreycao/copilot-api" --frozen-lockfile --production --ignore-scripts --no-cache

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/pages ./pages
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
