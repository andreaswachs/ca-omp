/**
 * Generates omp's mcp.json from the kagent bootstrap config's MCP server
 * bindings.
 *
 * omp reads MCP servers from `<agent-dir>/mcp.json` (the OMP-native user
 * scope, PI_CODING_AGENT_DIR — the same directory models.yml lives in).
 * Remote kagent servers (STREAMABLE_HTTP / SSE) map to omp's "http" / "sse"
 * transports; stdio servers map to "stdio".
 *
 * Headers pass through verbatim: the egress gateway swaps kagent's credential
 * and Actor-JWT placeholders on the wire, so the values here only need to
 * reach the gateway intact. The `tools` filter and approval gate have no
 * per-server equivalent in omp's mcp.json, so they surface in the system
 * prompt (see core/src/mcp-prompt.ts).
 */
import { writeFileSync } from "fs";
import { join } from "path";
import type { McpServer } from "../../core/src/config";

interface OmpMcpServerEntry {
  type: "http" | "sse" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  timeout?: number;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export function buildMcpJson(servers: McpServer[]): string {
  const mcpServers: Record<string, OmpMcpServerEntry> = {};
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
    // "http" is the modern transport; "sse" stays for legacy bindings.
    const entry: OmpMcpServerEntry = {
      type: server.kind,
      url: server.url,
      ...(Object.keys(server.headers).length ? { headers: server.headers } : {}),
    };
    // omp's mcp.json timeout is in milliseconds.
    if ("timeoutMs" in server && server.timeoutMs !== undefined) {
      entry.timeout = server.timeoutMs;
    }
    mcpServers[server.name] = entry;
  }
  return JSON.stringify({ mcpServers }, null, 2) + "\n";
}

/** Writes mcp.json into omp's agent dir; no file when no servers are bound. */
export function writeMcpConfig(ompDir: string, servers: McpServer[]): void {
  if (!servers.length) return;
  writeFileSync(join(ompDir, "mcp.json"), buildMcpJson(servers));
}
