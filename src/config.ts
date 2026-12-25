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

export interface AgentConfig {
  name?: string;
  description?: string;
  instruction?: string;
  model?: ModelConfig;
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