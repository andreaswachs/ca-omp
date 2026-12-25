# ca-omp — omp (Oh My Pi) BYO adapter for kagent

A [kagent](https://kagent.dev) **Bring-Your-Own-Agent (BYOA)** adapter that runs the
[`omp`](https://github.com/can1357/oh-my-pi) coding agent harness inside an Agent
Substrate actor and serves it over the A2A gRPC contract kagent requires.

## What it does

kagent's `byo` harness runs an arbitrary container image and talks to it over A2A
(`lf.a2a.v1.A2AService` on port 80, gRPC; readiness on `:8081/readyz`). This repo
is that container image, built with BunJS:

- **A2A gRPC server** (`src/server.ts`) — implements `SendMessage`,
  `SendStreamingMessage`, `GetTask`, `CancelTask` over `@grpc/grpc-js`, mirroring
  the event semantics of kagent's Go helper (submitted task → working status →
  artifact updates → completed status).
- **Task store client** (`src/taskstore.ts`) — persists every task transition to
  kagent's private `kagent.runtime.v1.TaskStoreService` (CreateTask/UpdateTask/
  SettleTask) with the gateway's dispatch fence, exactly like the Go/Python
  helpers do; the kagent gateway reads task results back from its own database,
  so this reporting is mandatory.
- **Bootstrap** (`src/bootstrap.ts`) — fetches the revision's immutable config
  bundle from `KAGENT_BOOTSTRAP_JSON`, verifies the SHA-256 digest, caches it at
  `/data/kagent/bootstrap/bundle.pb`, and writes `/config/config.json` +
  `/config/agent-card.json` (protojson wire format from kagent's controller).
- **omp runner** (`src/runner.ts`) — drives one `omp --mode rpc` child process
  (the RPC JSONL protocol from `docs/rpc.md`) per conversation, mapping agent
  events to A2A artifact updates. The kagent session identity (`/run/kagent/
  identity/name`) selects the omp working directory under `/data`, so an agent
  conversation keeps both its workspace and its omp session transcript across
  turns, including across actor suspend/resume snapshots.
- **Config translation** (`src/config.ts`) — reads kagent's AgentTemplate
  (system prompt, model, tools) out of the bootstrap bundle and configures omp
  via a generated `models.yml` custom provider: the ModelConfig's base URL and
  API key env var (kagent injects `OPENAI_API_KEY` etc. with a placeholder the
  egress gateway replaces with the real credential at the MITM proxy).

## Layout

```
src/
  index.ts        entrypoint: bootstrap, readiness, A2A server, omp session pool
  server.ts       A2A gRPC service over @grpc/grpc-js
  taskstore.ts    kagent runtime.v1.TaskStoreService client (persistence)
  bootstrap.ts    KAGENT_BOOTSTRAP_JSON bundle fetch + /config materialization
  config.ts       ADKConfig/agent-card parsing (protojson shapes)
  runner.ts       omp RPC child process driver (RpcClient JSONL protocol)
  sessions.ts     kagent session <-> omp session directory mapping
proto/
  a2a.proto       lf.a2a.v1.A2AService (a2a-go v2.7.0 wire spec)
  task_store.proto kagent.runtime.v1.TaskStoreService
  bootstrap.proto kagent.runtime.v1.BootstrapService
Dockerfile        linux/arm64 image with omp + Bun runtime
deploy/
  harness.yaml    byo Harness + AgentTemplate + Agent for the homelab cluster
```

## Deploy

Push to GHCR, then apply `deploy/harness.yaml` in the kagent namespace (see the
file for image pinning by digest). The homelab runs kagent 1.0.1 / Substrate
1.0.0 with the `kagent-default` worker pool and gVisor sandbox class.

## Development

```bash
bun install
bun test          # unit tests (no cluster needed)
bun run src/index.ts   # local run; expects /config/config.json or KAGENT_BOOTSTRAP_JSON
```