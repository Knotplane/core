import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Store } from "../src/control/store.ts";
import { serviceSpec } from "../src/control/service-spec.ts";

function withStore(run: (store: Store) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-control-"));
  const store = new Store(directory);
  try {
    run(store);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("setup token is generated once and removed after setup", () =>
  withStore((store) => {
    const token = store.setupToken();
    assert.ok(token);
    assert.equal(token, store.setupToken());
    store.completeSetup("hashed-password");
    assert.equal(store.initialized(), true);
    assert.equal(store.setupToken(), null);
  }));

test("service mutations are persisted as immutable revisions and idempotent operations", () =>
  withStore((store) => {
    const project = store.createProject("Project one");
    const environment = store.createEnvironment(project.id, "Production");
    const spec = {
      source: { kind: "image" as const, image: "nginx:alpine" },
      kind: "bot" as const,
      domains: [],
      variables: { TOKEN: "temporary" },
      bindings: {},
      limits: {},
    };
    const first = store.createService(
      environment.id,
      "worker",
      spec,
      "first-create",
    );
    const replay = store.createService(
      environment.id,
      "worker",
      spec,
      "first-create",
    );
    assert.deepEqual(replay, first);
    const initial = store.state().services[0];
    assert.equal(initial.revisionId.length, 36);
    const stop = store.setDesired(first.serviceId, "stopped", "stop-key");
    assert.notEqual(stop.operationId, first.operationId);
    assert.equal(store.state().services[0].revisionId, initial.revisionId);
  }));

test("a domain can only belong to one current web service", () =>
  withStore((store) => {
    const project = store.createProject("Project two");
    const environment = store.createEnvironment(project.id, "Production");
    const web = {
      source: { kind: "image" as const, image: "nginx:alpine" },
      kind: "web" as const,
      port: 8080,
      domains: ["app.example.test"],
      variables: {},
      bindings: {},
      limits: {},
    };
    store.createService(environment.id, "web-one", web, null);
    assert.throws(
      () => store.createService(environment.id, "web-two", web, null),
      /already assigned/,
    );
  }));

test("selects a due operation ahead of several deferred operations", () =>
  withStore((store) => {
    const project = store.createProject("Fair queue");
    const environment = store.createEnvironment(project.id, "development");
    const spec = { source: { kind: "image" as const, image: "busybox:1.36" }, kind: "bot" as const, domains: [], variables: {}, bindings: {}, limits: {} };
    const blocked = ["blocked-one", "blocked-two", "blocked-three"].map((name) => store.createService(environment.id, name, spec, null));
    const due = store.createService(environment.id, "unrelated", spec, null);
    const now = Date.now();
    for (const [index, item] of blocked.entries()) {
      store.db.prepare("UPDATE operations SET next_attempt_at = ? WHERE id = ?").run(now + (index + 1) * 5_000, item.operationId);
    }
    assert.equal(store.nextOperation()?.id, due.operationId);
  }));

test("state returns bounded, newest-first metadata-only activity per environment", () =>
  withStore((store) => {
    const project = store.createProject("Activity");
    const first = store.createEnvironment(project.id, "first");
    const second = store.createEnvironment(project.id, "second");
    const spec = { source: { kind: "image" as const, image: "busybox:1.36" }, kind: "bot" as const, domains: [], variables: { SECRET: "never-expose" }, bindings: {}, limits: {} };
    const firstService = store.createService(first.id, "worker", spec, null);
    const secondService = store.createService(second.id, "worker", spec, null);
    const ids = [firstService.operationId];
    for (let index = 0; index < 51; index += 1)
      ids.push(store.setDesired(firstService.serviceId, index % 2 === 0 ? "stopped" : "running", null).operationId);
    for (const [index, id] of ids.entries()) {
      store.db.prepare("UPDATE operations SET state = ?, error = ?, created_at = ?, updated_at = ? WHERE id = ?")
        .run(index % 3 === 0 ? "failed" : index % 3 === 1 ? "succeeded" : "cancelled", "secret failure detail", 1_000 + index, 2_000 + index, id);
    }
    store.db.prepare("UPDATE operations SET state = 'running', created_at = 3, updated_at = 9_999 WHERE id = ?").run(secondService.operationId);
    const activity = store.state().activityEvents;
    const firstEvents = activity.filter((event) => event.environmentId === first.id);
    const secondEvents = activity.filter((event) => event.environmentId === second.id);
    assert.equal(firstEvents.length, 50, "each environment keeps at most fifty entries");
    assert.equal(secondEvents.length, 1);
    assert.deepEqual(firstEvents.map((event) => event.id), ids.slice(2).reverse(), "events are newest first");
    assert.deepEqual(Object.keys(firstEvents[0]!).sort(), ["createdAt", "desired", "environmentId", "id", "kind", "name", "serviceId", "state", "updatedAt"]);
    assert.equal(JSON.stringify(activity).includes("secret failure detail"), false);
    assert.equal(JSON.stringify(activity).includes("never-expose"), false);
  }));

test("preserves raw variable references while bound resources are unavailable", () =>
  withStore((store) => {
    const project = store.createProject("Pending references");
    const environment = store.createEnvironment(project.id, "development");
    const db = store.resources.createResource(environment.id, "db", "postgresql");
    const cache = store.resources.createResource(environment.id, "cache", "valkey");
    const created = store.createService(environment.id, "worker", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [],
      variables: { DATABASE_URL: "${{DB.DATABASE_URL}}" },
      bindings: { DB: db.resourceId, CACHE: cache.resourceId }, limits: {},
    }, null);
    const deployed = store.deploy(created.serviceId, {
      source: { kind: "image", image: "busybox:1.37" }, kind: "bot", domains: [],
      variables: {}, bindings: { DB: db.resourceId }, limits: {},
    }, null, true, false);
    const operation = store.getOperation(deployed.operationId);
    assert.ok(operation);
    assert.equal(store.resources.revisionVariables(operation.revisionId).DATABASE_URL, "${{DB.DATABASE_URL}}");
    assert.deepEqual(store.resources.runtimeMetadata(operation.revisionId).bindings, { DB: db.resourceId });
    assert.equal(store.state().services.find((item) => item.id === created.serviceId)?.state, "pending");
  }));

test("accepts digit-initial lowercase service link targets", () => {
  assert.ok(serviceSpec({
    image: "busybox:1.36", kind: "bot", variables: {}, bindings: {}, links: { API_URL: "1backend" },
  }));
});

test("injects environment-local HTTP links without making peers a startup dependency", () =>
  withStore((store) => {
    const project = store.createProject("Project links");
    const environment = store.createEnvironment(project.id, "development");
    const backend = store.createService(environment.id, "backend", {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 3000,
      domains: [], variables: {}, bindings: {}, links: {}, limits: {},
    }, null);
    const backendOperation = store.getOperation(backend.operationId);
    assert.ok(backendOperation);
    assert.equal(store.startOperation(backendOperation.id), true);
    store.completeOperation(backendOperation, { containerId: "backend-1", state: "running", privateAlias: true });
    const worker = store.createService(environment.id, "worker", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot",
      domains: [], variables: {}, bindings: {}, links: { API_URL: "backend" }, limits: {},
    }, null);
    const runtime = store.runtimeFor(store.serviceForOperation(store.getOperation(worker.operationId)!)!);
    assert.equal(runtime.API_URL, "http://backend.knotplane.internal:3000");
    assert.throws(() => store.deploy(backend.serviceId, {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 3001,
      domains: [], variables: {}, bindings: {}, links: {}, limits: {},
    }, null), /endpoint cannot change/);
    const frontend = store.createService(environment.id, "frontend", {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 8080,
      domains: [], variables: {}, bindings: {}, links: { API_URL: "backend" }, limits: {},
    }, null);
    assert.ok(frontend.serviceId);
    assert.doesNotThrow(() => store.deploy(backend.serviceId, {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 3000,
      domains: [], variables: {}, bindings: {}, links: { FRONTEND_URL: "frontend" }, limits: {},
    }, null));
    store.db.prepare("UPDATE services SET private_alias_revision_id = NULL WHERE id = ?").run(backend.serviceId);
    store.ensureRecoveryOperations();
    const recoveryId = (store.db.prepare(
      "SELECT id FROM operations WHERE service_id = ? AND state = 'queued' ORDER BY created_at DESC LIMIT 1",
    ).get(backend.serviceId) as { id: string }).id;
    const recovery = store.getOperation(recoveryId)!;
    assert.equal(store.startOperation(recovery.id), true);
    store.completeOperation(recovery, { containerId: "backend-legacy", state: "running", privateAlias: false });
    assert.equal(
      store.runtimeFor(store.serviceForOperation(store.getOperation(worker.operationId)!)!).API_URL,
      "http://backend.knotplane.internal:3000",
    );
    store.db.prepare("UPDATE services SET private_alias_revision_id = revision_id WHERE id = ?").run(backend.serviceId);
    const other = store.createEnvironment(project.id, "other");
    assert.throws(() => store.createService(other.id, "other-worker", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot",
      domains: [], variables: {}, bindings: {}, links: { API_URL: "backend" }, limits: {},
    }, null), /unavailable in this environment/);
    assert.throws(() => store.deploy(worker.serviceId, {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot",
      domains: [], variables: { API_URL: "override" }, bindings: {}, links: { API_URL: "backend" }, limits: {},
    }, null), /conflicts/);
  }));

test("planned peers can inject mutual private URLs before either service starts", () =>
  withStore((store) => {
    const project = store.createProject("Mutual private links");
    const environment = store.createEnvironment(project.id, "development");
    const peers = new Set(["gateway", "worker"]);
    const gateway = store.createService(environment.id, "gateway", {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 3000,
      domains: [], variables: {}, bindings: {}, links: { WORKER_URL: "worker" }, limits: {},
    }, null, peers);
    store.createService(environment.id, "worker", {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 4000,
      domains: [], variables: {}, bindings: {}, links: { GATEWAY_URL: "gateway" }, limits: {},
    }, null, peers);
    const operation = store.getOperation(gateway.operationId);
    assert.ok(operation);
    const service = store.serviceForOperation(operation);
    assert.ok(service);
    assert.equal(store.runtimeFor(service).WORKER_URL, "http://worker.knotplane.internal:4000");
  }));

test("an interrupted manual restart is failed and never replayed during recovery", () =>
  withStore((store) => {
    const project = store.createProject("Restart recovery");
    const environment = store.createEnvironment(project.id, "development");
    const created = store.createService(environment.id, "worker", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot",
      domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const initial = store.getOperation(created.operationId)!;
    assert.equal(store.startOperation(initial.id), true);
    store.completeOperation(initial, { containerId: "container-1", state: "running" });
    const restart = store.restart(created.serviceId, "restart-key");
    store.ensureRecoveryOperations();
    const interrupted = store.getOperation(restart.operationId)!;
    assert.equal(interrupted.kind, "restart");
    assert.equal(interrupted.state, "failed");
    assert.match(interrupted.error ?? "", /not retried/);
    const queuedRestarts = store.db.prepare("SELECT id FROM operations WHERE kind = 'restart' AND state = 'queued'").all();
    assert.deepEqual(queuedRestarts, []);
  }));

test("rollback restores the most recent successful earlier revision and skips failed revisions", () =>
  withStore((store) => {
    const project = store.createProject("Project three");
    const environment = store.createEnvironment(project.id, "Production");
    const resource = store.resources.createResource(
      environment.id,
      "cache",
      "valkey",
    );
    const v1 = {
      source: { kind: "image" as const, image: "busybox:1.36" },
      kind: "bot" as const,
      domains: [],
      variables: { VERSION: "one" },
      bindings: { CACHE: resource.resourceId },
      limits: {},
    };
    const created = store.createService(environment.id, "worker", v1, null);
    const first = store.nextOperation();
    assert.ok(first);
    assert.equal(store.startOperation(first.id), true);
    store.completeOperation(first, { containerId: "v1", state: "running" });

    const v2 = { ...v1, variables: { VERSION: "two" }, bindings: {} };
    store.deploy(created.serviceId, v2, null);
    const second = store.nextOperation();
    assert.ok(second);
    assert.equal(store.startOperation(second.id), true);
    store.completeOperation(second, { containerId: "v2", state: "running" });

    const rollback = store.rollback(created.serviceId, null);
    const afterRollback = store.state().services[0];
    assert.equal(afterRollback.variableNames.includes("VERSION"), true);
    assert.deepEqual(afterRollback.bindings, { CACHE: resource.resourceId });
    assert.notEqual(afterRollback.revisionId, second.revisionId);
    const rollbackOperation = store.getOperation(rollback.operationId);
    assert.ok(rollbackOperation);
    assert.equal(store.startOperation(rollbackOperation.id), true);
    store.completeOperation(rollbackOperation, {
      containerId: "v1",
      state: "running",
    });

    const failed = store.deploy(
      created.serviceId,
      { ...v1, variables: { VERSION: "broken" }, bindings: {} },
      null,
    );
    const failedOperation = store.getOperation(failed.operationId);
    assert.ok(failedOperation);
    assert.equal(store.startOperation(failedOperation.id), true);
    store.failOperation(failedOperation, "build failed");
    const recovery = store.rollback(created.serviceId, null);
    const recoveryState = store.state().services[0];
    assert.notEqual(recovery.operationId, failed.operationId);
    assert.equal(recoveryState.bindings.CACHE, resource.resourceId);
  }));
