/**
 * The OpenCode session runner.
 *
 * One long-lived `opencode serve` child process (localhost HTTP) serves every
 * A2A task. Each kagent conversation (A2A context_id) maps to one OpenCode
 * session with a deterministic "ses_<uuid>" ID; session.create is idempotent
 * by ID, so actor restarts and snapshot resumes reattach to the same
 * SQLite-backed transcript. OpenCode's own data lives under the durable /data
 * volume (XDG_DATA_HOME), so sessions survive actor suspend/resume.
 *
 * Turn protocol (per the experimental HttpApi):
 *   POST /api/session                       {id}         -> idempotent create
 *   POST /api/session/:id/prompt            {text}       -> queued (steer)
 *   POST /api/experimental/session/:id/wait              -> long-poll to idle
 *   GET  /api/session/:id/message                        -> typed messages
 */
import { spawn } from "child_process";
import { randomBytes } from "crypto";
import { ocSessionIdForContext } from "./sessions";

export interface RunnerEvent {
  type: string;
  [key: string]: unknown;
}

export interface TurnResult {
  /** Final assistant answer text. */
  text: string;
  /** Intermediate assistant/tool activity, in order. */
  events: RunnerEvent[];
  /** True when the turn ended in an error state. */
  failed: boolean;
  error?: string;
}

const OPENCODE_CLI = process.env.OPENCODE_CLI ?? "/usr/local/bin/opencode";
const OPENCODE_PORT = Number(process.env.OPENCODE_PORT ?? 47891);
const TURN_TIMEOUT_MS = Number(process.env.OPENCODE_TURN_TIMEOUT_MS ?? 15 * 60 * 1000);
const READY_TIMEOUT_MS = Number(process.env.OPENCODE_READY_TIMEOUT_MS ?? 60_000);

export interface OpenCodeRunnerOptions {
  /** Generated OpenCode config JSON (passed as OPENCODE_CONFIG_CONTENT). */
  configContent: string;
  /** XDG data dir on the durable volume. */
  xdgData: string;
  /** Working directory for sessions. */
  cwd: string;
  /** Extra environment for the child. */
  env?: Record<string, string>;
}

interface OcMessage {
  id: string;
  type: string;
  time: { created?: number; [k: string]: unknown };
  // assistant:
  content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
  finish?: string;
  error?: { message?: string; [k: string]: unknown };
  // idle:
  outcome?: string;
  // user:
  text?: string;
}

export class OpenCodeRunner {
  private proc: ReturnType<typeof spawn> | null = null;
  private password = "";
  private base = `http://127.0.0.1:${OPENCODE_PORT}`;
  private ready = false;
  private starting: Promise<void> | null = null;
  private disposed = false;
  private stderrTail: string[] = [];
  /**
   * Serializes turns. OpenCode sessions execute one prompt at a time (a
   * second prompt steers or queues), and kagent's invoke path sends two
   * concurrent A2A SendMessage calls per turn — driving one session from
   * both would interleave transcripts. Turns queue per session.
   */
  private turnQueues = new Map<string, Promise<unknown>>();
  /** The A2A context's OpenCode session, set by prepare(). */
  private activeSessionId: string | null = null;

  constructor(private opts: OpenCodeRunnerOptions) {}

  isReady(): boolean {
    return this.ready;
  }

  /** Start the opencode serve child; idempotent. */
  async ensureStarted(): Promise<void> {
    if (this.ready && this.proc && !this.disposed) return;
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = null;
      });
    }
    await this.starting;
  }

  private async start(): Promise<void> {
    if (this.disposed) throw new Error("runner disposed");
    if (this.proc) return; // a previous start lost the race; its promise resolves
    this.password = randomBytes(24).toString("base64url");
    const env: Record<string, string> = {
      ...process.env,
      ...this.opts.env,
      OPENCODE_PASSWORD: this.password,
      OPENCODE_CONFIG_CONTENT: this.opts.configContent,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      // gVisor's fs-event watchers are pure cost here; the actor's workspace
      // is quiescent between turns (the supported switch, per server-process.ts).
      OPENCODE_DISABLE_FILEWATCHER: "1",
      XDG_DATA_HOME: this.opts.xdgData,
      XDG_CONFIG_HOME: this.opts.xdgData,
      XDG_STATE_HOME: "/tmp/opencode-state",
      XDG_CACHE_HOME: "/tmp/opencode-cache",
      // Server mode never updates; the check would probe the network.
      OPENCODE_DISABLE_UPDATE: "1",
    };
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(OPENCODE_CLI, ["serve", "--port", String(OPENCODE_PORT), "--hostname", "127.0.0.1"], {
        cwd: this.opts.cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      throw new Error(`failed to spawn ${OPENCODE_CLI}: ${err}`);
    }
    this.proc = proc;
    this.ready = false;
    proc.stdout!.on("data", (chunk: Buffer) => {
      // Server logs (listening, errors) — surfaced for diagnostics.
      process.stdout.write(`[opencode] ${chunk}`);
    });
    proc.stderr!.on("data", (chunk: Buffer) => {
      const text = String(chunk);
      this.stderrTail.push(text);
      if (this.stderrTail.length > 40) this.stderrTail.shift();
      process.stderr.write(`[opencode] ${text}`);
    });
    proc.on("error", err => this.handleExit(err));
    proc.on("exit", (code, signal) => this.handleExit(new Error(`opencode exited code=${code} signal=${signal}`)));

    // Poll /api/info with Basic auth until it answers.
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      if (this.disposed) throw new Error("runner disposed during startup");
      if (!this.proc) throw new Error(`opencode serve died during startup; stderr tail:\n${this.stderrTail.join("\n")}`);
      try {
        const res = await fetch(`${this.base}/api/info`, {
          headers: { authorization: this.authHeader() },
          signal: AbortSignal.timeout(2000),
        });
        if (res.status === 200) {
          this.ready = true;
          return;
        }
      } catch {
        // not up yet
      }
      if (Date.now() > deadline) {
        // Clear the half-started child so a later ensureStarted() retries
        // cleanly instead of returning early against a dead proc.
        try { proc.kill("SIGKILL"); } catch {}
        this.proc = null;
        throw new Error(`opencode serve did not become ready within ${READY_TIMEOUT_MS}ms; stderr tail:\n${this.stderrTail.join("\n")}`);
      }
      await new Promise(r => setTimeout(r, 100));
    }
  }

  private handleExit(_err: Error): void {
    if (this.disposed) return;
    this.ready = false;
    this.proc = null;
  }

  private authHeader(): string {
    return `Basic ${Buffer.from(`opencode:${this.password}`).toString("base64")}`;
  }

  /**
   * Print the tail of OpenCode's own log file (XDG data/log) so per-phase
   * server internals are visible in the actor's stdout. Best-effort.
   */
  private tailServerLog(): void {
    try {
      const { readFileSync, statSync, existsSync } = require("fs");
      const { join } = require("path");
      const logFile = join(this.opts.xdgData, "opencode", "log", "opencode.log");
      if (!existsSync(logFile)) return;
      const stat = statSync(logFile);
      const start = Math.max(0, stat.size - 4096);
      const text = readFileSync(logFile, { encoding: "utf8", start, end: stat.size });
      const lines = text.split("\n").filter(Boolean).slice(-12);
      for (const line of lines) console.log(`[oc-log] ${line.slice(0, 200)}`);
    } catch {
      // best-effort diagnostics
    }
  }

  private async api<T = any>(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
    await this.ensureStarted();
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        authorization: this.authHeader(),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    const json = text ? JSON.parse(text) : undefined;
    if (!res.ok) {
      const msg = json?._tag === "UnauthorizedError" ? "opencode server auth failed" : json?.message ?? text;
      throw new Error(`opencode ${method} ${path} -> ${res.status}: ${String(msg).slice(0, 400)}`);
    }
    return (json?.data ?? json) as T;
  }

  /**
   * HarnessRunner.prepare: warm the opencode child and select the session
   * for the given A2A context. The session is only created on turn (its
   * create is idempotent); this mostly overlaps the child boot with the
   * task-store round trips.
   */
  async prepare(contextId: string): Promise<void> {
    this.activeSessionId = ocSessionIdForContext(contextId);
    await this.ensureStarted();
  }

  /**
   * Run one turn to completion and return the answer. Turns on the same
   * session are serialized; different sessions run concurrently (OpenCode's
   * server executes sessions independently).
   */
  async turn(message: string): Promise<TurnResult> {
    const sessionId = this.activeSessionId ?? (() => { throw new Error("prepare() not called before turn()"); })();
    const prev = this.turnQueues.get(sessionId) ?? Promise.resolve();
    const run = prev.then(() => this.runTurn(sessionId, message));
    this.turnQueues.set(sessionId, run.catch(() => {}));
    return run;
  }

  private async runTurn(sessionId: string, message: string): Promise<TurnResult> {
    await this.ensureStarted();
    const events: RunnerEvent[] = [];
    const t0 = Date.now();

    // 1. Idempotent session create/attach.
    await this.api("POST", "/api/session", { id: sessionId });
    const tAttach = Date.now();

    // 2. Queue the prompt; the reply carries the user message id.
    const queued = await this.api<{ id: string; time: { created: number } }>(
      "POST",
      `/api/session/${sessionId}/prompt`,
      { text: message },
      60_000,
    );
    const tQueued = Date.now();
    events.push({ type: "prompt_queued", message_id: queued?.id });

    // 3. Long-poll until the session's agent stops.
    await this.api("POST", `/api/experimental/session/${sessionId}/wait`, undefined, TURN_TIMEOUT_MS);
    const tWaitDone = Date.now();

    // 4. Read the transcript: messages after our user message.
    const messages = await this.api<OcMessage[]>(
      "GET",
      `/api/session/${sessionId}/message?order=asc&limit=200`,
    );
    const tRead = Date.now();
    console.log(
      `[turn] attach=${tAttach - t0}ms queued=${tQueued - tAttach}ms wait=${tWaitDone - tQueued}ms read=${tRead - tWaitDone}ms total=${tRead - t0}ms`,
    );
    this.tailServerLog();
    const promptTime = queued?.time?.created ?? 0;
    const turnMessages = messages.filter(m => (m.time?.created ?? 0) >= promptTime);

    let answerText = "";
    let failed = false;
    let failError: string | undefined;

    for (const m of turnMessages) {
      if (m.type === "assistant") {
        const text = (m.content ?? [])
          .filter(p => p.type === "text" && typeof p.text === "string")
          .map(p => p.text)
          .join("\n");
        if (text) answerText = text;
        events.push({ type: "assistant", finish: m.finish, has_error: !!m.error });
        if (m.error?.message) {
          failed = true;
          failError = String(m.error.message);
        }
      } else if (m.type === "idle") {
        events.push({ type: "idle", outcome: m.outcome });
        if (m.outcome === "failed" || m.outcome === "interrupted") {
          failed = true;
          failError = failError ?? (m as any).error?.message ?? `session outcome: ${m.outcome}`;
        }
      } else if (m.type === "shell" || m.type === "compaction") {
        events.push({ type: m.type });
      }
    }

    if (!answerText && !failed) {
      // No assistant text and no explicit failure: treat as failure so the
      // kagent task does not complete with an empty answer silently.
      failed = true;
      failError = "no assistant message in turn";
    }

    return { text: answerText, events, failed, error: failError };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.proc) {
      try {
        this.proc.kill("SIGTERM");
      } catch {}
      this.proc = null;
    }
  }
}
