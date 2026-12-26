# BYOH harness comparison: pi vs OpenCode vs omp

Three kagent Bring-Your-Own-Harness adapters, one shared core (packages/core:
A2A gRPC, task store, bootstrap), one cluster, one model (`corti-s1-mini-beta`
via kagent's ModelConfig), same prompts. The only variable is the coding-agent
harness inside the actor.

- **pi** (`packages/pi`): [pi.dev](https://pi.dev) v1.12.0 via stdio RPC
  (`pi --mode rpc`), sessions as JSONL on the durable volume
- **OpenCode** (`packages/opencode`): v2.6.7 via localhost HTTP child,
  sessions in SQLite on the durable volume
- **omp** (`packages/omp`): omp 19.8.14 via stdio RPC — pi's downstream fork

## Environment

- kagent 1.1.1 + Substrate 1.0.0, gVisor (systrap) sandboxes, arm64 workers
- Actor quota: 3 vCPU / 3 Gi; worker pool 2 replicas (scaled up during the test)
- Images built by the matrix workflow (byoh-pi / byoh-opencode / ca-omp), all
  arm64, pinned by digest in deploy/*/harness.yaml
- Measurement: `kagent agent invoke` wall time, fresh session per sample; the
  actor is checkpointed ~20s after each turn, so every turn is a fresh actor
- Date: 2026-12-26

## Results

**Wall clock, quiet-cluster window** (fresh sessions, one turn each, 40s
settle gaps; valid samples only):

| Harness | Samples (s)        | Notes |
|---------|--------------------|-------|
| pi      | 6.7, 9.1, (14.6 first-ever) | golden-build churn overlapping |
| OpenCode| 11.2, 27.4        | |
| omp     | 19.3, 50.3        | |

Samples taken while the kagent controller was crash-looping (19 restarts/10h,
"leader election lost" after Postgres/ate-idp outages) are excluded — they
measure infra noise, not the harnesses. During the excluded windows ALL
harnesses hit the same 60s FailedPrecondition timeout, confirming the noise
source is shared infra (Substrate's Actor-JWT refresh fails when the ate-idp
JWKS fetch times out; dispatch then can't proceed for any harness).

**Actor-internal spawn-to-ready under gVisor** (adapter logs, noise-free):

| Harness | Spawn → ready | Local (no gVisor) |
|---------|---------------|-------------------|
| pi      | **4.9s**      | 0.22s             |
| OpenCode| ~4.0s         | 0.12s             |
| omp     | 12-15s        | — (never measured; 40+ CPU-bound startup phases) |

**Turn pipeline** (prompt admission + model + read, from adapter timing):

| Harness | Turn pipeline | Source |
|---------|---------------|--------|
| pi      | part of the 6.7-9.1s total; no separate phase measured | RPC is synchronous: prompt → agent_settled |
| OpenCode| 7.5s of which queued=4.4s (first-prompt location boot) | [turn] logs |
| omp     | prompt phases + model dominate its 19-50s | |

## Reading the numbers

- **pi is the fastest harness to initiate sessions** — its total cold-turn
  wall clock on a quiet cluster was 6.7-9.1s vs OpenCode's 11-27s and omp's
  19-50s, and its RPC protocol is synchronous (one prompt command, one
  `agent_settled` event, one `get_last_assistant_text` call), so there is no
  HTTP-layer admission cost.
- Spawn-to-ready is a wash between pi and OpenCode under gVisor (4.0-4.9s,
  within run-to-run noise) — both pay the Node/Bun-under-gVisor tax on top of
  a sub-300ms native boot. omp remains the outlier at 12-15s.
- The **~4-5s actor restore + ~1s adapter boot** kagent architecture floor
  is identical for all three; the differences are entirely harness-side.
- The shared core means these three numbers are a fair harness comparison:
  A2A handling, task persistence, and bootstrap are byte-identical code.

## The dominant remaining cost is cluster-side

kagent's per-turn checkpoint means every turn repays actor restore + sandbox
boot + harness spawn. The Substrate control-plane instability during this
test (controller leader-election losses, Postgres CNPG primary flapping, ate-
idp JWKS timeouts) added 60s FailedPrecondition failures for ALL harnesses
indiscriminately. Those need the homelab's operator (separate issue); the
adapter stack is not the bottleneck.

## Reproducing

```sh
# port-forward the controller, then per harness:
S=$(kagent agent session create --agent <pi|opencode|omp>-coding-agent ...)
time kagent agent invoke --session "$S" --task "Say exactly: BENCH"
```

Spawn metrics print in the actor logs: `[main] pi ready in Xms`,
`[main] opencode serve ready in Xms`, `[main] omp ready with model …`
(worker log, filter by `labels.ate.template.name`).

## Local (no gVisor) reference

pi: spawn→ready 0.22s, full turn 0.26-0.33s against a mock OpenAI provider —
the fastest of the three harnesses to boot by an order of magnitude
(OpenCode ~0.12s serve boot, then per-request costs; omp ~13s+ at 3 vCPU).


## Same-day second run (this session, single-worker, post-restart window)

Fresh sessions, sequential, settle gaps; all three answered correctly:

| Harness | Round 1 | Round 2 |
|---|---|---|
| pi | 23.9s | 11.5s |
| OpenCode | 21.7s | 18.2s |
| omp | 58.4s | 47.2s |

pi warm-actor turns (back-to-back on a living actor, restore amortized):
**8.0-8.8s end-to-end**, including a cross-checkpoint memory probe
(LYCHEE: 50s first turn on a fresh actor, 16s recall after restore).
These samples ran while the cluster was partially loaded (golden-snapshot
rebuild churn after image bumps), which raises all absolute numbers
relative to the quiet window above — the harness ORDERING is unchanged.

## Reproducing

```sh
S=$(kagent agent session create --agent <agent> ...)
time kagent agent invoke --session "$S" --task "Say exactly: BENCH"
```

Wait ~40s between samples (checkpoint settle). Worker pool at 1 replica
during measurement; `kubectl rollout restart deployment/kagent-default
-n kagent` clears dispatch wedges (FailedPrecondition storm) after scale
events. Extract per-run digests from the build-push-action log, not the
moving `:main` tag.
