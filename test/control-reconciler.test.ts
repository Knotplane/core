import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentClient } from "../src/control/agent-client.ts";
import { Reconciler } from "../src/control/reconciler.ts";
import { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

function testStore(): { store: Store; close(): void } {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-reconciler-"));
  const store = new Store(directory);
  return {
    store,
    close: () => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("defers a running service until its bound resource is ready without consuming retries", async () => {
  const fixture = testStore();
  try {
    const project = fixture.store.createProject("Project");
    const environment = fixture.store.createEnvironment(
      project.id,
      "Production",
    );
    const resource = fixture.store.resources.createResource(
      environment.id,
      "database",
      "postgresql",
    );
    const service = fixture.store.createService(
      environment.id,
      "worker",
      {
        source: { kind: "image", image: "busybox:1.36" },
        kind: "bot",
        domains: [],
        variables: {},
        bindings: { DB: resource.resourceId },
        limits: {},
      },
      null,
    );
    let calls = 0;
    const reconciler = new Reconciler(fixture.store, {
      reconcile: async () => {
        calls += 1;
        return { containerId: "container", state: "running" as const };
      },
    } as unknown as AgentClient);
    await reconciler.reconcileOne();
    const operation = fixture.store.getOperation(service.operationId);
    assert.equal(operation?.state, "queued");
    assert.equal(operation?.attempts, 0);
    assert.equal(calls, 0);
  } finally {
    fixture.close();
  }
});

test("stopping bypasses unavailable bindings", async () => {
  const fixture = testStore();
  try {
    const project = fixture.store.createProject("Project");
    const environment = fixture.store.createEnvironment(
      project.id,
      "Production",
    );
    const resource = fixture.store.resources.createResource(
      environment.id,
      "database",
      "postgresql",
    );
    const service = fixture.store.createService(
      environment.id,
      "worker",
      {
        source: { kind: "image", image: "busybox:1.36" },
        kind: "bot",
        domains: [],
        variables: {},
        bindings: { DB: resource.resourceId },
        limits: {},
      },
      null,
    );
    const stop = fixture.store.setDesired(service.serviceId, "stopped", null);
    const environments: Record<string, string>[] = [];
    const reconciler = new Reconciler(fixture.store, {
      reconcile: async (input: { env: Record<string, string> }) => {
        environments.push(input.env);
        return { containerId: null, state: "stopped" as const };
      },
    } as unknown as AgentClient);
    await reconciler.reconcileOne();
    await reconciler.reconcileOne();
    assert.deepEqual(environments, [{}]);
    assert.equal(
      fixture.store.getOperation(stop.operationId)?.state,
      "succeeded",
    );
  } finally {
    fixture.close();
  }
});

test("manual restart uses the existing container and keeps the same revision", async () => {
  const fixture = testStore();
  try {
    const project = fixture.store.createProject("Project");
    const environment = fixture.store.createEnvironment(project.id, "development");
    const created = fixture.store.createService(environment.id, "worker", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot",
      domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const initial = fixture.store.getOperation(created.operationId)!;
    assert.equal(fixture.store.startOperation(initial.id), true);
    fixture.store.completeOperation(initial, { containerId: "container-1", state: "running" });
    const revisionId = fixture.store.state().services.find((item) => item.id === created.serviceId)!.revisionId;
    const restart = fixture.store.restart(created.serviceId, "restart-key");
    const restartInputs: Array<{ containerId: string; revisionId: string }> = [];
    const reconciler = new Reconciler(fixture.store, {
      reconcile: async () => { throw new Error("restart must not deploy"); },
      restart: async (input: { containerId: string; revisionId: string }) => {
        restartInputs.push(input);
        return { containerId: "container-1", state: "running" as const };
      },
    } as unknown as AgentClient);
    await reconciler.reconcileOne();
    assert.equal(restartInputs.length, 1);
    assert.equal(restartInputs[0].containerId, "container-1");
    assert.equal(restartInputs[0].revisionId, revisionId);
    assert.equal(fixture.store.getOperation(restart.operationId)?.state, "succeeded");
    const after = fixture.store.state().services.find((item) => item.id === created.serviceId)!;
    assert.equal(after.revisionId, revisionId);
    assert.equal(after.containerId, "container-1");
  } finally {
    fixture.close();
  }
});

test("log redaction includes the applied revision and short secret values", () => {
  const fixture = testStore();
  try {
    const project = fixture.store.createProject("Project");
    const environment = fixture.store.createEnvironment(
      project.id,
      "Production",
    );
    const first = fixture.store.createService(
      environment.id,
      "worker",
      {
        source: { kind: "image", image: "busybox:1.36" },
        kind: "bot",
        domains: ["old.example.test"],
        variables: { OLD: "x" },
        bindings: {},
        limits: {},
      },
      null,
    );
    const firstOperation = fixture.store.nextOperation();
    assert.ok(firstOperation);
    fixture.store.startOperation(firstOperation.id);
    fixture.store.completeOperation(firstOperation, {
      containerId: "old",
      state: "running",
    });
    fixture.store.deploy(
      first.serviceId,
      {
        source: { kind: "image", image: "busybox:1.36" },
        kind: "bot",
        domains: ["new.example.test"],
        variables: { NEW: "y" },
        bindings: {},
        limits: {},
      },
      null,
    );
    assert.throws(
      () =>
        fixture.store.createService(
          environment.id,
          "other",
          {
            source: { kind: "image", image: "busybox:1.36" },
            kind: "bot",
            domains: ["old.example.test"],
            variables: {},
            bindings: {},
            limits: {},
          },
          null,
        ),
      /already assigned/,
    );
    const redacted = fixture.store.redactSecretsForService(
      first.serviceId,
      "old=x new=y",
    );
    assert.equal(redacted.includes("x"), false);
    assert.equal(redacted.includes("y"), false);
  } finally {
    fixture.close();
  }
});

test("resource completion does not reset unrelated running service operations", async () => {
  const fixture = testStore();
  try {
    const project = fixture.store.createProject("Project");
    const environment = fixture.store.createEnvironment(
      project.id,
      "Production",
    );
    const service = fixture.store.createService(
      environment.id,
      "worker",
      {
        source: { kind: "image", image: "busybox:1.36" },
        kind: "bot",
        domains: [],
        variables: {},
        bindings: {},
        limits: {},
      },
      null,
    );
    assert.equal(fixture.store.startOperation(service.operationId), true);
    fixture.store.resources.createResource(environment.id, "cache", "valkey");
    const reconciler = new ResourceReconciler(
      fixture.store.resources,
      fixture.store,
      {
        reconcileResource: async () => ({
          containerId: "cache",
          state: "running" as const,
        }),
      } as unknown as AgentClient,
    );
    await reconciler.reconcileOne();
    assert.equal(
      fixture.store.getOperation(service.operationId)?.state,
      "running",
    );
  } finally {
    fixture.close();
  }
});
