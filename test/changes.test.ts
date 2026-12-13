import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Changes } from "../src/control/changes.ts";
import { Store } from "../src/control/store.ts";

function withChanges(run: (store: Store, changes: Changes) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-changes-"));
  const store = new Store(directory);
  try { run(store, new Changes(store)); }
  finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
}

test("protected changes are sealed and bind approval to one stored declaration", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Change project");
    const environment = store.createEnvironment(project.id, "production");
    const change = changes.plan({ environmentId: environment.id, services: [{ name: "api", kind: "bot", image: "busybox:1.36", variables: { API_TOKEN: "sealed-test-value" } }] });
    assert.equal(change.status, "awaiting_approval");
    assert.throws(() => changes.act(change.id, "apply", change.specHash), /requires approval/);
    assert.throws(() => changes.act(change.id, "approve", "wrong"), /specification has changed/);
    assert.equal(changes.act(change.id, "approve", change.specHash).status, "approved");
    assert.equal(readFileSync(join(store.dataDir, "control.sqlite")).includes(Buffer.from("sealed-test-value")), false);
  }));

test("a protected restart waits for approval and retains the running revision", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Restart project");
    const environment = store.createEnvironment(project.id, "production");
    const created = store.createService(environment.id, "api", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot",
      domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const initial = store.getOperation(created.operationId)!;
    assert.equal(store.startOperation(initial.id), true);
    store.completeOperation(initial, { containerId: "container-1", state: "running" });
    const revisionId = store.state().services.find((item) => item.id === created.serviceId)!.revisionId;
    const change = changes.plan({ environmentId: environment.id, actions: [{ serviceId: created.serviceId, action: "restart" }] });
    assert.equal(change.status, "awaiting_approval");
    assert.equal(store.getOperation(created.operationId)?.state, "succeeded");
    changes.act(change.id, "approve", change.specHash);
    const applied = changes.act(change.id, "apply", change.specHash);
    assert.equal(applied.items[0].action, "restart");
    assert.equal(applied.items[0].status, "queued");
    assert.equal(store.state().services.find((item) => item.id === created.serviceId)?.revisionId, revisionId);
  }));

test("service links are optional runtime values and do not delay peer deployment", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Link project");
    const environment = store.createEnvironment(project.id, "development");
    const change = changes.plan({
      environmentId: environment.id,
      services: [
        { name: "frontend", kind: "web", image: "nginx:alpine", port: 80, links: { API_URL: "backend" } },
        { name: "backend", kind: "web", image: "nginx:alpine", port: 3000 },
      ],
    });
    const applied = changes.act(change.id, "apply", change.specHash);
    assert.equal(applied.status, "applying");
    const queued = applied.items.filter((item) => item.status === "queued");
    assert.deepEqual(queued.map((item) => item.name), ["frontend", "backend"]);
    for (const item of queued) {
      const operation = store.getOperation(item.operationId!);
      assert.ok(operation);
    }
  }));

test("mutual links created in one change enter the same environment queue", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Cycle project");
    const environment = store.createEnvironment(project.id, "development");
    const change = changes.plan({ environmentId: environment.id, services: [
      { name: "one", kind: "web", image: "nginx:alpine", port: 80, links: { TWO_URL: "two" } },
      { name: "two", kind: "web", image: "nginx:alpine", port: 80, links: { ONE_URL: "one" } },
    ] });
    const applied = changes.act(change.id, "apply", change.specHash);
    assert.deepEqual(applied.items.filter((item) => item.status === "queued").map((item) => item.name), ["one", "two"]);
    assert.doesNotThrow(() => changes.plan({ environmentId: environment.id, services: [{ name: "safe", kind: "bot", image: "busybox:1.36" }] }));
  }));

test("planning rejects invalid sources, duplicate names, replacement databases, and stale state", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Validation project");
    const environment = store.createEnvironment(project.id, "development");
    assert.throws(() => changes.plan({ environmentId: environment.id, services: [{ name: "bad", kind: "bot", image: "ALPINE" }] }), /invalid/);
    assert.throws(() => changes.plan({ environmentId: environment.id, resources: [{ name: "db", type: "postgresql" }, { name: "db", type: "postgresql" }] }), /unique/);
    const resource = store.resources.createResource(environment.id, "db", "postgresql");
    assert.ok(resource.resourceId);
    assert.throws(() => changes.plan({ environmentId: environment.id, resources: [{ name: "db", type: "valkey" }] }), /new resource name/);
    const change = changes.plan({ environmentId: environment.id, services: [{ name: "api", kind: "bot", image: "busybox:1.36" }] });
    store.createService(environment.id, "other", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {} }, null);
    assert.throws(() => changes.act(change.id, "apply", change.specHash), /conflicts/);
  }));

test("source-only sync derives an isolated preview without source domains or variables", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Preview project");
    const source = store.createEnvironment(project.id, "development");
    const preview = store.createEnvironment(project.id, "pr-9", { sourceEnvironmentId: source.id });
    store.createService(source.id, "api", { source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 3000, domains: ["api.example.test"], variables: { PRIVATE: "source-only" }, bindings: {}, limits: {} }, null);
    const change = changes.plan({ environmentId: preview.id, sourceEnvironmentId: source.id });
    assert.equal(change.items.find((item) => item.name === "api")?.action, "create");
    const raw = store.vault.decrypt<Record<string, unknown>>((store.db.prepare("SELECT encrypted_payload FROM changes WHERE id = ?").get(change.id) as { encrypted_payload: string }).encrypted_payload);
    const api = (raw.services as Array<Record<string, unknown>>)[0];
    assert.deepEqual(api.domains, ["pr-" + preview.id.slice(0, 8) + "-api.localhost"]);
    assert.equal(Object.hasOwn(api, "variables"), false);
  }));

test("selected sync copies only named declarations and keeps target secrets, domains, and unrelated state", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Selective sync");
    const target = store.createEnvironment(project.id, "staging");
    const source = store.createEnvironment(project.id, "development-preview", { sourceEnvironmentId: target.id });
    const sourceDb = store.resources.createResource(source.id, "db", "postgresql");
    store.resources.createResource(source.id, "cache", "valkey");
    store.resources.createResource(target.id, "cache", "valkey");
    store.createService(source.id, "worker", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3001, domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    store.createService(source.id, "api", {
      source: { kind: "image", image: "busybox:1.37" }, kind: "web", port: 3000,
      domains: ["development.example.test"], variables: { SOURCE_ONLY: "secret" },
      bindings: { DB: sourceDb.resourceId }, links: { WORKER_URL: "worker" }, limits: {},
    }, null);
    store.createService(target.id, "api", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: ["staging.example.test"], variables: { TARGET_ONLY: "secret" }, bindings: {}, limits: {},
    }, null);
    store.createService(target.id, "worker", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3001, domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    store.createService(target.id, "unrelated", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const change = changes.planSelectedSync({ environmentId: target.id, sourceEnvironmentId: source.id, selection: { services: ["api"], resources: ["db"] } });
    const raw = store.vault.decrypt<Record<string, unknown>>((store.db.prepare("SELECT encrypted_payload FROM changes WHERE id = ?").get(change.id) as { encrypted_payload: string }).encrypted_payload);
    assert.deepEqual((raw.resources as Array<{ name: string }>).map((item) => item.name), ["db"]);
    const service = (raw.services as Array<Record<string, unknown>>)[0];
    assert.equal(service.name, "api");
    assert.equal(Object.hasOwn(service, "variables"), false);
    assert.equal(Object.hasOwn(service, "domains"), false);
    assert.deepEqual(service.bindings, { DB: "db" });
    assert.deepEqual(change.items.filter((item) => item.action !== "retain").map((item) => item.name).sort(), ["api", "db"]);
    assert.ok(change.items.some((item) => item.name === "unrelated" && item.action === "retain"));
  }));

test("selected sync rejects unavailable dependencies and unsafe selection requests", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Selected dependencies");
    const target = store.createEnvironment(project.id, "staging");
    const source = store.createEnvironment(project.id, "development-preview", { sourceEnvironmentId: target.id });
    const db = store.resources.createResource(source.id, "db", "postgresql");
    store.createService(source.id, "backend", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3001, domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    store.createService(source.id, "api", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: { DB: db.resourceId }, links: { BACKEND: "backend" }, limits: {},
    }, null);
    assert.throws(() => changes.planSelectedSync({ environmentId: target.id, sourceEnvironmentId: source.id, selection: { services: ["api"], resources: [] } }), /requires resource db/);
    assert.throws(() => changes.planSelectedSync({ environmentId: target.id, sourceEnvironmentId: source.id, selection: { services: ["missing"], resources: [] } }), /was not found/);
    assert.throws(() => changes.planSelectedSync({ environmentId: target.id, sourceEnvironmentId: source.id, selection: { services: ["api", "api"], resources: ["db"] } }), /unique/);
    assert.throws(() => changes.planSelectedSync({ environmentId: target.id, sourceEnvironmentId: source.id, selection: { services: [], resources: [] } }), /at least one/);
    assert.throws(() => changes.planSelectedSync({ environmentId: target.id, sourceEnvironmentId: source.id, selection: { services: [], resources: ["db"] }, actions: [] }), /invalid/);
    const other = store.createProject("Other project");
    const otherEnvironment = store.createEnvironment(other.id, "other");
    assert.throws(() => changes.planSelectedSync({ environmentId: otherEnvironment.id, sourceEnvironmentId: source.id, selection: { services: [], resources: ["db"] } }), /one project/);
    store.markClosed(source.id);
    assert.throws(() => changes.planSelectedSync({ environmentId: target.id, sourceEnvironmentId: source.id, selection: { services: [], resources: ["db"] } }), /Source environment is closed/);
  }));

test("selected sync requires an RPC receiver refresh to be explicitly selected", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Selected RPC");
    const target = store.createEnvironment(project.id, "staging");
    const source = store.createEnvironment(project.id, "development-preview", { sourceEnvironmentId: target.id });
    const rpc = { port: 4100, versions: { v1: { getStats: { input: [], output: "number" as const } } } };
    store.createService(source.id, "bot", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc, limits: {},
    }, null);
    store.createService(source.id, "api", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {},
      rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["getStats"] } }, limits: {},
    }, null);
    store.createService(target.id, "bot", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc, limits: {},
    }, null);
    assert.throws(() => changes.planSelectedSync({ environmentId: target.id, sourceEnvironmentId: source.id, selection: { services: ["api"], resources: [] } }), /requires RPC service bot to be selected/);
  }));

test("selected sync stays approval-gated and preserves target-only values when applied", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Selected approval");
    const source = store.createEnvironment(project.id, "development");
    const target = store.createEnvironment(project.id, "production");
    store.createService(source.id, "api", {
      source: { kind: "image", image: "busybox:1.37" }, kind: "web", port: 3000,
      domains: ["development.example.test"], variables: { SOURCE_ONLY: "secret" }, bindings: {}, limits: {},
    }, null);
    const targetService = store.createService(target.id, "api", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: ["app.example.test"], variables: { TARGET_ONLY: "secret" }, bindings: {}, limits: {},
    }, null);
    const change = changes.planSelectedSync({ environmentId: target.id, sourceEnvironmentId: source.id, selection: { services: ["api"], resources: [] } });
    assert.equal(change.status, "awaiting_approval");
    const approved = changes.act(change.id, "approve", change.specHash);
    assert.equal(approved.status, "approved");
    assert.equal(changes.act(change.id, "apply", change.specHash).status, "applying");
    const applied = store.state().services.find((service) => service.id === targetService.serviceId)!;
    assert.deepEqual(applied.domains, ["app.example.test"]);
    assert.deepEqual(store.resources.revisionVariables(applied.revisionId), { TARGET_ONLY: "secret" });
  }));

test("a no-op sync normalizes empty links and RPC binding maps", () =>
  withChanges((store, changes) => {
    const project = store.createProject("No-op sync");
    const source = store.createEnvironment(project.id, "production");
    const preview = store.createEnvironment(project.id, "preview", { sourceEnvironmentId: source.id });
    store.createService(source.id, "backend", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, links: {}, rpcBindings: {}, limits: {},
    }, null);
    const initial = changes.plan({ environmentId: preview.id, sourceEnvironmentId: source.id });
    changes.act(initial.id, "apply", initial.specHash);
    const repeated = changes.plan({ environmentId: preview.id, sourceEnvironmentId: source.id });
    assert.deepEqual(repeated.items.filter((item) => item.kind === "service").map((item) => item.action), ["noop"]);
  }));

test("a settled failed operation can be retried with a fresh operation key", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Retry project");
    const environment = store.createEnvironment(project.id, "development");
    const change = changes.plan({ environmentId: environment.id, services: [{ name: "api", kind: "bot", image: "busybox:1.36" }] });
    const applied = changes.act(change.id, "apply", change.specHash);
    const first = applied.items[0].operationId!;
    store.db.prepare("UPDATE operations SET state = 'failed', error = 'build failed' WHERE id = ?").run(first);
    changes.tick();
    const failed = changes.get(change.id)!;
    assert.equal(failed.status, "partially_failed");
    const retried = changes.act(change.id, "retry", change.specHash);
    assert.equal(retried.status, "applying");
    assert.notEqual(retried.items[0].operationId, first);
  }));

test("sync and Git-style updates preserve omitted production domains and sealed values", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Production sync");
    const source = store.createEnvironment(project.id, "development");
    const production = store.createEnvironment(project.id, "production");
    const sourceSpec = { source: { kind: "image" as const, image: "busybox:1.36" }, kind: "web" as const, port: 3000, domains: ["dev.example.test"], variables: { TOKEN: "source-secret" }, bindings: {}, limits: {} };
    const productionSpec = { ...sourceSpec, source: { kind: "image" as const, image: "busybox:1.35" }, domains: ["app.example.test"], variables: { TOKEN: "production-secret" } };
    store.createService(source.id, "api", sourceSpec, null);
    const target = store.createService(production.id, "api", productionSpec, null);
    const sync = changes.plan({ environmentId: production.id, sourceEnvironmentId: source.id });
    const approved = changes.act(sync.id, "approve", sync.specHash);
    changes.act(approved.id, "apply", approved.specHash);
    const service = store.state().services.find((item) => item.id === target.serviceId)!;
    assert.deepEqual(service.domains, ["app.example.test"]);
    assert.deepEqual(store.resources.revisionVariables(service.revisionId), { TOKEN: "production-secret" });
    const gitChange = changes.plan({ environmentId: production.id, services: [{ name: "api", kind: "web", git: { url: "https://github.com/example/repo.git", ref: "abcdef1" }, port: 3000 }] });
    const gitApproved = changes.act(gitChange.id, "approve", gitChange.specHash);
    changes.act(gitApproved.id, "apply", gitApproved.specHash);
    const afterGit = store.state().services.find((item) => item.id === target.serviceId)!;
    assert.deepEqual(afterGit.domains, ["app.example.test"]);
    assert.deepEqual(store.resources.revisionVariables(afterGit.revisionId), { TOKEN: "production-secret" });
  }));

test("expired and closed environments cannot be applied", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Expiry project");
    const environment = store.createEnvironment(project.id, "development");
    assert.throws(() => changes.preview({ sourceEnvironmentId: environment.id, name: "production" }), /non-production/);
    const expired = changes.plan({ environmentId: environment.id, services: [{ name: "api", kind: "bot", image: "busybox:1.36" }] });
    store.db.prepare("UPDATE changes SET expires_at = ? WHERE id = ?").run(Date.now() - 1, expired.id);
    assert.throws(() => changes.act(expired.id, "apply", expired.specHash), /expired/);
    const preview = store.createEnvironment(project.id, "pr-closed", { sourceEnvironmentId: environment.id });
    const closed = changes.plan({ environmentId: preview.id, services: [{ name: "job", kind: "bot", image: "busybox:1.36" }] });
    store.markClosed(preview.id);
    assert.throws(() => changes.act(closed.id, "apply", closed.specHash), /closed/);
  }));

test("a failed Git preview rolls its environment creation back", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Preview rollback");
    const source = store.createEnvironment(project.id, "development");
    const before = store.state().environments.length;
    assert.throws(() => changes.gitPreview(source.id, "pr-bad", "missing-service", "abcdef1"), /not found/);
    assert.equal(store.state().environments.length, before);
  }));

test("sync can add a database and bind an existing target service after provisioning", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Resource sync");
    const source = store.createEnvironment(project.id, "development");
    const target = store.createEnvironment(project.id, "staging");
    const sourceDb = store.resources.createResource(source.id, "db", "postgresql");
    store.createService(source.id, "api", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: { DB: sourceDb.resourceId }, limits: {} }, null);
    store.createService(target.id, "api", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {} }, null);
    const change = changes.plan({ environmentId: target.id, sourceEnvironmentId: source.id });
    assert.ok(change.items.some((item) => item.kind === "resource" && item.action === "create"));
    assert.ok(change.items.some((item) => item.kind === "service" && item.action === "update" && item.fields?.includes("bindings")));
  }));

test("a stale resource-dependent stage fails while a stopped link target does not block deployment", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Stage freshness");
    const environment = store.createEnvironment(project.id, "development");
    const resource = store.resources.createResource(environment.id, "db", "postgresql");
    const change = changes.plan({ environmentId: environment.id, resources: [{ name: "cache", type: "valkey" }], services: [{ name: "api", kind: "bot", image: "busybox:1.36", bindings: { DB: "db", CACHE: "cache" } }] });
    const applied = changes.act(change.id, "apply", change.specHash);
    store.createService(environment.id, "newer", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {} }, null);
    const resourceItem = applied.items.find((item) => item.kind === "resource")!;
    assert.ok(resourceItem.operationId);
    store.db.prepare("UPDATE resource_operations SET state = 'succeeded' WHERE id = ?").run(resourceItem.operationId);
    changes.tick();
    assert.equal(changes.get(change.id)?.status, "partially_failed");

    const backend = store.createService(environment.id, "backend", { source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000, domains: [], variables: {}, bindings: {}, limits: {} }, null);
    store.setDesired(backend.serviceId, "stopped", null);
    const blocked = changes.plan({ environmentId: environment.id, services: [{ name: "frontend", kind: "web", image: "busybox:1.36", port: 3000, links: { API_URL: "backend" } }] });
    const appliedLink = changes.act(blocked.id, "apply", blocked.specHash);
    assert.equal(appliedLink.status, "applying");
    assert.equal(appliedLink.items.find((item) => item.name === "frontend")?.status, "queued");
  }));
