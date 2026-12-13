import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import { Changes } from "../src/control/changes.ts";
import { GitHub } from "../src/control/github.ts";
import { GitHubApp, type GitHubAppRepository } from "../src/control/github-app.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

const sha = "a".repeat(40);
const repository: GitHubAppRepository = { installationId: 9, repositoryId: 42, repository: "Knotplane/Example", defaultBranch: "main", private: true };

function request(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("origin", "https://control.example.test");
  return new Request(`https://control.example.test${path}`, { ...init, headers });
}
function post(path: string, value: unknown, cookie?: string, key?: string): Request {
  return request(path, { method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(key ? { "idempotency-key": key } : {}) }, body: JSON.stringify(value) });
}
function importBody(environmentId: string, name = "api") {
  return { environmentId, installationId: 9, repositoryId: 42, name, kind: "web", port: 3000, autoDeploy: true, previews: true };
}

function fixture(protectedEnvironment = false) {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-github-import-"));
  writeFileSync(join(directory, "index.html"), "<main>import</main>");
  const store = new Store(directory);
  const owner = store.completeSetup("test password hash");
  const session = store.createSession(owner, 60_000);
  const project = store.createProject("Import");
  const environment = store.createEnvironment(project.id, protectedEnvironment ? "production" : "development", { protected: protectedEnvironment });
  const changes = new Changes(store);
  const github = new GitHub(store, changes);
  new GitHubApp(store);
  store.db.prepare(`INSERT INTO github_app_settings(singleton, app_id, slug, public_url, install_url, webhook_url, credentials_encrypted, created_at, updated_at)
    VALUES (1, 7, 'knotplane', 'https://control.example.test', 'https://github.com/apps/knotplane/installations/new', 'https://control.example.test/api/v1/webhooks/github-app', 'test-only-ciphertext', 1, 1)`).run();
  const githubApp = {
    status: () => ({ configured: true, appId: 7, slug: "knotplane", publicUrl: "https://control.example.test", installUrl: "https://github.com/apps/knotplane/installations/new", webhookUrl: "https://control.example.test/api/v1/webhooks/github-app" }),
    repositories: async () => [repository],
    resolveCommit: async (input: GitHubAppRepository, branch: string) => {
      assert.equal(input.repositoryId, repository.repositoryId);
      assert.equal(branch, "main");
      return sha;
    },
  } as unknown as GitHubApp;
  const app = createApp({ store, changes, github, githubApp, agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient, reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler, resources: store.resources, resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler, publicDir: directory, sessionTtlMs: 60_000 });
  return { store, changes, github, app, environment, cookie: `kp_session=${session}`, dispose() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("GitHub App import is owner-only, origin-bound, idempotent, and creates an App connection", async () => {
  const value = fixture();
  try {
    assert.equal((await value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id), undefined, "import-1"))).status, 401);
    const crossOrigin = new Request("https://control.example.test/api/v1/github-app/import", { method: "POST", headers: { origin: "https://attacker.example", "content-type": "application/json", cookie: value.cookie, "idempotency-key": "import-1" }, body: JSON.stringify(importBody(value.environment.id)) });
    assert.equal((await value.app.request(crossOrigin)).status, 403);
    assert.equal((await value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id), value.cookie))).status, 400);
    const response = await value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id), value.cookie, "import-1"));
    assert.equal(response.status, 201);
    const imported = await response.json() as { change: { id: string; status: string }; serviceId: string; repository: string; branch: string; sha: string };
    assert.equal(imported.change.status, "applying");
    assert.equal(imported.repository, repository.repository);
    assert.equal(imported.branch, "main");
    assert.equal(imported.sha, sha);
    const service = value.store.state().services.find((entry) => entry.id === imported.serviceId)!;
    assert.equal(service.git?.url, "https://github.com/Knotplane/Example.git");
    assert.equal(service.git?.ref, sha);
    assert.equal(value.store.requiresGitHubAppSource(imported.serviceId), true, "an App import records persistent source provenance");
    assert.deepEqual(value.github.list().map((entry) => ({ serviceId: entry.serviceId, installationId: entry.installationId, repository: entry.repository, branch: entry.branch })), [{ serviceId: imported.serviceId, installationId: 9, repository: repository.repository, branch: "main" }]);
    const replay = await value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id), value.cookie, "import-1"));
    assert.equal(replay.status, 201);
    assert.equal((await replay.json() as { change: { id: string } }).change.id, imported.change.id);
    assert.equal((await value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id, "another"), value.cookie, "import-1"))).status, 409);
    assert.equal(value.store.state().services.filter((entry) => entry.environmentId === value.environment.id).length, 1);
    assert.equal((await value.app.request(post("/api/v1/github-app/import", { ...importBody(value.environment.id, "missing"), repositoryId: 404 }, value.cookie, "import-2"))).status, 404);
    assert.equal((await value.app.request(post("/api/v1/github-app/import", { ...importBody(value.environment.id, "invalid"), git: { url: "https://attacker.invalid/repo.git" } }, value.cookie, "import-3"))).status, 400);
    const connection = value.github.list()[0]!;
    value.store.db.prepare("DELETE FROM github_app_sources WHERE service_id = ?").run(imported.serviceId);
    assert.equal(value.store.requiresGitHubAppSource(imported.serviceId), false);
    new GitHub(value.store, value.changes);
    assert.equal(value.store.requiresGitHubAppSource(imported.serviceId), true, "startup backfills App connections created before source provenance");
    value.github.disconnect(connection.id);
    assert.equal(value.github.list().length, 0);
    assert.equal(value.store.requiresGitHubAppSource(imported.serviceId), true, "disconnecting does not permit public-Git fallback");
  } finally { value.dispose(); }
});

test("a protected GitHub App import waits for approval before creating the service and connection", async () => {
  const value = fixture(true);
  try {
    const response = await value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id), value.cookie, "protected-import"));
    assert.equal(response.status, 201);
    const imported = await response.json() as { change: { id: string; specHash: string; status: string } };
    assert.equal(imported.change.status, "awaiting_approval");
    assert.equal(value.store.state().services.length, 0);
    assert.equal(value.github.list().length, 0);
    assert.equal((await value.app.request(post(`/api/v1/changes/${imported.change.id}/approve`, { specHash: imported.change.specHash }, value.cookie))).status, 200);
    assert.equal((await value.app.request(post(`/api/v1/changes/${imported.change.id}/apply`, { specHash: imported.change.specHash }, value.cookie))).status, 200);
    assert.equal(value.store.state().services.length, 1);
    assert.equal(value.github.list().length, 1);
  } finally { value.dispose(); }
});

test("a pending import cannot materialize after its GitHub App is disconnected and reconfigured", async () => {
  const value = fixture(true);
  try {
    const response = await value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id), value.cookie, "reconfigured-import"));
    const imported = await response.json() as { change: { id: string; specHash: string } };
    value.store.db.prepare("DELETE FROM github_app_settings WHERE singleton = 1").run();
    value.store.db.prepare(`INSERT INTO github_app_settings(singleton, app_id, slug, public_url, install_url, webhook_url, credentials_encrypted, created_at, updated_at)
      VALUES (1, 7, 'knotplane', 'https://control.example.test', 'https://github.com/apps/knotplane/installations/new', 'https://control.example.test/api/v1/webhooks/github-app', 'replacement-ciphertext', 2, 2)`).run();
    assert.equal((await value.app.request(post(`/api/v1/changes/${imported.change.id}/approve`, { specHash: imported.change.specHash }, value.cookie))).status, 200);
    const applied = await value.app.request(post(`/api/v1/changes/${imported.change.id}/apply`, { specHash: imported.change.specHash }, value.cookie));
    assert.equal(applied.status, 200);
    assert.equal(value.store.state().services.length, 0, "the failed hook rolls back the just-created service");
    assert.equal(value.github.list().length, 0, "no stale App connection is created");
  } finally { value.dispose(); }
});

test("parallel replays share one import and rejecting an approval removes its pending App side effect", async () => {
  const value = fixture(true);
  try {
    const [first, second] = await Promise.all([
      value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id), value.cookie, "same-key")),
      value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id), value.cookie, "same-key")),
    ]);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const firstBody = await first.json() as { change: { id: string; specHash: string } };
    assert.equal((await second.json() as { change: { id: string } }).change.id, firstBody.change.id);
    assert.equal(value.changes.list(value.environment.id).length, 1);
    assert.equal((value.store.db.prepare("SELECT count(*) AS count FROM github_app_imports").get() as { count: number }).count, 1);
    assert.equal((await value.app.request(post(`/api/v1/changes/${firstBody.change.id}/reject`, { specHash: firstBody.change.specHash }, value.cookie))).status, 200);
    assert.equal((value.store.db.prepare("SELECT count(*) AS count FROM github_app_imports").get() as { count: number }).count, 0);
    assert.equal((value.store.db.prepare("SELECT count(*) AS count FROM github_app_import_requests").get() as { count: number }).count, 0);
    assert.equal(value.store.state().services.length, 0);
    assert.equal(value.github.list().length, 0);
  } finally { value.dispose(); }
});

test("expired protected imports remove their idempotency lock and copied previews retain App provenance", async () => {
  const value = fixture(true);
  try {
    const response = await value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id), value.cookie, "expires-and-preview"));
    const imported = await response.json() as { change: { id: string } };
    value.store.db.prepare("UPDATE changes SET expires_at = ? WHERE id = ?").run(Date.now() - 1, imported.change.id);
    value.changes.tick();
    assert.equal(value.changes.get(imported.change.id)?.status, "discarded");
    assert.equal((value.store.db.prepare("SELECT count(*) AS count FROM github_app_imports").get() as { count: number }).count, 0);
    assert.equal((value.store.db.prepare("SELECT count(*) AS count FROM github_app_import_requests").get() as { count: number }).count, 0);
    const retry = await value.app.request(post("/api/v1/github-app/import", importBody(value.environment.id), value.cookie, "expires-and-preview"));
    assert.equal(retry.status, 201, "the expired request key can be reused");
    const replayed = await retry.json() as { change: { id: string; specHash: string } };
    assert.equal((await value.app.request(post(`/api/v1/changes/${replayed.change.id}/approve`, { specHash: replayed.change.specHash }, value.cookie))).status, 200);
    assert.equal((await value.app.request(post(`/api/v1/changes/${replayed.change.id}/apply`, { specHash: replayed.change.specHash }, value.cookie))).status, 200);

    const created = value.store.state().services.find((service) => service.environmentId === value.environment.id && service.name === "api")!;
    value.github.disconnect(value.github.list()[0]!.id);
    const preview = value.changes.preview({ sourceEnvironmentId: value.environment.id, name: "App source preview" });
    const copied = value.store.state().services.find((service) => service.environmentId === preview.environment.id && service.name === "api")!;
    assert.equal(value.store.requiresGitHubAppSource(copied.id), true, "a preview of a disconnected App source keeps the private-source marker");
    assert.equal(value.github.list().length, 0);
    assert.equal(value.store.requiresGitHubAppSource(created.id), true);
  } finally { value.dispose(); }
});
