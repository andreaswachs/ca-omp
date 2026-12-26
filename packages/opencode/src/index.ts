/**
 * ca-opencode entrypoint: materialize the kagent config, configure OpenCode,
 * serve A2A on :80 (gRPC) and readiness on :8081/readyz.
 */
import { A2AServer } from "../../core/src/server";
import { TaskStoreClient } from "../../core/src/taskstore";
import { materializeFromBootstrap } from "../../core/src/bootstrap";
import { parseADKConfig } from "../../core/src/config";
import { OpenCodeRunner } from "./runner";
import { dataDirsFor } from "./sessions";
import { buildOpenCodeConfig } from "./opencode-config";

const CONFIG_DIR = process.env.KAGENT_CONFIG_DIR ?? "/config";
const DATA_ROOT = process.env.OPENCODE_DATA_ROOT ?? "/data";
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
    config = parseADKConfig(JSON.stringify({ runtime: { control_plane_url: "http://kagent-controller.kagent.svc:8083", name: "opencode-agent", namespace: "kagent", port: 80 } }));
  }

  const runtime = config.runtime;
  const port = runtime.port && runtime.port > 0 ? runtime.port : A2A_PORT;

  // Readiness on a separate port, per kagent's contract. Bind it BEFORE
  // starting opencode: the golden snapshot probes /readyz, and a slow or
  // failing opencode startup must not keep the actor from becoming ready.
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

  // Configure OpenCode's provider from the compiled ModelConfig.
  const { xdgData, workspaces } = dataDirsFor(DATA_ROOT);
  const model = config.agent?.model;
  let configContent: string;
  if (model?.model) {
    const mcpServers = config.agent?.mcpServers ?? [];
    configContent = buildOpenCodeConfig(model, {
      systemPrompt: config.agent?.instruction || config.agent?.description || "",
      agentName: config.agent?.name,
      mcpServers,
    });
    if (mcpServers.length) {
      console.log(`[main] ${mcpServers.length} MCP server(s) configured: ${mcpServers.map(s => s.name).join(", ")}`);
    }
  } else {
    throw new Error("no model in kagent config; refusing to run an agent without a provider");
  }
  console.log(`[main] opencode config: provider=${model.providerName} model=${model.model}`);

  const runner = new OpenCodeRunner({
    configContent,
    xdgData,
    cwd: workspaces,
  });
  const store = new TaskStoreClient(runtime.controlPlaneUrl);
  const server = new A2AServer(port, runner, store, loadAgentCard(CONFIG_DIR, runtime.name));

  await server.start();
  console.log(`[main] A2A gRPC serving on :${port}`);

  // Warm the opencode child in the background; the A2A server answers meanwhile.
  void (async () => {
    try {
      const t0 = Date.now();
      await runner.ensureStarted();
      console.log(`[main] opencode serve ready in ${Date.now() - t0}ms`);
    } catch (err) {
      console.error(`[main] failed to start opencode: ${err}`);
    }
  })();

  const shutdown = () => {
    console.log("[main] shutting down");
    server.stop();
    readiness.stop(true);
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
      description: "opencode agent",
      version: "v1",
    };
  }
}

main().catch(err => {
  console.error("[main] fatal", err);
  process.exit(1);
});
