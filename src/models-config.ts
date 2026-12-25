/**
 * Generates omp's models.yml custom provider from kagent's compiled ModelConfig.
 *
 * kagent injects the real model credential via the egress gateway: the
 * OPENAI_API_KEY / ANTHROPIC_API_KEY env var arrives as a placeholder in the
 * actor, and the egress proxy replaces the Authorization / x-api-key header
 * on requests to the ModelConfig's base URL with the real credential. So omp
 * only needs a non-empty key configured to make the provider selectable.
 */
import { writeFileSync } from "fs";
import { join } from "path";

export interface ModelLike {
  model: string;
  providerName: string;
  provider: Record<string, unknown>;
  headers?: Record<string, string>;
}

const OMP_API_KIND: Record<string, string> = {
  openai: "openai-completions",
  anthropic: "anthropic-messages",
  ollama: "ollama",
};

function ymlQuote(value: string): string {
  if (/^[A-Za-z0-9_\-./:= ]+$/.test(value)) return value;
  return JSON.stringify(value);
}

export function buildModelsYml(model: ModelLike): string {
  const baseUrl = (model.provider.base_url ?? model.provider.baseUrl ?? "") as string;
  if (!baseUrl) throw new Error(`model config ${model.providerName} has no base_url`);
  const providerId = `kagent-${model.providerName}`;
  const kind = OMP_API_KIND[model.providerName] ?? "openai-completions";
  // The egress gateway injects the credential into the auth header, so the
  // configured key only needs to make omp select the provider. authHeader
  // matches how OpenAI-family endpoints receive bearer tokens.
  const apiKeyEnv = model.providerName === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  const lines: string[] = [
    // Only the kagent provider exists here. Disabling omp's built-in openai
    // provider keeps its startup model-discovery probe (api.openai.com/v1/
    // models, 401 through the egress proxy) off the per-session critical path.
    `disabledProviders:`,
    `  - openai`,
    `providers:`,
    `  ${providerId}:`,
    `    baseUrl: ${ymlQuote(baseUrl)}`,
    `    api: ${kind}`,
    `    apiKey: ${apiKeyEnv}`,
    `    authHeader: true`,
    `    models:`,
    `      - id: ${ymlQuote(model.model)}`,
    `        name: ${ymlQuote(model.model)}`,
    `        api: ${kind}`,
    `        contextWindow: 200000`,
    `        maxTokens: 32000`,
  ];
  return lines.join("\n") + "\n";
}

export function writeModelsConfig(ompDir: string, model: ModelLike): void {
  const yml = buildModelsYml(model);
  writeFileSync(join(ompDir, "models.yml"), yml);
}