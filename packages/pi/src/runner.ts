/**
 * The pi session runner.
 *
 * One long-lived `pi --mode rpc` child process serves every A2A task. Each
 * kagent conversation (A2A context_id) maps to one pi session; the adapter
 * names it deterministically from the context_id UUID so restarts and actor
 * resumes reattach to the same JSONL transcript. The kagent session identity
 * (/run/kagent/identity/name) selects the pi agent directory on /data so
 * sessions, credentials and caches survive snapshot/resume.
 *
 * Protocol (pi RPC mode, JSONL on stdin/stdout):
 *   {"id","type":"prompt","message"}  -> response {disposition: started|queued|handled}
 *   events stream to stdout; agent_settled marks "no more automatic work"
 *   {"type":"get_last_assistant_text"} -> the turn's answer
 *
 * pi is omp's upstream: same framing, same event vocabulary, but completion
 * is agent_settled (not prompt_result) and there is no protocol negotiation
 * (only protocolVersion 1). Read stdout with a byte-level LF splitter —
 * Node readline also splits on U+2028/U+2029, which are valid inside JSON
 * strings (documented in pi's RPC spec).
 */
import { spawn } from "child_process";
import { mkdirSync, existsSync } from "fs";
import { join } from "path";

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

const PI_CLI = process.env.PI_CLI ?? "/usr/local/bin/pi";
const TURN_TIMEOUT_MS = Number(process.env.PI_TURN_TIMEOUT_MS ?? 15 * 60 * 1000);
const READY_TIMEOUT_MS = Number(process.env.PI_READY_TIMEOUT_MS ?? 60_000);
/**
 * Extensions baked into the image live here (Dockerfile COPYs
 * packages/pi/extensions → /app/packages/pi/extensions). Loaded with -e so
 * they exist independently of the durable agent dir.
 */
const IMAGE_EXTENSIONS_DIR = process.env.PI_IMAGE_EXTENSIONS_DIR ?? "/app/packages/pi/extensions";

/** Comma-separated env list -> trimmed non-empty entries. */
function splitEnvList(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map(s => s.trim()).filter(Boolean);
}

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

export class PiRunner {
  private proc: ReturnType<typeof spawn> | null = null;
  private pending = new Map<string, Pending>();
  private requestSeq = 0;
  private ready = false;
  /** Waiters for the first successful RPC round trip. */
  private readyWaiters: Array<() => void> = [];
  /**
   * Serializes turns. The runner owns one pi child, so a second turn's
   * prompt must not interleave with the first — kagent's invoke path sends
   * two concurrent A2A SendMessage calls per turn, which would otherwise
   * double-drive the child (duplicate startups, mixed transcripts).
   */
  private turnQueue: Promise<unknown> = Promise.resolve();
  private stderrTail: string[] = [];
  private stdoutBuf = "";
  private eventListener: ((event: RunnerEvent) => void) | null = null;
  private starting: Promise<void> | null = null;
  private disposed = false;

  constructor(private opts: { agentDir: string; sessionDir: string; cwd?: string; env?: Record<string, string>; model?: { provider: string; id: string }; sessionId?: string; appendSystemPrompt?: string }) {}

  isReady(): boolean {
    return this.ready;
  }

  /** Start the pi RPC process if not already running; waits for readiness. */
  async ensureStarted(): Promise<void> {
    if (this.proc && !this.disposed) {
      if (this.ready) return;
      await this.waitReady();
      return;
    }
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = null;
      });
    }
    await this.starting;
  }

  private async waitReady(): Promise<void> {
    if (this.ready) return;
    await new Promise<void>(resolve => this.readyWaiters.push(resolve));
  }

  private async start(): Promise<void> {
    if (this.disposed) throw new Error("runner disposed");
    if (this.proc) return; // a previous start lost the race; its promise resolves
    mkdirSync(this.opts.agentDir, { recursive: true });
    mkdirSync(this.opts.sessionDir, { recursive: true });
    if (this.opts.cwd) mkdirSync(this.opts.cwd, { recursive: true });

    const args = ["--mode", "rpc", "--session-dir", this.opts.sessionDir];
    // pi has no --cwd flag; the spawn's cwd option sets the working dir.
    // Pin the session at spawn: --session-id opens the existing session with
    // that ID (resuming its transcript) or creates it. The ID is derived
    // deterministically from the kagent context, so actor restores reattach
    // to the same JSONL file with no RPC juggling.
    if (this.opts.sessionId) args.push("--session-id", this.opts.sessionId);
    // Select the model at launch: like omp's set_model, pi's set_model RPC
    // may race the model registry, and --provider + --model is the
    // documented way to pin one provider's model unambiguously.
    if (this.opts.model) args.push("--provider", this.opts.model.provider, "--model", this.opts.model.id);
    // The AgentTemplate system prompt: pi's only append mechanism is the
    // repeatable CLI flag (verified against 1.12.0; no env var exists).
    if (this.opts.appendSystemPrompt) args.push("--append-system-prompt", this.opts.appendSystemPrompt);
    // Extensions (the pi plugin surface):
    //  1. PI_EXTENSIONS env (comma-separated; from the Harness CR's spec.env)
    //     — pi package sources (npm:..., git:..., or local paths).
    //  2. The image's baked-in extension dir, if present.
    // The durable agent dir's extensions/ (auto-discovered by pi) are a
    // third source that needs no flag; PI_OFFLINE only gates pi.dev's own
    // probes, so npm/git sources still install through the egress policy.
    const extensionSources = (process.env.PI_EXTENSIONS ?? "")
      .split(",").map(s => s.trim()).filter(Boolean);
    if (existsSync(IMAGE_EXTENSIONS_DIR)) extensionSources.push(IMAGE_EXTENSIONS_DIR);
    for (const source of extensionSources) args.push("-e", source);
    // Skills / prompt templates can ride the same env pattern.
    for (const skill of splitEnvList(process.env.PI_SKILLS)) args.push("--skill", skill);
    for (const template of splitEnvList(process.env.PI_PROMPT_TEMPLATES)) args.push("--prompt-template", template);
    const env: Record<string, string> = {
      ...process.env,
      ...this.opts.env,
      PI_CODING_AGENT_DIR: this.opts.agentDir,
      // No pi.dev version checks or model-catalog refreshes in the actor.
      PI_OFFLINE: "1",
      // The gVisor actor may run as a non-root uid with an unusable HOME;
      // pi writes nothing to HOME with PI_CODING_AGENT_DIR set, but a /data
      // path keeps any straggler lookup off a read-only or shared home.
      HOME: this.opts.agentDir,
    };
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(PI_CLI, args, {
        cwd: this.opts.cwd ?? "/",
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      throw new Error(`failed to spawn ${PI_CLI}: ${err}`);
    }
    this.proc = proc;
    this.ready = false;

    const readyTimer = setTimeout(() => {
      // Clear the half-started child so a later ensureStarted() retries.
      try { proc.kill("SIGKILL"); } catch {}
      if (this.proc === proc) this.proc = null;
      for (const p of this.pending.values()) p.reject(new Error(`pi did not become ready; stderr tail:\n${this.stderrTail.join("\n")}`));
      this.pending.clear();
      this.readyWaiters = [];
    }, READY_TIMEOUT_MS);
    readyTimer.unref?.();

    // Byte-level LF splitting per pi's RPC spec: readline would also split
    // on U+2028/U+2029, which are valid inside JSON strings.
    proc.stdout!.on("data", (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString("utf8");
      let idx: number;
      while ((idx = this.stdoutBuf.indexOf("\n")) >= 0) {
        const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, "");
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (line.trim()) this.handleLine(line);
      }
    });
    proc.stderr!.on("data", (chunk: Buffer) => {
      const text = String(chunk);
      this.stderrTail.push(text);
      if (this.stderrTail.length > 40) this.stderrTail.shift();
      process.stderr.write(`[pi] ${text}`);
    });
    proc.on("error", err => this.handleExit(err));
    proc.on("exit", (code, signal) => this.handleExit(new Error(`pi exited code=${code} signal=${signal}`)));

    // Readiness = the first command response round trip.
    try {
      await this.send({ type: "get_state" }, 10_000, false);
      this.ready = true;
      clearTimeout(readyTimer);
      for (const w of this.readyWaiters) w();
      this.readyWaiters = [];
    } catch (err) {
      clearTimeout(readyTimer);
      try { proc.kill("SIGKILL"); } catch {}
      if (this.proc === proc) this.proc = null;
      throw err;
    }
  }

  private handleExit(err: Error): void {
    if (this.disposed) return;
    this.ready = false;
    this.proc = null;
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  private handleLine(line: string): void {
    let frame: any;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (frame.type === "response") {
      const p = this.pending.get(frame.id);
      if (p) {
        this.pending.delete(frame.id);
        if (frame.success === false) p.reject(new Error(frame.error ?? `command ${frame.command} failed`));
        else p.resolve(frame);
      }
      return;
    }
    if (frame.type === "extension_ui_request") {
      this.handleExtensionUiRequest(frame);
      return;
    }
    // Session events: agent_*, turn_*, message_*, tool_execution_*,
    // compaction_*, auto_retry_*, queue_update, etc.
    this.eventListener?.(frame);
  }

  /**
   * Headless answer policy for extension UI dialogs (RPC mode: ctx.hasUI is
   * true, so an extension that calls ctx.ui.confirm() emits an
   * extension_ui_request and BLOCKS until answered — nobody is watching this
   * actor's stdin, so the runner answers on their behalf).
   *
   * - confirm: PI_EXTENSION_CONFIRM=allow|deny (default allow — the actor's
   *   tools are already gated by kagent's egress policy and the AgentTemplate
   *   trust model; extensions that gate dangerous ops should set deny).
   * - select/input/editor: cancelled (the extension receives undefined and
   *   must degrade; a dialog-demanding extension is unsuitable headless).
   * - notify/setStatus/setWidget/setTitle/set_editor_text: logged, ignored.
   *
   * If a dialog carries its own timeout, pi auto-resolves client-side too;
   * answering here is still faster and keeps the turn moving.
   */
  private handleExtensionUiRequest(frame: any): void {
    const method = frame.method as string;
    const id = frame.id as string;
    const answer = (payload: Record<string, unknown>) => {
      try {
        this.proc?.stdin?.write(
          JSON.stringify({ type: "extension_ui_response", id, ...payload }) + "\n",
        );
      } catch (err) {
        console.error(`[pi] failed to answer extension ui request ${id}: ${err}`);
      }
    };
    switch (method) {
      case "confirm": {
        const allow = (process.env.PI_EXTENSION_CONFIRM ?? "allow").toLowerCase() !== "deny";
        console.log(`[pi] extension confirm "${frame.title ?? ""}" -> ${allow ? "confirmed" : "denied"} (headless policy)`);
        answer({ confirmed: allow });
        return;
      }
      case "select":
      case "input":
      case "editor":
        console.log(`[pi] extension ${method} "${frame.title ?? ""}" -> cancelled (no headless user)`);
        answer({ cancelled: true });
        return;
      default:
        // notify / setStatus / setWidget / setTitle / set_editor_text:
        // fire-and-forget; surface in the actor log for observability.
        console.log(`[pi] extension ui ${method}: ${JSON.stringify(frame).slice(0, 200)}`);
        return;
    }
  }

  /** Send one command; resolve on its correlated response. */
  private async send(frame: Record<string, unknown>, timeoutMs = 30_000, requireReady = true): Promise<any> {
    if (requireReady) await this.ensureStarted();
    else if (!this.proc?.stdin?.writable) throw new Error("pi stdin closed");
    const id = `r${++this.requestSeq}`;
    frame.id = id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi RPC timeout for ${String(frame.type)}; stderr tail:\n${this.stderrTail.join("\n")}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: v => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: e => {
          clearTimeout(timer);
          reject(e);
        },
      });
      if (!this.proc?.stdin?.writable) {
        this.pending.delete(id);
        reject(new Error("pi stdin closed"));
        return;
      }
      this.proc.stdin.write(JSON.stringify(frame) + "\n");
    });
  }

  /**
   * Run one turn to completion and return the answer. Concurrent calls are
   * serialized: each turn drives the single pi child to completion before
   * the next begins.
   */
  async turn(message: string): Promise<TurnResult> {
    const run = this.turnQueue.then(() => this.runTurn(message));
    this.turnQueue = run.catch(() => {});
    return run;
  }

  private async runTurn(message: string): Promise<TurnResult> {
    await this.ensureStarted();
    const events: RunnerEvent[] = [];
    let answerText = "";
    let failed = false;
    let failError: string | undefined;
    let settled = false;

    const onEvent = (event: RunnerEvent) => {
      if (settled) return;
      events.push(event);
      switch (event.type) {
        case "message_end": {
          const msg = event.message as any;
          if (msg?.role === "assistant") {
            const text = textOf(msg);
            if (text) answerText = text;
            const stopReason = msg.stopReason;
            if (stopReason === "error" || stopReason === "aborted") {
              failed = true;
              failError = stopReason === "aborted" ? "turn aborted" : "provider error";
            }
          }
          break;
        }
        case "agent_end": {
          const messages = (event.messages as any[]) ?? [];
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i]?.role === "assistant") {
              const text = textOf(messages[i]);
              if (text) {
                answerText = text;
                break;
              }
            }
          }
          break;
        }
        case "auto_retry_end": {
          if (event.success === false) {
            failed = true;
            failError = String(event.finalError ?? "auto retry failed");
          }
          break;
        }
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      this.eventListener = null;
      resolveNow({ text: answerText, events, failed, error: failError });
    };

    let resolveNow: (r: TurnResult) => void;
    const resultPromise = new Promise<TurnResult>(resolve => (resolveNow = resolve));
    this.eventListener = onEvent;

    // agent_settled is the authoritative completion: retries, overflow
    // recovery and compaction may continue after agent_end.
    const onSettle = (event: RunnerEvent) => {
      if (event.type === "agent_settled") finish();
    };
    this.eventListener = (event: RunnerEvent) => {
      onEvent(event);
      onSettle(event);
    };

    const res = await this.send({ type: "prompt", message }, 60_000);
    const disposition = res?.data?.disposition;
    if (disposition === "handled") {
      // An extension consumed the prompt without starting a run.
      finish();
      return resultPromise;
    }

    const timer = setTimeout(() => {
      if (!settled) {
        failed = true;
        failError = "turn timeout";
        finish();
      }
    }, TURN_TIMEOUT_MS);

    const result = await resultPromise;
    clearTimeout(timer);
    this.eventListener = null;
    return result;
  }

  /**
   * HarnessRunner.prepare: the session is pinned at spawn via --session-id,
   * so this verifies the child is up (respawning it if needed) and is
   * otherwise a no-op; kept for the server's warm-start overlap call.
   */
  async prepare(_contextId: string): Promise<void> {
    await this.ensureStarted();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.proc) {
      try {
        // Close stdin for an orderly shutdown; pi waits for pending work.
        this.proc.stdin!.end();
      } catch {}
      const proc = this.proc;
      setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
      }, 3000).unref?.();
      this.proc = null;
    }
  }
}

function textOf(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n");
  }
  return "";
}
