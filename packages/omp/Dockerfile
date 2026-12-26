# omp adapter: kagent BYO harness wrapping the omp (Oh My Pi) agent.
#
# Built from the monorepo root so the shared core and protos are in context:
#   docker buildx build --platform linux/arm64 -f packages/omp/Dockerfile .
#
# Base: oven/bun (Bun 1.4.x) on debian bookworm, ARM64 (the homelab cluster is
# aarch64). omp installs from npm as @oh-my-pi/pi-coding-agent with its
# linux-arm64 natives prebuilt — no Rust toolchain in the image.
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

ENV PI_CODING_AGENT_DIR=/data/omp-agent \
    OMP_DATA_ROOT=/data \
    KAGENT_CONFIG_DIR=/config \
    NODE_ENV=production

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# omp CLI + native addon (prebuilt linux-arm64). Pinned for reproducibility.
# Install into /usr/local so the bin shim is on PATH for every user (gVisor
# actors may run as a non-root uid).
ENV BUN_INSTALL=/usr/local
RUN bun install -g @oh-my-pi/pi-coding-agent@19.8.14 \
 && ln -sf /usr/local/bin/omp /usr/local/bin/.omp-check 2>/dev/null || true
RUN test -x /usr/local/bin/omp || (echo "omp bin missing" && exit 1)

WORKDIR /app
COPY --from=adapter /app/node_modules/ node_modules/
COPY --from=adapter /app/packages/ packages/
COPY --from=adapter /app/proto/ proto/

# kagent mounts the durable volume at /data; the gVisor sandbox runs the
# container command directly. /data must exist for omp's agent dir.
RUN mkdir -p /data /config /app/workspaces

# gRPC A2A on :80, readiness on :8081 — kagent probes /readyz on 8081 and
# dials the agent on :80 over gRPC.
EXPOSE 80 8081

WORKDIR /app/packages/omp
ENTRYPOINT ["bun", "run", "src/index.ts"]
