import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Backups } from "../src/control/backups.ts";
import type { Changes } from "../src/control/changes.ts";
import { executePitr, tickPitr } from "../src/control/pitr.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";
import { Store } from "../src/control/store.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-pitr-control-"));
  const store = new Store(directory);
  const project = store.createProject("PITR");
  const environment = store.createEnvironment(project.id, "development");
  const created = store.resources.createResource(environment.id, "db", "postgresql");
  store.db.prepare("UPDATE resources SET state = 'running', container_id = 'source', pitr_enabled = 1 WHERE id = ?").run(created.resourceId);
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const agent = {
    async platform(_domain: string, action: string, input: Record<string, unknown>) {
      calls.push({ action, input });
      return { status: "succeeded" };
    },
  } as unknown as AgentClient;
  const context: PlatformContext = {
    store,
    agent,
    backups: {} as Backups,
    changes: {} as Changes,
    projectId: project.id,
    environmentId: environment.id,
    groupId: environment.id,
    owner: true,
  };
  return {
    directory, store, context, calls, resourceId: created.resourceId,
    cleanup: () => { store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test("creates physical PITR baselines only for an opt-in running PostgreSQL resource", async () => {
  const data = fixture();
  try {
    const configured = await executePitr(data.context, "configure", { resourceId: data.resourceId }) as { enabled: boolean; immutable: boolean };
    assert.deepEqual(configured, { resourceId: data.resourceId, enabled: true, immutable: true });
    const baseline = await executePitr(data.context, "create-baseline", { resourceId: data.resourceId }) as { id: string; status: string };
    assert.equal(baseline.status, "succeeded");
    assert.equal(data.calls.length, 1);
    assert.equal(data.calls[0]!.action, "pitr-create-baseline");
    const source = data.calls[0]!.input.source as { credentials?: unknown; containerId?: string; pitrEnabled?: boolean };
    assert.equal(source.containerId, "source");
    assert.equal(source.pitrEnabled, true);
    assert.ok(source.credentials, "credentials are available only to the Agent request");
    const listed = await executePitr(data.context, "list", {}) as { baselines: Array<{ id: string }>; restores: unknown[] };
    assert.deepEqual(listed.baselines.map((item) => item.id), [baseline.id]);
    assert.deepEqual(listed.restores, []);
  } finally { data.cleanup(); }
});

test("queues a fresh-environment PITR restore and exposes it only after agent verification", async () => {
  const data = fixture();
  try {
    const baseline = await executePitr(data.context, "create-baseline", { resourceId: data.resourceId }) as { id: string };
    const targetTime = new Date(Date.now() + 1_000).toISOString();
    const queued = await executePitr(data.context, "restore", {
      baselineId: baseline.id,
      targetTime,
      environmentName: "pitr-recovery",
    }) as { id: string; targetResourceId: string; targetEnvironmentId: string; status: string };
    assert.equal(queued.status, "queued");
    assert.notEqual(queued.targetEnvironmentId, data.context.environmentId);
    const hidden = data.store.resources.resourceInstance(queued.targetResourceId)!;
    assert.equal(hidden.restorePending, true);
    assert.equal(hidden.state, "pending");
    data.store.db.prepare("UPDATE resources SET state = 'running', container_id = 'target', pitr_enabled = 1 WHERE id = ?").run(queued.targetResourceId);
    await tickPitr(data.context);
    const completed = await executePitr(data.context, "list", {}) as { restores: Array<{ id: string; status: string }> };
    assert.equal(completed.restores[0]!.id, queued.id);
    assert.equal(completed.restores[0]!.status, "succeeded");
    assert.equal(data.store.resources.resourceInstance(queued.targetResourceId)!.restorePending, false);
    const restore = data.calls.find((call) => call.action === "pitr-restore")!;
    assert.equal(restore.input.targetTime, targetTime);
    assert.notEqual((restore.input.source as { environmentId: string }).environmentId, (restore.input.target as { environmentId: string }).environmentId);
  } finally { data.cleanup(); }
});

test("keeps a restore queued while its fresh masked target is still provisioning", async () => {
  const data = fixture();
  try {
    const baseline = await executePitr(data.context, "create-baseline", { resourceId: data.resourceId }) as { id: string };
    const queued = await executePitr(data.context, "restore", {
      baselineId: baseline.id,
      targetTime: new Date(Date.now() + 1_000).toISOString(),
      environmentName: "pitr-wait",
    }) as { id: string; targetResourceId: string };
    await tickPitr(data.context);
    const list = await executePitr(data.context, "list", {}) as { restores: Array<{ id: string; status: string }> };
    assert.equal(list.restores[0]!.id, queued.id);
    assert.equal(list.restores[0]!.status, "queued");
    assert.equal(data.store.resources.resourceInstance(queued.targetResourceId)!.restorePending, true);
    assert.equal(data.calls.filter((call) => call.action === "pitr-restore").length, 0);
  } finally { data.cleanup(); }
});

test("fails a running restore closed after a control-store restart", async () => {
  const data = fixture();
  let reopened: Store | null = null;
  try {
    const baseline = await executePitr(data.context, "create-baseline", { resourceId: data.resourceId }) as { id: string };
    const queued = await executePitr(data.context, "restore", {
      baselineId: baseline.id,
      targetTime: new Date(Date.now() + 1_000).toISOString(),
      environmentName: "pitr-interrupted",
    }) as { id: string; targetResourceId: string };
    data.store.db.prepare("UPDATE resources SET state = 'running', container_id = 'target' WHERE id = ?").run(queued.targetResourceId);
    data.store.db.prepare("UPDATE pitr_restores SET status = 'running' WHERE id = ?").run(queued.id);
    data.store.close();
    reopened = new Store(data.directory);
    const list = await executePitr({ ...data.context, store: reopened }, "list", {}) as { restores: Array<{ id: string; status: string }> };
    assert.equal(list.restores[0]!.id, queued.id);
    assert.equal(list.restores[0]!.status, "failed");
    assert.equal(reopened.resources.resourceInstance(queued.targetResourceId)!.state, "failed");
    assert.equal(reopened.resources.resourceInstance(queued.targetResourceId)!.restorePending, true);
  } finally {
    reopened?.close();
    rmSync(data.directory, { recursive: true, force: true });
  }
});

test("rejects source overwrite, a pre-baseline target time, and non-owner mutations", async () => {
  const data = fixture();
  try {
    const baseline = await executePitr(data.context, "create-baseline", { resourceId: data.resourceId }) as { id: string };
    await assert.rejects(() => executePitr(data.context, "restore", {
      baselineId: baseline.id,
      targetTime: new Date(1).toISOString(),
      environmentName: "recovery",
    }), /cannot precede/);
    await assert.rejects(() => executePitr({ ...data.context, owner: false }, "create-baseline", { resourceId: data.resourceId }), /owner/);
    await assert.rejects(() => executePitr(data.context, "restore", {
      baselineId: baseline.id,
      targetTime: new Date(Date.now() + 1_000).toISOString(),
      environmentName: "production",
    }), /invalid/);
  } finally { data.cleanup(); }
});
