/**
 * ca-omp entrypoint: materialize the kagent config, configure omp, serve
 * A2A on :80 (gRPC) and readiness on :8081/readyz.
 */
import { A2AServer } from "./server";
import { TaskStoreClient } from "./taskstore";
import { materializeFromBootstrap } from "./bootstrap";
import { parseADKConfig } from "./config";
import { OmpRunner } from "./runner";
import { agentDirFor } from "./sessions";
import { writeModelsConfig } from "./models-config";

const CONFIG_DIR = process.env.KAGENT_CONFIG_DIR ?? "/config";
const OMP_DATA_ROOT = process.env.OMP_DATA_ROOT ?? "/data";
const A2A_PORT = Number(process.env.A2A_PORT ?? 80);
const READINESS_PORT = Number(process.env.READINESS_PORT ?? 8081);

async function main(): Promise<void> {
  const bundle = await materializeFromBootstrap(CONFIG_DIR);

  let config;
  try {
    config = parseADKConfig(await Bun.file(`${CONFIG_DIR}/config.json`).text());
  } catch (err) {
    console.error(`[main] cannot read ${CONFIG_DIR}/config.json: ${err}`);
    // Opaque mode: serve anyway, but the agent has no model.
    config = parseADKConfig(JSON.stringify({ runtime: { control_plane_url: "http://kagent-controller.kagent.svc:8083", name: "omp-agent", namespace: "kagent", port: 80 } }));
  }

  const runtime = config.runtime;
  const port = runtime.port && runtime.port > 0 ? runtime.port : A2A_PORT;

  // Readiness on a separate port, per kagent's contract. Bind it BEFORE
  // starting omp: the golden snapshot probes /readyz, and a slow or failing
  // omp startup must not keep the actor from becoming ready.
  const { serve } = await import("bun");
  const readiness = serve({
    port: READINESS_PORT,
    fetch(req) {
      if (new URL(req.url).pathname === "/readyz") {
        return new Response("ok\n");
      }
      return new Response("not found", { status: 404 });
    },
  });
  console.log(`[main] readiness serving on :${READINESS_PORT}`);

  // Configure omp's model provider from the compiled ModelConfig.
  const ompDir = agentDirFor(OMP_DATA_ROOT);
  const model = config.agent?.model;
  if (model?.model) {
    writeModelsConfig(ompDir, model);
  } else {
    console.warn("[main] no model in config; omp will have no provider configured");
  }

  const systemPrompt = config.agent?.instruction || config.agent?.description || "";
  const env: Record<string, string> = {};
  if (systemPrompt) env.PI_APPEND_SYSTEM_PROMPT = systemPrompt;

  // Select the model at launch via --model: the set_model RPC hangs in omp's
  // model-registry background refresh inside the gVisor sandbox.
  const modelSelector = model?.model ? `kagent-${model.providerName || "openai"}/${model.model}` : undefined;
  const runner = new OmpRunner({ agentDir: ompDir, env, cwd: `${OMP_DATA_ROOT}/workspaces`, model: modelSelector });
  const store = new TaskStoreClient(runtime.controlPlaneUrl);
  const server = new A2AServer(port, runner, store, loadAgentCard(CONFIG_DIR, runtime.name));

  await server.start();
  console.log(`[main] A2A gRPC serving on :${port}`);

  if (modelSelector) {
    // Warm the omp child in the background; the A2A server answers meanwhile.
    void (async () => {
      try {
        await runner.ensureStarted();
        console.log(`[main] omp ready with model ${modelSelector}`);
      } catch (err) {
        console.error(`[main] failed to start omp: ${err}`);
      }
    })();
  }

  const shutdown = () => {
    console.log("[main] shutting down");
    server.stop();
    readiness.stop();
    void runner.dispose();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

function loadAgentCard(configDir: string, fallbackName: string): any {
  try {
    const raw = require("fs").readFileSync(`${configDir}/agent-card.json`, "utf8");
    return JSON.parse(raw);
  } catch {
    return {
      name: fallbackName,
      description: "omp agent",
      version: "v1",
    };
  }
}

main().catch(err => {
  console.error("[main] fatal", err);
  process.exit(1);
});