import { createHash, randomUUID } from "node:crypto";
import type { AgentClient } from "./agent-client.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import { Groups } from "./groups.ts";
import type { Store } from "./store.ts";
import { runtimeUsage } from "./runtime-usage.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const namePattern = /^[a-z][a-z0-9-]{0,62}$/;
const targetDomains = new Set(["databases", "documents", "buckets", "sites", "snapshots"]);
const targetActions = new Set(["create", "list", "update", "deleteResource", "get", "listRecords", "put", "delete", "export", "import", "publish", "versions", "rollback"]);
const bindingActions: Record<string, ReadonlySet<string>> = {
  databases: new Set(["insert", "select", "getRow", "deleteRow", "export", "import"]),
  documents: new Set(["get", "listRecords", "put", "delete", "export", "import"]),
  buckets: new Set(["get", "listRecords", "put", "delete", "export", "import"]),
  sites: new Set(["publish", "versions", "rollback"]),
};
const maxCodeBytes = 48 * 1024;
// A Store object represents one control-process lifetime.  A second call to
// install() for the same object is part of an ordinary request, while a new
// Store over the same data directory is a control restart.
const recoveredStores = new WeakSet<Store>();

type Row = Record<string, unknown>;
type RuntimeStatus = "ready" | "running" | "paused" | "completed" | "failed" | "closed" | "expired";

function record(value: unknown): Row {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Input must be an object");
  return value as Row;
}
function string(value: unknown, name: string, maximum = 256): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) throw new Error(`${name} is invalid`);
  return value;
}
function id(value: unknown, name: string): string {
  const result = string(value, name, 64);
  if (!uuid.test(result)) throw new Error(`${name} must be a UUID`);
  return result;
}
function integer(value: unknown, fallback: number, minimum: number, maximum: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) throw new Error(`${name} is invalid`);
  return value as number;
}
function code(value: unknown): string {
  const valueText = string(value, "code", Math.ceil(maxCodeBytes * 4 / 3) + 8);
  if (!/^[A-Za-z0-9_-]+$/.test(valueText)) throw new Error("code must be base64url");
  const decoded = Buffer.from(valueText, "base64url");
  if (decoded.length === 0 || decoded.length > maxCodeBytes || decoded.toString("base64url") !== valueText) throw new Error("code is invalid");
  return valueText;
}
type SourceLanguage = "javascript" | "typescript";

function sourceLanguage(value: unknown): SourceLanguage {
  if (value === undefined || value === "javascript") return "javascript";
  if (value === "typescript") return "typescript";
  throw new Error("language is invalid");
}

function matchingParen(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "(") depth += 1;
    if (source[index] === ")" && --depth === 0) return index;
  }
  throw new Error("TypeScript runtime source has an unclosed parameter list");
}

/** Runtime images deliberately have no package resolver. TypeScript is limited
 * to one exported handler and is reduced to the same JavaScript expression the
 * isolated Node runner already executes. */
function compileTrustedTypeScript(source: string): string {
  if (/\b(?:import|require|enum|namespace|declare)\b|^\s*@/m.test(source))
    throw new Error("TypeScript runtime source may not import modules or declare runtime constructs");
  let compiled = source.trim().replace(/^export\s+default\s+/, "");
  if (compiled === source.trim()) throw new Error("TypeScript runtime source must use export default");
  compiled = compiled.replace(/(?:^|\n)\s*(?:export\s+)?(?:type|interface)\s+[A-Za-z_$][\w$]*(?:\s*<[^>{}]*>)?\s*(?:=[^;]*;|\{[^{}]*\}\s*)/g, "\n");
  const open = compiled.indexOf("(");
  if (open < 0) throw new Error("TypeScript runtime source must declare one handler");
  const close = matchingParen(compiled, open);
  const parameters = compiled.slice(open + 1, close).split(",").map((parameter) => {
    const equals = parameter.indexOf("=");
    const typed = equals < 0 ? parameter : parameter.slice(0, equals);
    const defaultValue = equals < 0 ? "" : parameter.slice(equals);
    const colon = typed.indexOf(":");
    return (colon < 0 ? typed : typed.slice(0, colon).replace(/\?\s*$/, "")) + defaultValue;
  }).join(",");
  compiled = compiled.slice(0, open + 1) + parameters + compiled.slice(close);
  const afterParameters = open + 1 + parameters.length + 1;
  const arrow = compiled.indexOf("=>", afterParameters);
  const brace = compiled.indexOf("{", afterParameters);
  const boundary = /^(?:async\s+)?\(/.test(compiled.trim()) ? arrow : brace;
  if (boundary < 0) throw new Error("TypeScript runtime source must be a function handler");
  if (/^\s*:\s*/.test(compiled.slice(afterParameters, boundary)))
    compiled = compiled.slice(0, afterParameters) + compiled.slice(boundary);
  if (!/^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(compiled.trim()))
    throw new Error("TypeScript runtime source must export one function handler");
  return compiled;
}

function compiledCode(value: unknown, languageValue: unknown): { code: string; language: SourceLanguage } {
  const language = sourceLanguage(languageValue);
  const encoded = code(value);
  if (language === "javascript") return { code: encoded, language };
  const compiled = compileTrustedTypeScript(Buffer.from(encoded, "base64url").toString("utf8"));
  const bytes = Buffer.from(compiled);
  if (bytes.length === 0 || bytes.length > maxCodeBytes) throw new Error("TypeScript runtime source is too large after compilation");
  return { code: bytes.toString("base64url"), language };
}
function expiry(value: unknown): number {
  return Date.now() + integer(value, 3_600, 60, 86_400, "expiresInSeconds") * 1_000;
}
function runtimeLimits(input: Row) {
  return {
    timeoutMs: integer(input.timeoutMs, 15_000, 100, 60_000, "timeoutMs"),
    memoryMB: integer(input.memoryMB, 128, 32, 512, "memoryMB"),
    cpuMillis: integer(input.cpuMillis, 250, 25, 1_000, "cpuMillis"),
    pids: integer(input.pids, 32, 8, 64, "pids"),
    outputBytes: integer(input.outputBytes, 32 * 1024, 128, 256 * 1024, "outputBytes"),
  };
}
function runtimeMetric(result: Row, name: "cpuTimeMs" | "memoryBytes" | "networkBytes"): number | null {
  if (result.metrics === undefined || result.metrics === null || typeof result.metrics !== "object" || Array.isArray(result.metrics)) return null;
  const value = (result.metrics as Row)[name];
  if (!Number.isSafeInteger(value) || (value as number) < 0) return null;
  return value as number;
}
function encryptCode(context: PlatformContext, encoded: string): string {
  return context.store.vault.encrypt({ code: encoded });
}
function decryptCode(context: PlatformContext, encrypted: string): string {
  const result = context.store.vault.decrypt<{ code?: unknown }>(encrypted);
  return code(result.code);
}
function projectFor(context: PlatformContext): void {
  const environment = context.store.environment(context.environmentId);
  if (!environment || environment.projectId !== context.projectId || environment.closedAt || (environment.expiresAt !== null && environment.expiresAt <= Date.now()))
    throw new Error("Runtime environment is unavailable");
}
function status(value: unknown): RuntimeStatus {
  if (["ready", "running", "paused", "completed", "failed", "closed", "expired"].includes(String(value))) return value as RuntimeStatus;
  throw new Error("Runtime state is invalid");
}

export function install(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS runtime_workers (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_id TEXT NOT NULL, group_id TEXT NOT NULL,
      name TEXT NOT NULL, status TEXT NOT NULL, trusted INTEGER NOT NULL, current_revision_id TEXT,
      max_concurrent INTEGER NOT NULL DEFAULT 1, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(environment_id, group_id, name)
    );
    CREATE TABLE IF NOT EXISTS runtime_revisions (
      id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES runtime_workers(id) ON DELETE CASCADE,
      code_secret TEXT NOT NULL, code_sha256 TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'javascript', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runtime_sessions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_id TEXT NOT NULL, group_id TEXT NOT NULL,
      name TEXT NOT NULL, status TEXT NOT NULL, worker_id TEXT REFERENCES runtime_workers(id), expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(environment_id, group_id, name)
    );
    CREATE TABLE IF NOT EXISTS runtime_session_files (
      session_id TEXT NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE,
      path TEXT NOT NULL, content_secret TEXT NOT NULL, bytes INTEGER NOT NULL, revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, PRIMARY KEY(session_id, path)
    );
    CREATE TABLE IF NOT EXISTS runtime_session_previews (
      session_id TEXT PRIMARY KEY REFERENCES runtime_sessions(id) ON DELETE CASCADE,
      site_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runtime_sandbox_artifacts (
      session_id TEXT NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE,
      path TEXT NOT NULL, run_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY(session_id, path)
    );
    CREATE TABLE IF NOT EXISTS runtime_dynamic_sites (
      id TEXT PRIMARY KEY, public_id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, environment_id TEXT NOT NULL, group_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE, worker_id TEXT NOT NULL REFERENCES runtime_workers(id), revision_id TEXT NOT NULL REFERENCES runtime_revisions(id),
      status TEXT NOT NULL CHECK(status IN ('active','revoked')), expires_at INTEGER NOT NULL, timeout_ms INTEGER NOT NULL, max_concurrent INTEGER NOT NULL,
      active_runs INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(session_id)
    );
    CREATE TABLE IF NOT EXISTS runtime_runs (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_id TEXT NOT NULL, group_id TEXT NOT NULL,
      worker_id TEXT REFERENCES runtime_workers(id), revision_id TEXT REFERENCES runtime_revisions(id), session_id TEXT REFERENCES runtime_sessions(id),
      kind TEXT NOT NULL, status TEXT NOT NULL, request_key TEXT UNIQUE, input_hash TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, completed_at INTEGER,
      duration_ms INTEGER, cpu_time_ms INTEGER, memory_bytes INTEGER, network_bytes INTEGER, output_json TEXT, error TEXT
    );
    CREATE TABLE IF NOT EXISTS runtime_functions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_id TEXT NOT NULL, group_id TEXT NOT NULL,
      name TEXT NOT NULL, worker_id TEXT NOT NULL REFERENCES runtime_workers(id), created_at INTEGER NOT NULL,
      UNIQUE(environment_id, group_id, name)
    );
    CREATE TABLE IF NOT EXISTS runtime_bindings (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_id TEXT NOT NULL, group_id TEXT NOT NULL,
      name TEXT NOT NULL, worker_id TEXT NOT NULL, target_domain TEXT NOT NULL, target_action TEXT NOT NULL, target_resource_id TEXT NOT NULL, revoked_at INTEGER,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE(environment_id, group_id, name)
    );
    CREATE INDEX IF NOT EXISTS runtime_workers_scope ON runtime_workers(environment_id, group_id, expires_at);
    CREATE INDEX IF NOT EXISTS runtime_sessions_scope ON runtime_sessions(environment_id, group_id, expires_at);
    CREATE INDEX IF NOT EXISTS runtime_runs_scope ON runtime_runs(environment_id, group_id, started_at);
  `);
  try { store.db.exec("ALTER TABLE runtime_runs ADD COLUMN input_hash TEXT NOT NULL DEFAULT ''"); } catch { /* existing databases already have it */ }
  try { store.db.exec("ALTER TABLE runtime_bindings ADD COLUMN worker_id TEXT NOT NULL DEFAULT ''"); } catch { /* existing local databases already have it */ }
  try { store.db.exec("ALTER TABLE runtime_bindings ADD COLUMN target_resource_id TEXT NOT NULL DEFAULT ''"); } catch { /* existing local databases already have it */ }
  try { store.db.exec("ALTER TABLE runtime_workers ADD COLUMN max_concurrent INTEGER NOT NULL DEFAULT 1"); } catch { /* existing local databases already have it */ }
  try { store.db.exec("ALTER TABLE runtime_revisions ADD COLUMN language TEXT NOT NULL DEFAULT 'javascript'"); } catch { /* existing local databases already have it */ }
  try { store.db.exec("ALTER TABLE runtime_runs ADD COLUMN cpu_time_ms INTEGER"); } catch { /* existing local databases already have it */ }
  try { store.db.exec("ALTER TABLE runtime_runs ADD COLUMN memory_bytes INTEGER"); } catch { /* existing local databases already have it */ }
  try { store.db.exec("ALTER TABLE runtime_runs ADD COLUMN network_bytes INTEGER"); } catch { /* existing local databases already have it */ }
  if (recoveredStores.has(store)) return;
  recoveredStores.add(store);
  // Agent containers are labelled with this Store's instance id and are
  // collected after a restart.  Their in-flight database reservations cannot
  // be resumed, so release them once, when the new control process opens the
  // database.  Never do this from tick(): it would race live requests.
  const now = Date.now();
  store.db.exec("SAVEPOINT knotplane_runtime_restart_recovery");
  try {
    store.db.prepare("UPDATE runtime_runs SET status = 'failed', completed_at = ?, duration_ms = CASE WHEN ? >= started_at THEN ? - started_at ELSE 0 END, output_json = NULL, error = 'Runtime execution interrupted by control restart' WHERE status = 'running'").run(now, now, now);
    store.db.prepare("UPDATE runtime_dynamic_sites SET active_runs = 0, updated_at = ? WHERE active_runs <> 0").run(now);
    store.db.exec("RELEASE SAVEPOINT knotplane_runtime_restart_recovery");
  } catch (error) {
    store.db.exec("ROLLBACK TO SAVEPOINT knotplane_runtime_restart_recovery; RELEASE SAVEPOINT knotplane_runtime_restart_recovery");
    throw error;
  }
}

function activeGroup(context: PlatformContext): Groups {
  const groups = new Groups(context.store); const group = groups.get(context.groupId);
  if (!group || group.environmentId !== context.environmentId || group.state !== "active") throw new Error("Group is unavailable in this environment");
  return groups;
}
function removeMember(store: Store, groupId: string, kind: string, resourceId: string): void {
  store.db.prepare("DELETE FROM platform_group_members WHERE group_id = ? AND resource_kind = ? AND resource_id = ?").run(groupId, kind, resourceId);
}

export async function execute(context: PlatformContext, domain: string, action: string, raw: Record<string, unknown>): Promise<unknown> {
  projectFor(context);
  install(context.store);
  const input = record(raw);
  if (domain === "workers") return workers(context, action, input);
  if (domain === "sessions") return sessions(context, action, input);
  if (domain === "functions") return functions(context, action, input);
  if (domain === "usage") return usage(context, action, input);
  if (domain === "bindings") return bindings(context, action, input);
  throw new Error("Runtime domain is unsupported");
}

function scope(context: PlatformContext, alias = "w"): [string, string] { return [`${alias}.environment_id = ?`, `${alias}.group_id = ?`]; }
function worker(context: PlatformContext, workerId: string): Row {
  const row = context.store.db.prepare("SELECT * FROM runtime_workers w WHERE w.id = ? AND w.environment_id = ? AND w.group_id = ?").get(workerId, context.environmentId, context.groupId) as Row | undefined;
  if (!row) throw new Error("Runtime worker was not found");
  if (Number(row.expires_at) <= Date.now()) throw new Error("Runtime worker has expired");
  return row;
}
function presentation(row: Row) {
  return {
    id: String(row.id), name: String(row.name), status: status(row.status),
    ...(row.current_revision_id ? { revisionId: String(row.current_revision_id) } : {}),
    maxConcurrent: Number(row.max_concurrent ?? 1),
    expiresAt: Number(row.expires_at),
    ...(row.created_at ? { createdAt: Number(row.created_at) } : {}),
  };
}

async function workers(context: PlatformContext, action: string, input: Row): Promise<unknown> {
  if (action === "list") {
    expire(context);
    return (context.store.db.prepare("SELECT * FROM runtime_workers w WHERE w.environment_id = ? AND w.group_id = ? ORDER BY w.name").all(context.environmentId, context.groupId) as Row[]).map(presentation);
  }
  if (action === "create") {
    if (!context.owner) throw new Error("Only the environment owner can register trusted runtime code");
    if (input.trusted !== true) throw new Error("Only explicitly trusted code can create a runtime worker");
    const name = string(input.name, "name", 63); if (!namePattern.test(name)) throw new Error("name is invalid");
    const expiresAt = expiry(input.expiresInSeconds); const now = Date.now(); const workerId = randomUUID(); const revisionId = randomUUID(); const source = compiledCode(input.code, input.language);
    const limits = runtimeLimits(input); const maxConcurrent = integer(input.maxConcurrent, 1, 1, 8, "maxConcurrent"); const groups = activeGroup(context);
    context.store.db.exec("SAVEPOINT knotplane_runtime_worker");
    try {
      context.store.db.prepare("INSERT INTO runtime_workers(id,project_id,environment_id,group_id,name,status,trusted,current_revision_id,max_concurrent,expires_at,created_at,updated_at) VALUES (?, ?, ?, ?, ?, 'ready', 1, ?, ?, ?, ?, ?)").run(workerId, context.projectId, context.environmentId, context.groupId, name, revisionId, maxConcurrent, expiresAt, now, now);
      context.store.db.prepare("INSERT INTO runtime_revisions(id,worker_id,code_secret,code_sha256,language,created_at,expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(revisionId, workerId, encryptCode(context, source.code), createHash("sha256").update(Buffer.from(source.code, "base64url")).digest("hex"), source.language, now, expiresAt);
      groups.addMember(context.groupId, "workers", workerId, "owned");
      context.store.db.exec("RELEASE SAVEPOINT knotplane_runtime_worker");
    } catch (error) { context.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_runtime_worker; RELEASE SAVEPOINT knotplane_runtime_worker"); throw error; }
    return { ...presentation({ id: workerId, name, status: "ready", current_revision_id: revisionId, max_concurrent: maxConcurrent, expires_at: expiresAt, created_at: now }), limits };
  }
  const workerId = id(input.workerId, "workerId"); const current = worker(context, workerId);
  if (action === "revision") {
    if (!context.owner) throw new Error("Only the environment owner can register trusted runtime code");
    if (status(current.status) === "closed") throw new Error("Runtime worker is closed");
    const revisionId = randomUUID(); const source = compiledCode(input.code, input.language); const now = Date.now();
    context.store.db.prepare("INSERT INTO runtime_revisions(id,worker_id,code_secret,code_sha256,language,created_at,expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(revisionId, workerId, encryptCode(context, source.code), createHash("sha256").update(Buffer.from(source.code, "base64url")).digest("hex"), source.language, now, Number(current.expires_at));
    context.store.db.prepare("UPDATE runtime_workers SET current_revision_id = ?, updated_at = ? WHERE id = ?").run(revisionId, now, workerId);
    return { workerId, revisionId, expiresAt: Number(current.expires_at) };
  }
  if (action === "stop") {
    const now = Date.now(); context.store.db.prepare("UPDATE runtime_workers SET status = 'closed', updated_at = ? WHERE id = ?").run(now, workerId);
    revokeDynamicForWorker(context.store, workerId, now); removeMember(context.store, context.groupId, "workers", workerId);
    return presentation({ ...current, status: "closed" });
  }
  if (action === "run") return runWorker(context, current, input, undefined, "worker");
  throw new Error("Runtime worker action is unsupported");
}

async function runWorker(context: PlatformContext, current: Row, input: Row, sessionId: string | undefined, kind: string): Promise<unknown> {
  if (status(current.status) !== "ready") throw new Error("Runtime worker is not ready");
  const revisionId = input.revisionId === undefined ? id(current.current_revision_id, "revisionId") : id(input.revisionId, "revisionId");
  if (revisionId !== String(current.current_revision_id)) throw new Error("Superseded runtime revisions cannot execute");
  const revision = context.store.db.prepare("SELECT * FROM runtime_revisions WHERE id = ? AND worker_id = ? AND expires_at > ?").get(revisionId, String(current.id), Date.now()) as Row | undefined;
  if (!revision) throw new Error("Runtime revision is unavailable");
  const userRequestKey = input.idempotencyKey === undefined ? null : string(input.idempotencyKey, "idempotencyKey", 160);
  const requestScope = `${context.groupId}:${current.id}:${revisionId}:${sessionId ?? "-"}:${kind}`;
  const inputHash = createHash("sha256").update(JSON.stringify({ input: input.input ?? null, limits: runtimeLimits(input), files: sessionId ? sessionFileFingerprint(context, sessionId) : [] })).digest("hex");
  const requestKey = userRequestKey ? `${requestScope}:${userRequestKey}` : null;
  if (requestKey) {
    const prior = context.store.db.prepare("SELECT * FROM runtime_runs WHERE request_key = ?").get(requestKey) as Row | undefined;
    if (prior) {
      if (String(prior.input_hash) !== inputHash) throw new Error("idempotencyKey conflicts with a different runtime request");
      return { ...runPresentation(prior), idempotencyReplay: true };
    }
  }
  const runId = randomUUID(); const startedAt = Date.now(); const limits = runtimeLimits(input);
  const workerRuns = context.store.db.prepare("SELECT count(*) AS count FROM runtime_runs WHERE worker_id = ? AND status = 'running'").get(String(current.id)) as { count: number };
  if (workerRuns.count >= Number(current.max_concurrent ?? 1)) throw new Error("Runtime worker concurrency limit exceeded");
  const groupRuns = context.store.db.prepare("SELECT count(*) AS count FROM runtime_runs WHERE environment_id = ? AND group_id = ? AND status = 'running'").get(context.environmentId, context.groupId) as { count: number };
  if (groupRuns.count >= 8) throw new Error("Runtime group concurrency limit exceeded");
  context.store.db.prepare("INSERT INTO runtime_runs(id,project_id,environment_id,group_id,worker_id,revision_id,session_id,kind,status,request_key,input_hash,started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)").run(runId, context.projectId, context.environmentId, context.groupId, String(current.id), revisionId, sessionId ?? null, kind, requestKey, inputHash, startedAt);
  let bindingIntent: BindingInvocation | null = null;
  let toolIntent: AppToolIntent | null = null;
  try {
    const result = await context.agent.platform("runtime", "run", {
      runId, workerId: current.id, revisionId, groupId: context.groupId, instanceId: context.store.instanceId(), trusted: true,
      code: decryptCode(context, String(revision.code_secret)), input: input.input ?? null,
      ...(sessionId ? { files: sessionFilePayload(context, sessionId) } : {}), ...limits,
    }) as Row;
    const resultStatus = String(result.status) === "succeeded" ? "succeeded" : String(result.status) === "timed_out" ? "timed_out" : "failed";
    const completedAt = Date.now(); const durationMs = Number.isSafeInteger(result.durationMs) ? Number(result.durationMs) : completedAt - startedAt;
    const output = resultStatus === "succeeded" ? JSON.stringify(result.output ?? null) : null;
    const error = resultStatus === "succeeded" ? null : typeof result.output === "string" ? result.output.slice(0, 1024) : "Runtime execution failed";
    context.store.db.prepare("UPDATE runtime_runs SET status = ?, completed_at = ?, duration_ms = ?, cpu_time_ms = ?, memory_bytes = ?, network_bytes = ?, output_json = ?, error = ? WHERE id = ?").run(resultStatus, completedAt, durationMs, runtimeMetric(result, "cpuTimeMs"), runtimeMetric(result, "memoryBytes"), runtimeMetric(result, "networkBytes"), output, error, runId);
    if (resultStatus === "succeeded") {
      bindingIntent = prepareWorkerBindingIntent(context, String(current.id), result.output);
      toolIntent = prepareWorkerAppToolIntent(result.output);
    }
  } catch (error) {
    context.store.db.prepare("UPDATE runtime_runs SET status = 'failed', completed_at = ?, duration_ms = ?, error = ? WHERE id = ?").run(Date.now(), Date.now() - startedAt, error instanceof Error ? error.message.slice(0, 1024) : "Runtime execution failed", runId);
  }
  const completed = runPresentation(context.store.db.prepare("SELECT * FROM runtime_runs WHERE id = ?").get(runId) as Row);
  return { ...completed, idempotencyReplay: false, ...(bindingIntent ? { bindingIntent } : {}), ...(toolIntent ? { toolIntent } : {}) };
}

async function sessions(context: PlatformContext, action: string, input: Row): Promise<unknown> {
  if (action === "list") { expire(context); return (context.store.db.prepare("SELECT * FROM runtime_sessions WHERE environment_id = ? AND group_id = ? ORDER BY created_at DESC").all(context.environmentId, context.groupId) as Row[]).map(sessionPresentation); }
  if (action === "create") {
    const name = string(input.name, "name", 63); if (!namePattern.test(name)) throw new Error("name is invalid");
    const workerId = input.workerId === undefined ? null : id(input.workerId, "workerId"); if (workerId) worker(context, workerId);
    const item = { id: randomUUID(), expiresAt: expiry(input.expiresInSeconds), now: Date.now() }; const groups = activeGroup(context);
    context.store.db.exec("SAVEPOINT knotplane_runtime_session");
    try {
      context.store.db.prepare("INSERT INTO runtime_sessions(id,project_id,environment_id,group_id,name,status,worker_id,expires_at,created_at,updated_at) VALUES (?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?)").run(item.id, context.projectId, context.environmentId, context.groupId, name, workerId, item.expiresAt, item.now, item.now);
      groups.addMember(context.groupId, "sessions", item.id, "owned");
      context.store.db.exec("RELEASE SAVEPOINT knotplane_runtime_session");
    } catch (error) { context.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_runtime_session; RELEASE SAVEPOINT knotplane_runtime_session"); throw error; }
    return { id: item.id, name, status: "ready", ...(workerId ? { workerId } : {}), expiresAt: item.expiresAt };
  }
  const sessionId = id(input.sessionId, "sessionId"); const session = sessionRow(context, sessionId);
  if (action === "start") return transition(context, session, "running");
  if (action === "pause") return transition(context, session, "paused");
  if (action === "resume") return transition(context, session, "running");
  if (action === "complete") return transition(context, session, "completed");
  if (action === "close") return closeSession(context, session);
  if (action === "files") return sessionFiles(context, session, input);
  if (action === "preview") return previewSession(context, session, input);
  if (action === "httpPreview") return previewSandboxHttp(context, session, input);
  if (action === "publishDynamic") return publishDynamicSession(context, session, input);
  if (action === "sandbox") return runSandbox(context, session, input);
  if (action === "run") {
    if (status(session.status) !== "running") throw new Error("Runtime session is not running");
    const workerId = input.workerId === undefined ? session.worker_id : id(input.workerId, "workerId"); if (!workerId) throw new Error("Runtime session requires a worker");
    return runWorker(context, worker(context, String(workerId)), input, sessionId, "session");
  }
  throw new Error("Runtime session action is unsupported");
}

function sandboxCommand(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) throw new Error("Sandbox command is invalid");
  const command = value.map((part) => string(part, "Sandbox command", 160));
  if (!["node", "npm"].includes(command[0]!)) throw new Error("Sandbox command is not approved");
  if (command[0] === "npm") {
    if (command[1] !== "run" || !command[2] || !/^[A-Za-z0-9:_-]{1,80}$/.test(command[2]) || command.length !== 3)
      throw new Error("Sandbox npm command is not approved");
  } else {
    const args = command.slice(1);
    if (!args.length || (args[0]!.startsWith("-") && args[0] !== "--test") || args.some((part) => part.includes("\0") || part.startsWith("/") || part.includes("..")))
      throw new Error("Sandbox node command is not approved");
  }
  return command;
}

async function runSandbox(context: PlatformContext, session: Row, input: Row): Promise<unknown> {
  if (!context.owner) throw new Error("Only the environment owner can execute a sandbox session");
  if (!["ready", "running", "paused"].includes(status(session.status))) throw new Error("Runtime session is unavailable");
  const command = sandboxCommand(input.command);
  const sessionId = String(session.id); const runId = randomUUID(); const startedAt = Date.now();
  const artifacts = sandboxArtifactPaths(context, sessionId, input.artifacts);
  const limits = {
    timeoutMs: integer(input.timeoutMs, 30_000, 100, 60_000, "timeoutMs"),
    memoryMB: integer(input.memoryMB, 192, 64, 512, "memoryMB"),
    cpuMillis: integer(input.cpuMillis, 500, 25, 1_000, "cpuMillis"),
    pids: integer(input.pids, 48, 8, 64, "pids"),
    outputBytes: integer(input.outputBytes, 64 * 1024, 128, 256 * 1024, "outputBytes"),
  };
  const running = context.store.db.prepare("SELECT count(*) AS count FROM runtime_runs WHERE environment_id = ? AND group_id = ? AND status = 'running'").get(context.environmentId, context.groupId) as { count: number };
  if (running.count >= 8) throw new Error("Runtime group concurrency limit exceeded");
  const inputHash = createHash("sha256").update(JSON.stringify({ command, limits, files: sessionFileFingerprint(context, sessionId) })).digest("hex");
  context.store.db.prepare("INSERT INTO runtime_runs(id,project_id,environment_id,group_id,worker_id,revision_id,session_id,kind,status,request_key,input_hash,started_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, 'sandbox', 'running', NULL, ?, ?)").run(runId, context.projectId, context.environmentId, context.groupId, sessionId, inputHash, startedAt);
  try {
    const result = await context.agent.platform("runtime", "sandbox", {
      runId, sessionId, groupId: context.groupId, instanceId: context.store.instanceId(), trusted: true,
      command, artifacts, files: sandboxFilePayload(context, sessionId), ...limits,
    }) as Row;
    const resultStatus = String(result.status) === "succeeded" ? "succeeded" : String(result.status) === "timed_out" ? "timed_out" : "failed";
    const completedAt = Date.now(); const durationMs = Number.isSafeInteger(result.durationMs) ? Number(result.durationMs) : completedAt - startedAt;
    const stdout = typeof result.stdout === "string" ? result.stdout.slice(0, limits.outputBytes) : "";
    const exitCode = Number.isInteger(result.exitCode) ? Number(result.exitCode) : null;
    const artifactPath = storeSandboxOutput(context, sessionId, runId, stdout);
    const generated = resultStatus === "succeeded" ? storeSandboxArtifacts(context, sessionId, runId, artifacts, result.artifacts) : [];
    context.store.db.prepare("UPDATE runtime_runs SET status = ?, completed_at = ?, duration_ms = ?, cpu_time_ms = ?, memory_bytes = ?, network_bytes = ?, output_json = ?, error = ? WHERE id = ?").run(resultStatus, completedAt, durationMs, runtimeMetric(result, "cpuTimeMs"), runtimeMetric(result, "memoryBytes"), runtimeMetric(result, "networkBytes"), JSON.stringify({ command, stdout, exitCode, artifactPath, artifacts: generated }), resultStatus === "succeeded" ? null : stdout.slice(0, 1024) || "Sandbox command failed", runId);
  } catch (error) {
    context.store.db.prepare("UPDATE runtime_runs SET status = 'failed', completed_at = ?, duration_ms = ?, error = ? WHERE id = ?").run(Date.now(), Date.now() - startedAt, error instanceof Error ? error.message.slice(0, 1024) : "Sandbox execution failed", runId);
  }
  return runPresentation(context.store.db.prepare("SELECT * FROM runtime_runs WHERE id = ?").get(runId) as Row);
}

function sandboxArtifactPaths(context: PlatformContext, sessionId: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) throw new Error("Sandbox artifacts are invalid");
  const result = [...new Set(value.map((entry) => string(entry, "Sandbox artifact path", 160)))];
  if (result.length !== value.length) throw new Error("Sandbox artifacts contain duplicate paths");
  const current = context.store.db.prepare("SELECT count(*) AS count, coalesce(sum(bytes),0) AS bytes FROM runtime_session_files WHERE session_id = ?").get(sessionId) as { count: number; bytes: number };
  // Output bytes are only known after the isolated command completes. Reserve
  // its bounded log here; storeSandboxArtifacts applies the exact decoded-byte
  // workspace limit before accepting any returned artifact.
  if (Number(current.count) + result.length + 1 > 64 || Number(current.bytes) + 8 * 1024 > 128 * 1024) throw new Error("Sandbox session workspace limit exceeded");
  for (const filePath of result) {
    if (!/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(filePath)) throw new Error("Sandbox artifact path is invalid");
    if (context.store.db.prepare("SELECT 1 FROM runtime_session_files WHERE session_id = ? AND path = ?").get(sessionId, filePath))
      throw new Error("Sandbox artifact path already exists in the session");
  }
  return result;
}

/** Preserve a bounded log as a Session artifact so it can be inspected with
 * the ordinary file APIs and carried with an explicitly published Preview. */
function storeSandboxOutput(context: PlatformContext, sessionId: string, runId: string, stdout: string): string {
  const artifactPath = `sandbox-results/${runId}.log`;
  const content = stdout.slice(0, 8_192); const now = Date.now();
  context.store.db.prepare("INSERT INTO runtime_session_files(session_id,path,content_secret,bytes,revision,updated_at) VALUES (?, ?, ?, ?, 1, ?)").run(sessionId, artifactPath, context.store.vault.encrypt({ content }), Buffer.byteLength(content), now);
  return artifactPath;
}

function storeSandboxArtifacts(context: PlatformContext, sessionId: string, runId: string, expected: string[], value: unknown): string[] {
  const files = record(value); const paths = Object.keys(files).sort(); if (paths.length > 8) throw new Error("Sandbox returned too many artifacts");
  if (paths.length !== expected.length || paths.some((path, index) => path !== [...expected].sort()[index])) throw new Error("Sandbox returned an unexpected artifact set");
  const existing = context.store.db.prepare("SELECT coalesce(sum(bytes),0) AS bytes FROM runtime_session_files WHERE session_id = ?").get(sessionId) as { bytes: number };
  let total = Number(existing.bytes); const now = Date.now();
  context.store.db.exec("SAVEPOINT knotplane_sandbox_artifacts");
  try {
    for (const filePath of paths) {
      if (!/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(filePath)) throw new Error("Sandbox artifact path is invalid");
      const encoded = string(files[filePath], "Sandbox artifact", Math.ceil((64 * 1024) * 4 / 3) + 8);
      const content = base64urlBytes(encoded, "Sandbox artifact", 64 * 1024);
      total += content.length; if (content.length > 64 * 1024 || total > 128 * 1024) throw new Error("Sandbox artifacts exceed the workspace limit");
      context.store.db.prepare("INSERT INTO runtime_session_files(session_id,path,content_secret,bytes,revision,updated_at) VALUES (?, ?, ?, ?, 1, ?)").run(sessionId, filePath, context.store.vault.encrypt({ contentBase64: encoded }), content.length, now);
      context.store.db.prepare("INSERT INTO runtime_sandbox_artifacts(session_id,path,run_id,created_at) VALUES (?, ?, ?, ?)").run(sessionId, filePath, runId, now);
    }
    context.store.db.exec("RELEASE SAVEPOINT knotplane_sandbox_artifacts");
  } catch (error) { context.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_sandbox_artifacts; RELEASE SAVEPOINT knotplane_sandbox_artifacts"); throw error; }
  return paths;
}

type SessionStoredFile = { bytes: Buffer; content?: string; secret: { content: string } | { contentBase64: string } };

function base64urlBytes(value: string, label: string, maximum: number): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`${label} is invalid`);
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length > maximum || bytes.toString("base64url") !== value) throw new Error(`${label} is invalid`);
  return bytes;
}

function sessionInputFile(input: Row): SessionStoredFile {
  const hasText = input.content !== undefined; const hasBinary = input.contentBase64 !== undefined;
  if (hasText === hasBinary) throw new Error("Provide exactly one of content or contentBase64");
  if (hasText) {
    const content = string(input.content, "content", 64 * 1024); const bytes = Buffer.from(content);
    if (bytes.length > 64 * 1024) throw new Error("content is invalid");
    return { bytes, content, secret: { content } };
  }
  const contentBase64 = string(input.contentBase64, "contentBase64", Math.ceil((64 * 1024) * 4 / 3) + 8);
  return { bytes: base64urlBytes(contentBase64, "contentBase64", 64 * 1024), secret: { contentBase64 } };
}

function sessionStoredValue(value: unknown, maximum: number): SessionStoredFile {
  const stored = record(value);
  if (stored.contentBase64 !== undefined) {
    const contentBase64 = string(stored.contentBase64, "file content", Math.ceil(maximum * 4 / 3) + 8);
    const bytes = base64urlBytes(contentBase64, "file content", maximum); const content = bytes.toString("utf8");
    return { bytes, ...(Buffer.from(content).equals(bytes) ? { content } : {}), secret: { contentBase64 } };
  }
  const content = string(stored.content, "file content", maximum); const bytes = Buffer.from(content);
  if (bytes.length > maximum) throw new Error("file content is invalid");
  return { bytes, content, secret: { content } };
}

function sessionStoredFile(context: PlatformContext, file: Row, maximum: number): SessionStoredFile {
  return sessionStoredValue(context.store.vault.decrypt<unknown>(String(file.content_secret)), maximum);
}

function sessionFiles(context: PlatformContext, session: Row, input: Row): unknown {
  const sessionId = String(session.id);
  const action = string(input.fileAction, "fileAction", 16);
  if (action === "list") {
    return (context.store.db.prepare("SELECT path, bytes, revision, updated_at FROM runtime_session_files WHERE session_id = ? ORDER BY path").all(sessionId) as Row[])
      .map((row) => ({ path: String(row.path), bytes: Number(row.bytes), revision: Number(row.revision), updatedAt: Number(row.updated_at) }));
  }
  const filePath = string(input.path, "path", 160);
  if (!/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(filePath)) throw new Error("path is invalid");
  if (action === "read") {
    const file = context.store.db.prepare("SELECT * FROM runtime_session_files WHERE session_id = ? AND path = ?").get(sessionId, filePath) as Row | undefined;
    if (!file) throw new Error("Runtime session file was not found");
    const stored = sessionStoredFile(context, file, 64 * 1024);
    return { path: filePath, ...(stored.content === undefined ? { contentBase64: stored.bytes.toString("base64url") } : { content: stored.content }), bytes: Number(file.bytes), revision: Number(file.revision) };
  }
  if (action === "write") {
    if (status(session.status) === "closed" || status(session.status) === "expired") throw new Error("Runtime session is unavailable");
    const content = sessionInputFile(input); const existing = context.store.db.prepare("SELECT revision FROM runtime_session_files WHERE session_id = ? AND path = ?").get(sessionId, filePath) as { revision?: unknown } | undefined;
    const expected = input.expectedRevision === undefined ? undefined : integer(input.expectedRevision, 0, 0, Number.MAX_SAFE_INTEGER, "expectedRevision");
    if (expected !== undefined && expected !== Number(existing?.revision ?? 0)) throw new Error("Runtime session file revision conflicts");
    const revision = Number(existing?.revision ?? 0) + 1;
    context.store.db.prepare("INSERT INTO runtime_session_files(session_id,path,content_secret,bytes,revision,updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id,path) DO UPDATE SET content_secret = excluded.content_secret, bytes = excluded.bytes, revision = excluded.revision, updated_at = excluded.updated_at").run(sessionId, filePath, context.store.vault.encrypt(content.secret), content.bytes.length, revision, Date.now());
    return { path: filePath, bytes: content.bytes.length, revision };
  }
  if (action === "delete") {
    const result = context.store.db.prepare("DELETE FROM runtime_session_files WHERE session_id = ? AND path = ?").run(sessionId, filePath);
    if (result.changes !== 1) throw new Error("Runtime session file was not found");
    return { path: filePath, deleted: true };
  }
  throw new Error("Runtime session file action is unsupported");
}

function sessionFilePayload(context: PlatformContext, sessionId: string): Record<string, string> {
  const files = context.store.db.prepare("SELECT path, content_secret FROM runtime_session_files WHERE session_id = ? ORDER BY path").all(sessionId) as Row[];
  const output: Record<string, string> = {};
  let total = 0;
  for (const file of files) {
    const stored = sessionStoredFile(context, file, 8_192);
    total += stored.bytes.length;
    if (total > 12 * 1024) throw new Error("Runtime session files exceed the task input limit");
    output[String(file.path)] = stored.bytes.toString("base64url");
  }
  return output;
}

/** Sandboxes are allowed a larger trusted workspace than Dynamic Workers. */
function sandboxFilePayload(context: PlatformContext, sessionId: string): Record<string, string> {
  const files = context.store.db.prepare("SELECT path, content_secret FROM runtime_session_files WHERE session_id = ? ORDER BY path").all(sessionId) as Row[];
  if (files.length > 64) throw new Error("Sandbox session has too many files");
  const output: Record<string, string> = {}; let total = 0;
  for (const file of files) {
    const stored = sessionStoredFile(context, file, 64 * 1024);
    total += stored.bytes.length;
    if (total > 128 * 1024) throw new Error("Sandbox session files exceed the workspace limit");
    output[String(file.path)] = stored.bytes.toString("base64url");
  }
  return output;
}

function sessionFileFingerprint(context: PlatformContext, sessionId: string): Array<{ path: string; revision: number }> {
  return (context.store.db.prepare("SELECT path, revision FROM runtime_session_files WHERE session_id = ? ORDER BY path").all(sessionId) as Row[])
    .map((file) => ({ path: String(file.path), revision: Number(file.revision) }));
}

function closeSession(context: PlatformContext, session: Row): unknown {
  const sessionId = String(session.id);
  removeSessionPublicResources(context.store, context.groupId, sessionId, Date.now());
  removeMember(context.store, context.groupId, "sessions", sessionId);
  return transition(context, session, "closed");
}

async function previewSession(context: PlatformContext, session: Row, input: Row): Promise<unknown> {
  if (!context.owner) throw new Error("Only the environment owner can publish a runtime session preview");
  if (["closed", "expired"].includes(status(session.status))) throw new Error("Runtime session is unavailable");
  const sessionId = String(session.id);
  const files = previewFiles(context, sessionId, input);
  return publishPreviewFiles(context, session, files);
}

/** The one public surface for both static Session files and a captured
 * localhost preview response. It always uses the separate cookie-free Sites
 * origin and expires with the Session. */
async function publishPreviewFiles(context: PlatformContext, session: Row, files: Record<string, string>): Promise<unknown> {
  const sessionId = String(session.id);
  const existing = context.store.db.prepare("SELECT site_id FROM runtime_session_previews WHERE session_id = ?").get(sessionId) as { site_id?: unknown } | undefined;
  const dataPlane = await import("./data-plane.ts");
  // Runtime previews can be requested before the data-plane module is first
  // reached through Platform, so initialise its tables explicitly.
  dataPlane.install(context.store);
  let siteId: string; let revision: number;
  if (existing && typeof existing.site_id === "string") {
    siteId = existing.site_id;
    const row = context.store.db.prepare("SELECT revision FROM platform_data_resources WHERE id = ? AND domain = 'sites' AND environment_id = ? AND group_id = ?").get(siteId, context.environmentId, context.groupId) as { revision?: unknown } | undefined;
    if (!row || !Number.isInteger(row.revision)) throw new Error("Runtime preview site is unavailable");
    revision = Number(row.revision);
  } else {
    const created = await dataPlane.execute(context, "sites", "create", { name: `session-${sessionId.slice(0, 8)}`, ttlMs: Math.max(1_000, Number(session.expires_at) - Date.now()) }) as { id: string; revision: number };
    siteId = created.id; revision = created.revision;
    context.store.db.prepare("INSERT INTO runtime_session_previews(session_id,site_id,created_at,updated_at) VALUES (?, ?, ?, ?)").run(sessionId, siteId, Date.now(), Date.now());
  }
  const published = await dataPlane.execute(context, "sites", "publish", { resourceId: siteId, expectedRevision: revision, files }) as { urlPath: string; revision: number };
  context.store.db.prepare("UPDATE runtime_session_previews SET updated_at = ? WHERE session_id = ?").run(Date.now(), sessionId);
  return { sessionId, siteId, revision: published.revision, urlPath: published.urlPath, expiresAt: Number(session.expires_at) };
}

function previewTextHtml(value: Buffer): string {
  const text = value.toString("utf8");
  return `<!doctype html><meta charset="utf-8"><title>Sandbox preview</title><pre>${text.replace(/[&<>]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]!)}</pre>`;
}

async function previewSandboxHttp(context: PlatformContext, session: Row, input: Row): Promise<unknown> {
  if (!context.owner) throw new Error("Only the environment owner can publish a sandbox HTTP preview");
  if (!["ready", "running", "paused"].includes(status(session.status))) throw new Error("Runtime session is unavailable");
  if (!session.worker_id) throw new Error("Sandbox HTTP preview requires a trusted session worker");
  const current = worker(context, String(session.worker_id));
  if (Number(current.trusted) !== 1 || status(current.status) !== "ready" || Number(current.expires_at) <= Date.now())
    throw new Error("Sandbox HTTP preview requires an active trusted worker");
  const revisionId = String(current.current_revision_id);
  const revision = context.store.db.prepare("SELECT expires_at FROM runtime_revisions WHERE id = ? AND worker_id = ?").get(revisionId, String(current.id)) as { expires_at?: unknown } | undefined;
  if (!revision || Number(revision.expires_at) <= Date.now()) throw new Error("Sandbox HTTP preview revision is unavailable");
  const command = sandboxCommand(input.command);
  const port = integer(input.port, 3_000, 1_024, 65_535, "port");
  const path = string(input.path ?? "/", "path", 160);
  if (!/^\/(?!.*(?:^|\/)\.\.?)(?:[A-Za-z0-9][A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,158})?$/.test(path)) throw new Error("path is invalid");
  const limits = {
    timeoutMs: integer(input.timeoutMs, 5_000, 250, 10_000, "timeoutMs"),
    startupMs: integer(input.startupMs, 1_000, 100, 5_000, "startupMs"),
    memoryMB: integer(input.memoryMB, 192, 64, 512, "memoryMB"),
    cpuMillis: integer(input.cpuMillis, 500, 25, 1_000, "cpuMillis"),
    pids: integer(input.pids, 48, 8, 64, "pids"),
    outputBytes: integer(input.outputBytes, 128 * 1024, 128, 256 * 1024, "outputBytes"),
  };
  if (limits.startupMs > limits.timeoutMs) throw new Error("startupMs cannot exceed timeoutMs");
  const sessionId = String(session.id); const runId = randomUUID(); const startedAt = Date.now();
  const running = context.store.db.prepare("SELECT count(*) AS count FROM runtime_runs WHERE environment_id = ? AND group_id = ? AND status = 'running'").get(context.environmentId, context.groupId) as { count: number };
  if (running.count >= 8) throw new Error("Runtime group concurrency limit exceeded");
  const inputHash = createHash("sha256").update(JSON.stringify({ command, port, path, limits, files: sessionFileFingerprint(context, sessionId), revisionId })).digest("hex");
  context.store.db.prepare("INSERT INTO runtime_runs(id,project_id,environment_id,group_id,worker_id,revision_id,session_id,kind,status,request_key,input_hash,started_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'sandbox-preview', 'running', NULL, ?, ?)").run(runId, context.projectId, context.environmentId, context.groupId, String(current.id), revisionId, sessionId, inputHash, startedAt);
  try {
    const result = await context.agent.platform("runtime", "sandbox-preview", {
      runId, sessionId, workerId: String(current.id), revisionId, groupId: context.groupId, instanceId: context.store.instanceId(), trusted: true,
      command, port, path, files: sandboxFilePayload(context, sessionId), ...limits,
    }) as Row;
    const resultStatus = String(result.status) === "succeeded" ? "succeeded" : String(result.status) === "timed_out" ? "timed_out" : "failed";
    const completedAt = Date.now(); const durationMs = Number.isSafeInteger(result.durationMs) ? Number(result.durationMs) : completedAt - startedAt;
    if (resultStatus !== "succeeded") {
      const error = typeof result.error === "string" ? result.error.slice(0, 1_024) : "Sandbox HTTP preview failed";
      context.store.db.prepare("UPDATE runtime_runs SET status = ?, completed_at = ?, duration_ms = ?, cpu_time_ms = ?, memory_bytes = ?, network_bytes = ?, output_json = NULL, error = ? WHERE id = ?").run(resultStatus, completedAt, durationMs, runtimeMetric(result, "cpuTimeMs"), runtimeMetric(result, "memoryBytes"), runtimeMetric(result, "networkBytes"), error, runId);
      throw new Error(error);
    }
    const body = base64urlBytes(string(result.body, "Sandbox HTTP preview response", Math.ceil(limits.outputBytes * 4 / 3) + 8), "Sandbox HTTP preview response", limits.outputBytes);
    const contentType = string(result.contentType, "Sandbox HTTP preview contentType", 32).toLowerCase();
    if (!['text/html', 'text/plain'].includes(contentType)) throw new Error("Sandbox HTTP preview response is not publishable");
    const html = contentType === "text/html" ? body.toString("utf8") : previewTextHtml(body);
    const published = await publishPreviewFiles(context, session, { "index.html": Buffer.from(html).toString("base64url") });
    context.store.db.prepare("UPDATE runtime_runs SET status = 'succeeded', completed_at = ?, duration_ms = ?, cpu_time_ms = ?, memory_bytes = ?, network_bytes = ?, output_json = ?, error = NULL WHERE id = ?").run(completedAt, durationMs, runtimeMetric(result, "cpuTimeMs"), runtimeMetric(result, "memoryBytes"), runtimeMetric(result, "networkBytes"), JSON.stringify({ port, path, bytes: body.length, contentType }), runId);
    return { ...published as Record<string, unknown>, runId, port, path, contentType, bytes: body.length };
  } catch (error) {
    const stored = context.store.db.prepare("SELECT status FROM runtime_runs WHERE id = ?").get(runId) as { status?: unknown } | undefined;
    if (stored?.status === "running") context.store.db.prepare("UPDATE runtime_runs SET status = 'failed', completed_at = ?, duration_ms = ?, error = ? WHERE id = ?").run(Date.now(), Date.now() - startedAt, error instanceof Error ? error.message.slice(0, 1_024) : "Sandbox HTTP preview failed", runId);
    throw error;
  }
}

function previewFiles(context: PlatformContext, sessionId: string, input: Row): Record<string, string> {
  if (input.html !== undefined) {
    const html = string(input.html, "html", 1_048_576);
    return { "index.html": Buffer.from(html).toString("base64url") };
  }
  const hasSandboxRun = Boolean(context.store.db.prepare("SELECT 1 FROM runtime_runs WHERE session_id = ? AND kind = 'sandbox' LIMIT 1").get(sessionId));
  const selected = input.paths === undefined ? undefined : previewPaths(input.paths);
  if (hasSandboxRun && !selected) throw new Error("Sandbox session preview requires explicit paths");
  const files = previewFilePayload(context, sessionId, selected);
  if (!Object.keys(files).length) throw new Error("Runtime session has no files to preview");
  if (!files["index.html"]) throw new Error("Runtime session preview requires index.html");
  return files;
}

function previewPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) throw new Error("Preview paths are invalid");
  const paths = [...new Set(value.map((entry) => string(entry, "Preview path", 160)))];
  if (paths.length !== value.length || paths.some((filePath) => !/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(filePath))) throw new Error("Preview paths are invalid");
  return paths;
}

function previewFilePayload(context: PlatformContext, sessionId: string, selected?: string[]): Record<string, string> {
  const rows = selected
    ? selected.map((filePath) => context.store.db.prepare("SELECT path,content_secret FROM runtime_session_files WHERE session_id = ? AND path = ?").get(sessionId, filePath) as Row | undefined)
    : context.store.db.prepare("SELECT path,content_secret FROM runtime_session_files WHERE session_id = ? ORDER BY path").all(sessionId) as Row[];
  const output: Record<string, string> = {}; let total = 0;
  for (const file of rows) {
    if (!file) throw new Error("Runtime session preview file was not found");
    const stored = sessionStoredFile(context, file, 64 * 1024);
    total += stored.bytes.length; if (total > 4 * 1024 * 1024) throw new Error("Runtime session preview files exceed the size limit");
    output[String(file.path)] = stored.bytes.toString("base64url");
  }
  return output;
}

/** Creates one public, pinned render endpoint for this session. It has no access
 * to headers, cookies, files, bindings, credentials, or any network service. */
function publishDynamicSession(context: PlatformContext, session: Row, input: Row): unknown {
  if (!context.owner) throw new Error("Only the environment owner can publish a dynamic session site");
  if (!["ready", "running", "paused"].includes(status(session.status))) throw new Error("Runtime session is not active");
  const workerId = input.workerId === undefined ? session.worker_id : id(input.workerId, "workerId");
  if (!workerId) throw new Error("Runtime session requires a worker");
  const current = worker(context, String(workerId));
  if (Number(current.trusted) !== 1 || status(current.status) !== "ready") throw new Error("Dynamic sites require an active trusted worker");
  const revisionId = input.revisionId === undefined ? id(current.current_revision_id, "revisionId") : id(input.revisionId, "revisionId");
  if (revisionId !== String(current.current_revision_id)) throw new Error("Dynamic sites require the active worker revision");
  const revision = context.store.db.prepare("SELECT id, expires_at FROM runtime_revisions WHERE id = ? AND worker_id = ?").get(revisionId, String(current.id)) as { id?: unknown; expires_at?: unknown } | undefined;
  if (!revision || Number(revision.expires_at) <= Date.now()) throw new Error("Runtime revision is unavailable");
  const timeoutMs = integer(input.timeoutMs, 3_000, 100, 5_000, "timeoutMs");
  const maxConcurrent = integer(input.maxConcurrent, 1, 1, 4, "maxConcurrent");
  const expiresAt = Math.min(Number(session.expires_at), Number(current.expires_at), Number(revision.expires_at));
  if (expiresAt <= Date.now()) throw new Error("Runtime session is unavailable");
  const existing = context.store.db.prepare("SELECT * FROM runtime_dynamic_sites WHERE session_id = ?").get(String(session.id)) as Row | undefined;
  if (existing && String(existing.status) === "active" && Number(existing.expires_at) > Date.now())
    return dynamicPresentation(existing);
  const groups = activeGroup(context); const now = Date.now(); const siteId = randomUUID(); const publicId = randomUUID().replaceAll("-", "");
  context.store.db.exec("SAVEPOINT knotplane_dynamic_site");
  try {
    if (existing) context.store.db.prepare("DELETE FROM runtime_dynamic_sites WHERE id = ?").run(String(existing.id));
    context.store.db.prepare("INSERT INTO runtime_dynamic_sites(id,public_id,project_id,environment_id,group_id,session_id,worker_id,revision_id,status,expires_at,timeout_ms,max_concurrent,active_runs,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 0, ?, ?)").run(siteId, publicId, context.projectId, context.environmentId, context.groupId, String(session.id), String(current.id), revisionId, expiresAt, timeoutMs, maxConcurrent, now, now);
    groups.addMember(context.groupId, "runtime-dynamic-sites", siteId, "owned");
    context.store.db.exec("RELEASE SAVEPOINT knotplane_dynamic_site");
  } catch (error) { context.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_dynamic_site; RELEASE SAVEPOINT knotplane_dynamic_site"); throw error; }
  return dynamicPresentation({ id: siteId, public_id: publicId, session_id: session.id, worker_id: current.id, revision_id: revisionId, expires_at: expiresAt, timeout_ms: timeoutMs, max_concurrent: maxConcurrent });
}

function dynamicPresentation(row: Row) {
  const base = process.env.KNOTPLANE_SITES_URL ?? "http://sites.localhost:4311";
  return { id: String(row.id), publicId: String(row.public_id), sessionId: String(row.session_id), workerId: String(row.worker_id), revisionId: String(row.revision_id), timeoutMs: Number(row.timeout_ms), maxConcurrent: Number(row.max_concurrent), expiresAt: Number(row.expires_at), urlPath: new URL(`/sites/${String(row.public_id)}/`, base).pathname };
}

function revokeDynamicForSession(store: Store, sessionId: string, now: number): void {
  const rows = store.db.prepare("SELECT id, group_id FROM runtime_dynamic_sites WHERE session_id = ?").all(sessionId) as Array<{ id: string; group_id: string }>;
  for (const row of rows) removeMember(store, row.group_id, "runtime-dynamic-sites", row.id);
  store.db.prepare("UPDATE runtime_dynamic_sites SET status = 'revoked', active_runs = 0, updated_at = ? WHERE session_id = ? AND status = 'active'").run(now, sessionId);
}
function revokeDynamicForWorker(store: Store, workerId: string, now: number): void {
  const rows = store.db.prepare("SELECT id, group_id FROM runtime_dynamic_sites WHERE worker_id = ?").all(workerId) as Array<{ id: string; group_id: string }>;
  for (const row of rows) removeMember(store, row.group_id, "runtime-dynamic-sites", row.id);
  store.db.prepare("UPDATE runtime_dynamic_sites SET status = 'revoked', active_runs = 0, updated_at = ? WHERE worker_id = ? AND status = 'active'").run(now, workerId);
}
function removeSessionPublicResources(store: Store, groupId: string, sessionId: string, now: number): void {
  const preview = store.db.prepare("SELECT site_id FROM runtime_session_previews WHERE session_id = ?").get(sessionId) as { site_id?: unknown } | undefined;
  if (preview && typeof preview.site_id === "string") {
    try { store.db.prepare("DELETE FROM platform_data_resources WHERE id = ? AND domain = 'sites' AND group_id = ?").run(preview.site_id, groupId); removeMember(store, groupId, "sites", preview.site_id); } catch { /* data-plane tables can be absent in an old local store */ }
    store.db.prepare("DELETE FROM runtime_session_previews WHERE session_id = ?").run(sessionId);
  }
  revokeDynamicForSession(store, sessionId, now);
}

/** Called only by the cookie-free Sites origin. The only dynamic input is a
 * bounded URL path; its worker is pinned by the stored immutable revision. */
export async function renderDynamicSite(store: Store, agent: AgentClient, request: { publicId: string; path: string }): Promise<{ body: Buffer; contentType: "text/html; charset=utf-8" | "text/plain; charset=utf-8" } | null> {
  install(store);
  if (!/^[a-f0-9]{32}$/.test(request.publicId) || !/^(?!\/)(?!.*(?:^|\/)\.\.?)(?:[A-Za-z0-9][A-Za-z0-9._/-]{0,159})?$/.test(request.path)) return null;
  const now = Date.now();
  const site = store.db.prepare("SELECT s.*, r.code_secret, w.trusted, w.status AS worker_status, w.expires_at AS worker_expires, se.status AS session_status, se.expires_at AS session_expires FROM runtime_dynamic_sites s JOIN runtime_revisions r ON r.id = s.revision_id JOIN runtime_workers w ON w.id = s.worker_id JOIN runtime_sessions se ON se.id = s.session_id JOIN platform_groups g ON g.id = s.group_id WHERE s.public_id = ? AND s.status = 'active' AND s.expires_at > ? AND g.state = 'active' AND (g.expires_at IS NULL OR g.expires_at > ?)").get(request.publicId, now, now) as Row | undefined;
  if (!site || Number(site.trusted) !== 1 || String(site.worker_status) !== "ready" || Number(site.worker_expires) <= now || !["ready", "running", "paused"].includes(String(site.session_status)) || Number(site.session_expires) <= now) return null;
  const acquired = store.db.prepare("UPDATE runtime_dynamic_sites SET active_runs = active_runs + 1, updated_at = ? WHERE id = ? AND status = 'active' AND expires_at > ? AND active_runs < max_concurrent").run(now, String(site.id), now);
  if (acquired.changes !== 1) throw new Error("Dynamic site is busy");
  const runId = randomUUID();
  const startedAt = Date.now();
  store.db.prepare("INSERT INTO runtime_runs(id,project_id,environment_id,group_id,worker_id,revision_id,session_id,kind,status,request_key,input_hash,started_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'dynamic-site', 'running', NULL, '', ?)").run(runId, String(site.project_id), String(site.environment_id), String(site.group_id), String(site.worker_id), String(site.revision_id), String(site.session_id), startedAt);
  try {
    const result = await agent.platform("runtime", "run", {
      runId: randomUUID(), workerId: String(site.worker_id), revisionId: String(site.revision_id), groupId: String(site.group_id), instanceId: store.instanceId(), trusted: true,
      code: decryptCode({ store } as PlatformContext, String(site.code_secret)), input: { path: request.path || "index.html" }, timeoutMs: Number(site.timeout_ms), memoryMB: 128, cpuMillis: 250, pids: 16, outputBytes: 64 * 1024,
    }) as Row;
    const completedAt = Date.now();
    const durationMs = Number.isSafeInteger(result.durationMs) ? Number(result.durationMs) : completedAt - startedAt;
    if (String(result.status) !== "succeeded") {
      store.db.prepare("UPDATE runtime_runs SET status = 'failed', completed_at = ?, duration_ms = ?, output_json = NULL, error = 'Dynamic render failed' WHERE id = ?").run(completedAt, durationMs, runId);
      throw new Error("Dynamic render failed");
    }
    const output = result.output;
    const body = typeof output === "string" ? output : record(output).body;
    if (typeof body !== "string" || Buffer.byteLength(body) > 64 * 1024) throw new Error("Dynamic render response is invalid");
    const requestedType = typeof output === "object" && output !== null && !Array.isArray(output) ? (output as Row).contentType : undefined;
    const contentType = requestedType === "text/plain" ? "text/plain; charset=utf-8" : requestedType === undefined || requestedType === "text/html" ? "text/html; charset=utf-8" : null;
    if (!contentType) {
      store.db.prepare("UPDATE runtime_runs SET status = 'failed', completed_at = ?, duration_ms = ?, output_json = NULL, error = 'Dynamic render response is invalid' WHERE id = ?").run(completedAt, durationMs, runId);
      throw new Error("Dynamic render content type is invalid");
    }
    // Close, expiry, or Group deletion may occur while the isolated worker is
    // executing.  Check the durable authorization state again before any body
    // reaches the public origin.  This never changes a revoked Site back.
    const stillActive = store.db.prepare("SELECT 1 FROM runtime_dynamic_sites s JOIN runtime_workers w ON w.id = s.worker_id JOIN runtime_sessions se ON se.id = s.session_id JOIN platform_groups g ON g.id = s.group_id WHERE s.id = ? AND s.status = 'active' AND s.expires_at > ? AND w.status = 'ready' AND w.expires_at > ? AND se.status IN ('ready','running','paused') AND se.expires_at > ? AND g.state = 'active' AND (g.expires_at IS NULL OR g.expires_at > ?)").get(String(site.id), completedAt, completedAt, completedAt, completedAt) as Row | undefined;
    if (!stillActive) {
      store.db.prepare("UPDATE runtime_runs SET status = 'failed', completed_at = ?, duration_ms = ?, output_json = NULL, error = 'Dynamic site became unavailable' WHERE id = ?").run(completedAt, durationMs, runId);
      return null;
    }
    store.db.prepare("UPDATE runtime_runs SET status = 'succeeded', completed_at = ?, duration_ms = ?, output_json = NULL, error = NULL WHERE id = ?").run(completedAt, durationMs, runId);
    return { body: Buffer.from(body), contentType };
  } catch (error) {
    const existing = store.db.prepare("SELECT status FROM runtime_runs WHERE id = ?").get(runId) as { status?: unknown } | undefined;
    if (existing?.status === "running")
      store.db.prepare("UPDATE runtime_runs SET status = 'failed', completed_at = ?, duration_ms = ?, output_json = NULL, error = 'Dynamic render failed' WHERE id = ?").run(Date.now(), Date.now() - startedAt, runId);
    throw error;
  } finally {
    store.db.prepare("UPDATE runtime_dynamic_sites SET active_runs = CASE WHEN active_runs > 0 THEN active_runs - 1 ELSE 0 END, updated_at = ? WHERE id = ?").run(Date.now(), String(site.id));
  }
}

async function functions(context: PlatformContext, action: string, input: Row): Promise<unknown> {
  if (action === "list") return (context.store.db.prepare("SELECT f.*, w.status FROM runtime_functions f JOIN runtime_workers w ON w.id = f.worker_id WHERE f.environment_id = ? AND f.group_id = ? ORDER BY f.name").all(context.environmentId, context.groupId) as Row[]).map((row) => ({ id: String(row.id), name: String(row.name), workerId: String(row.worker_id), status: status(row.status) }));
  if (action === "create") {
    const name = string(input.name, "name", 63); if (!namePattern.test(name)) throw new Error("name is invalid"); const workerId = id(input.workerId, "workerId"); worker(context, workerId);
    const functionId = randomUUID(); context.store.db.prepare("INSERT INTO runtime_functions(id,project_id,environment_id,group_id,name,worker_id,created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(functionId, context.projectId, context.environmentId, context.groupId, name, workerId, Date.now());
    return { id: functionId, name, workerId, status: "ready" };
  }
  if (action === "run") {
    const functionId = id(input.functionId, "functionId"); const fn = context.store.db.prepare("SELECT * FROM runtime_functions WHERE id = ? AND environment_id = ? AND group_id = ?").get(functionId, context.environmentId, context.groupId) as Row | undefined;
    if (!fn) throw new Error("Runtime function was not found"); return runWorker(context, worker(context, String(fn.worker_id)), input, undefined, "function");
  }
  throw new Error("Runtime function action is unsupported");
}

function usage(context: PlatformContext, action: string, input: Row): unknown {
  return runtimeUsage(context.store, { environmentId: context.environmentId, groupId: context.groupId }, action, input);
}

function bindings(context: PlatformContext, action: string, input: Row): unknown {
  if (action === "list") return (context.store.db.prepare("SELECT * FROM runtime_bindings WHERE environment_id = ? AND group_id = ? ORDER BY name").all(context.environmentId, context.groupId) as Row[]).map(bindingPresentation);
  if (action === "create") {
    if (!context.owner) throw new Error("Only the environment owner can create a custom binding");
    const name = string(input.name, "name", 63); if (!namePattern.test(name)) throw new Error("name is invalid"); const workerId = id(input.workerId, "workerId"); worker(context, workerId);
    const targetDomain = string(input.targetDomain, "targetDomain", 32); const targetAction = string(input.targetAction, "targetAction", 32); const targetResourceId = id(input.targetResourceId, "targetResourceId");
    if (!bindingActions[targetDomain]?.has(targetAction)) throw new Error("Runtime binding target is not allowed");
    const resource = context.store.db.prepare("SELECT 1 FROM platform_data_resources WHERE id = ? AND domain = ? AND environment_id = ? AND group_id = ? AND (expires_at IS NULL OR expires_at > ?)").get(targetResourceId, targetDomain, context.environmentId, context.groupId, Date.now());
    if (!resource) throw new Error("Runtime binding target resource is unavailable");
    const item = { id: randomUUID(), expiresAt: expiry(input.expiresInSeconds), now: Date.now() };
    context.store.db.prepare("INSERT INTO runtime_bindings(id,project_id,environment_id,group_id,name,worker_id,target_domain,target_action,target_resource_id,revoked_at,expires_at,created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)").run(item.id, context.projectId, context.environmentId, context.groupId, name, workerId, targetDomain, targetAction, targetResourceId, item.expiresAt, item.now);
    return { id: item.id, name, workerId, targetDomain, targetAction, targetResourceId, expiresAt: item.expiresAt };
  }
  const bindingId = id(input.bindingId, "bindingId"); const binding = context.store.db.prepare("SELECT * FROM runtime_bindings WHERE id = ? AND environment_id = ? AND group_id = ?").get(bindingId, context.environmentId, context.groupId) as Row | undefined;
  if (!binding) throw new Error("Runtime binding was not found");
  if (action === "revoke") { if (!context.owner) throw new Error("Only the environment owner can revoke a custom binding"); context.store.db.prepare("UPDATE runtime_bindings SET revoked_at = ? WHERE id = ?").run(Date.now(), bindingId); return { ...bindingPresentation(binding), status: "revoked" }; }
  if (action === "resolve") {
    if (binding.revoked_at !== null || Number(binding.expires_at) <= Date.now()) throw new Error("Runtime binding is unavailable");
    return { id: bindingId, workerId: String(binding.worker_id), targetDomain: String(binding.target_domain), targetAction: String(binding.target_action), targetResourceId: String(binding.target_resource_id), environmentId: context.environmentId, groupId: context.groupId };
  }
  throw new Error("Runtime binding action is unsupported");
}

function expire(context: PlatformContext): void {
  const now = Date.now();
  const expiredWorkers = context.store.db.prepare("SELECT id FROM runtime_workers WHERE environment_id = ? AND group_id = ? AND expires_at <= ? AND status NOT IN ('closed','expired')").all(context.environmentId, context.groupId, now) as Array<{ id: string }>;
  const expiredSessions = context.store.db.prepare("SELECT id FROM runtime_sessions WHERE environment_id = ? AND group_id = ? AND expires_at <= ? AND status NOT IN ('closed','expired')").all(context.environmentId, context.groupId, now) as Array<{ id: string }>;
  for (const item of expiredWorkers) { revokeDynamicForWorker(context.store, item.id, now); removeMember(context.store, context.groupId, "workers", item.id); }
  for (const item of expiredSessions) { removeSessionPublicResources(context.store, context.groupId, item.id, now); removeMember(context.store, context.groupId, "sessions", item.id); }
  context.store.db.prepare("UPDATE runtime_workers SET status = 'expired', updated_at = ? WHERE environment_id = ? AND group_id = ? AND expires_at <= ? AND status NOT IN ('closed','expired')").run(now, context.environmentId, context.groupId, now);
  context.store.db.prepare("UPDATE runtime_sessions SET status = 'expired', updated_at = ? WHERE environment_id = ? AND group_id = ? AND expires_at <= ? AND status NOT IN ('closed','expired')").run(now, context.environmentId, context.groupId, now);
}
function sessionRow(context: PlatformContext, sessionId: string): Row { const row = context.store.db.prepare("SELECT * FROM runtime_sessions WHERE id = ? AND environment_id = ? AND group_id = ?").get(sessionId, context.environmentId, context.groupId) as Row | undefined; if (!row || Number(row.expires_at) <= Date.now()) throw new Error("Runtime session is unavailable"); return row; }
function transition(context: PlatformContext, session: Row, next: RuntimeStatus): unknown { context.store.db.prepare("UPDATE runtime_sessions SET status = ?, updated_at = ? WHERE id = ?").run(next, Date.now(), String(session.id)); return sessionPresentation({ ...session, status: next }); }
function sessionPresentation(row: Row) { return { id: String(row.id), name: String(row.name), status: status(row.status), ...(row.worker_id ? { workerId: String(row.worker_id) } : {}), expiresAt: Number(row.expires_at) }; }
function runPresentation(row: Row) { let output: unknown = null; try { output = row.output_json ? JSON.parse(String(row.output_json)) : null; } catch { output = null; } return { id: String(row.id), status: String(row.status), startedAt: Number(row.started_at), completedAt: row.completed_at === null ? null : Number(row.completed_at), durationMs: row.duration_ms === null ? null : Number(row.duration_ms), output, error: row.error === null ? null : String(row.error) }; }
function bindingPresentation(row: Row) { return { id: String(row.id), name: String(row.name), workerId: String(row.worker_id), targetDomain: String(row.target_domain), targetAction: String(row.target_action), targetResourceId: String(row.target_resource_id), status: row.revoked_at === null ? "active" : "revoked", expiresAt: Number(row.expires_at) }; }

/** Platform starts a periodic tick; stale tasks have no durable running process after agent cleanup. */
export async function tick(deps: PlatformDeps): Promise<void> {
  install(deps.store);
  const now = Date.now();
  const expiredWorkers = deps.store.db.prepare("SELECT id, group_id FROM runtime_workers WHERE expires_at <= ? AND status NOT IN ('closed','expired')").all(now) as Array<{ id: string; group_id: string }>;
  const expiredSessions = deps.store.db.prepare("SELECT id, group_id FROM runtime_sessions WHERE expires_at <= ? AND status NOT IN ('closed','expired')").all(now) as Array<{ id: string; group_id: string }>;
  for (const item of expiredWorkers) { revokeDynamicForWorker(deps.store, item.id, now); removeMember(deps.store, item.group_id, "workers", item.id); }
  for (const item of expiredSessions) { removeSessionPublicResources(deps.store, item.group_id, item.id, now); removeMember(deps.store, item.group_id, "sessions", item.id); }
  deps.store.db.prepare("UPDATE runtime_workers SET status = 'expired', updated_at = ? WHERE expires_at <= ? AND status NOT IN ('closed','expired')").run(now, now);
  deps.store.db.prepare("UPDATE runtime_sessions SET status = 'expired', updated_at = ? WHERE expires_at <= ? AND status NOT IN ('closed','expired')").run(now, now);
  await deps.agent.platform("runtime", "gc", { before: now - 5 * 60_000, instanceId: deps.store.instanceId() }).catch(() => undefined);
}

/** Used by Platform to dispatch an already-authorized custom binding without accepting a caller-selected target. */
export function resolveBinding(context: PlatformContext, bindingId: string): { targetDomain: string; targetAction: string } {
  const item = bindings(context, "resolve", { bindingId }) as { targetDomain: string; targetAction: string };
  return { targetDomain: item.targetDomain, targetAction: item.targetAction };
}

export type BindingInvocation = { domain: string; action: string; input: Record<string, unknown> };
export type AppToolIntent = { name: string; input: Record<string, unknown> };

/**
 * Resolves an owner-created binding into one immutable data-plane operation.
 * Caller input cannot alter the target resource, environment, or action.
 */
export function prepareBindingInvocation(context: PlatformContext, bindingId: string, payload: unknown, workerId?: string): BindingInvocation {
  install(context.store);
  const binding = context.store.db.prepare("SELECT * FROM runtime_bindings WHERE id = ? AND environment_id = ? AND group_id = ?").get(id(bindingId, "bindingId"), context.environmentId, context.groupId) as Row | undefined;
  if (!binding || binding.revoked_at !== null || Number(binding.expires_at) <= Date.now()) throw new Error("Runtime binding is unavailable");
  if (workerId !== undefined && String(binding.worker_id) !== id(workerId, "workerId")) throw new Error("Runtime worker cannot use this binding");
  const domain = String(binding.target_domain), action = String(binding.target_action), resourceId = String(binding.target_resource_id);
  if (!bindingActions[domain]?.has(action) || !uuid.test(resourceId)) throw new Error("Runtime binding is invalid");
  const requested = payload === undefined ? {} : record(payload);
  for (const forbidden of ["resourceId", "environmentId", "projectId", "groupId", "targetDomain", "targetAction", "bindingId", "approval", "token", "credentials", "secret"]) {
    if (Object.hasOwn(requested, forbidden)) throw new Error("Runtime binding payload contains a reserved field");
  }
  return { domain, action, input: { ...requested, resourceId } };
}

/** Validates a trusted worker's declarative intent before Platform dispatches it. */
export function prepareWorkerBindingIntent(context: PlatformContext, workerId: string, output: unknown): BindingInvocation | null {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return null;
  const intent = (output as Record<string, unknown>).binding;
  if (intent === undefined) return null;
  const value = record(intent);
  return prepareBindingInvocation(context, id(value.bindingId, "bindingId"), value.input, workerId);
}

/** A trusted Worker can request a declared application tool. Platform resolves
 * the actual target after this function returns, so Worker output never picks
 * a resource, environment, or arbitrary platform operation. */
export function prepareWorkerAppToolIntent(output: unknown): AppToolIntent | null {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return null;
  const raw = (output as Record<string, unknown>).appTool;
  if (raw === undefined) return null;
  const value = record(raw); const name = string(value.name, "appTool name", 63);
  if (!namePattern.test(name)) throw new Error("appTool name is invalid");
  const input = value.input === undefined ? {} : record(value.input);
  return { name, input };
}

export type RuntimeSnapshot = {
  workers: Array<{ name: string; expiresAt: number; status: "ready" | "paused"; maxConcurrent: number; codeSecret: string; codeSha256: string; language: SourceLanguage }>;
  sessions: Array<{ name: string; expiresAt: number; status: "ready" | "paused" | "completed"; workerName: string | null; files: Array<{ path: string; contentSecret: string; bytes: number; revision: number }> }>;
  functions: Array<{ name: string; workerName: string }>;
  bindings: Array<{ name: string; workerName: string; targetDomain: string; targetAction: string; targetResourceName: string; expiresAt: number }>;
};

/** Source, runtime declarations, and session files are carried into a fresh
 * Group. Grants, capabilities, run inputs, output, and credentials stay out
 * of the manifest. */
export function snapshotArtifacts(context: PlatformContext): RuntimeSnapshot {
  install(context.store); expire(context);
  const workers = context.store.db.prepare("SELECT w.*, r.code_secret, r.code_sha256, r.language FROM runtime_workers w JOIN runtime_revisions r ON r.id = w.current_revision_id WHERE w.environment_id = ? AND w.group_id = ? AND w.status IN ('ready','paused') AND w.expires_at > ? ORDER BY w.name").all(context.environmentId, context.groupId, Date.now()) as Row[];
  return {
    workers: workers.map((worker) => ({ name: String(worker.name), expiresAt: Number(worker.expires_at), status: status(worker.status) as "ready" | "paused", maxConcurrent: integer(worker.max_concurrent, 1, 1, 8, "maxConcurrent"), codeSecret: String(worker.code_secret), codeSha256: String(worker.code_sha256), language: sourceLanguage(worker.language) })),
    sessions: (context.store.db.prepare("SELECT s.*, w.name AS worker_name FROM runtime_sessions s LEFT JOIN runtime_workers w ON w.id = s.worker_id WHERE s.environment_id = ? AND s.group_id = ? AND s.status IN ('ready','paused','completed') AND s.expires_at > ? ORDER BY s.name").all(context.environmentId, context.groupId, Date.now()) as Row[])
      .map((session) => ({ name: String(session.name), expiresAt: Number(session.expires_at), status: status(session.status) as "ready" | "paused" | "completed", workerName: session.worker_name === null ? null : String(session.worker_name), files: (context.store.db.prepare("SELECT path,content_secret,bytes,revision FROM runtime_session_files WHERE session_id = ? ORDER BY path").all(String(session.id)) as Row[]).map((file) => ({ path: String(file.path), contentSecret: String(file.content_secret), bytes: Number(file.bytes), revision: Number(file.revision) })) })),
    functions: (context.store.db.prepare("SELECT f.name,w.name AS worker_name FROM runtime_functions f JOIN runtime_workers w ON w.id = f.worker_id WHERE f.environment_id = ? AND f.group_id = ? AND w.status IN ('ready','paused') AND w.expires_at > ? ORDER BY f.name").all(context.environmentId, context.groupId, Date.now()) as Row[]).map((fn) => ({ name: String(fn.name), workerName: String(fn.worker_name) })),
    bindings: (context.store.db.prepare("SELECT b.name,w.name AS worker_name,b.target_domain,b.target_action,r.name AS target_resource_name,b.expires_at FROM runtime_bindings b JOIN runtime_workers w ON w.id = b.worker_id JOIN platform_data_resources r ON r.id = b.target_resource_id WHERE b.environment_id = ? AND b.group_id = ? AND b.revoked_at IS NULL AND b.expires_at > ? AND w.status IN ('ready','paused') AND w.expires_at > ? AND (r.expires_at IS NULL OR r.expires_at > ?) ORDER BY b.name").all(context.environmentId, context.groupId, Date.now(), Date.now(), Date.now()) as Row[]).map((binding) => ({ name: String(binding.name), workerName: String(binding.worker_name), targetDomain: String(binding.target_domain), targetAction: String(binding.target_action), targetResourceName: String(binding.target_resource_name), expiresAt: Number(binding.expires_at) })),
  };
}

export function restoreSnapshotArtifacts(context: PlatformContext, snapshot: unknown): { workers: number; sessions: number; functions: number; bindings: number } {
  if (!context.owner) throw new Error("Only the environment owner can restore trusted runtime code");
  install(context.store); const value = record(snapshot); const workers = Array.isArray(value.workers) ? value.workers : []; const sessions = Array.isArray(value.sessions) ? value.sessions : []; const functions = Array.isArray(value.functions) ? value.functions : []; const bindings = Array.isArray(value.bindings) ? value.bindings : [];
  const workerByName = new Map<string, string>(); let restoredWorkers = 0, restoredSessions = 0, restoredFunctions = 0, restoredBindings = 0; const now = Date.now(); const groups = new Groups(context.store);
  const targetGroup = groups.get(context.groupId);
  if (!targetGroup || targetGroup.environmentId !== context.environmentId || targetGroup.state !== "active") throw new Error("Snapshot target group is unavailable");
  context.store.db.exec("SAVEPOINT runtime_snapshot_restore");
  try {
    for (const raw of workers) {
      const item = record(raw); const name = string(item.name, "worker name", 63); if (!namePattern.test(name)) throw new Error("worker name is invalid"); const expiresAt = futureSnapshotExpiry(item.expiresAt, now, "worker expiry");
      const source = decryptCode(context, string(item.codeSecret, "worker source", Math.ceil(maxCodeBytes * 4 / 3) + 512)); const codeSecret = encryptCode(context, source); const codeSha256 = string(item.codeSha256, "worker hash", 64); const language = sourceLanguage(item.language); if (!/^[a-f0-9]{64}$/.test(codeSha256)) throw new Error("worker hash is invalid");
      const workerId = randomUUID(), revisionId = randomUUID(), state = item.status === "paused" ? "paused" : "ready", maxConcurrent = integer(item.maxConcurrent, 1, 1, 8, "maxConcurrent");
      context.store.db.prepare("INSERT INTO runtime_workers(id,project_id,environment_id,group_id,name,status,trusted,current_revision_id,max_concurrent,expires_at,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)").run(workerId, context.projectId, context.environmentId, context.groupId, name, state, revisionId, maxConcurrent, expiresAt, now, now);
      context.store.db.prepare("INSERT INTO runtime_revisions(id,worker_id,code_secret,code_sha256,language,created_at,expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(revisionId, workerId, codeSecret, codeSha256, language, now, expiresAt);
      groups.addMember(context.groupId, "workers", workerId, "owned");
      workerByName.set(name, workerId); restoredWorkers += 1;
    }
    for (const raw of sessions) {
      const item = record(raw); const name = string(item.name, "session name", 63); if (!namePattern.test(name)) throw new Error("session name is invalid"); const expiresAt = futureSnapshotExpiry(item.expiresAt, now, "session expiry");
      const workerName = item.workerName === null || item.workerName === undefined ? null : string(item.workerName, "workerName", 63); const workerId = workerName ? workerByName.get(workerName) ?? null : null; const sessionId = randomUUID(); const state = ["ready", "paused", "completed"].includes(String(item.status)) ? String(item.status) : "ready";
      context.store.db.prepare("INSERT INTO runtime_sessions(id,project_id,environment_id,group_id,name,status,worker_id,expires_at,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(sessionId, context.projectId, context.environmentId, context.groupId, name, state, workerId, expiresAt, now, now);
      const files = Array.isArray(item.files) ? item.files : [];
      for (const rawFile of files) { const file = record(rawFile); const path = string(file.path, "file path", 160); if (!/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(path)) throw new Error("file path is invalid"); const encrypted = string(file.contentSecret, "file content", 100_000); const restored = sessionStoredValue(context.store.vault.decrypt<unknown>(encrypted), 64 * 1024); context.store.db.prepare("INSERT INTO runtime_session_files(session_id,path,content_secret,bytes,revision,updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(sessionId, path, context.store.vault.encrypt(restored.secret), restored.bytes.length, integer(file.revision, 1, 1, Number.MAX_SAFE_INTEGER, "file revision"), now); }
      groups.addMember(context.groupId, "sessions", sessionId, "owned");
      restoredSessions += 1;
    }
    for (const raw of functions) {
      const item = record(raw); const name = string(item.name, "function name", 63); const workerName = string(item.workerName, "function workerName", 63); const workerId = workerByName.get(workerName);
      if (!namePattern.test(name) || !workerId) throw new Error("Snapshot function is invalid");
      context.store.db.prepare("INSERT INTO runtime_functions(id,project_id,environment_id,group_id,name,worker_id,created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(randomUUID(), context.projectId, context.environmentId, context.groupId, name, workerId, now);
      restoredFunctions += 1;
    }
    for (const raw of bindings) {
      const item = record(raw); const name = string(item.name, "binding name", 63); const workerName = string(item.workerName, "binding workerName", 63); const targetDomain = string(item.targetDomain, "binding targetDomain", 32); const targetAction = string(item.targetAction, "binding targetAction", 32); const targetResourceName = string(item.targetResourceName, "binding targetResourceName", 63); const workerId = workerByName.get(workerName); const expiresAt = futureSnapshotExpiry(item.expiresAt, now, "binding expiry");
      if (!namePattern.test(name) || !workerId || !bindingActions[targetDomain]?.has(targetAction)) throw new Error("Snapshot binding is invalid");
      const resource = context.store.db.prepare("SELECT id FROM platform_data_resources WHERE environment_id = ? AND group_id = ? AND domain = ? AND name = ? AND (expires_at IS NULL OR expires_at > ?)").get(context.environmentId, context.groupId, targetDomain, targetResourceName, now) as { id?: unknown } | undefined;
      if (!resource || typeof resource.id !== "string") throw new Error("Snapshot binding target is unavailable");
      context.store.db.prepare("INSERT INTO runtime_bindings(id,project_id,environment_id,group_id,name,worker_id,target_domain,target_action,target_resource_id,revoked_at,expires_at,created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)").run(randomUUID(), context.projectId, context.environmentId, context.groupId, name, workerId, targetDomain, targetAction, resource.id, expiresAt, now);
      restoredBindings += 1;
    }
    context.store.db.exec("RELEASE SAVEPOINT runtime_snapshot_restore");
  } catch (error) { context.store.db.exec("ROLLBACK TO SAVEPOINT runtime_snapshot_restore; RELEASE SAVEPOINT runtime_snapshot_restore"); throw error; }
  return { workers: restoredWorkers, sessions: restoredSessions, functions: restoredFunctions, bindings: restoredBindings };
}

/** Group deletion happens after grants are revoked. Only this group's owned runtime metadata is removed. */
export function cleanupGroup(store: Store, groupId: string): void {
  if (!uuid.test(groupId)) throw new Error("Group is invalid"); install(store);
  store.db.exec("SAVEPOINT runtime_group_cleanup");
  try {
    store.db.prepare("DELETE FROM runtime_runs WHERE group_id = ?").run(groupId);
    store.db.prepare("DELETE FROM runtime_functions WHERE group_id = ?").run(groupId);
    store.db.prepare("DELETE FROM runtime_bindings WHERE group_id = ?").run(groupId);
    store.db.prepare("DELETE FROM runtime_dynamic_sites WHERE group_id = ?").run(groupId);
    store.db.prepare("DELETE FROM runtime_sessions WHERE group_id = ?").run(groupId);
    store.db.prepare("DELETE FROM runtime_revisions WHERE worker_id IN (SELECT id FROM runtime_workers WHERE group_id = ?)").run(groupId);
    store.db.prepare("DELETE FROM runtime_workers WHERE group_id = ?").run(groupId);
    try { store.db.prepare("DELETE FROM platform_group_members WHERE group_id = ? AND resource_kind IN ('workers','sessions','runtime-dynamic-sites')").run(groupId); } catch { /* groups were not installed in an old local store */ }
    store.db.exec("RELEASE SAVEPOINT runtime_group_cleanup");
  } catch (error) { store.db.exec("ROLLBACK TO SAVEPOINT runtime_group_cleanup; RELEASE SAVEPOINT runtime_group_cleanup"); throw error; }
}

function futureSnapshotExpiry(value: unknown, now: number, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= now || (value as number) > now + 86_400_000) throw new Error(`${label} is invalid`);
  return value as number;
}
