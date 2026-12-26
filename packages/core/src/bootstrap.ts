/**
 * Fetches and verifies the kagent revision bootstrap bundle.
 *
 * Mirrors kagent's Go/Python helpers: read the KAGENT_BOOTSTRAP_JSON
 * descriptor, restore /data/kagent/bootstrap/bundle.pb when it matches the
 * pinned revision, otherwise call BootstrapService.GetBootstrapConfig over
 * gRPC at the control plane URL, verify the SHA-256 digest, and write the
 * two documents to /config.
 */
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "fs";
import { dirname, join } from "path";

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


export interface BootstrapDescriptor {
  format_version: number;
  control_plane_url: string;
  revision: string;
  sha256: string;
}

export interface BootstrapBundle {
  formatVersion: number;
  revision: string;
  configJson: Uint8Array;
  agentCardJson: Uint8Array;
  sha256: string;
}

const BUNDLE_DIR = "/data/kagent/bootstrap";
const BUNDLE_PATH = join(BUNDLE_DIR, "bundle.pb");
const MAX_BUNDLE_BYTES = 256 * 1024 + 1024;

function loadBootstrapProto(): grpc.LoadObjectDefinition {
  // a2a.proto's package is referenced by task_store.proto; both share the
  // proto directory. bootstrap.proto is standalone.
  const def = protoLoader.loadSync(join(protoDir(), "bootstrap.proto"), {
    keepCase: true,
    longs: Number,
    enums: Number,
    defaults: true,
    oneofs: true,
    includeDirs: [protoDir()],
  });
  return grpc.loadPackageDefinition(def) as unknown as grpc.LoadObjectDefinition;
}

/** SHA-256 over the wire-format field order of BootstrapBundle:
 *  version (fixed32), then length-prefixed revision, config, card, per
 *  kagent's go/api/bootstrap/bundle.go digest algorithm:
 *  big-endian u32 version, then u64-length + bytes of each of
 *  revision/config_json/agent_card_json. */
export function computeDigest(formatVersion: number, revision: string, configJson: Uint8Array, agentCardJson: Uint8Array): string {
  const h = createHash("sha256");
  const versionBuf = Buffer.alloc(4);
  versionBuf.writeUInt32BE(formatVersion, 0);
  h.update(versionBuf);
  for (const field of [Buffer.from(revision, "utf8"), configJson, agentCardJson]) {
    const lenBuf = Buffer.alloc(8);
    lenBuf.writeBigUInt64BE(BigInt(field.length), 0);
    h.update(lenBuf);
    h.update(field);
  }
  return h.digest("hex");
}

function readDurableBundle(): BootstrapBundle | undefined {
  try {
    if (!existsSync(BUNDLE_PATH)) return undefined;
    const stat = require("fs").lstatSync(BUNDLE_PATH);
    if (!stat.isFile() || stat.size > MAX_BUNDLE_BYTES) return undefined;
    const raw = readFileSync(BUNDLE_PATH);
    // The bundle is a proto message; parse with the generated descriptor.
    const def = loadBootstrapProto() as any;
    const kagentPkg = def.kagent?.runtime?.v1 ?? def;
    // We only need field extraction; decode manually via protoLoader's runtime.
    // Simpler: use the raw bytes and let the caller verify via digest on fields.
    const { BootstrapBundle: BB } = decodeBundleRaw(raw);
    return BB;
  } catch (e) {
    log(`durable bundle read failed: ${e}`);
    return undefined;
  }
}

function decodeBundleRaw(raw: Buffer): { BootstrapBundle: BootstrapBundle } {
  // Minimal protobuf decode for BootstrapBundle:
  //   1: varint format_version, 2: string revision, 3: bytes config_json,
  //   4: bytes agent_card_json, 5: string sha256
  let pos = 0;
  let formatVersion = 0;
  let revision = "";
  let configJson = new Uint8Array(0);
  let agentCardJson = new Uint8Array(0);
  let sha256 = "";
  while (pos < raw.length) {
    let tag = 0;
    let shift = 0;
    for (;;) {
      const b = raw[pos++];
      tag |= (b & 0x7f) << shift;
      shift += 7;
      if ((b & 0x80) === 0) break;
    }
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      let value = 0n;
      let vshift = 0n;
      for (;;) {
        const b = raw[pos++];
        value |= BigInt(b & 0x7f) << vshift;
        vshift += 7n;
        if ((b & 0x80) === 0) break;
      }
      if (field === 1) formatVersion = Number(value);
    } else if (wire === 2) {
      let len = 0;
      let lshift = 0;
      for (;;) {
        const b = raw[pos++];
        len |= (b & 0x7f) << lshift;
        lshift += 7;
        if ((b & 0x80) === 0) break;
      }
      const bytes = raw.subarray(pos, pos + len);
      pos += len;
      if (field === 2) revision = bytes.toString("utf8");
      else if (field === 3) configJson = new Uint8Array(bytes);
      else if (field === 4) agentCardJson = new Uint8Array(bytes);
      else if (field === 5) sha256 = bytes.toString("utf8");
    } else {
      throw new Error(`unsupported wire type ${wire} for field ${field}`);
    }
  }
  return {
    BootstrapBundle: { formatVersion, revision, configJson, agentCardJson, sha256 },
  };
}

function saveBundle(bundle: BootstrapBundle): void {
  mkdirSync(BUNDLE_DIR, { recursive: true, mode: 0o700 });
  // Re-encode the bundle in proto wire format for the durable snapshot.
  const parts: Buffer[] = [];
  const pushVarintField = (field: number, value: number | bigint) => {
    parts.push(Buffer.from([field << 3]));
    let v = BigInt(value);
    for (;;) {
      const b = Number(v & 0x7fn);
      v >>= 7n;
      if (v === 0n) {
        parts.push(Buffer.from([b]));
        break;
      } else {
        parts.push(Buffer.from([b | 0x80]));
      }
    }
  };
  const pushBytesField = (field: number, value: Uint8Array) => {
    parts.push(Buffer.from([(field << 3) | 2]));
    let len = value.length;
    for (;;) {
      const b = len & 0x7f;
      len >>>= 7;
      if (len === 0) {
        parts.push(Buffer.from([b]));
        break;
      } else {
        parts.push(Buffer.from([b | 0x80]));
      }
    }
    parts.push(Buffer.from(value));
  };
  pushVarintField(1, bundle.formatVersion);
  pushBytesField(2, Buffer.from(bundle.revision, "utf8"));
  pushBytesField(3, bundle.configJson);
  pushBytesField(4, bundle.agentCardJson);
  pushBytesField(5, Buffer.from(bundle.sha256, "utf8"));
  const tmp = join(BUNDLE_DIR, `.bundle-${process.pid}`);
  writeFileSync(tmp, Buffer.concat(parts), { mode: 0o600 });
  renameSyncSafe(tmp, BUNDLE_PATH);
}

function renameSyncSafe(from: string, to: string): void {
  require("fs").renameSync(from, to);
  try {
    chmodSync(to, 0o600);
  } catch {}
}

function fetchBundleOnce(descriptor: BootstrapDescriptor): Promise<BootstrapBundle> {
  return new Promise((resolve, reject) => {
    const def = loadBootstrapProto() as any;
    const kagent = def.kagent?.runtime?.v1;
    if (!kagent?.BootstrapService) return reject(new Error("bootstrap service not in proto"));
    const url = descriptor.control_plane_url;
    if (!url) return reject(new Error("bootstrap descriptor has no control_plane_url"));
    const target = url.replace(/^https?:\/\//, "");
    const client = new kagent.BootstrapService(target, grpc.credentials.createInsecure());
    // The egress gateway replaces this placeholder with the Actor's JWT
    // (audience kagent-bootstrap) on the way to the controller. Without the
    // header the gateway forwards the request unauthenticated.
    const md = new grpc.Metadata();
    md.set("authorization", "Bearer placeholder");
    client.GetBootstrapConfig(
      {},
      md,
      { deadline: Date.now() + 20_000 },
      (err: grpc.ServiceError | null, res: any) => {
        if (err) return reject(err);
        const b = res.bundle;
        // proto3 JSON uses the proto's snake_case field names (keepCase).
        resolve({
          formatVersion: Number(b.format_version ?? 0),
          revision: b.revision ?? "",
          configJson: b.config_json ?? new Uint8Array(0),
          agentCardJson: b.agent_card_json ?? new Uint8Array(0),
          sha256: b.sha256 ?? "",
        });
      },
    );
  });
}

/**
 * Fetch with retries: the gVisor sandbox network and the egress gateway can
 * take a moment to come up, and transient DNS/connection failures are common
 * on the first attempt after actor start.
 */
async function fetchBundle(descriptor: BootstrapDescriptor, attempts = 10): Promise<BootstrapBundle> {
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetchBundleOnce(descriptor);
    } catch (err) {
      lastErr = err;
      const code = (err as any)?.code;
      log(`fetch attempt ${i}/${attempts} failed: code=${code} ${String((err as any)?.message).slice(0, 120)}`);
      if (i < attempts) await new Promise(r => setTimeout(r, Math.min(1000 * 2 ** (i - 1), 8000)));
    }
  }
  throw lastErr;
}

function log(msg: string): void {
  console.log(`[bootstrap] ${msg}`);
}

/**
 * Materializes /config/config.json and /config/agent-card.json from the
 * pinned bootstrap bundle. Falls back to an opaque agent when the descriptor
 * is absent (plain `bun run` during development).
 */
export async function materializeFromBootstrap(configDir: string): Promise<BootstrapBundle | undefined> {
  const descriptorRaw = process.env.KAGENT_BOOTSTRAP_JSON;
  const caFile = process.env.SSL_CERT_FILE;
  if (!descriptorRaw) {
    // Development mode: read the files if they exist, nothing to fetch.
    log("KAGENT_BOOTSTRAP_JSON not set; running opaque");
    return undefined;
  }
  let descriptor: BootstrapDescriptor;
  try {
    descriptor = JSON.parse(descriptorRaw);
  } catch (e) {
    throw new Error(`decode bootstrap descriptor: ${e}`);
  }

  // Restore from the durable volume when it pins this revision.
  const existing = readDurableBundle();
  if (existing) {
    const digest = computeDigest(existing.formatVersion, existing.revision, existing.configJson, existing.agentCardJson);
    if (existing.revision === descriptor.revision && (existing.sha256 === descriptor.sha256 || digest === descriptor.sha256)) {
      writeConfigFiles(configDir, existing);
      return existing;
    }
    // A stale or tampered bundle: fall through to a fetch, but never
    // silently overwrite a durable bundle with a different revision unless
    // the descriptor says so. kagent's helper replaces other revisions.
    log(`durable bundle mismatch (revision=${existing.revision} want=${descriptor.revision}); fetching`);
  }

  const bundle = await fetchBundle(descriptor);
  log(`fetched bundle: revision=${bundle.revision.slice(0, 16)} config=${bundle.configJson.length}B card=${bundle.agentCardJson.length}B sha=${bundle.sha256.slice(0, 16)}`);
  if (bundle.revision !== descriptor.revision) {
    throw new Error(`bootstrap bundle revision ${bundle.revision} does not match descriptor ${descriptor.revision}`);
  }
  const digest = computeDigest(bundle.formatVersion, bundle.revision, bundle.configJson, bundle.agentCardJson);
  if (digest !== descriptor.sha256 || bundle.sha256 !== descriptor.sha256) {
    throw new Error(`bootstrap bundle digest ${digest} does not match descriptor ${descriptor.sha256}`);
  }
  saveBundle(bundle);
  writeConfigFiles(configDir, bundle);
  return bundle;
}

function writeConfigFiles(configDir: string, bundle: BootstrapBundle): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), bundle.configJson, { mode: 0o600 });
  writeFileSync(join(configDir, "agent-card.json"), bundle.agentCardJson, { mode: 0o600 });
}