# byoh-pi — the pi (pi.dev) harness for kagent

A [kagent](https://kagent.dev) Bring-Your-Own-Harness adapter that runs
[pi](https://pi.dev) inside an Agent Substrate actor and serves it over the
A2A gRPC contract. Part of the [kagent-byoh monorepo](../../README.md); it
shares the wire-contract core (`packages/core`) with the omp and OpenCode
adapters, so all three are benchmark-comparable (see
[BENCHMARK-3WAY.md](../../BENCHMARK-3WAY.md) — pi is the fastest of the
three, ~0.2s spawn-to-ready locally and ~8s end-to-end turns on a warm
actor).

## How it works

```
kagent gateway ──A2A gRPC──▶ adapter (bun, packages/pi/src/index.ts)
                               │  readiness :8081/readyz
                               │  A2A       :80
                               ├─ TaskStoreClient ──▶ controller (task persistence,
                               │                     dispatch fence, SettleTask)
                               ├─ bootstrap bundle ─▶ /config/config.json
                               │
                               └─▶ pi --mode rpc child (stdio JSONL)
                                     pinned to ONE session per actor
                                     sessions, models.json, mcp.json,
                                     extensions on the durable /data volume
```

- **One child, one session**: the kagent session identity
  (`/run/kagent/identity/name`) is a UUID, and the adapter passes it to pi
  via `--session-id` at spawn. pi opens the existing session with that ID
  (resuming its JSONL transcript) or creates it — so actor
  checkpoint/restore (which happens after every turn) transparently
  reattaches to the same conversation.
- **Durable state** lives under `/data` (the Substrate snapshot volume):
  - `/data/pi-agent/` — pi's agent dir (`PI_CODING_AGENT_DIR`):
    `models.json` (generated), `settings.json` (generated), `mcp.json`
    (generated), `auth.json`, and auto-discovered `extensions/`
  - `/data/pi-agent/sessions/` — JSONL session transcripts
  - `/data/workspaces/` — the agent's working directory (pi's spawn cwd)
- **Turn protocol**: `{"type":"prompt"}` → response
  `{"disposition":"started"}` → session events stream to stdout →
  `agent_settled` marks completion (retries, compaction recovery, queued
  steers can follow `agent_end`, so `agent_settled` is the only safe
  completion signal). The final assistant text is read from the turn's
  `message_end`/`agent_end` events.
- **Headless profile** baked into the generated `settings.json`:
  `cacheWarming: "off"` (idle cache-warming calls are pure cost in a
  checkpointed actor) and `defaultProjectTrust: "never"` (RPC mode cannot
  answer trust prompts). `PI_OFFLINE=1` disables pi.dev version checks and
  model-catalog refreshes.

## kagent → pi configuration translation

| kagent (AgentTemplate / bootstrap bundle) | pi |
|---|---|
| `modelConfig` (provider + base URL + credential env) | `models.json` custom provider `kagent-<provider>` with `$OPENAI_API_KEY`-style env interpolation; selected at spawn via `--provider kagent-<p> --model <id>` |
| `systemPrompt` | `--append-system-prompt` CLI flag at spawn (there is **no** `PI_APPEND_SYSTEM_PROMPT` env — that is an omp-only variable) |
| MCP server bindings (`tools`) | `mcp.json` in the agent dir (see below) |
| conversation (A2A context) | pi session `--session-id <context-uuid>` |

Credentials never touch the image: kagent injects a placeholder
(`OPENAI_API_KEY` etc.) and the egress gateway swaps in the real credential
on the wire. The generated `models.json` only references the env var.

## Extensions and plugins

pi's whole value proposition is its extension surface — custom tools, event
gates, commands, providers — and it works inside the actor, with one caveat
covered below (headless dialogs).

### Three ways to load extensions

1. **Baked into the image** — `packages/pi/extensions/` ships in the build
   and is loaded via `-e /app/packages/pi/extensions` when present. This
   directory must be a **pi package**: a `package.json` with a
   `"pi": { "extensions": ["./*.ts"] }` manifest. A bare directory of `.ts`
   files fails pi's module resolution and crashes the child at spawn.
   A demo ships in the repo: `kagent-context.ts`, a read-only
   `kagent_context` tool that reports the actor's session ID, workspace,
   and model to the LLM (the `PI_*` env vars otherwise only reach bash
   commands).

2. **Harness CR `spec.env` — no image rebuild** — set `PI_EXTENSIONS` on
   the Harness:

   ```yaml
   apiVersion: api.kagent.dev/v1alpha3
   kind: Harness
   metadata:
     name: ca-pi
   spec:
     env:
       - name: PI_EXTENSIONS
         value: "npm:@example/pi-tools@1.2.0,git:github.com/user/pi-ext@v1.3"
       - name: PI_EXTENSION_CONFIRM
         value: "deny"   # see headless dialogs below
   ```

   Each entry is passed to pi as `-e <source>`. npm and git sources install
   at spawn (the actor respawns every turn, so a Harness edit applies on
   the next turn); `PI_OFFLINE` does not block these installs — they go
   through the egress policy like any other traffic. Version-pinned npm
   specs and git tags/commits are not re-fetched when unchanged.

3. **The durable agent dir** — `/data/pi-agent/extensions/*.ts` (or
   `*/index.ts`, one level deep) is auto-discovered by pi with no flag.
   Being on `/data`, it survives actor checkpoint/restore. Useful for
   anything installed out-of-band (e.g. by the model itself, or by an
   operator inspecting the snapshot volume).

Skills and prompt templates follow the same env pattern:
`PI_SKILLS` / `PI_PROMPT_TEMPLATES` (comma-separated lists, passed as
repeatable `--skill` / `--prompt-template` flags).

### Headless dialogs — the one thing extension authors must know

In RPC mode pi reports `ctx.hasUI === true`, so an extension calling
`ctx.ui.confirm()` / `select()` / `input()` / `editor()` emits an
`extension_ui_request` frame on stdout and **blocks until it is answered**.
Nobody watches the actor's stdin — without the adapter's auto-answering, a
dialog-gated extension would hang every turn until its own timeout.

The runner answers on the actor's behalf:

| Extension call | Adapter answer | Controlled by |
|---|---|---|
| `ctx.ui.confirm(...)` | `confirmed: true` by default | `PI_EXTENSION_CONFIRM=allow\|deny` (default `allow` — tools are already gated by kagent's egress policy) |
| `ctx.ui.select(...)` | `cancelled` (extension sees `undefined`) | — |
| `ctx.ui.input(...)` | `cancelled` | — |
| `ctx.ui.editor(...)` | `cancelled` | — |
| `notify`, `setStatus`, `setWidget`, `setTitle`, `setEditorText` | logged to actor stdout, otherwise ignored | — |

Every auto-answer is logged as a `[pi] extension ...` line in the actor's
stdout (visible via the worker's logs, filtering `labels.ate.actor.name`),
so dialog activity is observable even headless.

**Guidance for extension authors targeting this actor**: write extensions
to degrade gracefully — guard dialogs with the business need, not
`ctx.hasUI`; treat `select`/`input` results as possibly `undefined`; prefer
event gates (`tool_call` blocking with a reason) over interactive
approvals, or set `PI_EXTENSION_CONFIRM=deny` on the Harness when an
extension's confirm gate is a safety mechanism rather than a preference.

### What extensions can do in the actor

Everything the pi API allows, running with the actor's permissions:
`pi.registerTool()` (custom LLM-callable tools), `pi.on("tool_call")`
(allow/block/modify tool calls — a way to add policy gates without a human),
`pi.registerCommand()` (invoke from prompts as `/<name>`), custom
compaction, providers, and `pi.appendEntry()` for durable per-session state
(persisted in the session JSONL, so it survives actor restore like any
message). See pi's docs: `extensions.md` in the pi package
(`node_modules/@earendil-works/pi-coding-agent/docs/`) or
[pi.dev](https://pi.dev).

## MCP servers (kagent-bound)

MCP servers bound to the agent through kagent's AgentTemplate are
translated into pi-native `mcp.json` in the agent dir (remote servers as
`type: "http"` with header passthrough — the egress gateway swaps
credential placeholders; stdio servers as command/args/env). kagent's
per-server tool filters and approval gates have no pi-native equivalent,
so they surface as a short system-prompt appendix instead. This is the
kagent-controlled surface; for user-authored extensibility prefer pi
extensions.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PI_DATA_ROOT` | `/data` | Durable volume root (agent dir, sessions, workspaces beneath it) |
| `PI_EXTENSIONS` | — | Comma-separated pi package sources for `-e` (npm:, git:, or file paths) |
| `PI_SKILLS` | — | Comma-separated skill paths for `--skill` |
| `PI_PROMPT_TEMPLATES` | — | Comma-separated prompt-template paths |
| `PI_EXTENSION_CONFIRM` | `allow` | Headless answer for extension `confirm` dialogs (`allow` or `deny`) |
| `PI_CLI` | `/usr/local/bin/pi` | pi binary override (local dev) |
| `PI_TURN_TIMEOUT_MS` | `900000` | Turn deadline |
| `PI_READY_TIMEOUT_MS` | `60000` | Child spawn-to-ready deadline |
| `PI_IMAGE_EXTENSIONS_DIR` | `/app/packages/pi/extensions` | Baked-in extension dir; loaded via `-e` when it exists |

`PI_OFFLINE=1` and `PI_CODING_AGENT_DIR=/data/pi-agent` are set by the
adapter and pinned deliberately; don't override them on the Harness.

## Local development

```sh
# from the monorepo root
npm install
PI_CLI=<path-to-pi> PI_DATA_ROOT=/tmp/pi-dev/data \
KAGENT_CONFIG_DIR=/tmp/pi-dev/config \
KAGENT_IDENTITY_PATH=/tmp/pi-dev/run/kagent/identity/name \
A2A_PORT=8080 READINESS_PORT=8081 \
bun run packages/pi/src/index.ts
```

Dev mode runs without `KAGENT_BOOTSTRAP_JSON` (opaque); you need a
`config.json` (kagent ADKConfig shape), an `agent-card.json`, an identity
file with a session UUID, and a reachable task-store endpoint (a mock
`kagent.runtime.v1.TaskStoreService` is sufficient — the protocol is in
`proto/task_store.proto`). For the model, point the ModelConfig's
`openai.base_url` at a mock OpenAI-compatible server.

The image builds from the monorepo root (see the monorepo
[README](../../README.md) for CI); pin the digest in
`deploy/pi/harness.yaml` and `kubectl apply` it.

## Performance

See [BENCHMARK-3WAY.md](../../BENCHMARK-3WAY.md) for the full comparison.
Summary: pi spawns in ~0.2s locally (~4.9s under gVisor, including session
resume) versus omp's 12-15s under gVisor; fresh-session cold turns ran
6.7-9.1s on a quiet cluster (OpenCode 11-27s, omp 19-50s); warm-actor turns
run ~8s end-to-end. The remaining cold-turn floor (~4-5s actor restore +
~1s adapter boot) is kagent architecture, identical for all harnesses.
