/**
 * ca-pi entrypoint: materialize the kagent config, configure pi, serve
 * A2A on :80 (gRPC) and readiness on :8081/readyz.
 */
import { A2AServer } from "../../core/src/server";
import { TaskStoreClient } from "../../core/src/taskstore";
import { materializeFromBootstrap } from "../../core/src/bootstrap";
import { parseADKConfig } from "../../core/src/config";
import { PiRunner } from "./runner";
import { agentDirsFor, piSessionIdForContext } from "./sessions";
import { writeModelsConfig } from "./models-config";
import { writeMcpConfig } from "./mcp-config";
import { mcpPromptNotes } from "../../core/src/mcp-prompt";

const CONFIG_DIR = process.env.KAGENT_CONFIG_DIR ?? "/config";
const DATA_ROOT = process.env.PI_DATA_ROOT ?? "/data";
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
    config = parseADKConfig(JSON.stringify({ runtime: { control_plane_url: "http://kagent-controller.kagent.svc:8083", name: "pi-agent", namespace: "kagent", port: 80 } }));
  }

  const runtime = config.runtime;
  const port = runtime.port && runtime.port > 0 ? runtime.port : A2A_PORT;

  // Readiness on a separate port, per kagent's contract. Bind it BEFORE
  // starting pi: the golden snapshot probes /readyz, and a slow or failing
  // pi startup must not keep the actor from becoming ready.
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

  // Configure pi's model provider from the compiled ModelConfig.
  const { agentDir, sessionDir, workspaces } = agentDirsFor(DATA_ROOT);
  const model = config.agent?.model;
  if (model?.model) {
    writeModelsConfig(agentDir, model);
  } else {
    console.warn("[main] no model in config; pi will have no provider configured");
  }

  const systemPrompt = config.agent?.instruction || config.agent?.description || "";

  // MCP servers from the AgentTemplate's tools: written as pi-native
  // mcp.json in the agent dir. Tool filters and approval gates become a
  // prompt appendix (no human answers per-call approvals in an actor).
  const mcpServers = config.agent?.mcpServers ?? [];
  writeMcpConfig(agentDir, mcpServers);
  if (mcpServers.length) {
    console.log(`[main] ${mcpServers.length} MCP server(s) configured: ${mcpServers.map(s => s.name).join(", ")}`);
  }
  const promptWithMcp = [systemPrompt, mcpPromptNotes(mcpServers)].filter(Boolean).join("\n\n");

  // One child, pinned to the kagent session's context: the identity file's
  // session UUID IS the A2A context this actor serves, so the child resumes
  // exactly one pi transcript across actor restores.
  const store = new TaskStoreClient(runtime.controlPlaneUrl);
  const sessionId = piSessionIdForContext(store.getSessionId());
  const runner = new PiRunner({
    agentDir,
    sessionDir,
    cwd: workspaces,
    sessionId,
    model: model?.model ? { provider: `kagent-${model.providerName || "openai"}`, id: model.model } : undefined,
    // pi takes the AgentTemplate system prompt as the repeatable CLI flag
    // --append-system-prompt; there is no env var for it (PI_APPEND_SYSTEM_
    // PROMPT is omp-only). Passed as an argv value, so multiline prompts
    // need no shell quoting.
    ...(promptWithMcp ? { appendSystemPrompt: promptWithMcp } : {}),
  });
  const server = new A2AServer(port, runner, store, loadAgentCard(CONFIG_DIR, runtime.name));

  await server.start();
  console.log(`[main] A2A gRPC serving on :${port}`);

  // Warm the pi child in the background; the A2A server answers meanwhile.
  // pi boots in well under a second, so this mostly overlaps the first
  // turn's task-store round trips.
  void (async () => {
    try {
      const t0 = Date.now();
      await runner.ensureStarted();
      console.log(`[main] pi ready in ${Date.now() - t0}ms (session ${sessionId})`);
    } catch (err) {
      console.error(`[main] failed to start pi: ${err}`);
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
      description: "pi agent",
      version: "v1",
    };
  }
}

main().catch(err => {
  console.error("[main] fatal", err);
  process.exit(1);
});
