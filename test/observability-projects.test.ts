import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Observability, ObservabilityError } from "../src/control/observability-projects.ts";
import { Store } from "../src/control/store.ts";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-observability-"));
  const store = new Store(directory);
  const project = store.createProject("Errors");
  const environment = store.createEnvironment(project.id, "Production");
  const observability = new Observability(store);
  const monitored = observability.createProject({ name: "Web", projectId: project.id, environmentId: environment.id, retentionDays: 1 });
  const key = observability.createKey(monitored.id);
  return { store, observability, project, environment, monitored, key, dispose() { observability.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("ingest groups events, redacts sensitive data, and deduplicates retries", () => {
  const value = fixture();
  try {
    const input = { eventId: "event-0001", message: "Authorization=secret-value failed 123", exception: { type: "TypeError", value: "API_KEY=leaked" }, environment: "production", release: "v1", tags: { request_id: "123" } };
    const first = value.observability.ingest(value.key.publicKey, value.key.secret, input, 120, 1_000);
    assert.equal(first.deduplicated, false);
    const retry = value.observability.ingest(value.key.publicKey, value.key.secret, input, 120, 1_001);
    assert.equal(retry.deduplicated, true);
    assert.equal(retry.issueId, first.issueId);
    const second = value.observability.ingest(value.key.publicKey, value.key.secret, { ...input, eventId: "event-0002" }, 120, 1_002);
    assert.equal(second.issueId, first.issueId);
    const issue = value.observability.issue(value.monitored.id, first.issueId)!;
    assert.equal(issue.occurrenceCount, 2);
    assert.equal(issue.representativeEvent.message.includes("secret-value"), false);
    assert.equal(issue.representativeEvent.exception?.value.includes("leaked"), false);
  } finally { value.dispose(); }
});

test("public ingest keys are scoped, revocable, and never grant source-map access", () => {
  const value = fixture();
  try {
    assert.throws(() => value.observability.ingest(value.key.publicKey, "wrong", { eventId: "event-0001", message: "no" }, 10), (error: unknown) => error instanceof ObservabilityError && error.status === 401);
    const release = value.observability.createRelease(value.monitored.id, { version: "v1", commitSha: "a".repeat(40) });
    const uploaded = value.observability.putSourceMap(value.monitored.id, { releaseId: String(release.id), artifact: "app.js", content: "SECRET_TOKEN=not-public" });
    assert.ok(uploaded.id);
    assert.equal(value.observability.sourceMap(value.monitored.id, String(release.id), "app.js"), "SECRET_TOKEN=not-public");
    assert.equal(value.observability.revokeKey(value.monitored.id, value.key.id), true);
    assert.throws(() => value.observability.ingest(value.key.publicKey, value.key.secret, { eventId: "event-0001", message: "no" }, 10), /credentials/);
  } finally { value.dispose(); }
});

test("an authenticated release source map symbolicates stored stack frames", () => {
  const value = fixture();
  try {
    const release = value.observability.createRelease(value.monitored.id, { version: "v1" });
    value.observability.putSourceMap(value.monitored.id, { releaseId: String(release.id), artifact: "app.js", content: JSON.stringify({ version: 3, sources: ["src/original.ts"], names: [], mappings: "AAAA" }) });
    const result = value.observability.ingest(value.key.publicKey, value.key.secret, { eventId: "source-map-event", message: "mapped", release: "v1", frames: [{ filename: "https://assets.example.test/app.js", line: 1, column: 0 }] }, 100);
    const issue = value.observability.issue(value.monitored.id, result.issueId)!;
    assert.equal(issue.representativeEvent.frames[0]?.filename, "src/original.ts");
    assert.equal(issue.representativeEvent.frames[0]?.line, 1);
  } finally { value.dispose(); }
});

test("a resolved Issue is reopened and observed when it recurs in a new release", () => {
  const value = fixture();
  try {
    const observed: string[] = [];
    value.observability.setIssueObserver((issue) => observed.push(issue.id));
    const first = value.observability.ingest(value.key.publicKey, value.key.secret, { eventId: "recurrence-1", message: "same failure", release: "v1" }, 50);
    value.observability.actOnIssue(value.monitored.id, first.issueId, { action: "resolve" });
    value.observability.ingest(value.key.publicKey, value.key.secret, { eventId: "recurrence-2", message: "same failure", release: "v2" }, 50);
    assert.equal(value.observability.issue(value.monitored.id, first.issueId)?.status, "unresolved");
    assert.deepEqual(observed, [first.issueId, first.issueId]);
  } finally { value.dispose(); }
});

test("native service errors inherit the deployed revision as a release", () => {
  const value = fixture();
  try {
    const service = value.store.createService(value.environment.id, "native", { source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 8080, domains: [], variables: {}, bindings: {}, limits: {} }, null);
    const native = value.observability.createProject({ name: "Native", projectId: value.project.id, environmentId: value.environment.id, nativeServiceId: service.serviceId });
    const key = value.observability.createKey(native.id);
    const received = value.observability.ingest(key.publicKey, key.secret, { eventId: "native-event-1", message: "native failure" }, 50);
    const issue = value.observability.issue(native.id, received.issueId)!;
    assert.ok(issue.lastRelease);
    const release = value.observability.releases(native.id)[0] as { nativeServiceId?: string; deploymentId?: string };
    assert.equal(release.nativeServiceId, service.serviceId);
    assert.ok(release.deploymentId);
  } finally { value.dispose(); }
});

test("event quota preserves a distinct project ingestion budget", () => {
  const value = fixture();
  try {
    const other = value.observability.createProject({ name: "Other", projectId: value.project.id, environmentId: value.environment.id });
    const otherKey = value.observability.createKey(other.id);
    for (let index = 0; index < 1_000; index += 1) value.observability.ingest(value.key.publicKey, value.key.secret, { eventId: `event-${index + 1000}`, message: `failure ${index}` }, 50, 60_000);
    assert.throws(() => value.observability.ingest(value.key.publicKey, value.key.secret, { eventId: "event-overflow", message: "failure" }, 50, 60_000), (error: unknown) => error instanceof ObservabilityError && error.status === 429);
    assert.equal(value.observability.ingest(otherKey.publicKey, otherKey.secret, { eventId: "other-event", message: "accepted" }, 50, 60_000).accepted, true);
  } finally { value.dispose(); }
});

test("management and public ingest APIs preserve their authorization boundary", async () => {
  const value = fixture();
  try {
    const owner = value.store.completeSetup("password hash");
    const session = value.store.createSession(owner, 60_000);
    const app = createApp({
      store: value.store, observability: value.observability,
      agent: { healthy: async () => true } as unknown as AgentClient,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
      resources: value.store.resources,
      resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
      publicDir: value.store.dataDir, sessionTtlMs: 60_000,
    });
    const created = await app.request("http://control/api/v1/observability/projects", {
      method: "POST", headers: { cookie: `kp_session=${session}`, origin: "http://control", "content-type": "application/json" },
      body: JSON.stringify({ name: "API", projectId: value.project.id, environmentId: value.environment.id }),
    });
    assert.equal(created.status, 201, await created.text());
    const ingest = await app.request(`http://control/api/v1/ingest/v1/projects/${value.key.publicKey}/events`, {
      method: "POST", headers: { authorization: `Ingest ${value.key.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ eventId: "public-event-1", message: "failure" }),
    });
    assert.equal(ingest.status, 202, await ingest.text());
    const forbidden = await app.request(`http://control/api/v1/observability/projects/${value.monitored.id}/issues`);
    assert.equal(forbidden.status, 401);
  } finally { value.dispose(); }
});

test("a native Issue exposes its service deployment and verified Git commit link", async () => {
  const value = fixture();
  try {
    const service = value.store.createService(value.environment.id, "native-git", {
      source: { kind: "git", url: "https://github.com/Knotplane/core.git", ref: "a".repeat(40) }, kind: "web", port: 8080,
      domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const native = value.observability.createProject({ name: "Native API", projectId: value.project.id, environmentId: value.environment.id, nativeServiceId: service.serviceId });
    const key = value.observability.createKey(native.id);
    value.observability.ingest(key.publicKey, key.secret, { eventId: "native-api-event", message: "native failure" }, 50);
    const owner = value.store.completeSetup("password hash");
    const session = value.store.createSession(owner, 60_000);
    const app = createApp({ store: value.store, observability: value.observability, agent: { healthy: async () => true } as unknown as AgentClient, reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler, resources: value.store.resources, resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler, publicDir: value.store.dataDir, sessionTtlMs: 60_000 });
    const response = await app.request(`http://control/api/v1/observability/projects/${native.id}/issues`, { headers: { cookie: `kp_session=${session}` } });
    assert.equal(response.status, 200);
    const body = await response.json() as { issues: Array<{ nativeDeployment?: { serviceId: string; commitUrl?: string } }> };
    assert.equal(body.issues[0]?.nativeDeployment?.serviceId, service.serviceId);
    assert.equal(body.issues[0]?.nativeDeployment?.commitUrl, `https://github.com/Knotplane/core/commit/${"a".repeat(40)}`);
  } finally { value.dispose(); }
});

test("alert configuration through an Observability project queues against its backing Knotplane project", async () => {
  const value = fixture();
  const priorAllowlist = process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST;
  try {
    process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST = "hooks.example.test";
    const owner = value.store.completeSetup("password hash");
    const session = value.store.createSession(owner, 60_000);
    const app = createApp({ store: value.store, observability: value.observability, agent: { healthy: async () => true } as unknown as AgentClient, reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler, resources: value.store.resources, resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler, publicDir: value.store.dataDir, sessionTtlMs: 60_000 });
    const settings = await app.request(`http://control/api/v1/observability/projects/${value.monitored.id}/alerts`, { method: "PUT", headers: { cookie: `kp_session=${session}`, origin: "http://control", "content-type": "application/json" }, body: JSON.stringify({ endpoint: "https://hooks.example.test/obs" }) });
    assert.equal(settings.status, 200, await settings.text());
    value.observability.ingest(value.key.publicKey, value.key.secret, { eventId: "alert-issue-event", message: "notify" }, 50);
    const queued = value.store.db.prepare("SELECT project_id,status FROM observability_alert_deliveries_v2").get() as { project_id: string; status: string };
    assert.equal(queued.project_id, value.project.id);
    assert.equal(queued.status, "pending");
  } finally { if (priorAllowlist === undefined) delete process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST; else process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST = priorAllowlist; value.dispose(); }
});

test("monitoring state distinguishes waiting, constrained collection, and stale reception", () => {
  const value = fixture();
  try {
    assert.equal(value.observability.project(value.monitored.id)?.stats.state, "waiting");
    const now = Date.now(), minute = Math.floor(now / 60_000) * 60_000;
    value.observability.db.prepare("INSERT INTO obs_ingestion_stats(observability_project_id,minute,rate_limited) VALUES(?,?,1)").run(value.monitored.id, minute);
    value.observability.db.prepare("UPDATE observability_projects SET last_seen_at=? WHERE id=?").run(now, value.monitored.id);
    assert.equal(value.observability.project(value.monitored.id)?.stats.state, "partial");
    value.observability.db.prepare("UPDATE observability_projects SET last_seen_at=? WHERE id=?").run(now - 16 * 60_000, value.monitored.id);
    assert.equal(value.observability.project(value.monitored.id)?.stats.state, "unavailable");
  } finally { value.dispose(); }
});

test("explicit browser keys allow only their configured origin through CORS", async () => {
  const value = fixture();
  try {
    const browser = value.observability.createKey(value.monitored.id, { browser: true, allowedOrigins: ["https://app.example.test"] });
    assert.equal(browser.secret, null);
    const app = createApp({ store: value.store, observability: value.observability, agent: { healthy: async () => true } as unknown as AgentClient, reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler, resources: value.store.resources, resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler, publicDir: value.store.dataDir, sessionTtlMs: 60_000 });
    const preflight = await app.request(`http://control/api/v1/ingest/v1/projects/${browser.publicKey}/events`, { method: "OPTIONS", headers: { origin: "https://app.example.test" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://app.example.test");
    const accepted = await app.request(`http://control/api/v1/ingest/v1/projects/${browser.publicKey}/events`, { method: "POST", headers: { origin: "https://app.example.test", "content-type": "application/json" }, body: JSON.stringify({ eventId: "browser-event-1", message: "browser failure" }) });
    assert.equal(accepted.status, 202, await accepted.text());
    const rejected = await app.request(`http://control/api/v1/ingest/v1/projects/${browser.publicKey}/events`, { method: "POST", headers: { origin: "https://evil.example.test", "content-type": "application/json" }, body: JSON.stringify({ eventId: "browser-event-2", message: "browser failure" }) });
    assert.equal(rejected.status, 401);
  } finally { value.dispose(); }
});
