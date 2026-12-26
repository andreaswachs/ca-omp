# Baked-in pi extensions

Extensions in this directory ship inside the ca-pi image and load via `-e`
(see `src/runner.ts`: `IMAGE_EXTENSIONS_DIR`). Each file is a pi extension
module (TypeScript or JavaScript, `export default function (pi: ExtensionAPI)`).

pi's extension API: https://pi.dev — docs/extensions.md in the pi package
(`node_modules/@earendil-works/pi-coding-agent/docs/`). Extensions run inside
the pi process with the actor's permissions.

Runtime extension sources (without an image rebuild) go through:
- Harness CR `spec.env`: `PI_EXTENSIONS=npm:<pkg>,git:<repo>@<ref>,/path`
- The durable agent dir: `/data/pi-agent/extensions/*.ts` (auto-discovered;
  survives actor checkpoint/restore, picked up on the next spawn)

Headless behavior (RPC mode): `ctx.mode === "rpc"`, `ctx.hasUI === true`.
Dialogs (`ctx.ui.confirm/select/input/editor`) are auto-answered by the
adapter runner — see `PI_EXTENSION_CONFIRM` in the runner; write extensions
to degrade gracefully when `select`/`input` return `undefined`.
