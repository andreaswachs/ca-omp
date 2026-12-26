/**
 * Generates pi's models.json custom provider from kagent's compiled
 * ModelConfig.
 *
 * kagent injects the real model credential via the egress gateway: the
 * OPENAI_API_KEY / ANTHROPIC_API_KEY env var arrives as a placeholder in the
 * actor, and the egress proxy replaces the Authorization / x-api-key header
 * on requests to the ModelConfig's base URL with the real credential. So pi
 * only needs a non-empty key configured to make the provider selectable.
 * pi's "$NAME" env interpolation keeps the placeholder out of config files.
 */
import { writeFileSync } from "fs";
import { join } from "path";

export interface ModelLike {
  model: string;
  providerName: string;
  provider: Record<string, unknown>;
  headers?: Record<string, string>;
}

const PI_API_KIND: Record<string, string> = {
  openai: "openai-completions",
  azure_openai: "openai-completions",
  anthropic: "anthropic-messages",
  ollama: "openai-completions",
  gemini: "google-generative-ai",
  bedrock: "openai-completions",
};

export function buildModelsJson(model: ModelLike): string {
  const baseUrl = (model.provider.base_url ?? model.provider.baseUrl ?? "") as string;
  if (!baseUrl) throw new Error(`model config ${model.providerName} has no base_url`);
  const providerId = `kagent-${model.providerName || "openai"}`;
  const api = PI_API_KIND[model.providerName] ?? "openai-completions";
  // The egress gateway injects the credential into the auth header, so the
  // configured key only needs to make pi select the provider. authHeader
  // matches how OpenAI-family endpoints receive bearer tokens.
  const apiKeyEnv = model.providerName === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  const doc = {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers: {
      [providerId]: {
        name: "kagent model",
        baseUrl,
        api,
        apiKey: `$${apiKeyEnv}`,
        authHeader: api === "openai-completions",
        models: [
          {
            id: model.model,
            name: model.model,
            contextWindow: 200000,
            maxTokens: 32000,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  };
  return JSON.stringify(doc, null, 2);
}

/** settings.json for the agent dir: headless/actor profile. */
export function buildSettingsJson(): string {
  return JSON.stringify(
    {
      $schema: "https://pi.dev/schemas/settings.schema.json",
      // A checkpointed actor never idles long enough for cache warming to
      // pay off; the extra provider calls are pure cost per restore.
      cacheWarming: "off",
      // RPC mode cannot show the trust prompt; make skipping protected
      // project resources explicit rather than relying on the "ask" default.
      // The actor's workspaces hold no project .pi resources anyway.
      defaultProjectTrust: "never",
    },
    null,
    2,
  );
}

export function writeModelsConfig(agentDir: string, model: ModelLike): void {
  writeFileSync(join(agentDir, "models.json"), buildModelsJson(model));
  writeFileSync(join(agentDir, "settings.json"), buildSettingsJson());
}
