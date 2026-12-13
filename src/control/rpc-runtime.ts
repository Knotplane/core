import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { AgentClient } from "./agent-client.ts";
import type { ServiceRow, Store } from "./store.ts";

/**
 * Runtime-only shape. The public declaration is validated by service-spec
 * before it reaches a revision; this second, deliberately narrow view keeps
 * secret issuance fail-closed when reading an older or damaged revision.
 */
type RpcMethod = {
  input: unknown[];
  output: unknown;
  timeoutMs?: number;
  maxConcurrent?: number;
  mutation?: boolean;
  idempotency?: "required";
  routing?: string[];
};

type RpcProvider = {
  port: number;
  versions: Record<string, Record<string, RpcMethod>>;
};

type RpcBinding = {
  service: string;
  version: string;
  methods: string[];
};

type RpcSpec = {
  rpc?: RpcProvider;
  rpcBindings?: Record<string, RpcBinding>;
  variables?: Record<string, string>;
};

type RpcService = {
  id: string;
  environmentId: string;
  name: string;
  spec: RpcSpec;
};

type RpcGrant = {
  caller: string;
  alias: string;
  version: string;
  method: string;
  key: string;
};

export type RpcUsageItem = {
  caller: string;
  target: string;
  version: string;
  method: string;
  outcome: "ok" | "denied" | "invalid_input" | "invalid_output" | "timeout" | "saturated" | "unavailable" | "error" | "partial";
  count: number;
  durationMs: number;
};

const serviceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const aliasName = /^[A-Z][A-Z0-9_]{0,62}$/;
const versionName = /^v[1-9][0-9]{0,5}$/;
const methodName = /^[a-z][A-Za-z0-9_]{0,62}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const outcomes = new Set<RpcUsageItem["outcome"]>([
  "ok", "denied", "invalid_input", "invalid_output", "timeout", "saturated", "unavailable", "error", "partial",
]);
const reservedMethods = new Set([
  "then", "constructor", "prototype", "toString", "valueOf", "shard", "route", "broadcast", "withIdempotencyKey",
]);
const secretTable = "rpc_runtime_secrets";
const collectorLastRun = new WeakMap<object, number>();

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function rpcSpec(service: RpcService | ServiceRow): RpcSpec {
  return service.spec as unknown as RpcSpec;
}

function cloneMethod(method: RpcMethod): RpcMethod {
  return JSON.parse(JSON.stringify(method)) as RpcMethod;
}

function validMethod(method: unknown): method is RpcMethod {
  const value = record(method);
  return Boolean(value && Array.isArray(value.input) && "output" in value);
}

function ensureTables(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS ${secretTable} (
      environment_id TEXT PRIMARY KEY REFERENCES environments(id) ON DELETE CASCADE,
      encrypted_root TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rpc_audit_events (
      id TEXT PRIMARY KEY,
      receiver_service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      caller TEXT NOT NULL,
      target TEXT NOT NULL,
      version TEXT NOT NULL,
      method TEXT NOT NULL,
      outcome TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      occurred_at INTEGER NOT NULL,
      ingested_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rpc_audit_usage ON rpc_audit_events(receiver_service_id, caller, target, version, method, outcome);
  `);
}

/** A durable, Vault-encrypted per-environment root. It is never injected. */
function environmentRoot(store: Store, environmentId: string): Buffer {
  ensureTables(store);
  const existing = store.db.prepare(
    `SELECT encrypted_root FROM ${secretTable} WHERE environment_id = ?`,
  ).get(environmentId) as { encrypted_root: string } | undefined;
  if (existing) return decodeRoot(store, existing.encrypted_root);

  const encrypted = store.vault.encrypt({ root: randomBytes(32).toString("base64url") });
  store.db.prepare(
    `INSERT OR IGNORE INTO ${secretTable}(environment_id, encrypted_root, created_at) VALUES (?, ?, ?)`,
  ).run(environmentId, encrypted, Date.now());
  const saved = store.db.prepare(
    `SELECT encrypted_root FROM ${secretTable} WHERE environment_id = ?`,
  ).get(environmentId) as { encrypted_root: string } | undefined;
  if (!saved) throw new Error("RPC credentials are unavailable");
  return decodeRoot(store, saved.encrypted_root);
}

function decodeRoot(store: Store, encrypted: string): Buffer {
  const decrypted = store.vault.decrypt<{ root?: unknown }>(encrypted);
  if (typeof decrypted.root !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(decrypted.root))
    throw new Error("RPC credentials are unavailable");
  const root = Buffer.from(decrypted.root, "base64url");
  if (root.byteLength !== 32) throw new Error("RPC credentials are unavailable");
  return root;
}

function derive(root: Buffer, purpose: string, ...parts: string[]): string {
  return createHmac("sha256", root)
    .update(`knotplane-rpc-v1\u0000${purpose}\u0000${parts.join("\u0000")}`, "utf8")
    .digest("base64url");
}

function auditKey(store: Store, environmentId: string, serviceId: string): string {
  return derive(environmentRoot(store, environmentId), "audit", environmentId, serviceId);
}

function callKey(
  store: Store,
  environmentId: string,
  callerId: string,
  receiverId: string,
  version: string,
  alias: string,
  method: string,
): string {
  return derive(
    environmentRoot(store, environmentId),
    "call",
    environmentId,
    callerId,
    receiverId,
    version,
    alias,
    method,
  );
}

function servicesInEnvironment(store: Store, environmentId: string): RpcService[] {
  const rows = store.db.prepare(
    `SELECT s.id, s.environment_id, s.name, r.spec_json
     FROM services s JOIN revisions r ON r.id = s.revision_id
     WHERE s.environment_id = ?`,
  ).all(environmentId) as Array<{ id: string; environment_id: string; name: string; spec_json: string }>;
  return rows.flatMap((row) => {
    try {
      const parsed = JSON.parse(row.spec_json);
      if (!record(parsed)) return [];
      return [{ id: row.id, environmentId: row.environment_id, name: row.name, spec: parsed as RpcSpec }];
    } catch {
      return [];
    }
  });
}

function providerOf(service: RpcService): RpcProvider | null {
  const provider = rpcSpec(service).rpc;
  if (!provider || !Number.isInteger(provider.port) || provider.port < 1024 || provider.port > 65_535 || !record(provider.versions)) return null;
  return provider;
}

function bindingOf(service: RpcService, alias: string): RpcBinding | null {
  const binding = rpcSpec(service).rpcBindings?.[alias];
  if (!binding || !serviceName.test(binding.service) || !versionName.test(binding.version) || !Array.isArray(binding.methods)) return null;
  if (binding.methods.length === 0 || binding.methods.some((method) => !methodName.test(method) || reservedMethods.has(method))) return null;
  return binding;
}

function targetFor(
  targets: ReadonlyMap<string, RpcService>,
  binding: RpcBinding,
): RpcService | null {
  const target = targets.get(binding.service);
  const provider = target && providerOf(target);
  if (!target || !provider || !provider.versions[binding.version]) return null;
  for (const method of binding.methods) {
    if (!validMethod(provider.versions[binding.version]![method])) return null;
  }
  return target;
}

function grantFor(
  store: Store,
  caller: RpcService,
  receiver: RpcService,
  alias: string,
  binding: RpcBinding,
  method: string,
): RpcGrant {
  return {
    caller: caller.name,
    alias,
    version: binding.version,
    method,
    key: callKey(store, caller.environmentId, caller.id, receiver.id, binding.version, alias, method),
  };
}

/**
 * Produces only private RPC runtime configuration. There is intentionally no
 * public URL, ingress target, owner credential, or caller-controlled route.
 */
export function rpcEnvironment(store: Store, service: ServiceRow): Record<string, string> {
  const self: RpcService = {
    id: service.id,
    environmentId: service.environmentId,
    name: service.name,
    spec: rpcSpec(service),
  };
  const own = rpcSpec(self);
  if (own.variables?.KNOTPLANE_RPC !== undefined) throw new Error("KNOTPLANE_RPC is reserved for RPC runtime configuration");
  const peers = servicesInEnvironment(store, self.environmentId);
  const peerByName = new Map(peers.map((peer) => [peer.name, peer]));
  peerByName.set(self.name, self);
  const bindings: Record<string, unknown> = {};

  for (const alias of Object.keys(own.rpcBindings ?? {}).sort()) {
    if (!aliasName.test(alias)) throw new Error("RPC binding is unavailable");
    const binding = bindingOf(self, alias);
    if (!binding) throw new Error("RPC binding is unavailable");
    const target = targetFor(peerByName, binding);
    if (!target) throw new Error("RPC binding is unavailable");
    const provider = providerOf(target)!;
    const methods: Record<string, RpcMethod> = {};
    const keys: Record<string, string> = {};
    for (const method of binding.methods) {
      methods[method] = cloneMethod(provider.versions[binding.version]![method]!);
      keys[method] = callKey(store, self.environmentId, self.id, target.id, binding.version, alias, method);
    }
    bindings[alias] = {
      service: target.name,
      version: binding.version,
      port: provider.port,
      methods,
      keys,
    };
  }

  const provider = providerOf(self);
  const grants: RpcGrant[] = [];
  if (provider) {
    for (const caller of peers) {
      for (const alias of Object.keys(rpcSpec(caller).rpcBindings ?? {}).sort()) {
        const binding = bindingOf(caller, alias);
        if (!binding || binding.service !== self.name) continue;
        const verifiedTarget = targetFor(peerByName, binding);
        if (!verifiedTarget || verifiedTarget.id !== self.id) continue;
        for (const method of binding.methods) grants.push(grantFor(store, caller, self, alias, binding, method));
      }
    }
  }
  if (!provider && Object.keys(bindings).length === 0) return {};
  return {
    KNOTPLANE_RPC: JSON.stringify({
      environmentId: self.environmentId,
      service: self.name,
      ...(provider ? {
        provider: {
          port: provider.port,
          versions: provider.versions,
          grants,
          auditKey: auditKey(store, self.environmentId, self.id),
        },
      } : {}),
      bindings,
    }),
  };
}

/** Values that may appear in an application log and must be redacted. */
export function rpcSecrets(store: Store, serviceId: string): string[] {
  const service = serviceById(store, serviceId);
  if (!service) return [];
  const runtime = rpcEnvironment(store, service as unknown as ServiceRow).KNOTPLANE_RPC;
  if (!runtime) return [];
  try {
    const parsed = JSON.parse(runtime) as { provider?: { auditKey?: unknown; grants?: Array<{ key?: unknown }> }; bindings?: Record<string, { keys?: Record<string, unknown> }> };
    const values = new Set<string>();
    if (typeof parsed.provider?.auditKey === "string") values.add(parsed.provider.auditKey);
    for (const grant of parsed.provider?.grants ?? []) if (typeof grant.key === "string") values.add(grant.key);
    for (const binding of Object.values(parsed.bindings ?? {})) for (const key of Object.values(binding.keys ?? {})) if (typeof key === "string") values.add(key);
    return [...values].sort((left, right) => right.length - left.length);
  } catch {
    return [];
  }
}

function serviceById(store: Store, serviceId: string): RpcService | null {
  const row = store.db.prepare(
    `SELECT s.id, s.environment_id, s.name, r.spec_json
     FROM services s JOIN revisions r ON r.id = s.revision_id WHERE s.id = ?`,
  ).get(serviceId) as { id: string; environment_id: string; name: string; spec_json: string } | undefined;
  if (!row) return null;
  try {
    const spec = JSON.parse(row.spec_json);
    return record(spec) ? { id: row.id, environmentId: row.environment_id, name: row.name, spec: spec as RpcSpec } : null;
  } catch {
    return null;
  }
}

type AuditEvent = Omit<RpcUsageItem, "count"> & { id: string; at: number; environmentId: string };

function parseAuditLine(line: string, key: string): AuditEvent | null {
  const marker = "KNOTPLANE_RPC_AUDIT ";
  const start = line.indexOf(marker);
  if (start < 0) return null;
  const compact = line.slice(start + marker.length).trim();
  if (compact.length > 12_000) return null;
  const separator = compact.indexOf(".");
  if (separator < 1 || separator !== compact.lastIndexOf(".")) return null;
  const payload = compact.slice(0, separator);
  const supplied = compact.slice(separator + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{43}$/.test(supplied)) return null;
  const expected = createHmac("sha256", Buffer.from(key, "base64url")).update(payload).digest("base64url");
  const actualBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.byteLength !== expectedBuffer.byteLength || !timingSafeEqual(actualBuffer, expectedBuffer)) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    if (!uuid.test(String(value.id)) || !Number.isSafeInteger(value.at) || typeof value.environmentId !== "string" ||
      !serviceName.test(String(value.caller)) || !serviceName.test(String(value.target)) || !versionName.test(String(value.version)) ||
      !methodName.test(String(value.method)) || reservedMethods.has(String(value.method)) || !outcomes.has(value.outcome as RpcUsageItem["outcome"]) ||
      !Number.isSafeInteger(value.durationMs) || Number(value.durationMs) < 0 || Number(value.durationMs) > 3_600_000) return null;
    return {
      id: String(value.id), at: Number(value.at), environmentId: value.environmentId,
      caller: String(value.caller), target: String(value.target), version: String(value.version), method: String(value.method),
      outcome: value.outcome as RpcUsageItem["outcome"], durationMs: Number(value.durationMs),
    };
  } catch {
    return null;
  }
}

/**
 * Ingest exact signed receiver-side audit records. Invalid, foreign, or
 * duplicated records are ignored rather than becoming an owner-visible error.
 */
export function ingestRpcAudit(store: Store, serviceId: string, logs: string): number {
  const receiver = serviceById(store, serviceId);
  if (!receiver || !providerOf(receiver)) return 0;
  ensureTables(store);
  const key = auditKey(store, receiver.environmentId, receiver.id);
  let inserted = 0;
  const statement = store.db.prepare(
    `INSERT OR IGNORE INTO rpc_audit_events
      (id, receiver_service_id, caller, target, version, method, outcome, duration_ms, occurred_at, ingested_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const line of logs.split("\n")) {
    const item = parseAuditLine(line, key);
    if (!item || item.environmentId !== receiver.environmentId || item.target !== receiver.name) continue;
    const result = statement.run(item.id, receiver.id, item.caller, item.target, item.version, item.method, item.outcome, item.durationMs, item.at, Date.now()) as { changes?: number };
    inserted += Number(result.changes ?? 0);
  }
  return inserted;
}

export function rpcUsage(store: Store, serviceId: string): RpcUsageItem[] {
  ensureTables(store);
  const rows = store.db.prepare(
    `SELECT caller, target, version, method, outcome, COUNT(*) AS count, COALESCE(SUM(duration_ms), 0) AS duration_ms
     FROM rpc_audit_events WHERE receiver_service_id = ?
     GROUP BY caller, target, version, method, outcome
     ORDER BY caller, target, version, method, outcome`,
  ).all(serviceId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    caller: String(row.caller), target: String(row.target), version: String(row.version), method: String(row.method),
    outcome: row.outcome as RpcUsageItem["outcome"], count: Number(row.count), durationMs: Number(row.duration_ms),
  }));
}

/**
 * Pull the bounded Agent log window for every live RPC receiver. The receiver
 * signs its own records, so Control treats the Docker log as untrusted input.
 * SQLite's unique event id makes periodic, on-demand, and restart collection
 * safely idempotent.
 */
export async function collectRpcUsage(
  store: Store,
  agent: Pick<AgentClient, "logs">,
  force = false,
): Promise<void> {
  const now = Date.now();
  const prior = collectorLastRun.get(store);
  if (!force && prior !== undefined && now - prior < 5_000) return;
  collectorLastRun.set(store, now);
  const services = store.db.prepare(
    `SELECT s.id, s.environment_id, s.name, r.spec_json
     FROM services s JOIN revisions r ON r.id = s.revision_id
     WHERE s.desired = 'running'`,
  ).all() as Array<{ id: string; environment_id: string; name: string; spec_json: string }>;
  for (const row of services) {
    let spec: RpcSpec | null = null;
    try {
      const parsed = JSON.parse(row.spec_json);
      spec = record(parsed) ? parsed as RpcSpec : null;
    } catch {
      continue;
    }
    if (!spec?.rpc) continue;
    const scope = store.logScopeFor(row.id);
    if (!scope) continue;
    try {
      // Agent Reconciler enforces 500 as its maximum. Keeping this bounded is
      // important: an application can never make Control retain arbitrary
      // log content through the telemetry path.
      const result = await agent.logs({ ...scope, tail: 500 });
      ingestRpcAudit(store, row.id, result.logs);
    } catch {
      // RPC telemetry must not block service reconciliation. The next normal
      // collector tick retries and valid duplicate records are ignored.
    }
  }
}
