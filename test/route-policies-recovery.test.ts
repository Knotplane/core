import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentClient } from "../src/control/agent-client.ts";
import { Reconciler } from "../src/control/reconciler.ts";
import { Groups } from "../src/control/groups.ts";
import { execute, install } from "../src/control/route-policies.ts";
import { Store } from "../src/control/store.ts";

type SyncMode = "target" | "missing-target" | "throw";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-route-recovery-"));
  const store = new Store(directory);
  const events: string[] = [];
  const reconcileInputs: Array<Record<string, unknown>> = [];
  let mode: SyncMode = "target";
  const target = "knotplane-route-recovered";
  const agent = {
    platform: async () => {
      events.push("sync");
      if (mode === "throw") throw new Error("route policy proxy is offline");
      return mode === "target" ? { target } : {};
    },
    reconcile: async (input: Record<string, unknown>) => {
      events.push("reconcile");
      reconcileInputs.push(input);
      return { containerId: "web-1", state: "running" as const };
    },
  } as unknown as AgentClient;
  store.completeSetup("test-password-hash");
  const project = store.createProject("Route recovery");
  const environment = store.createEnvironment(project.id, "development");
  const service = store.createService(environment.id, "web", {
    source: { kind: "image", image: "nginx:alpine" },
    kind: "web",
    port: 80,
    domains: ["route-recovery.example.test"],
    variables: {},
    bindings: {},
    limits: {},
  }, null);
  const group = new Groups(store).create(environment.id, { name: "routes" });
  install(store);
  const context = {
    store,
    agent,
    backups: {} as never,
    changes: {} as never,
    projectId: project.id,
    environmentId: environment.id,
    groupId: group.id,
    owner: true,
  };
  const close = () => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  };
  return {
    store,
    service,
    context,
    target,
    events,
    reconcileInputs,
    agent,
    setMode(value: SyncMode) { mode = value; },
    close,
  };
}

async function addActivePolicy(item: ReturnType<typeof fixture>): Promise<void> {
  await execute(item.context, "access", "create", {
    serviceId: item.service.serviceId,
    pathPrefix: "/members",
    mode: "member",
  });
  item.store.db.prepare(
    "DELETE FROM route_policy_targets WHERE service_id=?",
  ).run(item.service.serviceId);
  item.events.length = 0;
}

test("restores a stopped route policy proxy before passing its target to agent reconcile", async () => {
  const item = fixture();
  try {
    await addActivePolicy(item);
    await new Reconciler(item.store, item.agent).reconcileOne();

    assert.deepEqual(item.events, ["sync", "reconcile", "sync"]);
    assert.equal(item.reconcileInputs.length, 1);
    assert.equal(item.reconcileInputs[0]?.publicRouteTarget, item.target);
    assert.equal(item.store.getOperation(item.service.operationId)?.state, "succeeded");
  } finally {
    item.close();
  }
});

test("fails closed without calling agent reconcile when proxy synchronization returns no target", async () => {
  const item = fixture();
  try {
    await addActivePolicy(item);
    item.setMode("missing-target");
    // Reconciliation normally retries twice. Set the final attempt so this
    // test can assert the durable terminal failure in one reconciliation.
    item.store.db.prepare("UPDATE operations SET attempts=2 WHERE id=?")
      .run(item.service.operationId);

    await new Reconciler(item.store, item.agent).reconcileOne();

    assert.deepEqual(item.events, ["sync"]);
    assert.equal(item.reconcileInputs.length, 0);
    const operation = item.store.getOperation(item.service.operationId);
    assert.equal(operation?.state, "failed");
    assert.match(operation?.error ?? "", /Route policy proxy target is unavailable/);
  } finally {
    item.close();
  }
});

test("fails closed without calling agent reconcile when proxy synchronization throws", async () => {
  const item = fixture();
  try {
    await addActivePolicy(item);
    item.setMode("throw");
    item.store.db.prepare("UPDATE operations SET attempts=2 WHERE id=?")
      .run(item.service.operationId);

    await new Reconciler(item.store, item.agent).reconcileOne();

    assert.deepEqual(item.events, ["sync"]);
    assert.equal(item.reconcileInputs.length, 0);
    const operation = item.store.getOperation(item.service.operationId);
    assert.equal(operation?.state, "failed");
    assert.match(operation?.error ?? "", /route policy proxy is offline/);
  } finally {
    item.close();
  }
});
