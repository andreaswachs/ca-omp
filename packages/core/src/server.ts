/**
 * The A2A gRPC server (lf.a2a.v1.A2AService).
 *
 * Mirrors the event protocol of kagent's Go helper (a2a-go v2 SDK +
 * kagent's settledExecutor wrapper):
 *
 *   SendMessage / SendStreamingMessage on a new task:
 *     1. Task(TASK_STATE_SUBMITTED)  [persisted via CreateTask]
 *     2. TaskStatusUpdateEvent(working) [persisted via UpdateTask]
 *     3. TaskArtifactUpdateEvent(s) [persisted]
 *     4. TaskStatusUpdateEvent(completed | failed) with the answer message [persisted]
 *     5. SettleTask (publishes the boundary)
 *
 * The gateway's blocking send reads the result back from its own database
 * (awaitBoundary), so every persisted task must end at a quiescent state and
 * be settled; the unary SendMessage additionally returns the final task.
 */
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { randomUUID } from "crypto";
import { join } from "path";
import { TaskStoreClient, taskToProto, type TaskWire } from "./taskstore";

/** Locate the monorepo's proto directory from core/src, whatever the
 *  runtime module layout (dev: <root>/packages/core/src; image: /app/packages/core/src). */
function protoDir(): string {
  const { existsSync } = require("fs");
  const { join } = require("path");
  let dir = import.meta.dir;
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, "proto");
    if (existsSync(join(candidate, "a2a.proto"))) return candidate;
    dir = join(dir, "..");
  }
  throw new Error("proto directory not found from " + import.meta.dir);
}


/**
 * The harness-agnostic runner interface every adapter package implements.
 * One instance serves the actor's single kagent session.
 */
export interface HarnessRunner {
  /** Start (or verify) the harness child; overlaps its boot with the
   *  task-store round trips when called before the working update. */
  prepare(sessionId: string): Promise<void>;
  /** Run one user turn to completion, serialized per runner. */
  turn(message: string): Promise<TurnResult>;
  dispose(): Promise<void> | void;
}

export interface TurnResult {
  /** Final assistant answer text. */
  text: string;
  /** Intermediate assistant/tool activity, in order. */
  events: Array<{ type: string; [key: string]: unknown }>;
  /** True when the turn ended in an error state. */
  failed: boolean;
  error?: string;
}

const TASK_STATE_SUBMITTED = 1;
const TASK_STATE_WORKING = 2;
const TASK_STATE_COMPLETED = 3;
const TASK_STATE_FAILED = 4;
const TASK_STATE_CANCELED = 5;

interface TurnHandle {
  cancel: () => void;
}

export class A2AServer {
  private server: grpc.Server;
  private tasks = new Map<string, TaskRecord>();
  private running = new Map<string, TurnHandle>();

  constructor(
    private port: number,
    private runner: HarnessRunner,
    private store: TaskStoreClient,
    private agentCard: any,
  ) {
    const def = protoLoader.loadSync(join(protoDir(), "a2a.proto"), {
      keepCase: true,
      longs: Number,
      enums: Number,
      defaults: true,
      oneofs: true,
      includeDirs: [protoDir()],
    });
    const pkg = grpc.loadPackageDefinition(def) as any;
    const service = pkg.lf?.a2a?.v1?.A2AService;
    if (!service) throw new Error("A2AService missing from a2a.proto");

    this.server = new grpc.Server({
      "grpc.max_send_message_length": 16 << 20,
      "grpc.max_receive_message_length": 16 << 20,
    });
    this.server.addService(service.service, {
      SendMessage: this.onSendMessage.bind(this),
      SendStreamingMessage: this.onSendStreamingMessage.bind(this),
      GetTask: this.onGetTask.bind(this),
      CancelTask: this.onCancelTask.bind(this),
      ListTasks: this.onListTasks.bind(this),
      SubscribeToTask: this.onSubscribeToTask.bind(this),
      GetExtendedAgentCard: (call: grpc.ServerUnaryCall<any, any>, cb: grpc.sendUnaryData<any>) => {
        cb(null, this.agentCard);
      },
    });
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.bindAsync(`0.0.0.0:${this.port}`, grpc.ServerCredentials.createInsecure(), (err, port) => {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  stop(): void {
    this.server.tryShutdown(() => {});
  }

  // ---------------------------------------------------------------- methods

  private async onSendMessage(call: grpc.ServerUnaryCall<any, any>, cb: grpc.sendUnaryData<any>): Promise<void> {
    try {
      // execute() returns the task record's wire form; keepCase: true means
      // the response must carry snake_case fields (taskToProto).
      const result = await this.execute(call.request, false, undefined, dispatchIdFromCall(call));
      cb(null, { task: taskToProto(result.task) });
    } catch (err) {
      cb(toGrpcError(err), undefined);
    }
  }

  private onSendStreamingMessage(call: grpc.ServerWritableStream<any, any>): void {
    void (async () => {
      try {
        await this.execute(call.request, true, event => {
          call.write(event);
        }, dispatchIdFromCall(call));
        call.end();
      } catch (err) {
        call.emit("error", toGrpcError(err));
        call.end();
      }
    })();
  }

  private async onGetTask(call: grpc.ServerUnaryCall<any, any>, cb: grpc.sendUnaryData<any>): Promise<void> {
    const id = call.request.id;
    const record = this.tasks.get(id);
    if (!record) {
      // Fall back to the task store so settled tasks remain readable.
      try {
        const stored = await this.store.getTask(id);
        if (!stored) return cb(notFoundError(`task ${id} not found`), undefined);
        return cb(null, taskToProto(stored.task));
      } catch (err) {
        return cb(toGrpcError(err), undefined);
      }
    }
    cb(null, taskToProto(record.task));
  }

  private async onListTasks(call: grpc.ServerUnaryCall<any, any>, cb: grpc.sendUnaryData<any>): Promise<void> {
    const contextId = call.request.context_id;
    const all = [...this.tasks.values()].map(r => r.task).filter(t => !contextId || t.contextId === contextId);
    cb(null, { tasks: all, next_page_token: "", page_size: all.length, total_size: all.length });
  }

  private async onCancelTask(call: grpc.ServerUnaryCall<any, any>, cb: grpc.sendUnaryData<any>): Promise<void> {
    const id = call.request.id;
    const record = this.tasks.get(id);
    if (!record) return cb(notFoundError(`task ${id} not found`), undefined);
    const running = this.running.get(id);
    if (running) running.cancel();
    try {
      const canceledStatus = taskStatus(TASK_STATE_CANCELED);
      record.task.status = canceledStatus;
      const canceled = statusUpdateEvent(id, record.task.contextId ?? "", canceledStatus);
      record.version = await this.store.updateTask(record.task, canceledToStreamResponse(canceled), record.version);
      await this.store.settleTask(id, record.version);
    } catch (err) {
      return cb(toGrpcError(err), undefined);
    }
    cb(null, taskToProto(record.task));
  }

  private onSubscribeToTask(call: grpc.ServerWritableStream<any, any>): void {
    const id = call.request.id;
    const record = this.tasks.get(id);
    if (!record) {
      call.emit("error", notFoundError(`task ${id} not found`));
      call.end();
      return;
    }
    if (isTerminal(record.task.status.state)) {
      call.emit("error", grpcError(9, `task ${id} is in a terminal state`)); // FAILED_PRECONDITION
      call.end();
      return;
    }
    // Live forwarding is handled by the streaming send; subscriptions see
    // snapshots on demand.
    call.write({ task: taskToProto(record.task) });
    call.end();
  }

  // ------------------------------------------------------------- execution

  /**
   * Runs one turn. `stream` selects the event protocol:
   *  - false: emit events into a transcript, return the final task
   *  - true:  forward each event to onEvent as it happens
   */
  private async execute(request: any, stream: boolean, onEvent?: (event: any) => void, dispatchId?: string): Promise<any> {
    const message = request.message;
    if (!message || !message.parts) throw invalidParamsError("message is required");

    // The kagent gateway stamps the session's ContextId onto the message, and
    // the task store requires task.ContextID == session.ContextID (== the
    // session ID in the actor's identity file). Trust the identity file over
    // the wire value: a mismatch means the send was routed to the wrong actor.
    const identitySessionId = this.store.getSessionId();
    const contextId = message.context_id || identitySessionId;
    if (message.context_id && message.context_id !== identitySessionId) {
      console.warn(`[server] message context_id ${message.context_id} != identity session ${identitySessionId}; using identity`);
    }
    const isNewTask = !message.task_id;
    const taskId = message.task_id || randomUUID();

    let record: TaskRecord;

    if (isNewTask) {
      // Create the task: submitted state with the inbound message as history.
      const task: TaskWire = {
        id: taskId,
        contextId,
        status: { state: TASK_STATE_SUBMITTED },
        artifacts: [],
        history: [normalizeMessage(message)],
      };
      record = { task, version: 0 };
      this.tasks.set(taskId, record);
      try {
        record.version = await this.store.createTask(task, dispatchId);
      } catch (err) {
        this.tasks.delete(taskId);
        throw err;
      }
    } else {
      const stored = this.tasks.get(message.task_id);
      if (!stored) throw notFoundError(`task ${message.task_id} not found`);
      if (isTerminal(stored.task.status.state)) {
        throw invalidParamsError(`task in a terminal state: ${stateName(stored.task.status.state)}`);
      }
      record = stored;
      // A new user message extends the history.
      record.task.history = [...(record.task.history ?? []), normalizeMessage(message)];
      record.version = await this.store.updateTask(record.task, { message: normalizeMessage(message) }, record.version);
    }

    // Working status before any side effect. The task's status and the event's
    // status must be proto-equal (the controller's taskTransition enforces it),
    // so build both from one object.
    //
    // Warm the harness child BEFORE the working update: a freshly
    // (re)spawned child otherwise pays its startup inside the turn's first
    // RPC. prepare() overlaps that startup with the task-store round trips
    // above. Harness-specific session mapping is the runner's business.
    await this.runner.prepare(contextId);

    const workingStatus = taskStatus(TASK_STATE_WORKING);
    record.task.status = workingStatus;
    const working = statusUpdateEvent(taskId, contextId, workingStatus);
    record.version = await this.store.updateTask(record.task, workingToStreamResponse(working), record.version);
    if (stream) onEvent?.(working);

    // Cancellation hook.
    let cancelled = false;
    const handle: TurnHandle = { cancel: () => (cancelled = true) };
    this.running.set(taskId, handle);

    let turnResult;
    try {
      // Child already warmed above; the turn runs to completion.
      turnResult = await this.runner.turn(extractPrompt(message));
      if (turnResult.failed) {
        const msg = agentMessage(`Task failed: ${turnResult.error ?? "unknown error"}`);
        const failedStatus = taskStatus(TASK_STATE_FAILED, msg);
        record.task.status = failedStatus;
        const failed = statusUpdateEvent(taskId, contextId, failedStatus);
        record.version = await this.store.updateTask(record.task, failedToStreamResponse(failed), record.version);
        if (stream) onEvent?.(failed);
        await this.store.settleTask(taskId, record.version);
        return { task: record.task };
      }
      if (cancelled) {
        const canceledStatus = taskStatus(TASK_STATE_CANCELED);
        record.task.status = canceledStatus;
        const canceled = statusUpdateEvent(taskId, contextId, canceledStatus);
        record.version = await this.store.updateTask(record.task, canceledToStreamResponse(canceled), record.version);
        if (stream) onEvent?.(canceled);
        await this.store.settleTask(taskId, record.version);
        return { task: record.task };
      }
    } catch (err) {
      const msg = agentMessage(String(err?.message ?? err));
      const failedStatus = taskStatus(TASK_STATE_FAILED, msg);
      record.task.status = failedStatus;
      const failed = statusUpdateEvent(taskId, contextId, failedStatus);
      try {
        record.version = await this.store.updateTask(record.task, failedToStreamResponse(failed), record.version);
        await this.store.settleTask(taskId, record.version);
      } catch (persistErr) {
        console.error("[server] failed to persist task failure", persistErr);
      }
      if (stream) {
        onEvent?.(failed);
        return { task: record.task };
      }
      throw err;
    } finally {
      this.running.delete(taskId);
    }

    // Artifacts: the answer as one artifact per turn (streamed as it becomes
    // available is left to a later iteration; correctness first).
    const answer = turnResult.text || "";
    if (answer) {
      const artifact = {
        artifact_id: randomUUID(),
        name: "response",
        parts: [{ text: answer }],
      };
      record.task.artifacts = [...(record.task.artifacts ?? []), artifact];
      const artifactUpdate = {
        task_id: taskId,
        context_id: contextId,
        artifact,
        // A new artifact (not yet in the stored task) must replace, not append:
        // the controller's applyTaskEvent rejects append for an unknown id.
        append: false,
        last_chunk: true,
      };
      record.version = await this.store.updateTask(record.task, { artifact_update: artifactUpdate }, record.version);
      if (stream) onEvent?.({ artifact_update: artifactUpdate });
    }

    // Terminal status with the answer as its message — the kagent CLI and UI
    // read the answer from task.status.message / artifacts.
    const finalMessage = answer ? agentMessage(answer) : undefined;
    const completedStatus = taskStatus(TASK_STATE_COMPLETED, finalMessage);
    record.task.status = completedStatus;
    const completed = statusUpdateEvent(taskId, contextId, completedStatus);
    record.version = await this.store.updateTask(record.task, completedToStreamResponse(completed), record.version);
    if (stream) onEvent?.(completed);

    // Settle: publish the boundary so the gateway's blocking read completes.
    await this.store.settleTask(taskId, record.version);

    return { task: record.task };
  }
}

interface TaskRecord {
  task: TaskWire;
  version: number;
}

// ------------------------------------------------------------------ helpers

function normalizeMessage(message: any): any {
  return {
    message_id: message.message_id || randomUUID(),
    role: message.role ?? 1,
    parts: message.parts ?? [],
    ...(message.metadata ? { metadata: message.metadata } : {}),
  };
}

/**
 * A task status object. The controller's taskTransition requires the event's
 * status to be proto-equal to the task's status, so the task and its update
 * event are built from one of these.
 */
function taskStatus(state: number, message?: any): any {
  const now = new Date();
  return {
    state,
    ...(message ? { message } : {}),
    // proto Timestamp: seconds since epoch + nanos within the second.
    timestamp: { seconds: Math.floor(now.getTime() / 1000), nanos: (now.getUTCMilliseconds() % 1000) * 1e6 },
  };
}

/** A TaskStatusUpdateEvent carrying the given status. */
function statusUpdateEvent(taskId: string, contextId: string, status: any): any {
  return {
    task_id: taskId,
    context_id: contextId,
    status,
  };
}

function agentMessage(text: string): any {
  return {
    message_id: randomUUID(),
    role: 2,
    parts: [{ text }],
  };
}

function extractPrompt(message: any): string {
  const parts = message.parts ?? [];
  const texts = parts.filter((p: any) => typeof p.text === "string").map((p: any) => p.text);
  return texts.join("\n") || (message.raw ? "[binary message]" : "");
}

/** The gateway attaches its dispatch fence as the x-kagent-dispatch-id header. */
function dispatchIdFromCall(call: any): string | undefined {
  const values = call.metadata?.get?.("x-kagent-dispatch-id");
  if (Array.isArray(values) && values.length > 0 && typeof values[0] === "string") {
    return values[0];
  }
  return undefined;
}

function workingToStreamResponse(ev: any): any {
  return { status_update: { ...ev } };
}
function failedToStreamResponse(ev: any): any {
  return { status_update: { ...ev } };
}
function canceledToStreamResponse(ev: any): any {
  return { status_update: { ...ev } };
}
function completedToStreamResponse(ev: any): any {
  return { status_update: { ...ev } };
}

function isTerminal(state?: number): boolean {
  return state === TASK_STATE_COMPLETED || state === TASK_STATE_FAILED || state === TASK_STATE_CANCELED;
}

function stateName(state?: number): string {
  return ["unspecified", "submitted", "working", "completed", "failed", "canceled", "input-required", "rejected", "auth-required"][state ?? 0];
}

function grpcError(code: number, message: string): Error {
  const err = new Error(message) as any;
  err.code = code;
  err.details = message;
  err.metadata = new grpc.Metadata();
  return err;
}

function notFoundError(message: string): Error {
  return grpcError(5, message); // NOT_FOUND
}

function invalidParamsError(message: string): Error {
  return grpcError(3, message); // INVALID_ARGUMENT
}

/** Map errors to gRPC status with the a2a-go error-info reason. */
function toGrpcError(err: any): Error {
  // grpc-js treats an error with a numeric .code as a status error.
  if (err && typeof err.code === "number" && err.details !== undefined) return err;
  const message = String(err?.message ?? err);
  return grpcError(13, message); // INTERNAL
}