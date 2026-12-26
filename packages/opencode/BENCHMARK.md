# BYO harness performance comparison: OpenCode vs omp

Same BYOA adapter contract, same cluster, same model, same prompts — the only
variable is the coding-agent harness inside the actor.

- **ca-opencode**: OpenCode v2.6.7 (`opencode serve` HTTP child, sessions in
  SQLite on the durable volume)
- **ca-omp**: omp 19.8.14 (`omp --mode rpc` stdio child, sessions as JSONL on
  the durable volume)

## Environment

- kagent 1.1.1 + Substrate 1.0.0, gVisor (systrap) sandboxes, arm64 workers
- Actor quota: 3 vCPU / 3Gi (runtimeDefaults), worker limits 4 CPU / 8Gi
- Model: `corti-s1-mini-beta` via the kagent ModelConfig (OpenAI-compatible)
- Harness image pinned by digest; agent templates carry the same system prompt
- Measurement: `kagent agent invoke` wall time, fresh session per sample
  (each turn runs on a freshly restored actor — kagent checkpoints the actor
  ~20s after each turn), sequential samples with settle gaps
- Date: 2026-12-25

## Cold-turn results (fresh session, fresh actor)

| Harness | Samples (s)        | Mean  |
|---------|--------------------|-------|
| OpenCode | 19.8, 17.5, 27.6   | 21.6  |
| omp      | 66.7, 54.0, 51.8   | 57.5  |

**OpenCode is ~2.7x faster per turn.**

(omp's earlier baseline on a quiet worker was 43s cold / 30s warm; the
cluster had background load during this benchmark — controller restart,
concurrent checkpoints — so treat the omp numbers as noisy-high, but the
pairing was interleaved so the ratio is meaningful.)

## Where the time goes (per-turn decomposition)

Both harnesses pay the same fixed kagent architecture cost:

| Phase                                | OpenCode | omp     |
|--------------------------------------|----------|---------|
| Substrate actor restore              | ~5s      | ~5s     |
| Adapter boot (bun)                   | ~1s      | ~1.3s   |
| Harness spawn → ready                | **3.8-7s** | 12-15s |
| Turn admission + model + read        | **~10s** | ~25-35s |
| Gateway dispatch + checkpoint        | ~2s      | ~2s     |

The two harness deltas:

1. **Spawn-to-ready**: OpenCode's server binds in ~0.2s locally (~4-7s under
   gVisor, mostly SQLite schema bootstrap + first-boot migrations); omp needs
   ~12-15s under gVisor (40+ CPU-bound startup phases — the same figure from
   the earlier investigation).

2. **Turn execution**: OpenCode's turn pipeline (prompt admission → model
   call → transcript read) runs ~10s under gVisor vs omp's ~25-35s. On the
   same actor CPU quota OpenCode's per-operation cost is dramatically lower.

## What OpenCode pays that omp doesn't

- A ~1.5-7s **first-prompt-on-location boot**: OpenCode assembles a per-
  Location service tree (plugin activation, provider catalog, event fan-out)
  on first use, then reuses it. In kagent this cost lands inside the first
  prompt of every restored actor — i.e. effectively every turn.
- SQLite schema bootstrap (~0.9s) on every serve boot.

## Config knobs applied (ca-opencode)

- `OPENCODE_DISABLE_MODELS_FETCH=1`, `update: disable` — no network probes
- `OPENCODE_DISABLE_FILEWATCHER=1` — gVisor fs-events are pure cost
- `lsp: false`, `automations: false`, `snapshots: false`,
  `instructions: []`, `skills: []`, `commands: {}` — headless actor has none
  of this content
- `title` agent disabled — no model call per session title
- Explicit provider models — no gateway model-list discovery

## Conclusions

- The harness choice matters more than any adapter tuning: **OpenCode's
  Rust-core distribution boots ~3x faster and executes turns ~3x faster
  than omp under the same sandbox**.
- The remaining ~20s floor is kagent architecture (actor restore per turn
  + checkpoint), identical for both harnesses. Going below it needs
  Substrate-side warm actors (process-memory checkpoint fidelity) or an
  idle window before the post-turn checkpoint — both upstream asks.
- Memory: the OpenCode actor fits comfortably (Bun adapter + one Bun-based
  opencode process); no OOM headroom issues at 3Gi.

## Reproducing

```sh
# fresh session per sample; wait ~40s between samples (checkpoint settle)
S=$(kagent agent session create --agent opencode-coding-agent ...)
time kagent agent invoke --session "$S" --task "Say exactly: BENCH"
S=$(kagent agent session create --agent omp-coding-agent ...)
time kagent agent invoke --session "$S" --task "Say exactly: BENCH"
```

Per-phase timing prints in the actor logs as `[turn] attach=… queued=… wait=…
read=…`, and OpenCode's own log tail as `[oc-log] …` (worker log, filter by
`labels.ate.actor.name`).
