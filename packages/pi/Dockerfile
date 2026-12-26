# pi adapter: kagent BYO harness wrapping the pi (pi.dev) agent.
#
# Built from the monorepo root so the shared core and protos are in context:
#   docker buildx build --platform linux/arm64 -f packages/pi/Dockerfile .
#
# Base: node:24-bookworm-slim, ARM64 (pi's own container guidance), with the
# adapter served by Bun. pi runs under Node (its documented runtime) — its
# bundle boots faster there than under Bun.
FROM oven/bun:1.4-debian AS adapter

WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install
COPY packages/ packages/
COPY proto/ proto/

FROM node:24-bookworm-slim

ENV PI_DATA_ROOT=/data \
    KAGENT_CONFIG_DIR=/config \
    NODE_ENV=production

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ripgrep \
 && rm -rf /var/lib/apt/lists/*

# Bun for the adapter process (small, fast startup) + pi CLI (pinned).
RUN curl -fsSL https://bun.sh/install | bash \
 && mv /root/.bun/bin/bun /usr/local/bin/bun \
 && rm -rf /root/.bun
RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.12.0 \
 && test -x "$(npm root -g)/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
# A stable bin path for the runner's spawn.
RUN ln -sf "$(npm root -g)/@earendil-works/pi-coding-agent/dist/bundle/cli.js" /usr/local/bin/pi \
 && pi --version

WORKDIR /app
COPY --from=adapter /app/node_modules/ node_modules/
COPY --from=adapter /app/packages/ packages/
COPY --from=adapter /app/proto/ proto/

# kagent mounts the durable volume at /data; the gVisor sandbox runs the
# container command directly. /data holds pi's agent dir (models.json,
# settings.json) and sessions/ transcripts so conversations survive actor
# suspend/resume.
RUN mkdir -p /data /config /app/packages/pi/workspaces

# gRPC A2A on :80, readiness on :8081 — kagent probes /readyz on 8081 and
# dials the agent on :80 over gRPC.
EXPOSE 80 8081

WORKDIR /app/packages/pi
ENTRYPOINT ["bun", "run", "src/index.ts"]
