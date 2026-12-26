# kagent-byoh — Bring-Your-Own-Harness adapters for kagent

A monorepo of [kagent](https://kagent.dev) **Bring-Your-Own-Agent (BYOA/BYOH)**
adapters: one shared wire-contract core, one package per coding-agent harness.
Each package builds its own container image, deployable side by side as kagent
Harnesses — built to measure and compare harness performance under identical
kagent conditions (same model, same actor quota, same gVisor cluster).

## Harnesses

| Package | Harness | Interface | Image |
|---|---|---|---|
| `packages/omp` | [omp (Oh My Pi)](https://github.com/can1357/oh-my-pi) 19.8.14 | stdio RPC child | `ghcr.io/andreaswachs/ca-omp` |
| `packages/opencode` | [OpenCode](https://opencode.ai) v2.6.7 | localhost HTTP server child | `ghcr.io/andreaswachs/byoh-opencode` |
| `packages/pi` | [pi](https://pi.dev) 1.12.0 | stdio RPC child | `ghcr.io/andreaswachs/byoh-pi` |

Benchmark: [BENCHMARK-3WAY.md](BENCHMARK-3WAY.md) — pi & OpenCode are
~2.5-4x faster than omp per cold turn; pi's warm-actor turns run ~8s
end-to-end.

Per-harness docs: [packages/pi/README.md](packages/pi/README.md) (pi,
including its extension/plugin integration and headless-dialog policy).

## Shared core (`packages/core`)

Everything the kagent BYO contract requires, written once:

- **A2A gRPC server** (`server.ts`) — `lf.a2a.v1.A2AService` on :80
  (SendMessage / SendStreamingMessage / GetTask / CancelTask), mirroring
  kagent's Go helper's event semantics (submitted → working → artifact →
  completed, settled). Harness-agnostic: packages implement the
  `HarnessRunner` interface (`prepare(sessionId)` + `turn(message)`).
- **Task store client** (`taskstore.ts`) — persists every task transition to
  `kagent.runtime.v1.TaskStoreService` with the gateway's dispatch fence.
- **Bootstrap** (`bootstrap.ts`) — fetches/verifies/caches the
  `KAGENT_BOOTSTRAP_JSON` bundle, writes `/config/config.json` +
  `/config/agent-card.json`.
- **ADKConfig parser** (`config.ts`) — kagent's compiled agent config: model
  provider, system prompt, MCP server bindings.

## Per-package layout

```
packages/<harness>/
  src/index.ts        entrypoint: bootstrap, config, readiness :8081, A2A :80
  src/runner.ts      the harness child + HarnessRunner implementation
  src/<harness>-config.ts / models-config.ts   kagent ModelConfig -> harness config
  src/sessions.ts     context -> session mapping, /data dirs
  Dockerfile          (built from the monorepo root)
deploy/<harness>/harness.yaml   Harness + AgentTemplate + Agent manifests
```

Durable state lives under the actor's `/data` (harness agent dir + sessions),
so conversations survive Substrate's per-turn actor checkpoint/restore.

## Development

```sh
bun install
bun run packages/<harness>/src/index.ts   # dev mode without KAGENT_BOOTSTRAP_JSON
bun test packages/core
```

CI (push to main) builds all three images for linux/arm64 (the homelab cluster
is aarch64) and pushes them to GHCR under their own names; each
`deploy/<harness>/harness.yaml` pins its image by digest.

## Deploying a new harness

1. Add `packages/<name>/` implementing `HarnessRunner` (see
   `packages/core/src/server.ts` for the interface) + a Dockerfile.
2. Add the matrix entry in `.github/workflows/build.yml`.
3. `deploy/<name>/harness.yaml`: Harness + AgentTemplate + Agent
   (`kubectl apply -f deploy/<name>/harness.yaml` after pinning the digest).
