# OpenCode adapter: kagent BYO harness wrapping the OpenCode agent.
#
# Built from the monorepo root so the shared core and protos are in context:
#   docker buildx build --platform linux/arm64 -f packages/opencode/Dockerfile .
#
# Base: oven/bun (Bun 1.4.x) on debian bookworm, ARM64 (the homelab cluster is
# aarch64). The OpenCode binary ships as a per-platform tarball; the
# linux-arm64 release asset runs on debian via its bundled runtime.
# Build deps with npm (classic hoisting into root node_modules; Bun's
# isolated layout breaks when COPY relocates the tree) — see packages/pi.
FROM node:24-bookworm-slim AS adapter

WORKDIR /app
COPY package.json package-lock.json* ./
# Workspace manifests first: npm resolves workspaces before sources exist,
# and the lockfile pins the hoisted layout.
COPY packages/core/package.json packages/core/
COPY packages/omp/package.json packages/omp/
COPY packages/opencode/package.json packages/opencode/
COPY packages/pi/package.json packages/pi/
RUN npm install --no-audit --no-fund
COPY packages/ packages/
COPY proto/ proto/

FROM oven/bun:1.4-debian

ENV OPENCODE_DATA_ROOT=/data \
    KAGENT_CONFIG_DIR=/config \
    NODE_ENV=production

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl xz-utils \
 && rm -rf /var/lib/apt/lists/*

# OpenCode binary (linux-arm64 release tarball, pinned version).
ARG OPENCODE_VERSION=v2.6.7
RUN mkdir -p /tmp/oc && curl -sSL \
      -o /tmp/oc/opencode.tar.gz \
      "https://github.com/sst/opencode/releases/download/${OPENCODE_VERSION}/opencode-linux-arm64.tar.gz" \
 && tar -xzf /tmp/oc/opencode.tar.gz -C /tmp/oc \
 && find /tmp/oc -name opencode -type f -exec install -m 0755 {} /usr/local/bin/opencode \; \
 && rm -rf /tmp/oc \
 && test -x /usr/local/bin/opencode \
 && opencode --version

WORKDIR /app
COPY --from=adapter /app/node_modules/ node_modules/
COPY --from=adapter /app/packages/ packages/
COPY --from=adapter /app/proto/ proto/

# kagent mounts the durable volume at /data; the gVisor sandbox runs the
# container command directly. /data holds OpenCode's SQLite session DB
# (XDG_DATA_HOME) so sessions survive actor suspend/resume.
RUN mkdir -p /data /config /tmp/opencode-state /tmp/opencode-cache

# gRPC A2A on :80, readiness on :8081 — kagent probes /readyz on 8081 and
# dials the agent on :80 over gRPC.
EXPOSE 80 8081

WORKDIR /app/packages/opencode
ENTRYPOINT ["bun", "run", "src/index.ts"]
