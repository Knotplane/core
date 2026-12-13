import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Changes } from "../src/control/changes.ts";
import { Store } from "../src/control/store.ts";
import type { RpcContract } from "../src/control/types.ts";

function contract(port: number): RpcContract {
  return { port, versions: { v1: { getStats: { input: [], output: "number" } } } };
}

function withStore(run: (store: Store, changes: Changes, environmentId: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-rpc-dependencies-"));
  const store = new Store(directory);
  try {
    const project = store.createProject("RPC dependencies");
    const environment = store.createEnvironment(project.id, "development");
    run(store, new Changes(store), environment.id);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
}

function settle(store: Store, operationId: string, containerId: string): void {
  const operation = store.getOperation(operationId)!;
  assert.equal(store.startOperation(operation.id), true);
  store.completeOperation(operation, { containerId, state: "running" });
}

test("caller waits for a durable provider grant revision regardless of input order", () =>
  withStore((store, changes, environmentId) => {
    const provider = store.createService(environmentId, "bot", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: contract(4100), limits: {} }, null);
    const caller = store.createService(environmentId, "api", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {} }, null);
    settle(store, provider.operationId, "bot-v1");
    settle(store, caller.operationId, "api-v1");
    const planned = changes.planServiceRpc(caller.serviceId, { rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["getStats"] } } });
    const applied = changes.act(planned.id, "apply", planned.specHash);
    const providerItem = applied.items.find((item) => item.name === "bot")!;
    const callerItem = applied.items.find((item) => item.name === "api")!;
    assert.ok(providerItem.operationId); assert.ok(callerItem.operationId);
    assert.equal(store.getOperation(callerItem.operationId)!.state, "queued");
    assert.equal(store.nextOperation()?.id, providerItem.operationId, "provider runs before a caller even when caller was first in the payload");
    settle(store, providerItem.operationId, "bot-grants");
    assert.equal(store.nextOperation()?.id, callerItem.operationId, "caller becomes runnable only after provider succeeds");
  }));

test("provider retry/failure holds callers, marks the Change partial, and retry rebuilds dependencies", () =>
  withStore((store, changes, environmentId) => {
    const provider = store.createService(environmentId, "bot", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: contract(4100), limits: {} }, null);
    const caller = store.createService(environmentId, "api", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {} }, null);
    settle(store, provider.operationId, "bot-v1"); settle(store, caller.operationId, "api-v1");
    const planned = changes.planServiceRpc(caller.serviceId, { rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["getStats"] } } });
    const applied = changes.act(planned.id, "apply", planned.specHash);
    const providerItem = applied.items.find((item) => item.name === "bot")!;
    const callerItem = applied.items.find((item) => item.name === "api")!;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const providerOperation = store.nextOperation()!;
      assert.equal(providerOperation.id, providerItem.operationId);
      store.startOperation(providerOperation.id);
      store.failOperation(providerOperation, "provider failed");
      assert.notEqual(store.nextOperation()?.id, callerItem.operationId, "caller never starts while provider is retrying or failed");
      store.db.prepare("UPDATE operations SET next_attempt_at = 0 WHERE id = ?").run(providerOperation.id);
    }
    changes.tick();
    assert.equal(changes.get(planned.id)?.status, "partially_failed");
    assert.equal(store.getOperation(callerItem.operationId!)?.state, "failed");
    const retried = changes.act(planned.id, "retry", planned.specHash);
    const retryProvider = retried.items.find((item) => item.name === "bot")!;
    const retryCaller = retried.items.find((item) => item.name === "api")!;
    assert.equal(store.nextOperation()?.id, retryProvider.operationId);
    settle(store, retryProvider.operationId!, "bot-retry");
    assert.equal(store.nextOperation()?.id, retryCaller.operationId);
  }));

test("transitive bindings order providers first while cyclic bindings activate as one durable group", () =>
  withStore((store, changes, environmentId) => {
    const transitive = changes.plan({ environmentId, services: [
      { name: "a", kind: "bot", image: "busybox:1.36", rpc: contract(4101), rpcBindings: { B: { service: "b", version: "v1", methods: ["getStats"] } } },
      { name: "b", kind: "bot", image: "busybox:1.36", rpc: contract(4102), rpcBindings: { C: { service: "c", version: "v1", methods: ["getStats"] } } },
      { name: "c", kind: "bot", image: "busybox:1.36", rpc: contract(4103) },
    ] });
    const applied = changes.act(transitive.id, "apply", transitive.specHash);
    const byName = new Map(applied.items.map((item) => [item.name, item]));
    assert.equal(store.nextOperation()?.id, byName.get("c")?.operationId);
    settle(store, byName.get("c")!.operationId!, "c");
    assert.equal(store.nextOperation()?.id, byName.get("b")?.operationId);
    settle(store, byName.get("b")!.operationId!, "b");
    assert.equal(store.nextOperation()?.id, byName.get("a")?.operationId);

    const cycleEnvironment = store.createEnvironment(store.environment(environmentId)!.projectId, "cycle");
    const cycle = changes.plan({ environmentId: cycleEnvironment.id, services: [
      { name: "left", kind: "bot", image: "busybox:1.36", rpc: contract(4201), rpcBindings: { RIGHT: { service: "right", version: "v1", methods: ["getStats"] } } },
      { name: "right", kind: "bot", image: "busybox:1.36", rpc: contract(4202), rpcBindings: { LEFT: { service: "left", version: "v1", methods: ["getStats"] } } },
    ] });
    const cycleApplied = changes.act(cycle.id, "apply", cycle.specHash);
    assert.equal(cycleApplied.items.filter((item) => item.kind === "service").every((item) => store.getOperation(item.operationId!)?.state === "queued"), true, "cycle revisions are all durable and released together without a dependency deadlock");
    assert.ok(store.nextOperation(), "one member of a released cycle can start");
  }));

test("a persisted blocked RPC group is safely released after recovery", () =>
  withStore((store, changes, environmentId) => {
    const provider = store.createService(environmentId, "bot", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: contract(4300), limits: {} }, null);
    const caller = store.createService(environmentId, "api", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {} }, null);
    settle(store, provider.operationId, "bot-v1"); settle(store, caller.operationId, "api-v1");
    const planned = changes.planServiceRpc(caller.serviceId, { rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["getStats"] } } });
    const applied = changes.act(planned.id, "apply", planned.specHash);
    const operations = applied.items.filter((item) => item.kind === "service" && item.operationId).map((item) => item.operationId!);
    store.db.prepare(`UPDATE operations SET state = 'blocked' WHERE id IN (${operations.map(() => "?").join(",")})`).run(...operations);
    store.ensureRecoveryOperations();
    assert.equal(store.nextOperation(), null, "generic recovery does not insert an operation that bypasses a blocked grant update");
    new Changes(store).tick();
    const recovered = new Changes(store).get(planned.id)!;
    const providerItem = recovered.items.find((item) => item.name === "bot")!;
    const callerItem = recovered.items.find((item) => item.name === "api")!;
    assert.equal(store.nextOperation()?.id, providerItem.operationId, "recovery releases the provider first");
    settle(store, providerItem.operationId!, "bot-grant-recovered");
    assert.equal(store.nextOperation()?.id, callerItem.operationId, "caller remains ordered after restart");
  }));

test("binding replacement waits for both the new grant and old-grant revocation", () =>
  withStore((store, changes, environmentId) => {
    const oldProvider = store.createService(environmentId, "old-bot", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: contract(4400), limits: {} }, null);
    const newProvider = store.createService(environmentId, "new-bot", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: contract(4401), limits: {} }, null);
    const caller = store.createService(environmentId, "api", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpcBindings: { BOT: { service: "old-bot", version: "v1", methods: ["getStats"] } }, limits: {} }, null);
    settle(store, oldProvider.operationId, "old-v1"); settle(store, newProvider.operationId, "new-v1"); settle(store, caller.operationId, "api-v1");
    const planned = changes.planServiceRpc(caller.serviceId, { rpcBindings: { BOT: { service: "new-bot", version: "v1", methods: ["getStats"] } } });
    const applied = changes.act(planned.id, "apply", planned.specHash);
    const byName = new Map(applied.items.map((item) => [item.name, item]));
    const first = store.nextOperation()!;
    assert.ok([byName.get("old-bot")?.operationId, byName.get("new-bot")?.operationId].includes(first.id), "a provider update is first");
    settle(store, first.id, "first-provider-grant");
    const second = store.nextOperation()!;
    assert.ok([byName.get("old-bot")?.operationId, byName.get("new-bot")?.operationId].includes(second.id), "both grant revisions settle before the caller");
    assert.notEqual(second.id, first.id);
    settle(store, second.id, "second-provider-grant");
    assert.equal(store.nextOperation()?.id, byName.get("api")?.operationId);
  }));

test("a protected RPC grant Change retains the provider-before-caller order after approval", () =>
  withStore((store, changes) => {
    const environment = store.createEnvironment(store.createProject("Protected RPC dependencies").id, "production");
    const provider = store.createService(environment.id, "bot", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: contract(4500), limits: {} }, null);
    const caller = store.createService(environment.id, "api", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {} }, null);
    settle(store, provider.operationId, "bot-v1"); settle(store, caller.operationId, "api-v1");
    const planned = changes.planServiceRpc(caller.serviceId, { rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["getStats"] } } });
    assert.equal(planned.status, "awaiting_approval");
    changes.act(planned.id, "approve", planned.specHash);
    const applied = changes.act(planned.id, "apply", planned.specHash);
    assert.equal(store.nextOperation()?.id, applied.items.find((item) => item.name === "bot")?.operationId);
  }));
