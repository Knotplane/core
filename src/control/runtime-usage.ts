import type { Store } from "./store.ts";

type Row = Record<string, unknown>;

export type RuntimeUsageScope = {
  environmentId: string;
  groupId: string;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const knownKinds = new Set(["worker", "session", "function", "sandbox", "site"]);
const knownStatuses = new Set(["running", "succeeded", "failed", "timed_out"]);

function integer(value: unknown, fallback: number, minimum: number, maximum: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum)
    throw new Error(`${name} is invalid`);
  return value as number;
}

function optionalSessionId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !uuid.test(value)) throw new Error("sessionId is invalid");
  return value;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function runOutcome(row: Row) {
  const storedKind = String(row.kind);
  const kind = storedKind === "dynamic-site" ? "site" : storedKind;
  const status = String(row.status);
  return {
    id: String(row.id),
    ...(row.session_id === null ? {} : { sessionId: String(row.session_id) }),
    kind: knownKinds.has(kind) ? kind : "unknown",
    status: knownStatuses.has(status) ? status : "unknown",
    startedAt: number(row.started_at),
    completedAt: nullableNumber(row.completed_at),
    durationMs: nullableNumber(row.duration_ms),
    ...(nullableNumber(row.cpu_time_ms) === null ? {} : { cpuTimeMs: nullableNumber(row.cpu_time_ms) }),
    ...(nullableNumber(row.memory_bytes) === null ? {} : { memoryBytes: nullableNumber(row.memory_bytes) }),
    ...(nullableNumber(row.network_bytes) === null ? {} : { networkBytes: nullableNumber(row.network_bytes) }),
  };
}

function runFilter(scope: RuntimeUsageScope, since: number, sessionId?: string) {
  return {
    where: `environment_id = ? AND group_id = ? AND started_at >= ?${sessionId ? " AND session_id = ?" : ""}`,
    values: sessionId
      ? [scope.environmentId, scope.groupId, since, sessionId]
      : [scope.environmentId, scope.groupId, since],
  };
}

function recentRuns(store: Store, scope: RuntimeUsageScope, since: number, limit: number, sessionId?: string) {
  const filter = runFilter(scope, since, sessionId);
  const rows = store.db.prepare(
    `SELECT id,session_id,kind,status,started_at,completed_at,duration_ms,cpu_time_ms,memory_bytes,network_bytes
     FROM runtime_runs WHERE ${filter.where} ORDER BY started_at DESC, id DESC LIMIT ?`,
  ).all(...filter.values, limit) as Row[];
  return rows.map(runOutcome);
}

function sessions(store: Store, scope: RuntimeUsageScope, since: number) {
  const rows = store.db.prepare(
    `SELECT s.id,s.name,s.status,
      coalesce(files.bytes,0) AS stored_bytes,
      coalesce(files.file_count,0) AS file_count,
      coalesce(runs.runs,0) AS runs,
      coalesce(runs.duration_ms,0) AS duration_ms,
      coalesce(runs.succeeded,0) AS succeeded,
      coalesce(runs.failed,0) AS failed
     FROM runtime_sessions s
     LEFT JOIN (
       SELECT session_id,sum(bytes) AS bytes,count(*) AS file_count
       FROM runtime_session_files GROUP BY session_id
     ) files ON files.session_id = s.id
     LEFT JOIN (
       SELECT session_id,count(*) AS runs,coalesce(sum(duration_ms),0) AS duration_ms,
         coalesce(sum(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END),0) AS succeeded,
         coalesce(sum(CASE WHEN status IN ('failed','timed_out') THEN 1 ELSE 0 END),0) AS failed
       FROM runtime_runs
       WHERE environment_id = ? AND group_id = ? AND started_at >= ? AND session_id IS NOT NULL
       GROUP BY session_id
     ) runs ON runs.session_id = s.id
     WHERE s.environment_id = ? AND s.group_id = ? ORDER BY s.created_at DESC, s.id DESC`,
  ).all(scope.environmentId, scope.groupId, since, scope.environmentId, scope.groupId) as Row[];
  return rows.map((row) => ({
    sessionId: String(row.id),
    name: String(row.name),
    status: String(row.status),
    storedBytes: number(row.stored_bytes),
    fileCount: number(row.file_count),
    runs: number(row.runs),
    durationMs: number(row.duration_ms),
    succeeded: number(row.succeeded),
    failed: number(row.failed),
  }));
}

function summary(store: Store, scope: RuntimeUsageScope, since: number, limit: number, sessionId?: string) {
  const filter = runFilter(scope, since, sessionId);
  const row = store.db.prepare(
    `SELECT count(*) AS runs,coalesce(sum(duration_ms),0) AS duration,
      coalesce(sum(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END),0) AS succeeded,
      coalesce(sum(CASE WHEN status IN ('failed','timed_out') THEN 1 ELSE 0 END),0) AS failed,
      coalesce(sum(CASE WHEN status = 'running' THEN 1 ELSE 0 END),0) AS running,
      coalesce(sum(cpu_time_ms),0) AS cpu_time_ms,
      coalesce(max(memory_bytes),0) AS memory_bytes,
      coalesce(sum(network_bytes),0) AS network_bytes,
      count(cpu_time_ms) AS cpu_samples,
      count(memory_bytes) AS memory_samples,
      count(network_bytes) AS network_samples
     FROM runtime_runs WHERE ${filter.where}`,
  ).get(...filter.values) as Row;
  const storage = store.db.prepare(
    `SELECT coalesce(sum(f.bytes),0) AS bytes, count(*) AS files
     FROM runtime_session_files f JOIN runtime_sessions s ON s.id = f.session_id
     WHERE s.environment_id = ? AND s.group_id = ?${sessionId ? " AND s.id = ?" : ""}`,
  ).get(scope.environmentId, scope.groupId, ...(sessionId ? [sessionId] : [])) as Row;
  return {
    groupId: scope.groupId,
    since,
    ...(sessionId ? { sessionId } : {}),
    runs: number(row.runs),
    durationMs: number(row.duration),
    succeeded: number(row.succeeded),
    failed: number(row.failed),
    running: number(row.running),
    storedBytes: number(storage.bytes),
    storedFiles: number(storage.files),
    recentRuns: recentRuns(store, scope, since, limit, sessionId),
    ...(sessionId ? {} : { sessions: sessions(store, scope, since) }),
    measurements: {
      wallTimeMs: { available: true, source: "runtime run duration" },
      storedBytes: { available: true, source: "persisted session file metadata" },
      cpuTimeMs: Number(row.cpu_samples) > 0 ? { available: true, value: number(row.cpu_time_ms), sampledRuns: number(row.cpu_samples), source: "Docker runtime stats" } : { available: false, reason: "Docker runtime stats were unavailable" },
      memoryBytes: Number(row.memory_samples) > 0 ? { available: true, value: number(row.memory_bytes), sampledRuns: number(row.memory_samples), aggregation: "peak", source: "Docker runtime stats" } : { available: false, reason: "Docker runtime stats were unavailable" },
      networkBytes: Number(row.network_samples) > 0 ? { available: true, value: number(row.network_bytes), sampledRuns: number(row.network_samples), source: "Docker runtime stats" } : { available: false, reason: "Docker runtime stats were unavailable" },
    },
    metering: "runtime wall time and persisted session bytes are measured; Docker runtime stats are reported only when the Agent can sample them",
  };
}

function legacySummary(store: Store, scope: RuntimeUsageScope, since: number) {
  const filter = runFilter(scope, since);
  const row = store.db.prepare(
    `SELECT count(*) AS runs,coalesce(sum(duration_ms),0) AS duration,
      coalesce(sum(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END),0) AS succeeded,
      coalesce(sum(CASE WHEN status IN ('failed','timed_out') THEN 1 ELSE 0 END),0) AS failed
     FROM runtime_runs WHERE ${filter.where}`,
  ).get(...filter.values) as Row;
  return {
    groupId: scope.groupId,
    since,
    runs: number(row.runs),
    durationMs: number(row.duration),
    succeeded: number(row.succeeded),
    failed: number(row.failed),
    metering: "runtime wall time is measured; host CPU and memory attribution is unavailable",
  };
}

/**
 * Returns redacted runtime outcomes and aggregate usage for exactly one Group.
 * Stored inputs, outputs, errors, source code, and session file content never
 * leave this module.
 */
export function runtimeUsage(
  store: Store,
  scope: RuntimeUsageScope,
  action: string,
  input: Row,
): unknown {
  const since = integer(input.since, 0, 0, Number.MAX_SAFE_INTEGER, "since");
  const limit = integer(input.limit, 50, 1, 100, "limit");
  const sessionId = optionalSessionId(input.sessionId);
  if (action === "list") {
    if (input.detail !== undefined && typeof input.detail !== "boolean") throw new Error("detail is invalid");
    // The pre-P2B usage/list response is intentionally kept byte-for-byte
    // compatible for callers that only need the original aggregate.
    if (input.detail !== true) return legacySummary(store, scope, since);
    return summary(store, scope, since, limit, sessionId);
  }
  if (action === "report") return summary(store, scope, since, limit, sessionId);
  if (action === "runs") {
    return {
      groupId: scope.groupId,
      since,
      ...(sessionId ? { sessionId } : {}),
      outcomes: recentRuns(store, scope, since, limit, sessionId),
    };
  }
  throw new Error("Runtime usage action is unsupported");
}
