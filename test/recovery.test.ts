import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Backups } from "../src/control/backups.ts";
import type { Changes } from "../src/control/changes.ts";
import { execute, install, tick } from "../src/control/recovery.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";
import { Store } from "../src/control/store.ts";

function fixture(): { store: Store; context: PlatformContext; cleanup: () => void; queued: string[] } {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-recovery-control-"));
  const store = new Store(directory);
  store.db.exec(`CREATE TABLE backups (
    id TEXT PRIMARY KEY, kind TEXT, status TEXT, project_id TEXT, environment_id TEXT,
    resource_id TEXT, resource_name TEXT, created_at INTEGER, completed_at INTEGER,
    error TEXT, policy_id TEXT, offsite_copied_at INTEGER, retention_deleting_at INTEGER
  )`);
  const project = store.createProject("Recovery");
  const environment = store.createEnvironment(project.id, "development");
  const created = store.resources.createResource(environment.id, "db", "postgresql");
  const queued: string[] = [];
  const context: PlatformContext = {
    store,
    agent: {} as AgentClient,
    backups: { create(resourceId: string) { queued.push(resourceId); return { id: "job", status: "queued" }; } } as unknown as Backups,
    changes: {} as Changes,
    environmentId: environment.id,
    projectId: project.id,
    groupId: environment.id,
    owner: true,
  };
  install(store);
  return { store, context, queued, cleanup: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("recovery schedules validate scope and queue snapshots without exposing configuration", async () => {
  const testData = fixture();
  try {
    const resourceId = testData.store.resources.resourceInstance(testData.store.resources.listResources()[0]!.id)!.id;
    const policy = await execute(testData.context, "policies", "upsert", { resourceId, intervalMinutes: 5, retainCount: 3 });
    assert.equal((policy as { environmentId: string }).environmentId, testData.context.environmentId);
    assert.equal((policy as { resourceId: string }).resourceId, resourceId);
    assert.equal((policy as { intervalMinutes: number }).intervalMinutes, 5);
    assert.equal((policy as { retainCount: number }).retainCount, 3);
    assert.equal((policy as { offsiteCopy: boolean }).offsiteCopy, false);
    assert.equal((await execute(testData.context, "policies", "list", {} as Record<string, unknown>) as unknown[]).length, 1);
    testData.store.db.prepare("UPDATE recovery_policies SET next_run_at = 0").run();
    await tick(testData.context);
    assert.deepEqual(testData.queued, [resourceId]);
    await assert.rejects(() => execute({ ...testData.context, owner: false }, "policies", "upsert", { resourceId, intervalMinutes: 5, retainCount: 2 }), /owner/);
  } finally { testData.cleanup(); }
});

test("alert endpoint stays encrypted and only accepts operator allowed HTTPS hosts", async () => {
  const testData = fixture();
  const previous = process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST;
  process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST = "alerts.example.test";
  try {
    assert.deepEqual(await execute(testData.context, "alerts", "upsert", { endpoint: "https://alerts.example.test/hooks/a" }), { configured: true });
    assert.deepEqual(await execute(testData.context, "alerts", "list", {}), [{ id: (await execute(testData.context, "alerts", "list", {}) as Array<{ id: string }>)[0]!.id, environmentId: testData.context.environmentId, configured: true, createdAt: (await execute(testData.context, "alerts", "list", {}) as Array<{ createdAt: number }>)[0]!.createdAt, updatedAt: (await execute(testData.context, "alerts", "list", {}) as Array<{ updatedAt: number }>)[0]!.updatedAt }]);
    const raw = testData.store.db.prepare("SELECT encrypted_endpoint FROM recovery_alerts").get() as { encrypted_endpoint: string };
    assert.equal(raw.encrypted_endpoint.includes("alerts.example.test"), false);
    await assert.rejects(() => execute(testData.context, "alerts", "upsert", { endpoint: "http://alerts.example.test/no" }), /allowlist/);
  } finally {
    if (previous === undefined) delete process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST; else process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST = previous;
    testData.cleanup();
  }
});

test("failure delivery is signed, allowlisted and idempotent", async () => {
  const testData = fixture();
  const allowlist = process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST;
  const signing = process.env.KNOTPLANE_ALERT_SIGNING_KEY;
  const originalFetch = globalThis.fetch;
  const received: Array<{ body: string; signature: string | null }> = [];
  process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST = "alerts.example.test";
  process.env.KNOTPLANE_ALERT_SIGNING_KEY = "a".repeat(32);
  globalThis.fetch = async (_url, init) => {
    received.push({ body: String(init?.body), signature: new Headers(init?.headers).get("x-knotplane-signature") });
    return new Response(null, { status: 204 });
  };
  try {
    await execute(testData.context, "alerts", "upsert", { endpoint: "https://alerts.example.test/hooks" });
    const resource = testData.store.resources.listResources()[0]!;
    const id = "c3f3e7b5-412e-4be3-bc3b-15ccb96288a4";
    testData.store.db.prepare(`INSERT INTO backups(id,kind,status,project_id,environment_id,resource_id,resource_name,created_at,completed_at,error)
      VALUES (?, 'backup', 'failed', ?, ?, ?, 'db', 1, 2, 'failed')`).run(id, testData.context.projectId, testData.context.environmentId, resource.id);
    await tick(testData.context);
    await tick(testData.context);
    assert.equal(received.length, 1);
    assert.match(received[0]!.signature ?? "", /^sha256=[a-f0-9]{64}$/);
    assert.equal(received[0]!.body.includes("https://"), false);
  } finally {
    globalThis.fetch = originalFetch;
    if (allowlist === undefined) delete process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST; else process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST = allowlist;
    if (signing === undefined) delete process.env.KNOTPLANE_ALERT_SIGNING_KEY; else process.env.KNOTPLANE_ALERT_SIGNING_KEY = signing;
    testData.cleanup();
  }
});

test("retention deletes only policy-owned encrypted generations after verified offsite copy", async () => {
  const testData = fixture();
  const resourceId = testData.store.resources.listResources()[0]!.id;
  const copied = new Set<string>(); const deleted: string[] = []; const calls: string[] = [];
  const policyBackups = ["new", "old-a", "old-b"].map((id, index) => ({ id, status: "succeeded", checksum: `${String(index + 1).repeat(64)}`, offsiteCopiedAt: null }));
  const reservations = new Set<string>();
  const backups = {
    create(resource: string) { return { id: "scheduled", status: "queued", resource }; },
    policyBackups() { return policyBackups.map((item) => ({ ...item, offsiteCopiedAt: copied.has(item.id) ? 1 : null })); },
    markOffsiteCopied(id: string) { copied.add(id); },
    reservePolicyBackupDeletion(id: string) { reservations.add(id); return true; },
    releasePolicyBackupDeletion(id: string) { reservations.delete(id); },
    forgetPolicyBackup(id: string) { if (!reservations.has(id)) return false; deleted.push(id); return true; },
  } as unknown as Backups;
  const agent = { calls, async platform(_domain: string, action: string) { this.calls.push(action); return { copied: true, deleted: true }; } };
  const context = { ...testData.context, backups, agent: agent as unknown as AgentClient };
  try {
    await execute(context, "policies", "upsert", { resourceId, intervalMinutes: 5, retainCount: 1, offsiteCopy: true });
    for (const item of policyBackups) testData.store.db.prepare("INSERT INTO backups(id,kind,status,project_id,environment_id,resource_id,resource_name,created_at,completed_at,policy_id) VALUES (?, 'backup', 'succeeded', ?, ?, ?, 'db', 1, 1, (SELECT id FROM recovery_policies))").run(item.id, testData.context.projectId, testData.context.environmentId, resourceId);
    await tick(context);
    assert.equal(calls.filter((action) => action === "offsite-copy").length, 3);
    assert.deepEqual(deleted.sort(), ["old-a", "old-b"]);
    assert.equal(calls.filter((action) => action === "delete-policy-archive").length, 2);
  } finally { testData.cleanup(); }
});

test("offsite failure uses a bounded retry deadline and overlapping ticks share one run", async () => {
  const testData = fixture();
  const resourceId = testData.store.resources.listResources()[0]!.id;
  let calls = 0;
  const backups = {
    create() { return { id: "scheduled", status: "queued" }; },
    policyBackups() { return [{ id: "failed-copy", status: "succeeded", checksum: "a".repeat(64), offsiteCopiedAt: null }]; },
    markOffsiteCopied() {}, reservePolicyBackupDeletion() { return false; }, releasePolicyBackupDeletion() {}, forgetPolicyBackup() { return false; },
  } as unknown as Backups;
  const agent = { async platform() { calls += 1; throw new Error("offline"); } };
  const context = { ...testData.context, backups, agent: agent as unknown as AgentClient };
  try {
    await execute(context, "policies", "upsert", { resourceId, intervalMinutes: 5, retainCount: 1, offsiteCopy: true });
    testData.store.db.prepare("INSERT INTO backups(id,kind,status,project_id,environment_id,resource_id,resource_name,created_at,completed_at,policy_id) VALUES ('failed-copy', 'backup', 'succeeded', ?, ?, ?, 'db', 1, 1, (SELECT id FROM recovery_policies))").run(testData.context.projectId, testData.context.environmentId, resourceId);
    await Promise.all([tick(context), tick(context), tick(context)]);
    await tick(context);
    assert.equal(calls, 1);
    const state = testData.store.db.prepare("SELECT offsite_status,offsite_attempts,offsite_next_at FROM recovery_generations WHERE backup_id = 'failed-copy'").get() as { offsite_status: string; offsite_attempts: number; offsite_next_at: number };
    assert.deepEqual({ status: state.offsite_status, attempts: state.offsite_attempts }, { status: "failed", attempts: 1 });
    assert.ok(state.offsite_next_at > Date.now());
  } finally { testData.cleanup(); }
});
