import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import { Changes } from "../src/control/changes.ts";
import { GitHub } from "../src/control/github.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

const secret = "a sufficiently long manual GitHub webhook secret";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-github-watch-api-"));
  writeFileSync(join(directory, "index.html"), "<main>watch paths</main>");
  const store = new Store(directory);
  const owner = store.completeSetup("test password hash");
  const session = store.createSession(owner, 60_000);
  const project = store.createProject("Watch paths");
  const environment = store.createEnvironment(project.id, "development");
  const service = store.createService(environment.id, "api", {
    source: { kind: "git", url: "https://github.com/knotplane/example.git", ref: "main" },
    kind: "web", port: 3000, domains: [], variables: {}, bindings: {}, limits: {},
  }, null);
  const changes = new Changes(store);
  const github = new GitHub(store, changes);
  const manual = github.connect({ serviceId: service.serviceId, repositoryId: 42, branch: "main", secret, autoDeploy: true, previews: false });
  const appService = store.createService(environment.id, "worker", {
    source: { kind: "git", url: "https://github.com/knotplane/example.git", ref: "main" },
    kind: "bot", domains: [], variables: {}, bindings: {}, limits: {},
  }, null);
  const appConnection = github.connectApp({ serviceId: appService.serviceId, repositoryId: 42, repository: "Knotplane/Example", installationId: 9, branch: "main", autoDeploy: true, previews: false });
  const app = createApp({
    store, changes, github,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    publicDir: directory, sessionTtlMs: 60_000,
  });
  const post = (id: string, body: unknown, cookie?: string, origin = "https://control.example.test") => new Request(`https://control.example.test/api/v1/git/connections/${id}/watch-paths`, {
    method: "POST", headers: { "content-type": "application/json", origin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  });
  return { store, app, manual, appConnection, cookie: `kp_session=${session}`, post, dispose() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("watch-path updates are owner-only, same-origin, strict, secret-free, and support manual plus App connections", async () => {
  const value = fixture();
  try {
    assert.equal((await value.app.request(value.post(value.manual.id, { watchPaths: ["apps/api"] }))).status, 401);
    assert.equal((await value.app.request(value.post(value.manual.id, { watchPaths: ["apps/api"] }, value.cookie, "https://attacker.example"))).status, 403);
    assert.equal((await value.app.request(value.post(value.manual.id, { watchPaths: ["apps/*"] }, value.cookie))).status, 400);
    assert.equal((await value.app.request(value.post(value.manual.id, { watchPaths: [], ignored: true }, value.cookie))).status, 400);
    assert.equal((await value.app.request(value.post("00000000-0000-4000-8000-000000000000", { watchPaths: [] }, value.cookie))).status, 404);
    const manual = await value.app.request(value.post(value.manual.id, { watchPaths: ["apps/api", "packages/shared"] }, value.cookie));
    assert.equal(manual.status, 200);
    const body = await manual.json() as { watchPaths: string[]; secret?: string };
    assert.deepEqual(body.watchPaths, ["apps/api", "packages/shared"]);
    assert.equal(body.secret, undefined);
    const app = await value.app.request(value.post(value.appConnection.id, { watchPaths: [] }, value.cookie));
    assert.equal(app.status, 200);
    assert.deepEqual((await app.json() as { watchPaths: string[] }).watchPaths, []);
  } finally { value.dispose(); }
});
