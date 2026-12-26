/**
 * Maps kagent A2A conversations to omp sessions.
 *
 * A kagent Agent conversation carries a stable context_id (the session
 * ContextId == session Id UUID, per kagent's database). The A2A TaskID is
 * minted per message, so it is only used as the omp task key.
 *
 * The omp session directory lives under the durable /data volume so it
 * survives actor suspend/resume snapshots.
 */
import { mkdirSync, existsSync, readdirSync } from "fs";
import { join } from "path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

/** Directory holding omp state (config, models.yml, sessions) on /data. */
export function agentDirFor(ompDataRoot: string): string {
  const dir = join(ompDataRoot, "omp-agent");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * A2A context_id -> omp session UUID.
 *
 * kagent always sends a UUID context_id; a non-UUID gets a stable
 * deterministic UUID derived from it, so any context maps to exactly one
 * omp session file.
 */
export function ompSessionIdForContext(contextId: string): string {
  if (isValidUuid(contextId)) return contextId.toLowerCase();
  const { createHash } = require("crypto");
  const h = createHash("sha1").update(contextId).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Session files for a directory, for diagnostics. */
export function listSessionFiles(sessionDir: string): string[] {
  if (!existsSync(sessionDir)) return [];
  return readdirSync(sessionDir).filter(f => f.endsWith(".jsonl"));
}