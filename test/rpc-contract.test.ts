import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Changes } from "../src/control/changes.ts";
import { serviceSpec } from "../src/control/service-spec.ts";
import { Store } from "../src/control/store.ts";
import type { RpcContract } from "../src/control/types.ts";

const v1: RpcContract = {
  port: 4100,
  versions: { v1: { getStats: { input: [], output: { object: { guilds: "number" } } } } },
};

function withStore(run: (store: Store) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-rpc-contract-"));
  const store = new Store(directory);
  try { run(store); }
  finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
}

test("service RPC contracts reject unsafe declarations and reserve generated names", () => {
  assert.ok(serviceSpec({ kind: "bot", image: "busybox:1.36", rpc: v1 }));
  assert.equal(serviceSpec({ kind: "web", image: "nginx:alpine", port: 4100, rpc: v1 }), null, "RPC must not share the web listener port");
  assert.equal(serviceSpec({ kind: "bot", image: "busybox:1.36", rpc: { ...v1, versions: { v1: { then: { input: [], output: "null" } } } } }), null);
  assert.equal(serviceSpec({ kind: "bot", image: "busybox:1.36", rpc: { ...v1, versions: { v1: { mutate: { input: [], output: "null", mutation: true } } } } }), null);
  assert.equal(serviceSpec({ kind: "bot", image: "busybox:1.36", variables: { KNOTPLANE_RPC: "override" } }), null);
  assert.equal(serviceSpec({ kind: "bot", image: "busybox:1.36", rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["broadcast"] } } }), null);
});

test("direct Store deploys validate bindings, coexist versions, and block unsafe provider removal", () =>
  withStore((store) => {
    const project = store.createProject("RPC direct");
    const environment = store.createEnvironment(project.id, "development");
    const provider = store.createService(environment.id, "bot", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: v1, limits: {},
    }, null);
    const callerSpec = {
      source: { kind: "image" as const, image: "busybox:1.36" }, kind: "bot" as const, domains: [], variables: {}, bindings: {},
      rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["getStats"] } }, limits: {},
    };
    const caller = store.createService(environment.id, "api", callerSpec, null);
    assert.ok(store.runtimeFor(store.serviceForOperation(store.getOperation(caller.operationId)!)!).KNOTPLANE_RPC);
    const v1v2: RpcContract = { ...v1, versions: { ...v1.versions, v2: { getStats: { input: [], output: { object: { guilds: "number" } } } } } };
    assert.doesNotThrow(() => store.deploy(provider.serviceId, { ...callerSpec, rpc: v1v2, rpcBindings: undefined } as never, null));
    assert.throws(() => store.deploy(provider.serviceId, { ...callerSpec, rpc: { port: 4100, versions: { v2: v1v2.versions.v2 } }, rpcBindings: undefined } as never, null), /(unavailable contract version|version cannot be removed)/);
    assert.throws(() => store.deploy(provider.serviceId, { ...callerSpec, rpc: { ...v1v2, port: 4200 }, rpcBindings: undefined } as never, null), /port cannot change/);
    assert.throws(() => store.createService(environment.id, "bad", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {},
      rpcBindings: { BOT: { service: "bot", version: "v2", methods: ["missing"] } }, limits: {},
    }, null), /unavailable method/);
  }));

test("binding changes force their provider into the same protected Change", () =>
  withStore((store) => {
    const project = store.createProject("RPC change");
    const environment = store.createEnvironment(project.id, "production");
    store.createService(environment.id, "bot", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: v1, limits: {} }, null);
    const caller = store.createService(environment.id, "api", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {} }, null);
    const changes = new Changes(store);
    const planned = changes.planServiceRpc(caller.serviceId, { rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["getStats"] } } });
    assert.equal(planned.status, "awaiting_approval");
    assert.deepEqual(planned.items.filter((item) => item.kind === "service").map((item) => ({ name: item.name, fields: item.fields })).sort((left, right) => left.name.localeCompare(right.name)), [
      { name: "api", fields: ["rpcBindings"] },
      { name: "bot", fields: ["rpcGrants"] },
    ]);
  }));

test("ordinary deploys retain omitted RPC fields, reject direct grant drift, and revalidate rollback", () =>
  withStore((store) => {
    const project = store.createProject("RPC lifecycle");
    const environment = store.createEnvironment(project.id, "development");
    const provider = store.createService(environment.id, "bot", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: v1, limits: {} }, null);
    const caller = store.createService(environment.id, "api", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {},
      rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["getStats"] } }, limits: {},
    }, null);
    const initial = store.getOperation(provider.operationId)!;
    store.startOperation(initial.id);
    store.completeOperation(initial, { containerId: "bot-v1", state: "running" });
    const ordinary = { source: { kind: "image" as const, image: "busybox:1.37" }, kind: "bot" as const, domains: [], variables: {}, bindings: {}, limits: {} };
    assert.doesNotThrow(() => store.deploy(caller.serviceId, ordinary, null, false, false, false, false, true, true), "an ordinary deploy must retain omitted RPC fields");
    assert.throws(() => store.deploy(caller.serviceId, ordinary, null), /require a Change plan/, "a direct grant revocation cannot leave a running provider stale");
    const v2: RpcContract = { ...v1, versions: { ...v1.versions, v2: { getStats: { input: [], output: { object: { guilds: "number" } } } } } };
    const providerV2 = store.deploy(provider.serviceId, { source: { kind: "image", image: "busybox:1.37" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: v2, limits: {} }, null);
    const second = store.getOperation(providerV2.operationId)!;
    store.startOperation(second.id);
    store.completeOperation(second, { containerId: "bot-v2", state: "running" });
    assert.doesNotThrow(() => store.rollback(provider.serviceId, null), "rollback revalidates and permits the still-granted v1 contract");
    const changes = new Changes(store);
    const revocation = changes.planServiceRpc(caller.serviceId, { rpcBindings: null });
    assert.equal(revocation.items.find((item) => item.name === "bot")?.fields?.includes("rpcGrants"), true, "approved revocation refreshes the provider grant set");
  }));
