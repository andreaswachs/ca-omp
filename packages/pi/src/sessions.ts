/**
 * Maps kagent A2A conversations to pi sessions.
 *
 * A kagent Agent conversation carries a stable context_id (the session
 * ContextId == session Id UUID, per kagent's database). The A2A TaskID is
 * minted per message, so it is only used as the pi task key.
 *
 * pi session IDs accept letters, numbers, `.`, `_`, `-` (must start and end
 * with a letter or number), so the context UUID maps directly. The pi
 * session directory lives under the durable /data volume so transcripts
 * survive actor suspend/resume snapshots.
 */
import { mkdirSync, existsSync, readdirSync } from "fs";
import { join } from "path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

/** Directory roots on the durable /data volume. */
export function agentDirsFor(dataRoot: string): { agentDir: string; sessionDir: string; workspaces: string } {
  const agentDir = join(dataRoot, "pi-agent");
  const sessionDir = join(agentDir, "sessions");
  const workspaces = join(dataRoot, "workspaces");
  for (const dir of [agentDir, sessionDir, workspaces]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return { agentDir, sessionDir, workspaces };
}

/**
 * A2A context_id -> pi session ID.
 *
 * kagent always sends a UUID context_id; a non-UUID gets a stable
 * deterministic UUID derived from it (pi IDs accept [-A-Za-z0-9._], so the
 * UUID form is always valid).
 */
export function piSessionIdForContext(contextId: string): string {
  if (isValidUuid(contextId)) return contextId.toLowerCase();
  const { createHash } = require("crypto");
  const h = createHash("sha1").update(contextId).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Session files for a directory, for diagnostics. */
export function listSessionFiles(sessionDir: string): string[] {
  if (!existsSync(sessionDir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      for (const f of readdirSync(join(sessionDir, entry.name))) {
        if (f.endsWith(".jsonl")) out.push(join(entry.name, f));
      }
    } else if (entry.name.endsWith(".jsonl")) {
      out.push(entry.name);
    }
  }
  return out;
}
