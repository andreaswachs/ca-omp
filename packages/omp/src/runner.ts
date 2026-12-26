/**
 * The omp session runner.
 *
 * One long-lived `omp --mode rpc` child process serves every A2A task. Each
 * kagent conversation (A2A context_id) maps to one omp session; the adapter
 * names it deterministically from the context_id UUID so restarts and actor
 * resumes reattach to the same transcript. The kagent session identity file
 * (/run/kagent/identity/name) selects the omp agent directory on /data so
 * sessions, credentials and caches survive snapshot/resume.
 */
import { spawn } from "child_process";
import { createInterface } from "readline";
import { mkdirSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { ompSessionIdForContext } from "./sessions";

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

const OMP_CLI = process.env.OMP_CLI ?? "/usr/local/bin/omp";
const TURN_TIMEOUT_MS = Number(process.env.OMP_TURN_TIMEOUT_MS ?? 15 * 60 * 1000);
const READY_TIMEOUT_MS = Number(process.env.OMP_READY_TIMEOUT_MS ?? 60_000);

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

export class OmpRunner {
  private proc: ReturnType<typeof spawn> | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;
  private pending = new Map<string, Pending>();
  private requestSeq = 0;
  private ready = false;
  /**
   * Serializes turns. The runner owns one omp child, so a second turn's
   * prompt must not interleave with the first — concurrent A2A sends would
   * otherwise double-drive the same child (duplicate startups, mixed
   * transcripts). Turns queue; each still gets its own session attach.
   */
  private turnQueue: Promise<unknown> = Promise.resolve();
  private readyWaiters: Array<() => void> = [];
  private stderrTail: string[] = [];
  private eventListener: ((event: RunnerEvent) => void) | null = null;
  private sessionListener: ((event: RunnerEvent) => void) | null = null;
  private starting: Promise<void> | null = null;
  private disposed = false;
  private firstFrameSeen = false;
  private turnDiagnostics = process.env.OMP_DIAGNOSTICS === "1";

  constructor(private opts: { agentDir: string; env?: Record<string, string>; cwd?: string; model?: string }) {}

  onEvent(listener: (event: RunnerEvent) => void): void {
    this.eventListener = listener;
  }

  onSessionEvent(listener: (event: RunnerEvent) => void): void {
    this.sessionListener = listener;
  }

  isReady(): boolean {
    return this.ready;
  }

  /** Start the omp RPC process if not already running; waits for `ready`. */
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

  /**
   * Wait for the ready frame. Unlike ensureStarted this never triggers a
   * spawn, so a concurrent caller cannot cancel the startup by aborting its
   * own wait; it only observes an already-in-flight start.
   */
  private async waitReady(): Promise<void> {
    if (this.ready) return;
    await new Promise<void>(resolve => this.readyWaiters.push(resolve));
  }

  private async start(): Promise<void> {
    mkdirSync(this.opts.agentDir, { recursive: true });
    if (this.opts.cwd) mkdirSync(this.opts.cwd, { recursive: true });
    const args = ["--mode", "rpc", "--no-ui"];
    if (this.opts.cwd) args.push("--cwd", this.opts.cwd);
    // Set the model at launch: the set_model RPC hangs in omp's model-registry
    // background refresh inside the sandbox, so select the model up front.
    if (this.opts.model) args.push("--model", this.opts.model);
    const env: Record<string, string> = {
      ...process.env,
      ...this.opts.env,
      // omp's headless runs should not spend model calls on titles.
      PI_NO_TITLE: "1",
    };
    if (this.opts.cwd) env.PI_CODING_AGENT_DIR = this.opts.agentDir;
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(OMP_CLI, args, {
        cwd: this.opts.cwd ?? "/",
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      throw new Error(`failed to spawn ${OMP_CLI}: ${err}`);
    }
    this.proc = proc;
    this.ready = false;
    let readyReject: (() => void) | undefined;
    const readyError = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`omp did not become ready; stderr tail:\n${this.stderrTail.join("\n")}`)), READY_TIMEOUT_MS);
      timer.unref?.();
      readyReject = () => clearTimeout(timer);
    });

    const rl = createInterface({ input: proc.stdout });
    this.rl = rl;
    rl.on("line", line => this.handleLine(line));
    proc.stderr.on("data", chunk => {
      const text = String(chunk);
      this.stderrTail.push(text);
      if (this.stderrTail.length > 40) this.stderrTail.shift();
      process.stderr.write(`[omp] ${text}`);
    });
    proc.on("error", err => this.handleExit(err));
    proc.on("exit", (code, signal) => this.handleExit(new Error(`omp exited code=${code} signal=${signal}`)));

    await Promise.race([
      new Promise<void>(resolve => this.readyWaiters.push(resolve)),
      readyError,
    ]);
    readyReject?.();
  }

  private handleExit(err: Error): void {
    if (this.disposed) return;
    this.ready = false;
    this.proc = null;
    this.rl = null;
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    if (!this.firstFrameSeen) {
      this.firstFrameSeen = true;
      console.log(`[omp] first stdout frame: ${line.slice(0, 200)}`);
    }
    if (this.turnDiagnostics) {
      console.log(`[omp] frame: ${line.slice(0, 300)}`);
    }
    let frame: any;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (frame.type === "ready") {
      this.ready = true;
      for (const w of this.readyWaiters) w();
      this.readyWaiters = [];
      void this.negotiate();
      return;
    }
    if (frame.type === "rpc_chunk") {
      // v2 chunked frames: reassemble.
      this.handleChunk(frame);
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
    if (frame.type === "prompt_result") {
      // The prompt completion frame carries the final outcome. agent_end (which
      // carries the messages) precedes it within the same stretch, so the
      // answer is already captured when this arrives.
      this.sessionListener?.({ type: "prompt_result", ...frame });
      return;
    }
    if (frame.type === "agent_event" || isAgentEvent(frame)) {
      this.eventListener?.(frame);
    }
    if (isSessionEvent(frame)) {
      this.sessionListener?.(frame);
    }
    // Other frames (message_update, tool events, etc.) are agent events too.
    if (isAgentEvent(frame)) this.eventListener?.(frame);
  }

  private chunks = new Map<string, { count: number; received: Map<number, string> }>();

  private handleChunk(frame: any): void {
    let entry = this.chunks.get(frame.chunkId);
    if (!entry) {
      entry = { count: frame.count, received: new Map() };
      this.chunks.set(frame.chunkId, entry);
    }
    entry.received.set(frame.index, frame.data);
    if (entry.received.size >= entry.count) {
      const json = Buffer.from([...entry.received.entries()].sort((a, b) => a[0] - b[0]).map(([, d]) => d).join(""), "base64").toString("utf8");
      this.chunks.delete(frame.chunkId);
      try {
        this.handleLine(json);
      } catch {}
    }
  }

  private async negotiate(): Promise<void> {
    try {
      await this.send({ type: "negotiate_protocol", protocolVersion: 2 }, 10_000);
    } catch {
      // v1 fallback is fine.
    }
  }

  private async send(frame: Record<string, unknown>, timeoutMs = 30_000): Promise<any> {
    await this.ensureStarted();
    const id = `r${++this.requestSeq}`;
    frame.id = id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`omp RPC timeout for ${String(frame.type)}; stderr tail:\n${this.stderrTail.join("\n")}`));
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
      if (!this.proc?.stdin.writable) {
        this.pending.delete(id);
        reject(new Error("omp stdin closed"));
        return;
      }
      this.proc.stdin.write(JSON.stringify(frame) + "\n");
    });
  }

  /**
   * Run one turn to completion and return the answer. Concurrent calls are
   * serialized: each turn drives the single omp child to completion before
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
          }
          break;
        }
        case "agent_end": {
          const messages = (event.messages as any[]) ?? [];
          // The final assistant message of the run is the answer.
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i]?.role === "assistant") {
              const text = textOf(messages[i]);
              if (text) {
                answerText = text;
                break;
              }
            }
          }
          const stopReason = lastAssistantStopReason(messages);
          if (stopReason === "error" || stopReason === "aborted") {
            failed = true;
            failError = stopReason === "aborted" ? "turn aborted" : "provider error";
          }
          break;
        }
        case "notice": {
          if (event.level === "error") {
            failed = true;
            failError = String(event.message ?? "error notice");
          }
          break;
        }
      }
    };

    const onSessionEvent = (event: RunnerEvent) => {
      if (settled) return;
      // prompt_result is the authoritative completion signal: it is written
      // after the response for the prompt's id, and agent_end (which carries
      // the messages) precedes it within the same stretch.
      if (event.type === "prompt_result") {
        finish();
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      this.eventListener = null;
      this.sessionListener = null;
      resolveNow({ text: answerText, events, failed, error: failError });
    };

    let resolveNow: (r: TurnResult) => void;
    const resultPromise = new Promise<TurnResult>(resolve => (resolveNow = resolve));
    this.eventListener = onEvent;
    this.sessionListener = onSessionEvent;

    // Prompt completes via prompt_result; agent_end carries the message.
    await this.send({ type: "prompt", message }, 60_000);
    // Wait for the result with a global turn timeout.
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
    this.sessionListener = null;
    return result;
  }

  /**
   * HarnessRunner.prepare: attach to the omp session for the given A2A
   * context. Creates it when no saved session carries the id (a fresh
   * kagent conversation), or switches to the saved transcript (a resumed/
   * restarted actor, or a follow-up message).
   */
  async prepare(contextId: string): Promise<void> {
    await this.ensureStarted();
    const sessionId = ompSessionIdForContext(contextId);
    try {
      const res = await this.send({ type: "new_session", sessionId }, 30_000);
      if (res?.success) return;
    } catch {
      // "already in use" or similar: the session exists on disk — switch.
    }
    const sw = await this.send({ type: "switch_session", sessionId }, 30_000);
    if (!sw?.success) throw new Error(`switch_session failed: ${sw?.error ?? "unknown"}`);
  }

  /** Select the model for subsequent turns (provider/modelId). */
  async setModel(provider: string, modelId: string): Promise<void> {
    await this.ensureStarted();
    const res = await this.send({ type: "set_model", provider, modelId }, 30_000);
    if (!res?.success) throw new Error(`set_model failed: ${res?.error ?? "unknown"}`);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.proc) {
      try {
        this.proc.stdin.end();
      } catch {}
      this.proc = null;
    }
  }
}

function isAgentEvent(frame: any): boolean {
  return typeof frame.type === "string" && (
    frame.type === "agent_start" || frame.type === "agent_end" ||
    frame.type === "turn_start" || frame.type === "turn_end" ||
    frame.type === "message_start" || frame.type === "message_update" || frame.type === "message_end" ||
    frame.type === "tool_execution_start" || frame.type === "tool_execution_update" ||
    frame.type === "tool_execution_end" || frame.type === "tool_stream_update"
  );
}

function isSessionEvent(frame: any): boolean {
  return frame.type === "session_settled" || frame.type === "agent_pause";
}

function lastAssistantStopReason(messages: any[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return messages[i].stopReason;
  }
  return undefined;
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