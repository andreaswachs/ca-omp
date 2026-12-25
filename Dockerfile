# ca-omp: kagent BYO adapter wrapping the omp (Oh My Pi) harness.
#
# Base: oven/bun (Bun 1.4.x) on debian bookworm, ARM64 (the homelab cluster is
# aarch64). omp installs from npm as @oh-my-pi/pi-coding-agent with its
# linux-arm64 natives prebuilt — no Rust toolchain in the image.
#
# Build (multi-arch not needed; cluster is arm64-only):
#   docker buildx build --platform linux/arm64 -t ghcr.io/andreaswachs/ca-omp:latest --push .
FROM oven/bun:1.4-debian AS adapter

WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src/ src/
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
RUN bun install -g @oh-my-pi/pi-coding-agent@19.8.14 \
 && ln -sf $(bun pm bin -g 2>/dev/null || echo /root/.bun/bin)/omp /usr/local/bin/omp 2>/dev/null || true

WORKDIR /app
COPY --from=adapter /app/node_modules/ node_modules/
COPY --from=adapter /app/package.json ./
COPY --from=adapter /app/src/ src/
COPY --from=adapter /app/proto/ proto/

# kagent mounts the durable volume at /data; the gVisor sandbox runs the
# container command directly. /data must exist for omp's agent dir.
RUN mkdir -p /data /config /app/workspaces

# gRPC A2A on :80, readiness on :8081 — kagent probes /readyz on 8081 and
# dials the agent on :80 over gRPC.
EXPOSE 80 8081

ENTRYPOINT ["bun", "run", "src/index.ts"]