import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Store } from "../src/control/store.ts";
import { Changes } from "../src/control/changes.ts";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";

const image = { source: { kind: "image" as const, image: "busybox:1.36" }, kind: "bot" as const, domains: [], bindings: {}, limits: {} };
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-shared-vars-"));
  const store = new Store(directory), project = store.createProject("Shared variables"), environment = store.createEnvironment(project.id, "production");
  return { store, project, environment, dispose() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}
function update(store: Store, scope: "project" | "environment", id: string, set: Record<string, string>, unset: string[] = []) {
  return store.sharedVariables.update(scope, id, { version: store.sharedVariables.metadata(scope, id).version, set, unset });
}

test("shared values are encrypted, precedence is frozen per revision, and preview excludes source defaults", () => {
  const value = fixture();
  try {
    update(value.store, "project", value.project.id, { PROJECT: "one", SHARED: "project" });
    update(value.store, "environment", value.environment.id, { ENVIRONMENT: "one", SHARED: "environment" });
    const created = value.store.createService(value.environment.id, "worker", { ...image, variables: { SERVICE: "one", SHARED: "service" } }, null);
    const serviceId = created.serviceId;
    const first = value.store.state().services.find((item) => item.id === serviceId)!;
    assert.deepEqual(value.store.resources.revisionVariables(first.revisionId), { SERVICE: "one", SHARED: "service" });
    assert.deepEqual(value.store.resources.revisionEffectiveVariables(first.revisionId), { PROJECT: "one", ENVIRONMENT: "one", SERVICE: "one", SHARED: "service" });
    assert.deepEqual(value.store.resources.resolveRevisionRuntime(first.revisionId, value.environment.id).variables, { PROJECT: "one", ENVIRONMENT: "one", SERVICE: "one", SHARED: "service" });
    const runtimeForAgent = value.store.runtimeFor(value.store.serviceForOperation(value.store.getOperation(created.operationId)!)!);
    assert.deepEqual({ PROJECT: runtimeForAgent.PROJECT, ENVIRONMENT: runtimeForAgent.ENVIRONMENT, SERVICE: runtimeForAgent.SERVICE, SHARED: runtimeForAgent.SHARED }, { PROJECT: "one", ENVIRONMENT: "one", SERVICE: "one", SHARED: "service" }, "the Store path passed to Agent reconciliation uses frozen effective defaults");
    assert.equal(value.store.resources.redactionValues(first.revisionId, value.environment.id).includes("one"), true);
    update(value.store, "environment", value.environment.id, { ENVIRONMENT: "two" });
    assert.deepEqual(value.store.resources.revisionEffectiveVariables(first.revisionId), { PROJECT: "one", ENVIRONMENT: "one", SERVICE: "one", SHARED: "service" });
    value.store.deploy(serviceId, { ...image, variables: { SERVICE: "one", SHARED: "service" } }, "next", false);
    const next = value.store.state().services.find((item) => item.id === serviceId)!;
    assert.deepEqual(value.store.resources.revisionEffectiveVariables(next.revisionId), { PROJECT: "one", ENVIRONMENT: "two", SERVICE: "one", SHARED: "service" });
    value.store.db.prepare("UPDATE revision_runtime_specs SET encrypted_effective_variables = NULL WHERE revision_id = ?").run(first.revisionId);
    assert.deepEqual(value.store.resources.resolveRevisionRuntime(first.revisionId, value.environment.id).variables, { SERVICE: "one", SHARED: "service" }, "pre-migration revision falls back to its encrypted declared values");
    const preview = value.store.createEnvironment(value.project.id, "pr-12", { sourceEnvironmentId: value.environment.id });
    update(value.store, "environment", preview.id, { PREVIEW: "safe" });
    const previewService = value.store.createService(preview.id, "preview-worker", { ...image, variables: { SERVICE: "declared" } }, null).serviceId;
    const previewRevision = value.store.state().services.find((item) => item.id === previewService)!.revisionId;
    assert.deepEqual(value.store.resources.revisionEffectiveVariables(previewRevision), { PREVIEW: "safe", SERVICE: "declared" });
  } finally { value.dispose(); }
});

test("shared variable writes are metadata-only CAS and defaults make unchanged declarations deploy", () => {
  const value = fixture();
  try {
    assert.equal(value.store.sharedVariables.versionForEnvironment(value.environment.id), null, "unconfigured scopes stay out of legacy change hashes");
    const initial = value.store.sharedVariables.metadata("project", value.project.id);
    const saved = value.store.sharedVariables.update("project", value.project.id, { version: initial.version, set: { TOKEN: "never-echo" }, unset: [] });
    assert.deepEqual(saved.names, ["TOKEN"]); assert.equal(JSON.stringify(saved).includes("never-echo"), false);
    assert.throws(() => value.store.sharedVariables.update("project", value.project.id, { version: initial.version, set: {}, unset: [] }), /changed/);
    assert.throws(() => update(value.store, "project", value.project.id, { KNOTPLANE_RPC: "bad" }), /invalid/);
    const serviceId = value.store.createService(value.environment.id, "worker", { ...image, variables: { SERVICE: "declared" } }, null).serviceId;
    const changes = new Changes(value.store);
    const payload = { environmentId: value.environment.id, services: [{ name: "worker", kind: "bot", image: "busybox:1.36", variables: { SERVICE: "declared" }, bindings: {}, limits: {} }] };
    const first = changes.plan(payload); assert.equal(first.items.find((item) => item.name === "worker")?.action, "noop");
    changes.act(first.id, "approve", first.specHash);
    update(value.store, "environment", value.environment.id, { DEFAULT: "changed" });
    const next = changes.plan(payload); const item = next.items.find((entry) => entry.name === "worker");
    assert.equal(item?.action, "update"); assert.equal(item?.fields?.includes("variables"), true);
    const combined = changes.plan({ ...payload, services: [{ ...payload.services[0]!, image: "busybox:1.37" }] });
    const combinedItem = combined.items.find((entry) => entry.name === "worker");
    assert.equal(combinedItem?.fields?.includes("source"), true);
    assert.equal(combinedItem?.fields?.includes("variables"), true, "a shared-default change remains visible with an image change");
    assert.throws(() => changes.act(first.id, "apply", first.specHash), /conflicts/);
    assert.equal(value.store.state().services.some((item) => item.id === serviceId), true);
  } finally { value.dispose(); }
});

test("effective shared values cannot shadow Link or RPC aliases", () => {
  const value = fixture();
  try {
    value.store.createService(value.environment.id, "backend", { source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 3000, domains: [], variables: {}, bindings: {}, limits: {} }, null);
    update(value.store, "environment", value.environment.id, { BACKEND: "shadow" });
    assert.throws(() => value.store.createService(value.environment.id, "api", { ...image, variables: {}, links: { BACKEND: "backend" } }, null), /collides/);
    update(value.store, "environment", value.environment.id, {}, ["BACKEND"]);
    value.store.createService(value.environment.id, "bot", { ...image, variables: {}, rpc: { port: 3100, versions: { v1: { get: { input: [], output: "string" } } } } }, null);
    update(value.store, "environment", value.environment.id, { BOT: "shadow" });
    assert.throws(() => value.store.createService(value.environment.id, "caller", { ...image, variables: {}, rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["get"] } } }, null), /collides/);
  } finally { value.dispose(); }
});

test("shared variable API is owner-only, same-origin, and does not return values", async () => {
  const value = fixture();
  const app = createApp({ allowPasswordSetupForTests: true, store: value.store, agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler, resources: value.store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler, publicDir: "/tmp", sessionTtlMs: 60_000 });
  const post = (path: string, body: unknown, cookie?: string, origin = "http://control.test") => new Request(`http://control.test${path}`, { method: "POST", headers: { "content-type": "application/json", origin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  try {
    assert.equal((await app.request(new Request(`http://control.test/api/v1/projects/${value.project.id}/variables`))).status, 401);
    const setup = await app.request(post("/api/v1/setup", { token: value.store.setupToken(), password: "a safely long owner password" }));
    const cookie = setup.headers.get("set-cookie")!.split(";")[0];
    const metadata = await (await app.request(new Request(`http://control.test/api/v1/projects/${value.project.id}/variables`, { headers: { cookie } }))).json() as { version: string };
    assert.equal((await app.request(post(`/api/v1/projects/${value.project.id}/variables`, { version: metadata.version, set: { API_TOKEN: "never-return-this" }, unset: [] }, cookie, "https://evil.test"))).status, 403);
    const saved = await app.request(post(`/api/v1/projects/${value.project.id}/variables`, { version: metadata.version, set: { API_TOKEN: "never-return-this" }, unset: [] }, cookie));
    assert.equal(saved.status, 200); assert.equal((await saved.text()).includes("never-return-this"), false);
  } finally { value.dispose(); }
});
