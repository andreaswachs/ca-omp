/**
 * MCP prompt appendix shared by the harness adapters.
 *
 * kagent's AgentTemplate can bind MCP servers to an agent (compiled into the
 * bootstrap config's agent.tools). The harnesses differ in how they declare
 * MCP servers, but every harness benefits from the same system-prompt notes:
 * name the servers, describe tool filtering, and set expectations about
 * approval gates. Generated per adapter from the parsed McpServer bindings.
 */
import type { McpServer } from "./config";

/**
 * Prompt notes for the bound MCP servers, or "" when none.
 *
 * Kept deliberately short: it rides in the system prompt of every turn.
 */
export function mcpPromptNotes(servers: McpServer[]): string {
  if (!servers.length) return "";
  const lines = [
    "MCP servers are bound to this agent:",
    ...servers.map(s => {
      if (s.kind === "stdio") {
        return `- ${s.name}: local stdio server (command: ${s.command}${s.args.length ? ` ${s.args.join(" ")}` : ""})`;
      }
      return `- ${s.name}: remote server at ${s.url}`;
    }),
    "",
    "Prefer the harness's native tools for filesystem and shell work; use MCP tools for what they uniquely provide. Tool names from MCP servers are prefixed with the server name (for example `mcp__<server>__<tool>` where the harness uses prefixes).",
  ];
  return lines.join("\n");
}
