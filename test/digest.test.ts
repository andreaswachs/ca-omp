// Verify computeDigest against kagent's Go reference (go/api/bootstrap.Digest).
import { computeDigest } from "../src/bootstrap";

// The controller emits protojson of ADKConfig with UseProtoNames. A minimal
// but realistic example; the exact bytes don't matter, only the algorithm.
const configJson = Buffer.from(JSON.stringify({
  runtime: {
    control_plane_url: "http://kagent-controller.kagent.svc.cluster.local:8083",
    gateway_url: "http://kagent-controller.kagent.svc.cluster.local:8083",
    name: "omp-coding-agent",
    namespace: "kagent",
    log_level: "info",
    port: 80,
    max_content_length: "0",
  },
  agent: {
    name: "root",
    model: { model: "corti-s1-mini-beta", openai: { base_url: "https://ai.eu.corti.app/v1" } },
    instruction: "You are a capable AI coding assistant.",
  },
}), "utf8");
const agentCardJson = Buffer.from(JSON.stringify({
  name: "omp_coding_agent",
  description: "omp agent",
  version: "v1",
}), "utf8");
const revision = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

console.log("digest:", computeDigest(1, revision, new Uint8Array(configJson), new Uint8Array(agentCardJson)));