import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentClient } from "../src/control/agent-client.ts";
import { Backups } from "../src/control/backups.ts";
import { Changes } from "../src/control/changes.ts";
import { PreviewDatabases } from "../src/control/preview-databases.ts";
import { Store } from "../src/control/store.ts";

const checksum = "a".repeat(64);

function completeResource(store: Store, resourceId: string): void {
  const operation = store.resources.nextOperation();
  assert.ok(operation);
  assert.equal(operation.resourceId, resourceId);
  assert.equal(store.resources.startOperation(operation.id), true);
  store.resources.completeOperation(operation, { containerId: `container-${resourceId}`, state: "running" });
}

test("a preview branch restores only its configured sanitized template before it becomes ready", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-preview-db-"));
  const snapshots: string[] = [];
  const restores: string[] = [];
  const store = new Store(directory);
  try {
    const project = store.createProject("Preview database");
    const production = store.createEnvironment(project.id, "production");
    const sanitized = store.createEnvironment(project.id, "sanitized-fixtures");
    const source = store.resources.createResource(production.id, "app-db", "postgresql");
    const template = store.resources.createResource(sanitized.id, "app-db-template", "postgresql");
    completeResource(store, source.resourceId);
    completeResource(store, template.resourceId);
    const agent = {
      backupPostgres: async (input: { resource: { resourceId: string } }) => {
        snapshots.push(input.resource.resourceId);
        return { bytes: 1024, checksum };
      },
      restorePostgres: async (input: { resource: { resourceId: string }; sourceResourceId: string }) => {
        restores.push(`${input.sourceResourceId}:${input.resource.resourceId}`);
        return { bytes: 1024, checksum };
      },
    } as unknown as AgentClient;
    const backups = new Backups(store, store.resources, agent);
    const branches = new PreviewDatabases(store, store.resources, backups, agent);
    branches.configure(source.resourceId, template.resourceId);

    const preview = store.createEnvironment(project.id, "pr-42", { sourceEnvironmentId: production.id });
    const target = store.resources.createResource(preview.id, "app-db", "postgresql");
    branches.prepareResource("change-42", preview.id, "app-db", target.resourceId);
    assert.equal(store.resources.listResources().find((resource) => resource.id === target.resourceId)?.state, "pending");
    completeResource(store, target.resourceId);

    await branches.tick();
    let branch = branches.listBranches(preview.id)[0];
    assert.equal(branch.state, "snapshotting");
    await backups.tick();
    assert.deepEqual(snapshots, [template.resourceId]);
    await branches.tick();
    branch = branches.listBranches(preview.id)[0];
    assert.equal(branch.state, "restoring");
    await backups.tick();
    assert.deepEqual(restores, [`${template.resourceId}:${target.resourceId}`]);
    await branches.tick();
    branch = branches.listBranches(preview.id)[0];
    assert.equal(branch.state, "ready");
    assert.equal(store.resources.listResources().find((resource) => resource.id === target.resourceId)?.state, "running");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a template must be a non-production PostgreSQL resource in the same project", () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-preview-db-validation-"));
  const store = new Store(directory);
  try {
    const first = store.createProject("First");
    const second = store.createProject("Second");
    const production = store.createEnvironment(first.id, "production");
    const other = store.createEnvironment(second.id, "development");
    const source = store.resources.createResource(production.id, "app-db", "postgresql");
    const foreign = store.resources.createResource(other.id, "template", "postgresql");
    const backups = new Backups(store, store.resources, {} as AgentClient);
    const branches = new PreviewDatabases(store, store.resources, backups, {} as AgentClient);
    assert.throws(() => branches.configure(source.resourceId, foreign.resourceId), /same project/);
    assert.throws(() => branches.configure(source.resourceId, source.resourceId), /same project/);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a preview service waits for its template branch to restore", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-preview-db-change-"));
  const store = new Store(directory);
  try {
    const project = store.createProject("Preview wait");
    const production = store.createEnvironment(project.id, "production");
    const fixtures = store.createEnvironment(project.id, "fixtures");
    const source = store.resources.createResource(production.id, "app-db", "postgresql");
    const template = store.resources.createResource(fixtures.id, "app-db-template", "postgresql");
    completeResource(store, source.resourceId);
    completeResource(store, template.resourceId);
    store.createService(production.id, "api", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {},
      bindings: { DB: source.resourceId }, limits: {},
    }, null);
    const agent = {
      backupPostgres: async () => ({ bytes: 1024, checksum }),
      restorePostgres: async () => ({ bytes: 1024, checksum }),
    } as unknown as AgentClient;
    const backups = new Backups(store, store.resources, agent);
    const branches = new PreviewDatabases(store, store.resources, backups, agent);
    const changes = new Changes(store);
    branches.configure(source.resourceId, template.resourceId);
    changes.setResourceCreationHook((changeId, environmentId, name, resourceId) => branches.prepareResource(changeId, environmentId, name, resourceId));
    const preview = changes.preview({ sourceEnvironmentId: production.id, name: "pr-43" });
    const target = store.resources.listResources().find((resource) => resource.environmentId === preview.environment.id && resource.name === "app-db");
    assert.ok(target);
    completeResource(store, target.id);
    changes.tick();
    assert.equal(changes.get(preview.change.id)?.items.find((item) => item.name === "api")?.status, "pending");
    await branches.tick(); await backups.tick(); await branches.tick(); await backups.tick(); await branches.tick();
    changes.tick();
    assert.equal(changes.get(preview.change.id)?.items.find((item) => item.name === "api")?.status, "queued");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("closed preview cleanup retries and removes only the branch resource and archive", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-preview-db-cleanup-"));
  const store = new Store(directory);
  try {
    const project = store.createProject("Preview cleanup");
    const production = store.createEnvironment(project.id, "production");
    const fixtures = store.createEnvironment(project.id, "fixtures");
    const source = store.resources.createResource(production.id, "app-db", "postgresql");
    const template = store.resources.createResource(fixtures.id, "app-db-template", "postgresql");
    completeResource(store, source.resourceId);
    completeResource(store, template.resourceId);
    const deletedResources: string[] = [];
    const deletedArchives: string[] = [];
    let failOnce = true;
    const agent = {
      backupPostgres: async () => ({ bytes: 1024, checksum }),
      restorePostgres: async () => ({ bytes: 1024, checksum }),
      deleteResource: async (input: { resourceId: string }) => {
        deletedResources.push(input.resourceId);
        if (failOnce) { failOnce = false; throw new Error("temporary cleanup failure"); }
      },
      deletePostgresBackup: async (id: string) => { deletedArchives.push(id); },
    } as unknown as AgentClient;
    const backups = new Backups(store, store.resources, agent);
    const branches = new PreviewDatabases(store, store.resources, backups, agent);
    branches.configure(source.resourceId, template.resourceId);
    const preview = store.createEnvironment(project.id, "pr-44", { sourceEnvironmentId: production.id });
    const target = store.resources.createResource(preview.id, "app-db", "postgresql");
    branches.prepareResource("change-44", preview.id, "app-db", target.resourceId);
    completeResource(store, target.resourceId);
    await branches.tick();
    await backups.tick();
    await branches.tick();
    const branch = branches.listBranches(preview.id)[0]!;
    assert.equal(branch.state, "restoring");
    store.markClosed(preview.id);
    const stopped = store.resources.stopResource(target.resourceId);
    const stopOperation = store.resources.nextOperation();
    assert.equal(stopOperation?.id, stopped);
    assert.equal(store.resources.startOperation(stopped), true);
    store.resources.completeOperation(stopOperation!, { containerId: null, state: "stopped" });

    await branches.tick();
    assert.equal(branches.listBranches(preview.id).length, 1, "failed cleanup stays durable for retry");
    assert.equal(backups.get(branch.restoreBackupId!)?.status, "failed", "closing cancels an in-flight restore before cleanup");
    assert.deepEqual(deletedResources, [target.resourceId]);
    await branches.tick();
    assert.equal(branches.listBranches(preview.id).length, 0);
    assert.equal(store.resources.resourceRuntime(target.resourceId), null);
    assert.ok(store.resources.resourceRuntime(source.resourceId));
    assert.ok(store.resources.resourceRuntime(template.resourceId));
    assert.deepEqual(deletedArchives, [branch.snapshotBackupId]);
    assert.equal(backups.get(branch.snapshotBackupId!), null);
    assert.equal(backups.get(branch.restoreBackupId!), null);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
