/**
 * Generates pi's mcp.json from the kagent bootstrap config's MCP server
 * bindings.
 *
 * pi reads MCP servers from `<agent-dir>/mcp.json` (the user scope,
 * PI_CODING_AGENT_DIR — the same directory models.json lives in) and from
 * `.pi/mcp.json` in the project. The agent dir is used: it survives actor
 * snapshots on /data.
 *
 * Format (pi's mcp.md): { "mcpServers": { name: { type: "http", url,
 * headers } } } — identical shape to omp's because omp is a pi fork. Stdio
 * servers use { command, args, env }. Headers pass through verbatim; the
 * egress gateway swaps kagent's credential / Actor-JWT placeholders on the
 * wire. pi has no per-server tool filter in mcp.json, so kagent's compiled
 * `tools` filter and approval gate surface in the system prompt instead
 * (core/src/mcp-prompt.ts).
 */
import { writeFileSync } from "fs";
import { join } from "path";
import type { McpServer } from "../../core/src/config";

interface PiMcpServerEntry {
  type?: "http" | "sse" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  timeout?: number;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** direct: declare each tool to the model as mcp__<server>__<tool>. */
  exposure?: "direct" | "codemode" | "deferred";
}

export function buildMcpJson(servers: McpServer[]): string {
  const mcpServers: Record<string, PiMcpServerEntry> = {};
  for (const server of servers) {
    if (server.kind === "stdio") {
      mcpServers[server.name] = {
        type: "stdio",
        command: server.command,
        args: server.args,
        env: Object.keys(server.env).length ? server.env : undefined,
        ...(server.dir ? { cwd: server.dir } : {}),
      };
      continue;
    }
    // "http" is pi's streamable transport; "sse" stays for legacy bindings.
    // exposure "direct" declares every tool to the model as a first-class
    // mcp__<server>__<tool> tool — the BYOA contract expects the AgentTemplate's
    // bound servers to be visible like omp/OpenCode expose theirs.
    const entry: PiMcpServerEntry = {
      type: server.kind,
      url: server.url,
      exposure: "direct",
      ...(Object.keys(server.headers).length ? { headers: server.headers } : {}),
    };
    // pi's per-server timeout is in seconds.
    if ("timeoutMs" in server && server.timeoutMs !== undefined) {
      entry.timeout = Math.max(1, Math.round(server.timeoutMs / 1000));
    }
    mcpServers[server.name] = entry;
  }
  return JSON.stringify({ mcpServers }, null, 2) + "\n";
}

/** Writes mcp.json into pi's agent dir; no file when no servers are bound. */
export function writeMcpConfig(agentDir: string, servers: McpServer[]): void {
  if (!servers.length) return;
  writeFileSync(join(agentDir, "mcp.json"), buildMcpJson(servers));
}
