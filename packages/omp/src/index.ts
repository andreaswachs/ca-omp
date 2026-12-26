/**
 * ca-omp entrypoint: materialize the kagent config, configure omp, serve
 * A2A on :80 (gRPC) and readiness on :8081/readyz.
 */
import { A2AServer } from "../../core/src/server";
import { TaskStoreClient } from "../../core/src/taskstore";
import { materializeFromBootstrap } from "../../core/src/bootstrap";
import { parseADKConfig } from "../../core/src/config";
import { OmpRunner } from "./runner";
import { agentDirFor } from "./sessions";
import { writeModelsConfig } from "./models-config";
import { writeMcpConfig } from "./mcp-config";
import { mcpPromptNotes } from "../../core/src/mcp-prompt";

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
  // MCP servers from the AgentTemplate's tools: written as omp-native
  // mcp.json in the agent dir. Tool filters and approval gates become a
  // prompt appendix (no human answers per-call approvals in an actor).
  const mcpServers = config.agent?.mcpServers ?? [];
  writeMcpConfig(ompDir, mcpServers);
  // omp's headless sessions did not connect agent-dir (user-scope) servers
  // in testing, while project-scope discovery demonstrably loads them. Write
  // the same file as the workspace's .omp/mcp.json as well; omp dedupes
  // same-named servers across scopes (project wins).
  if (mcpServers.length) {
    try {
      const { mkdirSync } = require("fs");
      const projectOmpDir = `${OMP_DATA_ROOT}/workspaces/.omp`;
      mkdirSync(projectOmpDir, { recursive: true });
      writeMcpConfig(projectOmpDir, mcpServers);
    } catch (err) {
      console.warn(`[main] failed to write project-scope mcp.json: ${err}`);
    }
    console.log(`[main] ${mcpServers.length} MCP server(s) configured: ${mcpServers.map(s => s.name).join(", ")}`);
  }
  const env: Record<string, string> = {};
  const promptWithMcp = [systemPrompt, mcpPromptNotes(mcpServers)].filter(Boolean).join("\n\n");
  if (promptWithMcp) env.PI_APPEND_SYSTEM_PROMPT = promptWithMcp;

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