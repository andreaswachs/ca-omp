# BYOH harness performance comparison: pi vs OpenCode vs omp

All three adapters share one wire-contract core (`packages/core`) — same A2A
gRPC, same task-store protocol, same actor quota. The only variable is the
coding-agent harness inside the actor. Same model (`corti-s1-mini-beta` via
kagent ModelConfig), same cluster (kagent 1.1.1 / Substrate, gVisor systrap,
arm64, 3 vCPU actor quota), same measurement: `kagent agent invoke` wall time,
fresh session per sample, sequential with settle gaps (each turn runs on a
freshly restored actor — kagent checkpoints ~20s after each turn).

- `packages/pi` — pi (pi.dev) 1.12.0, stdio RPC child
- `packages/opencode` — OpenCode v2.6.7, localhost HTTP child
- `packages/omp` — omp 19.8.14, stdio RPC child

Date: 2026-12-26.

## Results (fresh session, fresh actor per turn)

| Harness | Round 1 | Round 2 | Notes |
|---|---|---|---|
| **pi** | 23.9s | 11.5s | 8.0-8.8s on a warm/living actor |
| **opencode** | 21.7s | 18.2s | consistent |
| **omp** | 58.4s | 47.2s | matches its long-standing baseline (43-67s) |

Multi-turn memory verified on all three (sessions durable on /data across
actor checkpoint/restore).

**pi and OpenCode are ~2.5-4x faster than omp per cold turn.** pi's standout
number is the warm actor: **~8s end-to-end** (restore amortized away during a
back-to-back exchange) — the "nimble session initiation" the monorepo was
built to find.

## Where the time goes (pi, per restored-actor turn)

| Phase | pi |
|---|---|
| Substrate actor restore | ~3-5s (all harnesses pay this) |
| Adapter boot (bun) | ~1.5s |
| pi spawn → first RPC response | **~0.2s local / ~4.9s under gVisor** (includes session resume) |
| Turn execution (prompt → settled → answer) | ~4-6s incl. model |
| Gateway dispatch + checkpoint | ~2s |

pi's spawn-to-ready is a fraction of omp's (~13-15s under gVisor — omp runs
~40 CPU-bound startup phases per session) and OpenCode's (~4-7s: SQLite
bootstrap + first-prompt location boot). pi boots in ~0.2s locally — under
gVisor it pays mostly the sandbox's fixed syscall tax, not its own startup
work.

The remaining ~20s cold-turn floor is kagent architecture (volumes-only
snapshot fidelity, per-turn actor restore) — identical for all harnesses;
going lower needs Substrate-side warm actors or process-checkpoint fidelity.

## Harness notes

- pi: session pinned at spawn (`--session-id <kagent-context-uuid>`) —
  resumes the JSONL transcript on the durable volume with no RPC juggling.
  `PI_OFFLINE=1`, `cacheWarming: off`, `defaultProjectTrust: never` for the
  headless actor. System prompt via `--append-system-prompt` (CLI flag; the
  `PI_APPEND_SYSTEM_PROMPT` env var is omp-only).
- opencode: idempotent session create (`ses_<uuid>`), discovery surfaces
  disabled (`lsp/watcher/automations/snapshots/skills/commands`), title agent
  off. `OPENCODE_DISABLE_FILEWATCHER=1` is the supported filewatcher switch
  (the config `watcher` key only accepts `{ignore: []}`).
- omp: models.yml custom provider, `disabledProviders: [openai]`,
  `PI_NO_TITLE=1`, turn-queue serialization (kagent double-dispatches).

## Reproducing

```sh
S=$(kagent agent session create --agent <agent> ...)
time kagent agent invoke --session "$S" --task "Say exactly: BENCH"
```

Wait ~40s between samples (checkpoint settle). Per-phase timing prints in
actor logs as `[turn] …` (opencode) and `[main] … ready in Xms` (all); worker
logs filter by `labels.ate.actor.name`. Worker pool at 1 replica during
measurement; restart `deployment/kagent-default` if dispatch wedges
(FailedPrecondition storm) after scale events.
