import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

function request(path: string, method = "GET", body?: unknown, cookie?: string, origin = "http://control.test"): Request {
  return new Request(`http://control.test${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json", origin }),
      ...(cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("an owner can publish only selected active-environment services without exposing control data", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-status-page-"));
  const store = new Store(directory);
  const app = createApp({
    store, publicDir: directory, sessionTtlMs: 60_000, resources: store.resources,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    allowPasswordSetupForTests: true,
  });
  try {
    const setup = await app.request(request("/api/v1/setup", "POST", { token: store.setupToken(), password: "a safely long local password" }));
    const cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
    const project = store.createProject("Example private project");
    const environment = store.createEnvironment(project.id, "production");
    const otherProject = store.createProject("Other private project");
    const otherEnvironment = store.createEnvironment(otherProject.id, "production");
    const selected = store.createService(environment.id, "Public API", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [],
      variables: { SECRET: "must-not-leak" }, bindings: {}, limits: {},
    }, null);
    const hidden = store.createService(environment.id, "Internal worker", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [],
      variables: { TOKEN: "must-not-leak" }, bindings: {}, limits: {},
    }, null);
    const otherService = store.createService(otherEnvironment.id, "Other API", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    store.db.prepare("UPDATE services SET state = 'running' WHERE id = ?").run(selected.serviceId);

    const unauthorized = await app.request(request(`/api/v1/projects/${project.id}/status-page`));
    assert.equal(unauthorized.status, 401);
    const invitation = await app.request(request("/api/v1/team/invitations", "POST", {
      email: "status-viewer@example.test", role: "viewer", projectId: project.id,
    }, cookie));
    const invitationBody = await invitation.json() as { token: string };
    const redeemed = await app.request(request("/api/v1/team/invitations/redeem", "POST", {
      token: invitationBody.token, password: "a different safely long password",
    }));
    const viewerCookie = redeemed.headers.get("set-cookie")!.split(";")[0]!;
    assert.equal((await app.request(request(`/api/v1/projects/${project.id}/status-page`, "GET", undefined, viewerCookie))).status, 403);
    const initial = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "GET", undefined, cookie));
    assert.deepEqual(await initial.json(), {
      title: project.name, environmentId: null, serviceIds: [], displayNames: {}, published: false, publicPath: null,
      environments: [{ id: environment.id, name: environment.name, services: [
        { id: hidden.serviceId, name: "Internal worker", state: "pending" },
        { id: selected.serviceId, name: "Public API", state: "running" },
      ] }],
    });
    const crossOrigin = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Example public status", environmentId: environment.id, serviceIds: [selected.serviceId], published: true,
    }, cookie, "https://evil.example"));
    assert.equal(crossOrigin.status, 403);
    const crossProject = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Example public status", environmentId: otherEnvironment.id, serviceIds: [otherService.serviceId], published: true,
    }, cookie));
    assert.equal(crossProject.status, 409);
    const mixedServices = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Example public status", environmentId: environment.id, serviceIds: [selected.serviceId, otherService.serviceId], published: true,
    }, cookie));
    assert.equal(mixedServices.status, 409);
    const unselectedName = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Example public status", environmentId: environment.id, serviceIds: [selected.serviceId],
      displayNames: { [otherService.serviceId]: "This must not be stored" }, published: true,
    }, cookie));
    assert.equal(unselectedName.status, 409);
    const saved = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Example public status", environmentId: environment.id, serviceIds: [selected.serviceId],
      displayNames: { [selected.serviceId]: "Customer-facing API" }, published: true,
    }, cookie));
    assert.equal(saved.status, 200);
    const configuration = await saved.json() as { publicPath: string };
    assert.match(configuration.publicPath, /^\/status\/[a-f0-9]{32}$/);

    const snapshot = await app.request(request(`${configuration.publicPath}/snapshot.json`));
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.headers.get("cache-control"), "no-store");
    const snapshotText = await snapshot.text();
    assert.match(snapshotText, /Customer-facing API/);
    assert.equal(snapshotText.includes("Public API"), false);
    assert.equal(snapshotText.includes("Internal worker"), false);
    assert.equal(snapshotText.includes("must-not-leak"), false);
    assert.equal(snapshotText.includes(selected.serviceId), false);
    assert.equal(snapshotText.includes(project.id), false);

    store.db.prepare("UPDATE services SET state = 'failed', last_error = 'database password must-not-leak' WHERE id = ?").run(selected.serviceId);
    const failed = await app.request(request(`${configuration.publicPath}/snapshot.json`));
    const failedText = await failed.text();
    assert.match(failedText, /"state":"failed"/);
    assert.match(failedText, /"incidents":\[\{"serviceIndex":0,"startedAt":\d+,"resolvedAt":null}\]/);
    assert.equal(failedText.includes("database password"), false);
    assert.equal(failedText.includes("Public API"), false);
    const page = await app.request(request(configuration.publicPath));
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Service disruption/);

    store.db.prepare("UPDATE services SET state = 'pending' WHERE id = ?").run(selected.serviceId);
    const pending = await app.request(request(`${configuration.publicPath}/snapshot.json`));
    assert.match(await pending.text(), /"resolvedAt":null/);
    store.db.prepare("UPDATE services SET state = 'running', last_error = NULL WHERE id = ?").run(selected.serviceId);
    const recovered = await app.request(request(`${configuration.publicPath}/snapshot.json`));
    const recoveredText = await recovered.text();
    assert.match(recoveredText, /"resolvedAt":\d+/);
    const recoveredPage = await app.request(request(configuration.publicPath));
    const recoveredHtml = await recoveredPage.text();
    assert.match(recoveredHtml, /Incident history/);
    assert.match(recoveredHtml, /Customer-facing API/);
    assert.match(recoveredHtml, />Resolved</);
    assert.equal(recoveredHtml.includes("Public API"), false);
    assert.equal(recoveredHtml.includes("Internal worker"), false);
    assert.equal(recoveredHtml.includes("database password"), false);

    const renamed = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Renamed public status", environmentId: environment.id, serviceIds: [selected.serviceId], published: true,
    }, cookie));
    assert.equal(renamed.status, 200);
    const renamedSettings = await renamed.json() as { publicPath: string; displayNames: Record<string, string> };
    assert.equal(renamedSettings.publicPath, configuration.publicPath);
    assert.deepEqual(renamedSettings.displayNames, { [selected.serviceId]: "Customer-facing API" });
    const preservedNames = await app.request(request(`${configuration.publicPath}/snapshot.json`));
    assert.match(await preservedNames.text(), /Customer-facing API/);

    // A lifecycle event can invalidate an already-published configuration.
    // Keep this raw transition local to the test because only previews expose
    // a public close operation in the Control API.
    store.db.prepare("UPDATE environments SET closed_at = ? WHERE id = ?").run(Date.now(), environment.id);
    const disabled = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Renamed public status", environmentId: environment.id, serviceIds: [selected.serviceId],
      displayNames: { [selected.serviceId]: "Customer-facing API" }, published: false,
    }, cookie));
    assert.equal(disabled.status, 200);
    assert.deepEqual(await disabled.json().then((value) => ({ environmentId: value.environmentId, serviceIds: value.serviceIds, displayNames: value.displayNames, published: value.published, publicPath: value.publicPath })),
      { environmentId: null, serviceIds: [], displayNames: {}, published: false, publicPath: null });
    assert.equal((await app.request(request(configuration.publicPath))).status, 404);

    store.db.prepare("UPDATE environments SET closed_at = NULL WHERE id = ?").run(environment.id);
    const replacement = store.createService(environment.id, "Public API replacement", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const republished = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Example public status", environmentId: environment.id, serviceIds: [replacement.serviceId],
      displayNames: { [replacement.serviceId]: "Replacement public API" }, published: true,
    }, cookie));
    const next = await republished.json() as { publicPath: string };
    assert.notEqual(next.publicPath, configuration.publicPath);
    assert.equal((await app.request(request(configuration.publicPath))).status, 404);
    const republishedSnapshot = await app.request(request(`${next.publicPath}/snapshot.json`));
    assert.match(await republishedSnapshot.text(), /"incidents":\[\]/);
    // A damaged display-name record must fail closed instead of exposing the
    // service's internal name through the default-label fallback.
    store.db.prepare("UPDATE status_pages SET display_names_json = ? WHERE project_id = ?").run(JSON.stringify({ [selected.serviceId]: "bad stale mapping" }), project.id);
    assert.equal((await app.request(request(next.publicPath))).status, 404);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("preview environments cannot be published and a private empty draft is allowed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-status-page-"));
  const store = new Store(directory);
  const app = createApp({
    store, publicDir: directory, sessionTtlMs: 60_000, resources: store.resources,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    allowPasswordSetupForTests: true,
  });
  try {
    const setup = await app.request(request("/api/v1/setup", "POST", { token: store.setupToken(), password: "a safely long local password" }));
    const cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
    const project = store.createProject("Preview project");
    const source = store.createEnvironment(project.id, "development");
    const preview = store.createEnvironment(project.id, "pr-1", { sourceEnvironmentId: source.id });
    const service = store.createService(preview.id, "preview", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const rejected = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Preview", environmentId: preview.id, serviceIds: [service.serviceId], published: true,
    }, cookie));
    assert.equal(rejected.status, 409);
    const privateDraft = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Private draft", environmentId: null, serviceIds: [], published: false,
    }, cookie));
    assert.equal(privateDraft.status, 200);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a published status page remains available after the control store is reopened", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-status-page-restart-"));
  let store = new Store(directory);
  try {
    let app = createApp({
      store, publicDir: directory, sessionTtlMs: 60_000, resources: store.resources,
      agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
      resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
      allowPasswordSetupForTests: true,
    });
    const setup = await app.request(request("/api/v1/setup", "POST", { token: store.setupToken(), password: "a safely long local password" }));
    const cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
    const project = store.createProject("Restart status");
    const environment = store.createEnvironment(project.id, "production");
    const service = store.createService(environment.id, "API", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    store.db.prepare("UPDATE services SET state = 'running' WHERE id = ?").run(service.serviceId);
    const published = await app.request(request(`/api/v1/projects/${project.id}/status-page`, "PUT", {
      title: "Restart status", environmentId: environment.id, serviceIds: [service.serviceId], published: true,
    }, cookie));
    const { publicPath } = await published.json() as { publicPath: string };

    store.close();
    store = new Store(directory);
    app = createApp({
      store, publicDir: directory, sessionTtlMs: 60_000, resources: store.resources,
      agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
      resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    });
    const snapshot = await app.request(request(`${publicPath}/snapshot.json`));
    assert.equal(snapshot.status, 200);
    const body = await snapshot.json() as { version: number; title: string; generatedAt: number; services: unknown };
    assert.equal(body.version, 1);
    assert.equal(body.title, "Restart status");
    assert.ok(Number.isSafeInteger(body.generatedAt));
    assert.deepEqual(body.services, [{ name: "API", state: "running" }]);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("existing status-page databases gain the display-name column without losing rows", () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-status-page-migration-"));
  const databasePath = join(directory, "control.sqlite");
  const legacy = new DatabaseSync(databasePath);
  legacy.exec(`
    CREATE TABLE status_pages (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      environment_id TEXT,
      service_ids_json TEXT NOT NULL,
      published INTEGER NOT NULL DEFAULT 0,
      public_id TEXT UNIQUE,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO status_pages(project_id, title, environment_id, service_ids_json, published, public_id, updated_at)
    VALUES ('legacy-project', 'Legacy', NULL, '[]', 0, NULL, 1);
  `);
  legacy.close();
  const store = new Store(directory);
  try {
    const columns = store.db.prepare("PRAGMA table_info(status_pages)").all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "display_names_json"));
    const row = store.db.prepare("SELECT title, display_names_json FROM status_pages WHERE project_id = ?").get("legacy-project") as {
      title: string;
      display_names_json: string;
    };
    assert.equal(row.title, "Legacy");
    assert.equal(row.display_names_json, "{}");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
