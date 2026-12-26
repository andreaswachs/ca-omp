/**
 * Maps kagent A2A conversations to OpenCode sessions.
 *
 * A kagent Agent conversation carries a stable context_id (the session
 * ContextId == session Id UUID, per kagent's database). OpenCode session IDs
 * must start with "ses_"; prefixing the context UUID keeps the mapping
 * deterministic across actor restarts (session.create is idempotent by ID, so
 * a restored actor reattaches to the same SQLite-backed session).
 *
 * OpenCode's data lives under XDG_DATA_HOME=/data, so sessions survive actor
 * suspend/resume snapshots in its database rather than in process memory.
 */
import { mkdirSync, existsSync } from "fs";
import { join } from "path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

/** Directory roots on the durable /data volume. */
export function dataDirsFor(dataRoot: string): { xdgData: string; workspaces: string } {
  const xdgData = join(dataRoot, "opencode-data");
  const workspaces = join(dataRoot, "workspaces");
  for (const dir of [xdgData, join(xdgData, "opencode"), workspaces]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return { xdgData, workspaces };
}

/**
 * A2A context_id -> OpenCode session ID ("ses_" + UUID).
 *
 * kagent always sends a UUID context_id; a non-UUID gets a stable
 * deterministic UUID derived from it, so any context maps to exactly one
 * OpenCode session.
 */
export function ocSessionIdForContext(contextId: string): string {
  if (isValidUuid(contextId)) return `ses_${contextId.toLowerCase()}`;
  const { createHash } = require("crypto");
  const h = createHash("sha1").update(contextId).digest("hex");
  const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
  return `ses_${uuid}`;
}
