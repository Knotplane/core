import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import { Groups } from "../src/control/groups.ts";
import { Platform } from "../src/control/platform.ts";
import { install as installScaling } from "../src/control/scaling.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

function post(path: string, body: Record<string, unknown>, cookie?: string, token?: string): Request {
  return new Request("http://control.test" + path, { method: "POST", headers: { "content-type": "application/json", origin: "http://control.test", ...(cookie ? { cookie } : {}), ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) });
}

test("platform groups scope capabilities and bind protected approval input", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-platform-"));
  const store = new Store(directory);
  const app = createApp({ store, agent: { healthy: async () => true } as unknown as AgentClient, reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler, resources: store.resources, resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler, publicDir: directory, sessionTtlMs: 60_000 });
  try {
    const setup = await app.request(post("/api/v1/setup", { token: store.setupToken(), password: "a safely long local password" }));
    const cookie = setup.headers.get("set-cookie")?.split(";")[0]; assert.ok(cookie);
    const project = await (await app.request(post("/api/v1/projects", { name: "Platform" }, cookie))).json() as { id: string };
    const environment = await (await app.request(post("/api/v1/environments", { projectId: project.id, name: "Development" }, cookie))).json() as { id: string };
    const created = await app.request(post("/api/v1/platform/groups/create", { environmentId: environment.id, name: "site-builds" }, cookie));
    assert.equal(created.status, 200);
    const group = await created.json() as { id: string };
    const grant = await app.request(post("/api/v1/platform/grants/issue", { environmentId: environment.id, groupId: group.id, audience: "builder", operations: ["databases.list"], expiresAt: Date.now() + 60_000 }, cookie));
    const token = (await grant.json() as { token: string }).token;
    assert.equal((await app.request(post("/api/v1/platform/databases/list", { environmentId: environment.id, groupId: group.id, audience: "builder" }, undefined, token))).status, 200);
    assert.equal((await app.request(post("/api/v1/platform/databases/list", { environmentId: environment.id, groupId: group.id, audience: "wrong" }, cookie, "kp_cap_invalid"))).status, 401);
    const production = await (await app.request(post("/api/v1/environments", { projectId: project.id, name: "production" }, cookie))).json() as { id: string };
    const plan = await app.request(post("/api/v1/platform/groups/create", { environmentId: production.id, name: "release-assets" }, cookie));
    assert.equal(plan.status, 202);
    const approval = (await plan.json() as { approval: { id: string; specHash: string } }).approval;
    const approved = await app.request(post("/api/v1/platform/groups/create", { environmentId: production.id, name: "changed-after-plan", approval }, cookie));
    assert.equal(approved.status, 200);
    assert.equal((await approved.json() as { name: string }).name, "release-assets");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("platform action names permit the underscore used by MCP actions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-platform-action-"));
  const store = new Store(directory);
  const app = createApp({ store, agent: { healthy: async () => true } as unknown as AgentClient, reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler, resources: store.resources, resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler, publicDir: directory, sessionTtlMs: 60_000 });
  try {
    // Authentication is checked after route validation. A 401 proves the
    // request reached the platform handler instead of being rejected as an
    // invalid route (the historical behavior for ai_propose).
    const response = await app.request(post("/api/v1/platform/mcp/ai_propose", {}));
    assert.equal(response.status, 401);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("expired and deleted groups deny immediately while cleanup retries durably", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-platform-groups-"));
  const store = new Store(directory);
  const originalNow = Date.now;
  let clock = originalNow();
  Date.now = () => clock;
  try {
    const project = store.createProject("Lifecycle");
    const environment = store.createEnvironment(project.id, "Development");
    const groups = new Groups(store);
    const source = groups.create(environment.id, { name: "source", expiresAt: clock + 10_000 });
    const target = groups.create(environment.id, { name: "target" });
    const resourceId = randomUUID();
    groups.addMember(source.id, "documents", resourceId);
    const capability = groups.issue(source.id, { audience: "reader", operations: ["documents.get"], expiresAt: clock + 9_000 });
    groups.issueShare(source.id, { targetGroupId: target.id, resourceKind: "documents", resourceId, operations: ["documents.get"], expiresAt: clock + 9_000 });

    clock += 10_001;
    assert.equal(groups.get(source.id), null, "a read must deny expiry without recursively deleting");
    assert.equal(groups.list(environment.id).some((item) => item.id === source.id), false);
    assert.equal(groups.authorize(capability.token, environment.id, source.id, "documents.get", "reader"), null);
    assert.equal(groups.pendingCleanup().length, 0, "reads leave lifecycle cleanup for tick");

    assert.doesNotThrow(() => groups.expire());
    assert.equal(groups.get(source.id), null);
    assert.equal(groups.cleanupState(source.id).every((item) => item.state === "pending"), true);
    const sharedMembership = store.db.prepare("SELECT 1 FROM platform_group_members WHERE group_id = ? AND resource_kind = 'documents' AND resource_id = ?").get(target.id, resourceId);
    assert.equal(sharedMembership, undefined, "source deletion removes target shared membership atomically");

    const explicit = groups.create(environment.id, { name: "explicit" });
    const explicitCapability = groups.issue(explicit.id, { audience: "operator", operations: ["documents.list"], expiresAt: clock + 9_000 });
    groups.delete(explicit.id);
    assert.equal(groups.get(explicit.id), null);
    assert.equal(groups.authorize(explicitCapability.token, environment.id, explicit.id, "documents.list", "operator"), null);
    assert.equal(groups.cleanupState(explicit.id).length, 6);

    groups.noteCleanupAttempt(source.id, "runtime");
    groups.failCleanup(source.id, "runtime", new Error("transient adapter failure"));
    const platform = new Platform({ store, agent: { platform: async () => ({}) } as unknown as AgentClient, backups: {} as never, changes: {} as never });
    await platform.tick();
    const firstPass = groups.cleanupState(source.id);
    assert.equal(firstPass.every((item) => item.state === "completed"), true);
    assert.equal(firstPass.find((item) => item.adapter === "runtime")?.attempts, 2, "failed adapters are retried");
    const repeatAttempts = firstPass.map((item) => item.attempts);
    await platform.tick();
    assert.deepEqual(groups.cleanupState(source.id).map((item) => item.attempts), repeatAttempts, "completed cleanup is idempotent across ticks");
    assert.equal(groups.cleanupState(explicit.id).every((item) => item.state === "completed"), true);
  } finally {
    Date.now = originalNow;
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("existing cleanup tables migrate before a scale lifecycle task is queued", () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-platform-cleanup-migration-"));
  const store = new Store(directory);
  try {
    // Simulate a database created before the scaling adapter existed, with a
    // Group whose old cleanup work was already marked complete.
    const initial = new Groups(store);
    const project = store.createProject("Cleanup migration");
    const environment = store.createEnvironment(project.id, "Development");
    const group = initial.create(environment.id, { name: "legacy" });
    const serviceId = store.createService(environment.id, "web", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: ["legacy-cleanup.test"], variables: {}, bindings: {}, limits: {},
    }, null).serviceId;
    installScaling(store);
    store.db.prepare("INSERT INTO scale_policies(service_id, project_id, environment_id, group_id, revision_id, replicas, idle_ms, updated_at) VALUES (?, ?, ?, ?, '', 1, NULL, ?)").run(serviceId, project.id, environment.id, group.id, Date.now());
    store.db.exec("DROP TABLE platform_group_cleanup; CREATE TABLE platform_group_cleanup (group_id TEXT NOT NULL REFERENCES platform_groups(id), adapter TEXT NOT NULL CHECK(adapter IN ('data-plane','automation','runtime','extensions')), state TEXT NOT NULL CHECK(state IN ('pending','failed','completed')), attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(group_id, adapter));");
    store.db.prepare("UPDATE platform_groups SET state = 'deleted' WHERE id = ?").run(group.id);
    for (const adapter of ["data-plane", "automation", "runtime", "extensions"])
      store.db.prepare("INSERT INTO platform_group_cleanup(group_id, adapter, state, attempts, last_error, created_at, updated_at) VALUES (?, ?, 'completed', 1, NULL, ?, ?)").run(group.id, adapter, Date.now(), Date.now());

    const groups = new Groups(store);
    assert.deepEqual(groups.cleanupState(group.id), [
      { adapter: "automation", state: "completed", attempts: 1 },
      { adapter: "data-plane", state: "completed", attempts: 1 },
      { adapter: "extensions", state: "completed", attempts: 1 },
      { adapter: "runtime", state: "completed", attempts: 1 },
      { adapter: "scaling", state: "pending", attempts: 0 },
    ]);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("group lifecycle removes only its scale policies and retries without overwriting a new owner", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-platform-scale-cleanup-"));
  const store = new Store(directory);
  const removed: string[] = [];
  const reconciled: string[] = [];
  let failServiceId = "";
  try {
    store.completeSetup("test-password-hash");
    const project = store.createProject("Scale cleanup");
    const environment = store.createEnvironment(project.id, "Development");
    const createWeb = (name: string) => store.createService(environment.id, name, {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: [`${name}.cleanup.test`], variables: {}, bindings: {}, limits: {},
    }, null).serviceId;
    const reconfigured = createWeb("reconfigured");
    const released = createWeb("released");
    const neighbor = createWeb("neighbor");
    const expiredService = createWeb("expired");
    const agent = {
      platform: async (_domain: string, action: string, input: Record<string, unknown>) => {
        if (action === "remove") {
          const serviceId = String((input.request as { serviceId?: string } | undefined)?.serviceId);
          if (serviceId === failServiceId) throw new Error("temporary agent failure");
          removed.push(serviceId);
        }
        if (action === "sync") return { runningReplicas: 1 };
        return {};
      },
      reconcile: async (input: Record<string, unknown>) => { reconciled.push(String(input.serviceId)); },
    } as unknown as AgentClient;
    const platform = new Platform({ store, agent, backups: {} as never, changes: {} as never });
    const source = platform.groups.create(environment.id, { name: "source" });
    const replacement = platform.groups.create(environment.id, { name: "replacement" });
    const other = platform.groups.create(environment.id, { name: "other" });
    const expired = platform.groups.create(environment.id, { name: "expired", expiresAt: Date.now() + 60_000 });
    const configure = (groupId: string, serviceId: string) => platform.executeOwner("scale", "configure", {
      environmentId: environment.id, groupId, serviceId, replicas: 1,
    });
    await configure(source.id, reconfigured);
    await configure(source.id, released);
    await configure(other.id, neighbor);
    await configure(expired.id, expiredService);
    failServiceId = reconfigured;

    await platform.executeOwner("groups", "delete", { environmentId: environment.id, groupId: source.id, id: source.id });
    assert.equal(platform.groups.cleanupState(source.id).find((task) => task.adapter === "scaling")?.state, "failed");
    assert.ok(store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id = ? AND group_id = ?").get(reconfigured, source.id));

    // A new active Group can take over the same public service while the old
    // Group's cleanup is waiting to retry. The old task must leave it intact.
    failServiceId = "";
    await configure(replacement.id, reconfigured);
    // Expiry follows the same durable cleanup path as an explicit deletion.
    store.db.prepare("UPDATE platform_groups SET expires_at = ? WHERE id = ?").run(Date.now() - 1, expired.id);
    await platform.tick();

    const policies = (store.db.prepare("SELECT service_id, group_id FROM scale_policies ORDER BY service_id").all() as Array<{ service_id: string; group_id: string }>).map((row) => ({ ...row }));
    assert.deepEqual(policies, [
      { service_id: reconfigured, group_id: replacement.id },
      { service_id: neighbor, group_id: other.id },
    ].sort((left, right) => left.service_id.localeCompare(right.service_id)));
    assert.ok(removed.includes(released), "the deleted Group releases its public route");
    assert.ok(reconciled.includes(released), "the ordinary route is reconciled after removal");
    assert.ok(removed.includes(expiredService), "an expired Group also releases its public route");
    assert.ok(reconciled.includes(expiredService), "an expired Group restores the direct route");
    assert.equal(removed.includes(reconfigured), false, "the replacement policy was not removed");
    assert.equal(platform.groups.cleanupState(source.id).find((task) => task.adapter === "scaling")?.state, "completed");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a scale configure that crosses Group deletion leaves a reclaimable policy", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-platform-scale-cross-delete-"));
  const store = new Store(directory);
  let entered!: () => void;
  let release!: () => void;
  const syncEntered = new Promise<void>((resolve) => { entered = resolve; });
  const syncRelease = new Promise<void>((resolve) => { release = resolve; });
  const removed: string[] = [];
  const reconciled: string[] = [];
  try {
    store.completeSetup("test-password-hash");
    const project = store.createProject("Scale cross delete");
    const environment = store.createEnvironment(project.id, "Development");
    const serviceId = store.createService(environment.id, "web", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: ["cross-delete.test"], variables: {}, bindings: {}, limits: {},
    }, null).serviceId;
    const agent = {
      platform: async (_domain: string, action: string, input: Record<string, unknown>) => {
        if (action === "sync") { entered(); await syncRelease; return { runningReplicas: 1 }; }
        if (action === "remove") removed.push(String((input.request as { serviceId?: string }).serviceId));
        return {};
      },
      reconcile: async (input: Record<string, unknown>) => { reconciled.push(String(input.serviceId)); },
    } as unknown as AgentClient;
    const platform = new Platform({ store, agent, backups: {} as never, changes: {} as never });
    const group = platform.groups.create(environment.id, { name: "cross-delete" });
    const configuring = platform.executeOwner("scale", "configure", { environmentId: environment.id, groupId: group.id, serviceId, replicas: 1 });
    await syncEntered;
    await platform.executeOwner("groups", "delete", { environmentId: environment.id, groupId: group.id, id: group.id });
    release();
    await assert.rejects(configuring, /Group is unavailable/);
    assert.equal(store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id = ?").get(serviceId), undefined);
    assert.deepEqual(removed, [serviceId]);
    assert.deepEqual(reconciled, [serviceId]);
    await platform.tick();
    assert.equal(platform.groups.cleanupState(group.id).find((task) => task.adapter === "scaling")?.state, "completed");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("overlapping lifecycle ticks do not duplicate an in-flight scale cleanup", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-platform-scale-cleanup-lock-"));
  const store = new Store(directory);
  let entered!: () => void;
  let release!: () => void;
  const removalEntered = new Promise<void>((resolve) => { entered = resolve; });
  const removalRelease = new Promise<void>((resolve) => { release = resolve; });
  let removals = 0;
  try {
    store.completeSetup("test-password-hash");
    const project = store.createProject("Scale cleanup lock");
    const environment = store.createEnvironment(project.id, "Development");
    const serviceId = store.createService(environment.id, "web", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: ["cleanup-lock.test"], variables: {}, bindings: {}, limits: {},
    }, null).serviceId;
    const agent = {
      platform: async (_domain: string, action: string) => {
        if (action === "sync") return { runningReplicas: 1 };
        if (action === "remove") { removals += 1; entered(); await removalRelease; }
        return {};
      },
      reconcile: async () => undefined,
    } as unknown as AgentClient;
    const platform = new Platform({ store, agent, backups: {} as never, changes: {} as never });
    const group = platform.groups.create(environment.id, { name: "locked-cleanup" });
    await platform.executeOwner("scale", "configure", { environmentId: environment.id, groupId: group.id, serviceId, replicas: 1 });
    const deleting = platform.executeOwner("groups", "delete", { environmentId: environment.id, groupId: group.id, id: group.id });
    await removalEntered;
    const ticking = platform.tick();
    release();
    await Promise.all([deleting, ticking]);
    assert.equal(removals, 1);
    assert.equal(platform.groups.cleanupState(group.id).find((task) => task.adapter === "scaling")?.attempts, 1);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("worker binding intent dispatches once and never from a replay or failed run", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-platform-binding-"));
  const store = new Store(directory);
  const calls: Array<Record<string, unknown>> = [];
  try {
    const project = store.createProject("Bindings");
    const environment = store.createEnvironment(project.id, "Development");
    let bindingId = "";
    const agent = {
      platform: async (domain: string, action: string, input: Record<string, unknown>) => {
        calls.push({ domain, action, input });
        if (action !== "run") return {};
        const value = input.input as { mode?: string } | undefined;
        return { status: value?.mode === "fail" ? "failed" : "succeeded", durationMs: 1, output: { binding: { bindingId, input: { key: "worker", value: { source: "worker" }, expectedRevision: 0 } } } };
      },
    } as unknown as AgentClient;
    const platform = new Platform({ store, agent, backups: {} as never, changes: {} as never });
    const group = platform.groups.create(environment.id, { name: "workers" });
    const document = await platform.executeOwner("documents", "create", { environmentId: environment.id, groupId: group.id, name: "output" }) as { id: string };
    const worker = await platform.executeOwner("workers", "create", { environmentId: environment.id, groupId: group.id, name: "writer", trusted: true, code: Buffer.from("async () => ({})").toString("base64url"), expiresInSeconds: 60 }) as { id: string };
    const binding = await platform.executeOwner("bindings", "create", { environmentId: environment.id, groupId: group.id, name: "write-output", workerId: worker.id, targetDomain: "documents", targetAction: "put", targetResourceId: document.id, expiresInSeconds: 60 }) as { id: string };
    bindingId = binding.id;

    const first = await platform.executeOwner("workers", "run", { environmentId: environment.id, groupId: group.id, workerId: worker.id, idempotencyKey: "once", input: { mode: "ok" } }) as { bindingResult?: unknown };
    assert.ok(first.bindingResult, "only a fresh successful run may dispatch its intent");
    const replay = await platform.executeOwner("workers", "run", { environmentId: environment.id, groupId: group.id, workerId: worker.id, idempotencyKey: "once", input: { mode: "ok" } }) as { bindingResult?: unknown; idempotencyReplay?: boolean };
    assert.equal(replay.idempotencyReplay, true);
    assert.equal(replay.bindingResult, undefined);
    const failed = await platform.executeOwner("workers", "run", { environmentId: environment.id, groupId: group.id, workerId: worker.id, idempotencyKey: "failed", input: { mode: "fail" } }) as { status: string; bindingResult?: unknown };
    assert.equal(failed.status, "failed");
    assert.equal(failed.bindingResult, undefined);
    assert.equal(calls.filter((call) => call.action === "run").length, 2, "the cached run does not execute again");
    const rows = store.db.prepare("SELECT count(*) AS count FROM platform_data_records WHERE resource_id = ?").get(document.id) as { count: number };
    assert.equal(rows.count, 1, "the failed output binding was not dispatched");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
