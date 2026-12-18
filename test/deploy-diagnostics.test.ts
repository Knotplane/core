import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import { Reconciler } from "../src/control/reconciler.ts";
import { Store } from "../src/control/store.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import { DeployFailure, redactDeployLogs } from "../src/shared/deploy-diagnostics.ts";

test("log redaction matches literal secret values only once", () => {
  assert.equal(redactDeployLogs("a+b[.] aXb[.] C", ["a+b[.]", "C"]), "[REDACTED] aXb[.] [REDACTED]");
});

test("failed deployment diagnostics are redacted, encrypted, scoped and expire", async () => {
  const dir = mkdtempSync(join(tmpdir(), "knotplane-diagnostics-"));
  let store = new Store(dir);
  try {
    const project = store.createProject("Diagnostics");
    const env = store.createEnvironment(project.id, "development");
    const spec = { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {} } as const;
    const first = store.createService(env.id, "worker", { ...spec, domains: [] }, null);
    const failure = "Pre-deploy did not complete safely";
    const candidateLog = redactDeployLogs("Database migration failed: mock-password\nAuthorization: Bearer unexpected-token\n", ["mock-password"]);
    const agent = { reconcile: async () => {
      throw new DeployFailure(failure, { stage: "pre-deploy", logs: candidateLog });
    } } as unknown as AgentClient;
    await new Reconciler(store, agent).reconcileOne();
    assert.equal(store.getOperation(first.operationId)?.state, "failed");
    assert.equal(store.getOperation(first.operationId)?.error, failure);
    const second = store.createService(env.id, "other-worker", { ...spec, domains: [] }, null);
    const encrypted = JSON.stringify(store.db.prepare("SELECT * FROM operation_diagnostics").all());
    assert.ok(!encrypted.includes("Database migration failed"));
    store.close();
    store = new Store(dir);
    const app = createApp({ allowPasswordSetupForTests: true,
      store, agent, resources: store.resources,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
      resourceReconciler: { reconcileOne: async () => undefined } as never,
      publicDir: dir, sessionTtlMs: 60_000,
    });
    const path = `/api/v1/operations/${first.operationId}/diagnostics`;
    assert.equal((await app.request(path)).status, 401);
    const setup = await app.request("http://control.test/api/v1/setup", {
      method: "POST", headers: { "content-type": "application/json", origin: "http://control.test" },
      body: JSON.stringify({ token: store.setupToken(), password: "some strong disposable password" }),
    });
    assert.equal(setup.status, 201);
    const cookie = setup.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const call = (route: string) => app.request(route, { headers: { cookie } });
    const response = await call(path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { diagnostics } = await response.json();
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].attempt, 1);
    assert.equal(diagnostics[0].stage, "pre-deploy");
    assert.match(diagnostics[0].logs, /Database migration failed: \[REDACTED\]/);
    assert.doesNotMatch(diagnostics[0].logs, /mock-password|unexpected-token/);
    const service = await (await call(`/api/v1/services/${first.serviceId}/deploy-diagnostics`)).json();
    assert.equal(service.diagnostics[0].operationId, first.operationId);
    const other = await (await call(`/api/v1/services/${second.serviceId}/deploy-diagnostics`)).json();
    assert.deepEqual(other, { diagnostics: [] });
    store.db.prepare("UPDATE operation_diagnostics SET created_at = ?").run(Date.now() - 8 * 24 * 60 * 60_000);
    assert.deepEqual(await (await call(path)).json(), { diagnostics: [] });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
