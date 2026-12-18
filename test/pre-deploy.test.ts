import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import { Changes } from "../src/control/changes.ts";
import { Reconciler } from "../src/control/reconciler.ts";
import { serviceSpec } from "../src/control/service-spec.ts";
import { Store } from "../src/control/store.ts";
import type { AgentClient } from "../src/control/agent-client.ts";

function withStore(run: (store: Store) => void | Promise<void>): Promise<void> | void {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-pre-deploy-"));
  const store = new Store(directory);
  try {
    const result = run(store);
    if (result instanceof Promise) return result.finally(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  } finally {
    // The asynchronous path closes in its finally above.
  }
  store.close();
  rmSync(directory, { recursive: true, force: true });
}

function bot(preDeploy?: string[]) {
  return {
    source: { kind: "image" as const, image: "busybox:1.36" },
    kind: "bot" as const,
    domains: [],
    variables: {},
    bindings: {},
    ...(preDeploy === undefined ? {} : { preDeploy }),
    limits: {},
  };
}

test("pre-deploy accepts argv and rejects shell-shaped or oversized declarations", () => {
  assert.deepEqual(serviceSpec({ kind: "bot", image: "busybox:1.36", preDeploy: ["node", "scripts/check.mjs"] })?.preDeploy, ["node", "scripts/check.mjs"]);
  assert.deepEqual(serviceSpec({ kind: "bot", image: "busybox:1.36", preDeploy: [] })?.preDeploy, []);
  for (const command of [[""], ["node", ""], ["node\n-e"], ["node\0-e"], Array.from({ length: 65 }, () => "x"), ["x".repeat(1_025)]])
    assert.equal(serviceSpec({ kind: "bot", image: "busybox:1.36", preDeploy: command }), null);
});

test("omitted pre-deploy is retained, explicit empty argv clears it, and sync copies it", () =>
  withStore((store) => {
    const project = store.createProject("Pre deploy project");
    const source = store.createEnvironment(project.id, "development");
    const target = store.createEnvironment(project.id, "staging");
    const initial = store.createService(source.id, "worker", bot(["node", "check.mjs"]), null);
    const retained = store.deploy(initial.serviceId, bot(), null, false, false, false, true);
    assert.deepEqual(store.serviceForOperation(store.getOperation(retained.operationId)!)?.spec.preDeploy, ["node", "check.mjs"]);
    const cleared = store.deploy(initial.serviceId, bot([]), null);
    assert.equal(store.serviceForOperation(store.getOperation(cleared.operationId)!)?.spec.preDeploy, undefined);
    const changes = new Changes(store);
    const restored = store.deploy(initial.serviceId, bot(["node", "check.mjs"]), null);
    assert.ok(restored.operationId);
    const planned = changes.plan({ environmentId: target.id, sourceEnvironmentId: source.id });
    const payload = store.vault.decrypt<Record<string, unknown>>((store.db.prepare("SELECT encrypted_payload FROM changes WHERE id = ?").get(planned.id) as { encrypted_payload: string }).encrypted_payload);
    assert.deepEqual((payload.services as Array<{ preDeploy?: string[] }>)[0]?.preDeploy, ["node", "check.mjs"]);
  }));

test("change plans expose pre-deploy as a changed field and pass argv to the agent", async () =>
  withStore(async (store) => {
    const project = store.createProject("Pre deploy changes");
    const environment = store.createEnvironment(project.id, "development");
    const changes = new Changes(store);
    const change = changes.plan({ environmentId: environment.id, services: [{ name: "worker", kind: "bot", image: "busybox:1.36", preDeploy: ["node", "check.mjs"] }] });
    const applied = changes.act(change.id, "apply", change.specHash);
    const operation = store.getOperation(applied.items[0]!.operationId!)!;
    const inputs: Array<{ preDeploy?: string[] }> = [];
    const reconciler = new Reconciler(store, {
      reconcile: async (input: { preDeploy?: string[] }) => {
        inputs.push(input);
        return { containerId: "worker-1", state: "running" as const };
      },
    } as unknown as AgentClient);
    await reconciler.reconcileOne();
    assert.deepEqual(inputs[0]?.preDeploy, ["node", "check.mjs"]);
    assert.equal(store.getOperation(operation.id)?.state, "succeeded");
    const update = changes.plan({ environmentId: environment.id, services: [{ name: "worker", kind: "bot", image: "busybox:1.37", preDeploy: ["node", "verify.mjs"] }] });
    assert.ok(update.items[0]?.fields?.includes("source"));
    assert.ok(update.items[0]?.fields?.includes("preDeploy"));
  }));

test("direct deploys, protected changes, and previews preserve or clear pre-deploy without sending [] to the agent", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-pre-deploy-api-"));
  const store = new Store(directory);
  const inputs: Array<{ preDeploy?: string[] }> = [];
  const liveReconciler = new Reconciler(store, {
    reconcile: async (input: { preDeploy?: string[] }) => {
      inputs.push(input);
      return { containerId: `worker-${inputs.length}`, state: "running" as const };
    },
  } as unknown as AgentClient);
  const app = createApp({ allowPasswordSetupForTests: true,
    store,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as never,
    publicDir: directory,
    sessionTtlMs: 60_000,
  });
  const post = (path: string, body: unknown, cookie?: string) => app.request(new Request(`http://control.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://control.test", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  }));
  const settle = (operationId: string, containerId: string) => {
    const operation = store.getOperation(operationId);
    assert.ok(operation);
    assert.equal(store.startOperation(operation.id), true);
    store.completeOperation(operation, { containerId, state: "running" });
  };
  const approveAndApply = async (change: { id: string; specHash: string }) => {
    const approved = await post(`/api/v1/changes/${change.id}/approve`, { specHash: change.specHash }, cookie);
    assert.equal(approved.status, 200);
    const applied = await post(`/api/v1/changes/${change.id}/apply`, { specHash: change.specHash }, cookie);
    assert.equal(applied.status, 200);
    return await applied.json() as { items: Array<{ operationId?: string }> };
  };
  let cookie: string | undefined;
  try {
    const setup = await post("/api/v1/setup", { token: store.setupToken(), password: "a safely long local password" });
    assert.equal(setup.status, 201);
    cookie = setup.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const projectResponse = await post("/api/v1/projects", { name: "Pre deploy API" }, cookie);
    const project = await projectResponse.json() as { id: string };
    const developmentResponse = await post("/api/v1/environments", { projectId: project.id, name: "development" }, cookie);
    const development = await developmentResponse.json() as { id: string };
    const create = await post("/api/v1/services", {
      environmentId: development.id,
      name: "worker",
      image: "busybox:1.36",
      preDeploy: ["node", "check.mjs"],
    }, cookie);
    assert.equal(create.status, 202);
    const created = await create.json() as { serviceId: string; operationId: string };
    settle(created.operationId, "worker-initial");

    const retained = await post(`/api/v1/services/${created.serviceId}/deploy`, { image: "busybox:1.37" }, cookie);
    assert.equal(retained.status, 202);
    const retainedOperation = await retained.json() as { operationId: string };
    assert.deepEqual(store.serviceForOperation(store.getOperation(retainedOperation.operationId)!)?.spec.preDeploy, ["node", "check.mjs"]);
    settle(retainedOperation.operationId, "worker-retained");

    const invalid = await post(`/api/v1/services/${created.serviceId}/deploy`, { image: "busybox:1.38", preDeploy: ["node", ""] }, cookie);
    assert.equal(invalid.status, 400);

    const cleared = await post(`/api/v1/services/${created.serviceId}/deploy`, { image: "busybox:1.38", preDeploy: [] }, cookie);
    assert.equal(cleared.status, 202);
    const clearedOperation = await cleared.json() as { operationId: string };
    assert.equal(store.serviceForOperation(store.getOperation(clearedOperation.operationId)!)?.spec.preDeploy, undefined);
    await liveReconciler.reconcileOne();
    assert.equal(inputs.at(-1)?.preDeploy, undefined);

    const preview = await post("/api/v1/previews", { sourceEnvironmentId: development.id, name: "predeploy preview" }, cookie);
    assert.equal(preview.status, 201);
    const previewBody = await preview.json() as { environment: { id: string } };
    assert.equal(store.state().services.find((item) => item.environmentId === previewBody.environment.id)?.preDeploy, undefined);

    const productionResponse = await post("/api/v1/environments", { projectId: project.id, name: "production" }, cookie);
    const production = await productionResponse.json() as { id: string };
    const initialPlan = await post("/api/v1/changes", {
      environmentId: production.id,
      services: [{ name: "worker", kind: "bot", image: "busybox:1.36", preDeploy: ["node", "check.mjs"] }],
    }, cookie);
    assert.equal(initialPlan.status, 201);
    const initialChange = await initialPlan.json() as { id: string; specHash: string };
    const initialApplied = await approveAndApply(initialChange);
    settle(initialApplied.items[0]!.operationId!, "production-initial");

    const retainedPlan = await post("/api/v1/changes", {
      environmentId: production.id,
      services: [{ name: "worker", kind: "bot", image: "busybox:1.37" }],
    }, cookie);
    assert.equal(retainedPlan.status, 201);
    const retainedChange = await retainedPlan.json() as { id: string; specHash: string };
    const retainedApplied = await approveAndApply(retainedChange);
    assert.deepEqual(store.serviceForOperation(store.getOperation(retainedApplied.items[0]!.operationId!)!)?.spec.preDeploy, ["node", "check.mjs"]);
    settle(retainedApplied.items[0]!.operationId!, "production-retained");

    const invalidPlan = await post("/api/v1/changes", {
      environmentId: production.id,
      services: [{ name: "worker", kind: "bot", image: "busybox:1.38", preDeploy: ["node", ""] }],
    }, cookie);
    assert.equal(invalidPlan.status, 409);

    const clearPlan = await post("/api/v1/changes", {
      environmentId: production.id,
      services: [{ name: "worker", kind: "bot", image: "busybox:1.38", preDeploy: [] }],
    }, cookie);
    assert.equal(clearPlan.status, 201);
    const clearChange = await clearPlan.json() as { id: string; specHash: string; items: Array<{ fields?: string[] }> };
    assert.ok(clearChange.items[0]?.fields?.includes("preDeploy"));
    const clearApplied = await approveAndApply(clearChange);
    const clearOperation = clearApplied.items[0]!.operationId!;
    assert.equal(store.serviceForOperation(store.getOperation(clearOperation)!)?.spec.preDeploy, undefined);
    await liveReconciler.reconcileOne();
    assert.equal(inputs.at(-1)?.preDeploy, undefined);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed pre-deploy leaves a previous serving revision live and requires a new revision to retry", () =>
  withStore((store) => {
    const project = store.createProject("Pre deploy failure");
    const environment = store.createEnvironment(project.id, "development");
    const created = store.createService(environment.id, "worker", bot(), null);
    const initial = store.getOperation(created.operationId)!;
    assert.equal(store.startOperation(initial.id), true);
    store.completeOperation(initial, { containerId: "worker-old", state: "running" });
    const servingRevision = store.state().services[0]!.revisionId;

    const failed = store.deploy(created.serviceId, bot(["node", "check.mjs"]), null);
    const operation = store.getOperation(failed.operationId)!;
    assert.equal(store.startOperation(operation.id), true);
    store.failOperation(operation, "Pre-deploy did not complete safely");

    const afterFailure = store.state().services[0]!;
    assert.equal(store.getOperation(operation.id)?.state, "failed");
    assert.equal(afterFailure.state, "running");
    assert.equal(afterFailure.revisionId, servingRevision);
    assert.equal(afterFailure.containerId, "worker-old");
    assert.equal(afterFailure.lastError, "Pre-deploy did not complete safely");

    const retried = store.deploy(created.serviceId, bot(["node", "check-again.mjs"]), "manual-revision");
    assert.notEqual(retried.operationId, operation.id);
  }));

test("rollback does not pass pre-deploy to the agent again", async () =>
  withStore(async (store) => {
    const project = store.createProject("Pre deploy rollback");
    const environment = store.createEnvironment(project.id, "development");
    const created = store.createService(environment.id, "worker", bot(["node", "check.mjs"]), null);
    const first = store.getOperation(created.operationId)!;
    assert.equal(store.startOperation(first.id), true);
    store.completeOperation(first, { containerId: "worker-v1", state: "running" });
    const second = store.deploy(created.serviceId, { ...bot(["node", "check.mjs"]), source: { kind: "image", image: "busybox:1.37" } }, null);
    const secondOperation = store.getOperation(second.operationId)!;
    assert.equal(store.startOperation(secondOperation.id), true);
    store.completeOperation(secondOperation, { containerId: "worker-v2", state: "running" });

    const rollback = store.rollback(created.serviceId, null);
    assert.equal(store.getOperation(rollback.operationId)?.kind, "rollback");
    const inputs: Array<{ preDeploy?: string[] }> = [];
    const reconciler = new Reconciler(store, {
      reconcile: async (input: { preDeploy?: string[] }) => {
        inputs.push(input);
        return { containerId: "worker-v1", state: "running" as const };
      },
    } as unknown as AgentClient);
    await reconciler.reconcileOne();
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0]?.preDeploy, undefined);
    assert.equal(store.getOperation(rollback.operationId)?.state, "succeeded");
  }));
