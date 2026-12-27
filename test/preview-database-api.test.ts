import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentClient } from "../src/control/agent-client.ts";
import { createApp } from "../src/control/app.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

function request(path: string, cookie: string, body?: unknown): Request {
  return new Request(`http://control.test${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: "http://control.test", cookie: `kp_session=${cookie}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("preview database templates require access to both source and sanitized-template environments", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-preview-db-api-"));
  const store = new Store(directory);
  try {
    const owner = store.completeSetup("not-used");
    const project = store.createProject("Scoped preview DB");
    const sourceEnvironment = store.createEnvironment(project.id, "production");
    const templateEnvironment = store.createEnvironment(project.id, "sanitized-fixtures");
    const source = store.resources.createResource(sourceEnvironment.id, "app-db", "postgresql");
    const template = store.resources.createResource(templateEnvironment.id, "app-db-template", "postgresql");
    const memberId = randomUUID();
    store.db.prepare("INSERT INTO users(id,password_hash,email,display_name,created_at) VALUES(?,?,?,?,?)")
      .run(memberId, "not-used", "member@example.test", "Member", Date.now());
    store.db.prepare("INSERT INTO team_memberships(id,user_id,project_id,environment_id,role,created_at) VALUES(?,?,?,?,?,?)")
      .run(randomUUID(), memberId, project.id, sourceEnvironment.id, "admin", Date.now());
    const app = createApp({
      store,
      agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
      resources: store.resources,
      resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
      publicDir: directory,
      sessionTtlMs: 60_000,
    });
    const memberSession = store.createSession(memberId, 60_000);
    const denied = await app.request(request("/api/v1/preview-databases/templates", memberSession, {
      sourceResourceId: source.resourceId, templateResourceId: template.resourceId, sanitized: true,
    }));
    assert.equal(denied.status, 403);

    const ownerSession = store.createSession(owner, 60_000);
    const created = await app.request(request("/api/v1/preview-databases/templates", ownerSession, {
      sourceResourceId: source.resourceId, templateResourceId: template.resourceId, sanitized: true,
    }));
    assert.equal(created.status, 201, await created.text());
    const hidden = await app.request(request("/api/v1/preview-databases/templates", memberSession));
    assert.equal(hidden.status, 200);
    assert.deepEqual((await hidden.json() as { templates: unknown[] }).templates, []);
    const removeDenied = await app.request(new Request(`http://control.test/api/v1/preview-databases/templates/${source.resourceId}`, {
      method: "DELETE", headers: { origin: "http://control.test", cookie: `kp_session=${memberSession}` },
    }));
    assert.equal(removeDenied.status, 403);
    const unconfirmed = await app.request(request("/api/v1/preview-databases/templates", ownerSession, {
      sourceResourceId: source.resourceId, templateResourceId: template.resourceId,
    }));
    assert.equal(unconfirmed.status, 400);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
