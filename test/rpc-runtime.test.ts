import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectRpcUsage, ingestRpcAudit, rpcEnvironment, rpcSecrets, rpcUsage } from "../src/control/rpc-runtime.ts";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";
import type { RpcContract } from "../src/control/types.ts";

function withStore(run: (store: Store) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-rpc-runtime-"));
  const store = new Store(directory);
  try { run(store); } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
}

async function withStoreAsync(run: (store: Store) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-rpc-runtime-"));
  const store = new Store(directory);
  try { await run(store); } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
}

function service(store: Store, serviceId: string) {
  const operationRow = store.db.prepare(
    "SELECT id FROM operations WHERE service_id = ? ORDER BY created_at DESC LIMIT 1",
  ).get(serviceId) as { id: string } | undefined;
  assert.ok(operationRow);
  const operation = store.getOperation(operationRow.id);
  assert.ok(operation);
  const item = store.serviceForOperation(operation);
  assert.ok(item);
  return item;
}

const contract: RpcContract = {
  port: 3001,
  versions: {
    v1: {
      getStats: { input: [], output: { object: { guilds: "number" as const } }, timeoutMs: 5000, maxConcurrent: 8 },
    },
  },
};

test("issues only same-environment RPC grants, restores them after restart, and returns all values for redaction", () =>
  withStore((store) => {
    const project = store.createProject("RPC runtime");
    const environment = store.createEnvironment(project.id, "Development");
    const receiver = store.createService(environment.id, "cube-bot", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: contract, limits: {},
    }, null);
    const caller = store.createService(environment.id, "dashboard", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000, domains: [], variables: {}, bindings: {},
      rpcBindings: { BOT: { service: "cube-bot", version: "v1", methods: ["getStats"] } }, limits: {},
    }, null);
    const callerRuntime = JSON.parse(rpcEnvironment(store, service(store, caller.serviceId)).KNOTPLANE_RPC!);
    const receiverRuntime = JSON.parse(rpcEnvironment(store, service(store, receiver.serviceId)).KNOTPLANE_RPC!);
    assert.equal(callerRuntime.bindings.BOT.service, "cube-bot");
    assert.equal(callerRuntime.bindings.BOT.port, 3001);
    assert.equal(callerRuntime.bindings.BOT.keys.getStats.length, 43);
    assert.equal(receiverRuntime.provider.grants.length, 1);
    assert.equal(receiverRuntime.provider.grants[0].key, callerRuntime.bindings.BOT.keys.getStats);
    assert.equal(JSON.stringify(callerRuntime).includes("localhost"), false);
    assert.equal(JSON.stringify(callerRuntime).includes("http://"), false);
    // The persisted root means a Control restart produces the same live
    // credentials, while a removed binding removes the receiver grant.
    const afterRestart = JSON.parse(rpcEnvironment(store, service(store, caller.serviceId)).KNOTPLANE_RPC!);
    assert.equal(afterRestart.bindings.BOT.keys.getStats, callerRuntime.bindings.BOT.keys.getStats);
    const secrets = rpcSecrets(store, receiver.serviceId);
    assert.ok(secrets.includes(receiverRuntime.provider.auditKey));
    assert.ok(secrets.includes(callerRuntime.bindings.BOT.keys.getStats));
  }));

test("verifies signed receiver audit records, deduplicates them, and never persists request bodies or keys", () =>
  withStore((store) => {
    const project = store.createProject("RPC audit");
    const environment = store.createEnvironment(project.id, "Development");
    const receiver = store.createService(environment.id, "cube-bot", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: contract, limits: {},
    }, null);
    const provider = JSON.parse(rpcEnvironment(store, service(store, receiver.serviceId)).KNOTPLANE_RPC!).provider;
    const event = {
      id: randomUUID(), at: Date.now(), environmentId: environment.id, caller: "dashboard", target: "cube-bot",
      version: "v1", method: "getStats", outcome: "ok", durationMs: 12,
    };
    const payload = Buffer.from(JSON.stringify(event)).toString("base64url");
    const signature = createHmac("sha256", Buffer.from(provider.auditKey, "base64url")).update(payload).digest("base64url");
    const line = `KNOTPLANE_RPC_AUDIT ${payload}.${signature}`;
    assert.equal(ingestRpcAudit(store, receiver.serviceId, `${line}\n${line}`), 1);
    assert.deepEqual(rpcUsage(store, receiver.serviceId), [{
      caller: "dashboard", target: "cube-bot", version: "v1", method: "getStats", outcome: "ok", count: 1, durationMs: 12,
    }]);
    const rows = store.db.prepare("SELECT * FROM rpc_audit_events").all() as Array<Record<string, unknown>>;
    assert.equal(JSON.stringify(rows).includes(provider.auditKey), false);
    assert.equal(JSON.stringify(rows).includes("requestBody"), false);
    assert.equal(ingestRpcAudit(store, receiver.serviceId, `${line}.tampered`), 0);
  }));

test("periodically collects bounded provider logs and ignores unavailable Agents", async () =>
  withStoreAsync(async (store) => {
    const project = store.createProject("RPC collector");
    const environment = store.createEnvironment(project.id, "Development");
    const receiver = store.createService(environment.id, "cube-bot", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: contract, limits: {},
    }, null);
    const provider = JSON.parse(rpcEnvironment(store, service(store, receiver.serviceId)).KNOTPLANE_RPC!).provider;
    const event = { id: randomUUID(), at: Date.now(), environmentId: environment.id, caller: "dashboard", target: "cube-bot", version: "v1", method: "getStats", outcome: "timeout", durationMs: 5000 };
    const payload = Buffer.from(JSON.stringify(event)).toString("base64url");
    const signature = createHmac("sha256", Buffer.from(provider.auditKey, "base64url")).update(payload).digest("base64url");
    let calls = 0;
    await collectRpcUsage(store, {
      logs: async (scope: { tail: number }) => {
        calls += 1;
        assert.equal(scope.tail, 500);
        return { logs: `KNOTPLANE_RPC_AUDIT ${payload}.${signature}` };
      },
    } as never, true);
    await collectRpcUsage(store, { logs: async () => { throw new Error("offline"); } } as never, true);
    assert.equal(calls, 1);
    assert.equal(rpcUsage(store, receiver.serviceId)[0]?.outcome, "timeout");
  }));

test("owner usage and plan APIs collect signed usage and use a normal Change", async () =>
  withStoreAsync(async (store) => {
    const owner = store.completeSetup("test-password-hash");
    const cookie = `kp_session=${store.createSession(owner, 60_000)}`;
    const project = store.createProject("RPC API");
    const environment = store.createEnvironment(project.id, "Development");
    const receiver = store.createService(environment.id, "cube-bot", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, rpc: contract, limits: {},
    }, null);
    const provider = JSON.parse(rpcEnvironment(store, service(store, receiver.serviceId)).KNOTPLANE_RPC!).provider;
    const event = { id: randomUUID(), at: Date.now(), environmentId: environment.id, caller: "dashboard", target: "cube-bot", version: "v1", method: "getStats", outcome: "ok", durationMs: 3 };
    const payload = Buffer.from(JSON.stringify(event)).toString("base64url");
    const signature = createHmac("sha256", Buffer.from(provider.auditKey, "base64url")).update(payload).digest("base64url");
    const agent = { healthy: async () => true, logs: async () => ({ logs: `KNOTPLANE_RPC_AUDIT ${payload}.${signature}` }) } as unknown as AgentClient;
    const app = createApp({
      store, agent,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
      resources: store.resources,
      resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
      publicDir: store.dataDir, sessionTtlMs: 60_000,
    });
    const usage = await app.request(new Request(`http://control.test/api/v1/services/${receiver.serviceId}/rpc/usage`, { headers: { cookie } }));
    assert.equal(usage.status, 200);
    assert.deepEqual((await usage.json() as { items: unknown[] }).items.length, 1);
    const plan = await app.request(new Request(`http://control.test/api/v1/services/${receiver.serviceId}/rpc/plan`, {
      method: "POST", headers: { cookie, origin: "http://control.test", "content-type": "application/json" }, body: JSON.stringify({ rpcBindings: {} }),
    }));
    assert.equal(plan.status, 201);
    assert.equal((await plan.json() as { status: string }).status, "validated");
  }));
