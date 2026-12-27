import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import { AppAuth } from "../src/control/app-auth.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

function request(path: string, body: unknown, options: { cookie?: string; origin?: string; authorization?: string } = {}): Request {
  return new Request(`http://control.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: options.origin ?? "http://control.test",
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.authorization ? { authorization: options.authorization } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("app-auth keeps application users, password reset, and sessions isolated", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-app-auth-"));
  const store = new Store(directory);
  const app = createApp({
    store,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    publicDir: directory,
    sessionTtlMs: 60_000,
    allowPasswordSetupForTests: true,
  });
  try {
    const setup = await app.request(request("/api/v1/setup", { token: store.setupToken(), password: "a safely long local password" }));
    assert.equal(setup.status, 201);
    const cookie = setup.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const project = await app.request(request("/api/v1/projects", { name: "Example" }, { cookie }));
    const projectId = (await project.json() as { id: string }).id;
    const environment = await app.request(request("/api/v1/environments", { projectId, name: "Development" }, { cookie }));
    const environmentId = (await environment.json() as { id: string }).id;
    const serviceResponse = await app.request(request("/api/v1/services", { environmentId, name: "portal", image: "busybox:1.36" }, { cookie }));
    assert.equal(serviceResponse.status, 202);
    const serviceId = (await serviceResponse.json() as { serviceId: string }).serviceId;
    const configResponse = await app.request(request("/api/v1/app-auth/apps", { projectId, environmentId, serviceId, name: "Portal", allowedOrigins: ["https://app.example.test"] }, { cookie }));
    assert.equal(configResponse.status, 201);
    const config = await configResponse.json() as { id: string };
    const integration = await app.request(request(`/api/v1/app-auth/apps/${config.id}/integration/apply`, {}, { cookie }));
    assert.equal(integration.status, 202, await integration.text());
    const revision = store.db.prepare("SELECT revision_id FROM services WHERE id=?").get(serviceId) as { revision_id: string };
    assert.equal(store.resources.revisionVariables(revision.revision_id).KNOTPLANE_APP_AUTH_ID, config.id);
    assert.equal(store.resources.revisionVariables(revision.revision_id).KNOTPLANE_APP_AUTH_API_ORIGIN, "http://control.test");

    const deniedOrigin = await app.request(request(`/api/v1/app-auth/public/apps/${config.id}/sign-up`, { email: "person@example.test", password: "a safely long password" }, { origin: "https://elsewhere.test" }));
    assert.equal(deniedOrigin.status, 403);
    const signUp = await app.request(request(`/api/v1/app-auth/public/apps/${config.id}/sign-up`, { email: "person@example.test", password: "a safely long password", displayName: "Person" }, { origin: "https://app.example.test" }));
    assert.equal(signUp.status, 201);
    const session = await signUp.json() as { token: string; user: { id: string; email: string } };
    assert.equal(session.user.email, "person@example.test");
    assert.match(session.token, /^kp_app_session_/);
    assert.ok(store.db.prepare("SELECT 1 FROM app_auth_sessions").get());
    const stored = store.db.prepare("SELECT token_hash,app_id,user_id,expires_at,revoked_at FROM app_auth_sessions").get() as Record<string, unknown>;
    assert.equal(stored.app_id, config.id);
    assert.equal(stored.revoked_at, null);
    assert.equal(stored.token_hash, createHash("sha256").update(session.token).digest("base64url"));
    assert.ok(store.db.prepare("SELECT 1 FROM app_auth_sessions s JOIN app_auth_users u ON u.id=s.user_id WHERE s.token_hash=? AND s.app_id=? AND s.expires_at>? AND s.revoked_at IS NULL AND u.disabled_at IS NULL").get(stored.token_hash, config.id, Date.now()));
    assert.ok(new AppAuth(store).session(config.id, session.token));
    const verified = await app.request(request(`/api/v1/app-auth/public/apps/${config.id}/session`, {}, { origin: "https://app.example.test", authorization: `Bearer ${session.token}` }));
    assert.equal(verified.status, 200, await verified.text());

    const users = await app.request(new Request(`http://control.test/api/v1/app-auth/apps/${config.id}/users`, { headers: { cookie } }));
    const user = (await users.json() as { users: Array<{ id: string; email: string }> }).users[0];
    assert.equal(user.email, "person@example.test");
    const resetRequest = await app.request(request(`/api/v1/app-auth/public/apps/${config.id}/password-reset/request`, { email: user.email }, { origin: "https://app.example.test" }));
    assert.equal(resetRequest.status, 202);
    const pending = await app.request(new Request(`http://control.test/api/v1/app-auth/apps/${config.id}/reset-requests`, { headers: { cookie } }));
    const pendingRequest = (await pending.json() as { requests: Array<{ id: string; user: { id: string } }> }).requests[0];
    assert.equal(pendingRequest.user.id, user.id);
    const reset = await app.request(request(`/api/v1/app-auth/apps/${config.id}/reset-links`, { requestId: pendingRequest.id }, { cookie }));
    assert.equal(reset.status, 201);
    const resetBody = await reset.json() as { token: string; resetUrl: string };
    assert.match(resetBody.resetUrl, /^https:\/\/app\.example\.test\/#kp_app_reset_token=/);
    const token = resetBody.token;
    const complete = await app.request(request(`/api/v1/app-auth/public/apps/${config.id}/password-reset/complete`, { token, password: "a different safely long password" }, { origin: "https://app.example.test" }));
    assert.equal(complete.status, 204);
    const oldSession = await app.request(request(`/api/v1/app-auth/public/apps/${config.id}/session`, {}, { origin: "https://app.example.test", authorization: `Bearer ${session.token}` }));
    assert.equal(oldSession.status, 401);
    const login = await app.request(request(`/api/v1/app-auth/public/apps/${config.id}/login`, { email: "person@example.test", password: "a different safely long password" }, { origin: "https://app.example.test" }));
    assert.equal(login.status, 200);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const accepted = await app.request(request(`/api/v1/app-auth/public/apps/${config.id}/password-reset/request`, { email: "unknown@example.test" }, { origin: "https://app.example.test" }));
      assert.equal(accepted.status, 202);
    }
    const limited = await app.request(request(`/api/v1/app-auth/public/apps/${config.id}/password-reset/request`, { email: "unknown@example.test" }, { origin: "https://app.example.test" }));
    assert.equal(limited.status, 429);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("app-auth OAuth uses a single-use code and keeps the GitHub secret encrypted", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-app-oauth-"));
  const store = new Store(directory);
  try {
    store.completeSetup("not-used");
    const projectId = store.createProject("Project").id;
    const auth = new AppAuth(store, async (url, _init) => {
      if (String(url).includes("access_token")) return Response.json({ access_token: "github-token" });
      if (String(url).endsWith("/user")) return Response.json({ id: 42, login: "octo", email: "octo@example.test" });
      return Response.json([]);
    });
    const config = auth.create({ projectId, name: "Portal", allowedOrigins: ["https://app.example.test"], githubClientId: "github-client-id", githubClientSecret: "github-client-secret" });
    const start = auth.beginGitHubOAuth(config.id, "https://app.example.test", "https://control.example.test");
    const state = new URL(start).searchParams.get("state");
    assert.ok(state);
    const callback = await auth.completeGitHubOAuth(config.id, state, "github-code", "https://control.example.test");
    const session = auth.exchangeGitHubCode(config.id, callback.code, "https://app.example.test");
    assert.equal(session.user.email, "octo@example.test");
    assert.throws(() => auth.exchangeGitHubCode(config.id, callback.code, "https://app.example.test"));
    const secret = store.db.prepare("SELECT github_secret_encrypted FROM app_auth_apps WHERE id=?").get(config.id) as { github_secret_encrypted: string };
    assert.equal(secret.github_secret_encrypted.includes("github-client-secret"), false);
    // Changing identities and apparent client addresses cannot bypass the
    // per-app aggregate, which runs before any password or OAuth work.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      auth.takePublicRequest(config.id, "sign-up", `person-${attempt}@example.test`, `192.0.2.${attempt}`);
    }
    assert.throws(() => auth.takePublicRequest(config.id, "sign-up", "next@example.test", "198.51.100.1"), { status: 429 });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
