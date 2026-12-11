# syntax=docker/dockerfile:1
# Multi-stage build for the Meshrooms browser room service.
# Pinned to the Bun version in .bun-version; builds the Angular UI (Node 24+) and standalone
# agent bridge, then ships only the runtime import closure (zero node_modules) as a non-root user.
#
# Build:
#   docker build --build-arg MESHROOMS_REVISION="$(git rev-parse --short=12 HEAD)" -t meshrooms-browser .
#
# Run behind a reverse proxy (replace MESHROOMS_TRUSTED_PROXIES with your proxy's IP or CIDR):
#   docker run -d --name meshrooms \
#     -p 127.0.0.1:4320:4320 \
#     -v meshrooms-data:/data \
#     -e MESHROOMS_BROWSER_ORIGIN=https://rooms.example.com \
#     -e MESHROOMS_TRUSTED_PROXIES=172.16.0.0/12 \
#     meshrooms-browser
#
# Mint an invite code inside the running container:
#   docker exec meshrooms bun run server/browser/invites.ts mint --uses 1 --days 14 --note "team"

ARG BUN_VERSION=1.4.5
ARG NODE_VERSION=24

FROM oven/bun:${BUN_VERSION}-slim AS bun-bin

FROM node:${NODE_VERSION}-bookworm-slim AS builder
COPY --from=bun-bin /usr/local/bin/bun /usr/local/bin/bun
COPY --from=bun-bin /usr/local/bin/bunx /usr/local/bin/bunx

WORKDIR /src

# Install dependencies first for layer caching.
COPY package.json bun.lock .bun-version tsconfig.json ./
COPY web/package.json web/bun.lock ./web/
RUN bun install --frozen-lockfile && bun run web:install

# Copy source files needed to build the UI, agent bridge, and server runtime closure.
COPY src ./src
COPY server ./server
COPY scripts ./scripts
COPY web ./web
COPY packages ./packages
COPY deploy ./deploy

ARG MESHROOMS_LOCALES=en,pt-BR
ARG MESHROOMS_REVISION=

RUN MESHROOMS_LOCALES="${MESHROOMS_LOCALES}" bun run build && bun run build:agent

# Stage only the coordinator's exact runtime import closure (including the backup helper) and built assets.
RUN mkdir -p /stage && \
    bun run scripts/release-files.ts /src | tr -d '\r' | while IFS= read -r f; do \
      mkdir -p "/stage/$(dirname "$f")" && cp "/src/$f" "/stage/$f"; \
    done && \
    cp -R /src/dist /stage/dist && \
    cp /src/.bun-version /stage/.bun-version && \
    if [ -n "${MESHROOMS_REVISION}" ]; then \
      printf 'MESHROOMS_REVISION=%s\n' "${MESHROOMS_REVISION}" > /stage/release.env; \
    fi

FROM oven/bun:${BUN_VERSION}-slim AS runtime
WORKDIR /app

COPY --from=builder --chown=bun:bun /stage /app
RUN mkdir -p /data && chown bun:bun /data

USER bun

ENV MESHROOMS_BROWSER_HOST=0.0.0.0
ENV MESHROOMS_BROWSER_PORT=4320
ENV MESHROOMS_BROWSER_DATA=/data

VOLUME ["/data"]
EXPOSE 4320

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const port = process.env.MESHROOMS_BROWSER_PORT || '4320'; const origin = process.env.MESHROOMS_BROWSER_ORIGIN || 'http://127.0.0.1:' + port; const host = new URL(origin).host; const res = await fetch('http://127.0.0.1:' + port + '/api/lobby/health', { headers: { host } }); process.exit(res.ok ? 0 : 1);"]

CMD ["bun", "run", "server/browser/main.ts"]
