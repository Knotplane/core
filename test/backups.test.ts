import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentClient } from "../src/control/agent-client.ts";
import { Backups } from "../src/control/backups.ts";
import { Store } from "../src/control/store.ts";
import { createApp } from "../src/control/app.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";

const checksum = "a".repeat(64);

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-backups-"));
  const store = new Store(directory);
  const calls: Array<{ kind: string; input: Record<string, unknown> }> = [];
  const agent = {
    backupPostgres: async (input: Record<string, unknown>) => {
      calls.push({ kind: "backup", input }); return { bytes: 2048, checksum };
    },
    restorePostgres: async (input: Record<string, unknown>) => {
      calls.push({ kind: "restore", input }); return { bytes: 2048, checksum };
    },
  } as unknown as AgentClient;
  return { directory, store, calls, backups: new Backups(store, store.resources, agent) };
}
function runningPostgres(store: Store, protectedEnvironment = false) {
  const project = store.createProject("Backup project");
  const environment = store.createEnvironment(project.id, protectedEnvironment ? "Production" : "Development");
  const resource = store.resources.createResource(environment.id, "main-db", "postgresql");
  store.resources.completeResource(resource.resourceId, "running", "source-container");
  return { environment, resource };
}

test("backs up PostgreSQL and restores only into a new protected environment", async () => {
  const { directory, store, calls, backups } = fixture();
  try {
    const source = runningPostgres(store, true);
    const backup = backups.create(source.resource.resourceId, "backup-key");
    await backups.tick();
    const completed = backups.get(backup.id)!;
    assert.deepEqual([completed.kind, completed.status, completed.bytes, completed.checksum], ["backup", "succeeded", 2048, checksum]);
    assert.equal(calls[0]?.kind, "backup");
    assert.equal((calls[0]?.input.resource as { resourceId: string }).resourceId, source.resource.resourceId);
    assert.equal(JSON.stringify(completed).includes("applicationPassword"), false);
    const restore = backups.restore(backup.id, "Recovered", "restore-key");
    assert.equal(store.environment(restore.targetEnvironmentId!)?.protected, true);
    assert.equal(store.resources.listResources().find((item) => item.id === restore.targetResourceId)?.state, "pending");
    assert.notEqual(
      store.resources.resourceInstance(source.resource.resourceId)?.credentials.applicationPassword,
      store.resources.resourceInstance(restore.targetResourceId!)?.credentials.applicationPassword,
    );
    store.resources.completeResource(restore.targetResourceId!, "running", "target-container");
    await backups.tick();
    assert.equal(backups.get(restore.id)?.status, "succeeded");
    assert.equal(calls[1]?.kind, "restore");
    assert.equal(store.resources.listResources().find((item) => item.id === restore.targetResourceId)?.state, "running");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("retained snapshots restore safely after their preview source closes or expires", async () => {
  const { directory, store, backups } = fixture();
  try {
    const project = store.createProject("Preview recovery project");
    const base = store.createEnvironment(project.id, "Development");
    const closed = store.createEnvironment(project.id, "Closed preview", {
      sourceEnvironmentId: base.id, expiresAt: Date.now() + 60_000,
    });
    const closedResource = store.resources.createResource(closed.id, "closed-db", "postgresql");
    store.resources.completeResource(closedResource.resourceId, "running", "closed-source-container");
    const closedBackup = backups.create(closedResource.resourceId);
    await backups.tick();
    store.markClosed(closed.id);
    assert.throws(() => backups.create(closedResource.resourceId), /unavailable/);
    const closedRestore = backups.restore(closedBackup.id, "Recovered closed preview");
    assert.equal(store.environment(closedRestore.targetEnvironmentId!)?.protected, false);
    store.resources.completeResource(closedRestore.targetResourceId!, "running", "closed-target-container");
    await backups.tick();
    assert.equal(backups.get(closedRestore.id)?.status, "succeeded");

    const expired = store.createEnvironment(project.id, "Expired preview", {
      sourceEnvironmentId: base.id, expiresAt: Date.now() + 60_000,
    });
    const expiredResource = store.resources.createResource(expired.id, "expired-db", "postgresql");
    store.resources.completeResource(expiredResource.resourceId, "running", "expired-source-container");
    const expiredBackup = backups.create(expiredResource.resourceId);
    await backups.tick();
    store.db.prepare("UPDATE environments SET expires_at = ? WHERE id = ?").run(Date.now() - 1, expired.id);
    assert.throws(() => backups.create(expiredResource.resourceId), /unavailable/);
    const expiredRestore = backups.restore(expiredBackup.id, "Recovered expired preview");
    store.resources.completeResource(expiredRestore.targetResourceId!, "running", "expired-target-container");
    await backups.tick();
    assert.equal(backups.get(expiredRestore.id)?.status, "succeeded");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("rejects overwrite-like restores, protects idempotency, and never replays interrupted restore", async () => {
  const { directory, store, backups } = fixture();
  try {
    const source = runningPostgres(store);
    const backup = backups.create(source.resource.resourceId, "same-key");
    assert.equal(backups.create(source.resource.resourceId, "same-key").id, backup.id);
    assert.throws(() => backups.restore(backup.id, "Recovered", "same-key"), /Idempotency key conflicts/);
    await backups.tick();
    assert.throws(() => backups.restore(backup.id, "Production", "restore-production"), /invalid/);
    const restore = backups.restore(backup.id, "Recovered", "restore-key");
    assert.throws(() => backups.restore(backup.id, "Recovered"), /already exists/);
    store.db.prepare("UPDATE backups SET status = 'running' WHERE id = ?").run(restore.id);
    backups.recover();
    assert.equal(backups.get(restore.id)?.status, "failed");
    assert.equal(store.resources.listResources().find((item) => item.id === restore.targetResourceId)?.state, "failed");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("retention reservation prevents a new restore and referenced generations cannot be reserved", async () => {
  const { directory, store, backups } = fixture();
  try {
    const source = runningPostgres(store);
    const backup = backups.create(source.resource.resourceId, "policy-source", "policy-id");
    await backups.tick();
    assert.equal(backups.reservePolicyBackupDeletion(backup.id, "policy-id"), true);
    assert.throws(() => backups.restore(backup.id, "Retention race"), /unavailable/);
    backups.releasePolicyBackupDeletion(backup.id, "policy-id");
    const restore = backups.restore(backup.id, "Retention child");
    assert.ok(restore.id);
    assert.equal(backups.reservePolicyBackupDeletion(backup.id, "policy-id"), false);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("backup API requires an owner session and same-origin requests without exposing archive data", async () => {
  const { directory, store, backups } = fixture();
  try {
    const source = runningPostgres(store);
    const agent = { healthy: async () => true, logs: async () => ({ logs: "" }), backupPostgres: async () => ({ bytes: 2048, checksum }) } as unknown as AgentClient;
    const app = createApp({ allowPasswordSetupForTests: true,
      store, agent, backups, publicDir: directory, sessionTtlMs: 60_000,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
      resources: store.resources,
      resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    });
    const body = JSON.stringify({ resourceId: source.resource.resourceId });
    const unauthorized = await app.request(new Request("http://control.test/api/v1/backups", { method: "POST", headers: { "content-type": "application/json", origin: "http://control.test" }, body }));
    assert.equal(unauthorized.status, 401);
    const setup = await app.request(new Request("http://control.test/api/v1/setup", { method: "POST", headers: { "content-type": "application/json", origin: "http://control.test" }, body: JSON.stringify({ token: store.setupToken(), password: "a safely long local password" }) }));
    const cookie = setup.headers.get("set-cookie")?.split(";")[0]; assert.ok(cookie);
    const csrf = await app.request(new Request("http://control.test/api/v1/backups", { method: "POST", headers: { "content-type": "application/json", origin: "https://elsewhere.test", cookie }, body }));
    assert.equal(csrf.status, 403);
    const created = await app.request(new Request("http://control.test/api/v1/backups", { method: "POST", headers: { "content-type": "application/json", origin: "http://control.test", cookie, "idempotency-key": "api-backup" }, body }));
    assert.equal(created.status, 202);
    const job = await created.json() as { id: string; checksum: string | null }; assert.equal(job.checksum, null);
    const read = await app.request(new Request(`http://control.test/api/v1/backups/${job.id}`, { headers: { cookie } }));
    assert.equal(read.status, 200); assert.equal((await read.text()).includes("applicationPassword"), false);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
