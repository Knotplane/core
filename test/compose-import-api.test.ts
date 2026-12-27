import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

const compose = `services:\n  db:\n    image: postgres:17\n  api:\n    image: nginx:1\n    ports:\n      - "8080:80"\n    depends_on:\n      - db\n`;
function post(path: string, body: unknown, cookie?: string) {
  return new Request(`https://control.example.test${path}`, { method: "POST", headers: { origin: "https://control.example.test", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
}
test("Compose import is owner-only, review-bound, and requires confirmation for unsupported fields", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-compose-api-"));
  const store = new Store(directory);
  try {
    writeFileSync(join(directory, "index.html"), "ok");
    const owner = store.completeSetup("hash"); const session = store.createSession(owner, 60_000);
    const app = createApp({ store, agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient, reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler, resources: store.resources, resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler, publicDir: directory, sessionTtlMs: 60_000 });
    assert.equal((await app.request(post("/api/v1/compose-import/plan", { compose }))).status, 401);
    const planned = await app.request(post("/api/v1/compose-import/plan", { compose }, `kp_session=${session}`));
    assert.equal(planned.status, 200);
    const plan = await planned.json() as { fingerprint: string };
    assert.equal((await app.request(post("/api/v1/compose-import/apply", { compose, fingerprint: plan.fingerprint }, `kp_session=${session}`))).status, 400);
    const applied = await app.request(post("/api/v1/compose-import/apply", { compose, fingerprint: plan.fingerprint, confirm: true }, `kp_session=${session}`));
    assert.equal(applied.status, 201);
    assert.equal(store.state().projects.length, 1);
    assert.equal(store.state().services.length, 1);
    assert.equal(store.resources.listResources().length, 1);
    assert.deepEqual(store.state().services[0]!.domains, []);
    assert.equal(store.state().services[0]!.exposure, undefined);
    const publicPlanResponse = await app.request(post("/api/v1/compose-import/plan", { compose, projectName: "Public Compose" }, `kp_session=${session}`));
    const publicPlan = await publicPlanResponse.json() as { fingerprint: string };
    const publicApply = await app.request(post("/api/v1/compose-import/apply", { compose, projectName: "Public Compose", fingerprint: publicPlan.fingerprint, confirm: true, targets: { api: { domain: "api.example.com", exposure: { kind: "traefik" } } } }, `kp_session=${session}`));
    assert.equal(publicApply.status, 201);
    const published = store.state().services.find((service) => service.domains.includes("api.example.com"));
    assert.deepEqual(published?.exposure, { kind: "traefik" });
    assert.equal((await app.request(post("/api/v1/compose-import/apply", { compose, fingerprint: "wrong", confirm: true }, `kp_session=${session}`))).status, 409);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
