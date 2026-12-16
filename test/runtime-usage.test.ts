import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Groups } from "../src/control/groups.ts";
import { install } from "../src/control/runtime.ts";
import { runtimeUsage } from "../src/control/runtime-usage.ts";
import { Store } from "../src/control/store.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-runtime-usage-"));
  const store = new Store(directory);
  const project = store.createProject("Runtime usage project");
  const environment = store.createEnvironment(project.id, "Development");
  const groups = new Groups(store);
  const group = groups.create(environment.id, { name: "metered" });
  const otherGroup = groups.create(environment.id, { name: "other" });
  install(store);
  return { directory, store, project, environment, group, otherGroup };
}

function addSession(
  store: Store,
  scope: { projectId: string; environmentId: string; groupId: string },
  name: string,
) {
  const id = randomUUID();
  const now = 1_000;
  store.db.prepare(
    "INSERT INTO runtime_sessions(id,project_id,environment_id,group_id,name,status,worker_id,expires_at,created_at,updated_at) VALUES (?, ?, ?, ?, ?, 'completed', NULL, ?, ?, ?)",
  ).run(id, scope.projectId, scope.environmentId, scope.groupId, name, now + 60_000, now, now);
  return id;
}

function addRun(
  store: Store,
  scope: { projectId: string; environmentId: string; groupId: string },
  values: { sessionId?: string; kind: string; status: string; startedAt: number; durationMs?: number | null; output?: string; error?: string },
) {
  const id = randomUUID();
  const completedAt = values.durationMs === undefined || values.durationMs === null ? null : values.startedAt + values.durationMs;
  store.db.prepare(
    "INSERT INTO runtime_runs(id,project_id,environment_id,group_id,worker_id,revision_id,session_id,kind,status,request_key,input_hash,started_at,completed_at,duration_ms,output_json,error) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL, 'redacted-input-hash', ?, ?, ?, ?, ?)",
  ).run(id, scope.projectId, scope.environmentId, scope.groupId, values.sessionId ?? null, values.kind, values.status, values.startedAt, completedAt, values.durationMs ?? null, values.output ?? null, values.error ?? null);
  return id;
}

test("runtime usage reports group/session outcomes, current stored bytes, and only measured fields", () => {
  const { directory, store, project, environment, group, otherGroup } = fixture();
  try {
    const scope = { projectId: project.id, environmentId: environment.id, groupId: group.id };
    const firstSession = addSession(store, scope, "first");
    const secondSession = addSession(store, scope, "second");
    const otherSession = addSession(store, { ...scope, groupId: otherGroup.id }, "other");
    store.db.prepare("INSERT INTO runtime_session_files(session_id,path,content_secret,bytes,revision,updated_at) VALUES (?, ?, 'encrypted-not-disclosed', ?, 1, ?)").run(firstSession, "result.txt", 5, 1_100);
    store.db.prepare("INSERT INTO runtime_session_files(session_id,path,content_secret,bytes,revision,updated_at) VALUES (?, ?, 'another-secret', ?, 1, ?)").run(secondSession, "report.txt", 7, 1_100);
    store.db.prepare("INSERT INTO runtime_session_files(session_id,path,content_secret,bytes,revision,updated_at) VALUES (?, ?, 'foreign-secret', ?, 1, ?)").run(otherSession, "other.txt", 99, 1_100);
    const meteredRun = addRun(store, scope, { sessionId: firstSession, kind: "sandbox", status: "succeeded", startedAt: 100, durationMs: 9, output: '{"token":"never-disclose"}' });
    store.db.prepare("UPDATE runtime_runs SET cpu_time_ms = ?, memory_bytes = ?, network_bytes = ? WHERE id = ?").run(6, 512, 9, meteredRun);
    addRun(store, scope, { sessionId: secondSession, kind: "worker", status: "failed", startedAt: 200, durationMs: 4, error: "never-disclose" });
    addRun(store, scope, { sessionId: secondSession, kind: "dynamic-site", status: "running", startedAt: 300 });
    addRun(store, { ...scope, groupId: otherGroup.id }, { sessionId: otherSession, kind: "worker", status: "succeeded", startedAt: 400, durationMs: 99, output: "other-group-secret" });

    const report = runtimeUsage(store, { environmentId: environment.id, groupId: group.id }, "report", { limit: 10 }) as {
      groupId: string; runs: number; durationMs: number; succeeded: number; failed: number; running: number; storedBytes: number; storedFiles: number;
      recentRuns: Array<{ kind: string; status: string; sessionId?: string }>;
      sessions: Array<{ sessionId: string; storedBytes: number; runs: number }>;
      measurements: Record<string, { available: boolean; value?: number; aggregation?: string }>;
    };
    assert.equal(report.groupId, group.id);
    assert.deepEqual(
      { runs: report.runs, durationMs: report.durationMs, succeeded: report.succeeded, failed: report.failed, running: report.running, storedBytes: report.storedBytes, storedFiles: report.storedFiles },
      { runs: 3, durationMs: 13, succeeded: 1, failed: 1, running: 1, storedBytes: 12, storedFiles: 2 },
    );
    assert.deepEqual(report.recentRuns.map((run) => run.kind).sort(), ["sandbox", "site", "worker"]);
    assert.equal(report.recentRuns.every((run) => run.sessionId === firstSession || run.sessionId === secondSession), true);
    assert.deepEqual(report.sessions.map((session) => ({ sessionId: session.sessionId, storedBytes: session.storedBytes, runs: session.runs })).sort((a, b) => a.sessionId.localeCompare(b.sessionId)), [
      { sessionId: firstSession, storedBytes: 5, runs: 1 },
      { sessionId: secondSession, storedBytes: 7, runs: 2 },
    ].sort((a, b) => a.sessionId.localeCompare(b.sessionId)));
    assert.equal(report.measurements.wallTimeMs?.available, true);
    assert.equal(report.measurements.storedBytes?.available, true);
    assert.deepEqual(report.measurements.cpuTimeMs, { available: true, value: 6, sampledRuns: 1, source: "Docker runtime stats" });
    assert.deepEqual(report.measurements.memoryBytes, { available: true, value: 512, sampledRuns: 1, aggregation: "peak", source: "Docker runtime stats" });
    assert.deepEqual(report.measurements.networkBytes, { available: true, value: 9, sampledRuns: 1, source: "Docker runtime stats" });
    assert.equal(JSON.stringify(report).includes("never-disclose"), false);
    assert.equal(JSON.stringify(report).includes("encrypted-not-disclosed"), false);

    const sessionReport = runtimeUsage(store, { environmentId: environment.id, groupId: group.id }, "report", { sessionId: secondSession }) as { runs: number; storedBytes: number; recentRuns: Array<{ kind: string }>; sessions?: unknown };
    assert.deepEqual({ runs: sessionReport.runs, storedBytes: sessionReport.storedBytes, kinds: sessionReport.recentRuns.map((run) => run.kind).sort(), sessions: sessionReport.sessions }, { runs: 2, storedBytes: 7, kinds: ["site", "worker"], sessions: undefined });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("runtime usage keeps the legacy list response and exposes redacted persisted outcomes", () => {
  const { directory, store, project, environment, group } = fixture();
  try {
    const scope = { projectId: project.id, environmentId: environment.id, groupId: group.id };
    const session = addSession(store, scope, "build");
    addRun(store, scope, { sessionId: session, kind: "worker", status: "succeeded", startedAt: 100, durationMs: 12, output: "output-secret" });
    const legacy = runtimeUsage(store, { environmentId: environment.id, groupId: group.id }, "list", {});
    assert.deepEqual(legacy, {
      groupId: group.id,
      since: 0,
      runs: 1,
      durationMs: 12,
      succeeded: 1,
      failed: 0,
      metering: "runtime wall time is measured; host CPU and memory attribution is unavailable",
    });
    const outcomes = runtimeUsage(store, { environmentId: environment.id, groupId: group.id }, "runs", { sessionId: session, limit: 1 }) as { sessionId: string; outcomes: Array<Record<string, unknown>> };
    assert.equal(outcomes.sessionId, session);
    assert.equal(outcomes.outcomes.length, 1);
    assert.deepEqual(Object.keys(outcomes.outcomes[0]!).sort(), ["completedAt", "durationMs", "id", "kind", "sessionId", "startedAt", "status"]);
    assert.equal(JSON.stringify(outcomes).includes("output-secret"), false);
    assert.throws(() => runtimeUsage(store, { environmentId: environment.id, groupId: group.id }, "report", { sessionId: "not-a-session" }), /sessionId/);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
