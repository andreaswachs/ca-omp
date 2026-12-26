/**
 * kagent.runtime.v1.TaskStoreService client.
 *
 * The BYO runtime must persist every task transition to the controller's
 * private task store: the A2A gateway reads send results back from its own
 * database (awaitBoundary -> GetSettledSessionTask), and the runtime identity
 * at /run/kagent/identity/name carries the session UUID. Calls authenticate
 * with the "Bearer placeholder" authorization header — Agent Substrate's
 * egress proxy replaces it with the Actor's JWT on the way to the controller.
 */
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { readFileSync, existsSync } from "fs";
import { join } from "path";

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


const IDENTITY_PATH = process.env.KAGENT_IDENTITY_PATH ?? "/run/kagent/identity/name";
const MAX_MESSAGE_BYTES = 16 << 20;

export interface TaskWire {
  id?: string;
  contextId?: string;
  status?: { state?: number; message?: any; timestamp?: any };
  artifacts?: any[];
  history?: any[];
  metadata?: Record<string, any>;
}

export class TaskStoreClient {
  private client: any;
  private sessionId: string;

  constructor(controlPlaneUrl: string) {
    // grpc-js wants host:port; kagent delivers an http:// URL.
    const target = controlPlaneUrl.replace(/^https?:\/\//, "");
    const def = protoLoader.loadSync(join(protoDir(), "task_store.proto"), {
      keepCase: true,
      longs: Number,
      enums: Number,
      defaults: true,
      oneofs: true,
      includeDirs: [protoDir()],
    });
    const pkg = grpc.loadPackageDefinition(def) as any;
    const service = pkg.kagent?.runtime?.v1?.TaskStoreService;
    if (!service) throw new Error("TaskStoreService missing from task_store.proto");
    this.client = new service(target, grpc.credentials.createInsecure(), {
      "grpc.max_send_message_length": MAX_MESSAGE_BYTES,
      "grpc.max_receive_message_length": MAX_MESSAGE_BYTES,
    });
    const raw = readFileSync(IDENTITY_PATH, "utf8").trim();
    const id = raw.startsWith("session-") ? raw.slice("session-".length) : raw;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new Error(`invalid runtime session identity: ${raw}`);
    }
    this.sessionId = id;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  private metadata(): grpc.Metadata {
    const md = new grpc.Metadata();
    // Substrate's egress proxy replaces this placeholder with the Actor JWT.
    md.set("authorization", "Bearer placeholder");
    return md;
  }

  private call(method: string, request: any, deadlineMs = 30_000): Promise<any> {
    return new Promise((resolve, reject) => {
      this.client[method](request, this.metadata(), { deadline: Date.now() + deadlineMs }, (err: grpc.ServiceError | null, res: any) => {
        if (err) return reject(err);
        resolve(res);
      });
    });
  }

  /** Persist a new task; returns its committed version. */
  async createTask(task: TaskWire, dispatchId?: string): Promise<number> {
    const req: any = { session_id: this.sessionId, task: taskToProto(task) };
    if (dispatchId) req.dispatch_id = dispatchId;
    const res = await this.call("CreateTask", req);
    return toNumber(res.version);
  }

  /** Persist a task transition; returns the new committed version. */
  async updateTask(task: TaskWire, event: any, expectedVersion: number, dispatchId?: string): Promise<number> {
    const req: any = {
      session_id: this.sessionId,
      task: taskToProto(task),
      expected_version: expectedVersion,
      event: event ?? null,
    };
    if (dispatchId) req.dispatch_id = dispatchId;
    const res = await this.call("UpdateTask", req);
    return toNumber(res.version);
  }

  async getTask(taskId: string): Promise<{ task: TaskWire; version: number } | undefined> {
    const res = await this.call("GetTask", { session_id: this.sessionId, task_id: taskId });
    if (!res.stored?.task) return undefined;
    return { task: res.stored.task, version: toNumber(res.stored.version) };
  }

  /** Acknowledge the settled version so the controller publishes it. */
  async settleTask(taskId: string, version: number): Promise<void> {
    await this.call("SettleTask", { session_id: this.sessionId, task_id: taskId, version });
  }
}

function toNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") return Number(v);
  return 0;
}

/**
 * Convert an internal task shape to the proto JSON (proto3 JSON mapping)
 * shape grpc-js/proto-loader expects. Timestamps are ISO strings.
 */
export function taskToProto(task: TaskWire): any {
  const out: any = {};
  if (task.id) out.id = task.id;
  if (task.contextId) out.context_id = task.contextId;
  if (task.status) {
    const st: any = {};
    if (task.status.state !== undefined) st.state = task.status.state;
    if (task.status.message) st.message = task.status.message;
    if (task.status.timestamp) st.timestamp = task.status.timestamp;
    out.status = st;
  }
  if (task.artifacts?.length) out.artifacts = task.artifacts;
  if (task.history?.length) out.history = task.history;
  if (task.metadata) out.metadata = task.metadata;
  return out;
}

/** Convert a proto JSON message/streamResponse/event into our internal shape. */
export function taskFromProto(task: any): TaskWire {
  if (!task) return {};
  return {
    id: task.id,
    contextId: task.contextId ?? task.context_id,
    status: task.status,
    artifacts: task.artifacts ?? [],
    history: task.history ?? [],
    metadata: task.metadata,
  };
}

/** Build a StreamResponse proto-JSON payload for an event. */
export function eventToProtoStreamResponse(event: any): any {
  if (!event) return null;
  if (event.status_update) return { status_update: event.status_update };
  if (event.artifact_update) return { artifact_update: event.artifact_update };
  if (event.task) return { task: event.task };
  if (event.message) return { message: event.message };
  return null;
}