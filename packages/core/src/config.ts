/**
 * Parses the kagent bootstrap config bundle documents.
 *
 * The controller serializes ADKConfig with protojson (UseProtoNames, ints as
 * strings). Only the fields a BYO image applies matter here: the runtime
 * object, and the agent's identity, instruction, model and tool bindings.
 */

export interface RuntimeConfig {
  controlPlaneUrl: string;
  gatewayUrl?: string;
  name: string;
  namespace: string;
  logLevel?: string;
  /** A2A listen port; the controller sets "80" for every harness. */
  port?: number;
  maxContentLength?: number;
}

export interface ModelConfig {
  model: string;
  headers?: Record<string, string>;
  /** Provider discriminator object: openai | anthropic | ... */
  provider: Record<string, unknown>;
  providerName: string;
  apiKeyPassthrough?: boolean;
}

/**
 * One MCP server binding from the AgentTemplate's tools list, as compiled by
 * the controller into ADKAgentConfig.{http_tools,sse_tools,stdio_tools}.
 *
 * The compiled headers carry placeholders the egress gateway swaps: the
 * credential placeholder ("kagent-credential-injected") for bound secrets,
 * and the Actor JWT placeholder for token_passthrough servers. Adapters pass
 * them through verbatim — the gateway rewrites them on the wire.
 */
export interface McpHttpServer {
  kind: "http" | "sse";
  name: string;
  url: string;
  headers: Record<string, string>;
  /** Tool name filter; empty means every tool the server exposes. */
  tools: string[];
  /** kagent's approval gate: no human is present in a BYO actor, so the
   *  adapter surfaces it in the system prompt instead of blocking. */
  requireApproval: boolean;
  /** Compiled request timeout, in ms (protojson Duration). */
  timeoutMs?: number;
}

export interface McpStdioServer {
  kind: "stdio";
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  dir?: string;
  tools: string[];
  requireApproval: boolean;
}

export type McpServer = McpHttpServer | McpStdioServer;

export interface AgentConfig {
  name?: string;
  description?: string;
  instruction?: string;
  model?: ModelConfig;
  mcpServers: McpServer[];
}

export interface ADKConfig {
  runtime: RuntimeConfig;
  agent?: AgentConfig;
}

function toNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return value;
  if (typeof value === "string" && value !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** Oneof provider fields on ADKModelConfig, in the order kagent emits them. */
const PROVIDER_FIELDS = [
  "openai",
  "azure_openai",
  "anthropic",
  "gemini_vertex_ai",
  "gemini_anthropic",
  "ollama",
  "gemini",
  "bedrock",
  "sap_ai_core",
  "foundry",
  "mistral",
] as const;

export function parseADKConfig(raw: string | object): ADKConfig {
  const doc = typeof raw === "string" ? JSON.parse(raw) : raw;
  const rt = doc.runtime ?? {};
  const runtime: RuntimeConfig = {
    controlPlaneUrl: rt.control_plane_url ?? "",
    gatewayUrl: rt.gateway_url || undefined,
    name: rt.name ?? "omp-agent",
    namespace: rt.namespace ?? "kagent",
    logLevel: rt.log_level || undefined,
    port: toNumber(rt.port),
    maxContentLength: toNumber(rt.max_content_length),
  };
  const agent = doc.agent;
  let parsed: AgentConfig | undefined;
  if (agent && typeof agent === "object") {
    parsed = {
      name: agent.name || undefined,
      description: agent.description || undefined,
      instruction: agent.instruction || undefined,
      mcpServers: parseMcpServers(agent),
    };
    const m = agent.model;
    if (m && typeof m === "object") {
      let providerName = "";
      let provider: Record<string, unknown> = {};
      for (const field of PROVIDER_FIELDS) {
        if (m[field] && typeof m[field] === "object") {
          providerName = field;
          provider = m[field] as Record<string, unknown>;
          break;
        }
      }
      parsed.model = {
        model: m.model ?? "",
        headers: m.headers && typeof m.headers === "object" ? (m.headers as Record<string, string>) : undefined,
        provider,
        providerName,
        apiKeyPassthrough: m.api_key_passthrough === true,
      };
    }
  }
  return { runtime, agent: parsed };
}

/** protojson Duration arrives as "5s"-style strings; harnesses want ms. */
function durationMs(value: unknown): number | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  const n = Number(value.replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n)) return undefined;
  if (value.endsWith("ms")) return n;
  if (value.endsWith("s")) return n * 1000;
  if (value.endsWith("m")) return n * 60_000;
  if (value.endsWith("h")) return n * 3_600_000;
  return undefined;
}

/**
 * Extract the agent's MCP server bindings from the compiled ADKAgentConfig.
 *
 * Server names are not on the wire — the controller compiles bindings in
 * template order — so a stable name is derived from the URL host (remote)
 * or command (stdio). Tool filters (`tools`) and approval gates
 * (`require_approval`) are carried through; the tools filter maps to each
 * harness's own per-server tool-selection mechanism where one exists.
 */
function parseMcpServers(agent: Record<string, unknown>): McpServer[] {
  const servers: McpServer[] = [];
  const httpList = arrayValue(agent.http_tools);
  const sseList = arrayValue(agent.sse_tools);
  const stdioList = arrayValue(agent.stdio_tools);
  const httpName = (i: number) => `kagent-http-${i + 1}`;
  for (let i = 0; i < httpList.length; i++) {
    const entry = httpList[i] as any;
    const params = entry?.params ?? {};
    const url = String(params.url ?? "");
    if (!url) continue;
    servers.push({
      kind: "http",
      name: nameFromUrl(url, httpName(i)),
      url,
      headers: stringRecord(params.headers),
      tools: stringArray(entry.tools),
      requireApproval: entry.require_approval === true,
      ...(durationMs(params.timeout) !== undefined ? { timeoutMs: durationMs(params.timeout)! } : {}),
    } as McpHttpServer);
  }
  for (let i = 0; i < sseList.length; i++) {
    const entry = sseList[i] as any;
    const params = entry?.params ?? {};
    const url = String(params.url ?? "");
    if (!url) continue;
    servers.push({
      kind: "sse",
      name: nameFromUrl(url, `kagent-sse-${i + 1}`),
      url,
      headers: stringRecord(params.headers),
      tools: stringArray(entry.tools),
      requireApproval: entry.require_approval === true,
    });
  }
  for (let i = 0; i < stdioList.length; i++) {
    const entry = stdioList[i] as any;
    const command = String(entry?.command ?? "");
    if (!command) continue;
    servers.push({
      kind: "stdio",
      name: nameFromCommand(command, `kagent-stdio-${i + 1}`),
      command,
      args: stringArray(entry.args),
      env: stringRecord(entry.env),
      ...(entry.dir ? { dir: String(entry.dir) } : {}),
      tools: stringArray(entry.tools),
      requireApproval: entry.require_approval === true,
    });
  }
  return servers;
}

/** A DNS-ish server name from a URL host (matches pi/omp/OpenCode naming rules). */
function nameFromUrl(url: string, fallback: string): string {
  try {
    // First DNS label only ("github-command-server" from
    // github-command-server.github-command-server.svc.cluster.local): the
    // name rides in tool names (mcp__<server>__<tool>), where long names
    // collide with provider name limits and get hashed.
    const host = new URL(url).hostname.split(".")[0].replace(/[^a-zA-Z0-9-_]/g, "-");
    return host || fallback;
  } catch {
    return fallback;
  }
}

function nameFromCommand(command: string, fallback: string): string {
  const base = command.split("/").pop() ?? "";
  const cleaned = base.replace(/[^a-zA-Z0-9-_]/g, "-");
  return cleaned || fallback;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}