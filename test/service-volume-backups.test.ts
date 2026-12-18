import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentClient } from "../src/control/agent-client.ts";
import { createApp } from "../src/control/app.ts";
import { ServiceVolumeBackups } from "../src/control/service-volume-backups.ts";
import { Store } from "../src/control/store.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";

function fixture(platformResult: Record<string, unknown> = { bytes: 2048, checksum: "a".repeat(64) }) {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-service-volume-backups-"));
  const store = new Store(directory);
  const calls: Array<{ domain: string; action: string; input: Record<string, unknown> }> = [];
  const agent = { platform: async (domain: string, action: string, input: Record<string, unknown>) => {
    calls.push({ domain, action, input });
    return platformResult;
  } } as unknown as AgentClient;
  return { directory, store, calls, backups: new ServiceVolumeBackups(store, agent), agent };
}
function service(store: Store, environmentId: string, name: string, state = "stopped", desired = "stopped") {
  const created = store.createService(environmentId, name, {
    source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {},
    volumes: [{ name: "state", mountPath: "/var/lib/state" }], limits: {},
  }, null);
  store.db.prepare("UPDATE services SET state=?, desired=?, container_id=? WHERE id=?").run(state, desired, `${name}-container`, created.serviceId);
  return created.serviceId;
}

test("archives a stopped managed service volume and restores only to a different non-protected stopped environment", async () => {
  const { directory, store, backups, calls } = fixture();
  try {
    const project = store.createProject("Volume backups");
    const sourceEnvironment = store.createEnvironment(project.id, "Production");
    const targetEnvironment = store.createEnvironment(project.id, "Recovery");
    const source = service(store, sourceEnvironment.id, "source");
    const target = service(store, targetEnvironment.id, "target");
    const backup = backups.create(source, "state", "create-key");
    await backups.tick();
    assert.equal(backups.get(backup.id)?.status, "succeeded");
    assert.ok(calls.some((call) => call.action === "create" && JSON.stringify(call).includes("/var/lib")));
    assert.deepEqual(await backups.verify(backup.id), { verified: true, bytes: 2048, checksum: "a".repeat(64) });
    assert.ok(calls.some((call) => call.action === "verify"));
    const restore = backups.restore(backup.id, target, "state", "restore-key");
    await assert.rejects(() => backups.delete(backup.id), /in use/);
    await backups.tick();
    assert.equal(backups.get(restore.id)?.status, "succeeded");
    assert.ok(calls.some((call) => call.action === "restore"));
    assert.throws(() => backups.restore(backup.id, source, "state"), /different environment/);
    store.db.prepare("UPDATE services SET desired='running' WHERE id=?").run(target);
    assert.throws(() => backups.restore(backup.id, target, "state"), /stopped writable/);
    await backups.delete(backup.id);
    assert.equal(backups.get(backup.id), null);
    assert.ok(calls.some((call) => call.action === "delete"));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("scheduled backups skip a running source and keep a durable retry reason", async () => {
  const { directory, store, backups } = fixture();
  try {
    const project = store.createProject("Scheduled volume backups");
    const environment = store.createEnvironment(project.id, "Development");
    const source = service(store, environment.id, "source", "running", "running");
    const policy = backups.createPolicy(source, "state", 5, 2);
    await backups.tick();
    const current = backups.policy(policy.id)!;
    assert.match(current.lastSkipReason ?? "", /running/);
    assert.ok(current.nextAttemptAt > Date.now());
    assert.equal(backups.list(source).length, 0);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("Control records an Agent-reported offsite failure and retention removes an unreferenced older generation", async () => {
  const { directory, store, backups, calls } = fixture({ bytes: 2048, checksum: "a".repeat(64), offsiteConfigured: true, offsiteCopied: false, offsiteError: "Offsite copy failed" });
  try {
    const project = store.createProject("Offsite metadata"); const environment = store.createEnvironment(project.id, "Development"); const source = service(store, environment.id, "source");
    const policy = backups.createPolicy(source, "state", 5, 1);
    await backups.tick();
    const first = backups.list(source)[0]!; assert.equal(first.offsiteError, "Offsite copy failed");
    store.db.prepare("UPDATE service_volume_backup_policies SET next_attempt_at=? WHERE id=?").run(Date.now() - 1, policy.id);
    await backups.tick();
    assert.equal(backups.list(source).length, 1);
    assert.ok(calls.some((call) => call.action === "delete"));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("archived source identity permits verify and restore after the source preview closes and its Volume declaration changes", async () => {
  const { directory, store, backups } = fixture();
  try {
    const project = store.createProject("Archived source");
    const base = store.createEnvironment(project.id, "Development");
    const sourceEnvironment = store.createEnvironment(project.id, "Preview", { sourceEnvironmentId: base.id });
    const targetEnvironment = store.createEnvironment(project.id, "Recovery");
    const source = service(store, sourceEnvironment.id, "source"); const target = service(store, targetEnvironment.id, "target");
    const backup = backups.create(source, "state"); await backups.tick();
    const revision = store.state().services.find((item) => item.id === source)!.revisionId;
    const original = store.db.prepare("SELECT spec_json FROM revisions WHERE id=?").get(revision) as { spec_json: string };
    const changed = JSON.parse(original.spec_json) as Record<string, unknown>; delete changed.volumes;
    store.db.prepare("UPDATE revisions SET spec_json=? WHERE id=?").run(JSON.stringify(changed), revision);
    store.markClosed(sourceEnvironment.id);
    assert.equal((await backups.verify(backup.id)).verified, true);
    const restore = backups.restore(backup.id, target, "state"); await backups.tick();
    assert.equal(backups.get(restore.id)?.status, "succeeded");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("service-volume API is owner and same-origin only and lists jobs with policies", async () => {
  const { directory, store, backups, agent } = fixture();
  try {
    const project = store.createProject("Volume API"); const environment = store.createEnvironment(project.id, "Development"); const source = service(store, environment.id, "source");
    const app = createApp({ allowPasswordSetupForTests: true, store, agent, serviceVolumeBackups: backups, publicDir: directory, sessionTtlMs: 60_000,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler, resources: store.resources,
      resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler });
    const body = JSON.stringify({ serviceId: source, volumeName: "state" });
    const unauthorized = await app.request(new Request("http://control.test/api/v1/service-volume-backups", { method: "POST", headers: { "content-type": "application/json", origin: "http://control.test" }, body }));
    assert.equal(unauthorized.status, 401);
    const setup = await app.request(new Request("http://control.test/api/v1/setup", { method: "POST", headers: { "content-type": "application/json", origin: "http://control.test" }, body: JSON.stringify({ token: store.setupToken(), password: "a safely long local password" }) }));
    const cookie = setup.headers.get("set-cookie")?.split(";")[0]; assert.ok(cookie);
    const csrf = await app.request(new Request("http://control.test/api/v1/service-volume-backups", { method: "POST", headers: { "content-type": "application/json", origin: "https://elsewhere.test", cookie }, body }));
    assert.equal(csrf.status, 403);
    const created = await app.request(new Request("http://control.test/api/v1/service-volume-backups", { method: "POST", headers: { "content-type": "application/json", origin: "http://control.test", cookie }, body }));
    assert.equal(created.status, 202);
    const listed = await app.request(new Request(`http://control.test/api/v1/service-volume-backups?serviceId=${source}`, { headers: { cookie } }));
    assert.equal(listed.status, 200);
    assert.equal((await listed.json() as { items: unknown[]; policies: unknown[] }).items.length, 1);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
