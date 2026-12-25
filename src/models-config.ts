/**
 * Generates omp's models.yml custom provider from kagent's compiled ModelConfig.
 *
 * The egress gateway injects the real model credential into requests whose
 * Authorization header targets the ModelConfig's base URL, so omp only needs
 * any non-empty key configured (kagent's placeholder).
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

export function buildModelsYml(model: ModelLike, instruction?: string): string {
  const baseUrl = (model.provider.base_url ?? model.provider.baseUrl ?? "") as string;
  if (!baseUrl) throw new Error(`model config ${model.providerName} has no base_url`);
  const providerId = `kagent-${model.providerName}`;
  const lines: string[] = [
    `providers:`,
    `  ${providerId}:`,
    `    baseUrl: ${ymlQuote(baseUrl)}`,
    `    api: ${OMP_API_KIND[model.providerName] ?? "openai-completions"}`,
    // Env-var-or-literal: the egress gateway injects the real credential,
    // so the value here only needs to make omp select the provider.
    `    apiKey: ${model.providerName === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"}`,
    `    models:`,
    `      - id: ${ymlQuote(model.model)}`,
    `        name: ${ymlQuote(model.model)}`,
    `        api: ${OMP_API_KIND[model.providerName] ?? "openai-completions"}`,
    `        contextWindow: 200000`,
    `        maxTokens: 32000`,
  ];
  return lines.join("\n") + "\n";
}

export function writeModelsConfig(ompDir: string, model: ModelLike, instruction?: string): void {
  const yml = buildModelsYml(model, instruction);
  writeFileSync(join(ompDir, "models.yml"), yml);
}