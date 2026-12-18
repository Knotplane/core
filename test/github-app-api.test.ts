import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import { GitHub, type ChangeCoordinator } from "../src/control/github.ts";
import type { GitHubApp } from "../src/control/github-app.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { PasskeyManager } from "../src/control/passkeys.ts";
import { Store } from "../src/control/store.ts";

const appSecret = "a GitHub App webhook secret that is sufficiently long";

function request(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("origin", "https://control.example.test");
  return new Request(`https://control.example.test${path}`, { ...init, headers });
}

function json(path: string, body: unknown, cookie?: string): Request {
  return request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-github-app-api-"));
  writeFileSync(join(directory, "index.html"), "<main>GitHub App landing</main>");
  const store = new Store(directory);
  const owner = store.completeSetup("test password hash");
  const session = store.createSession(owner, 60_000);
  const project = store.createProject("Example");
  const environment = store.createEnvironment(project.id, "development");
  const service = store.createService(environment.id, "api", {
    source: { kind: "git", url: "https://github.com/knotplane/example.git", ref: "main" },
    kind: "web", port: 3000, domains: [], variables: {}, bindings: {}, limits: {},
  }, null);
  let configured = true;
  const fakeApp = {
    status: () => configured ? {
      configured: true, appId: 7, slug: "knotplane", publicUrl: "https://control.example.test",
      installUrl: "https://github.com/apps/knotplane/installations/new", webhookUrl: "https://control.example.test/api/v1/webhooks/github-app",
    } : { configured: false },
    start: (_input: unknown, _receivedSession: string) => ({ action: "https://github.com/settings/apps/new?state=opaque-state", manifest: { name: "Knotplane" } }),
    complete: async (_input: unknown, _receivedSession: string) => ({ configured: true, appId: 7 }),
    configure: async (_input: unknown) => { configured = true; return { configured: true, appId: 7 }; },
    disconnect: (onDisconnect?: () => void) => { configured = false; onDisconnect?.(); },
    webhookSecret: () => configured ? appSecret : null,
    repositories: async () => [{ installationId: 9, repositoryId: 42, repository: "Knotplane/Example", defaultBranch: "main", private: true }],
  } as unknown as GitHubApp;
  const changes: ChangeCoordinator & { plans: number; failServices: Set<string> } = {
    plans: 0,
    failServices: new Set<string>(),
    plan(input: unknown) {
      const name = (input as { services?: Array<{ name?: string }> }).services?.[0]?.name;
      if (name && this.failServices.has(name)) throw new Error("planned test failure");
      this.plans += 1;
      return { id: "11111111-1111-4111-8111-111111111111", specHash: "hash", status: "approved" };
    },
    act: (id, _action, specHash) => ({ id, specHash, status: "applying" }),
    gitPreview: () => ({ environment: { id: "22222222-2222-4222-8222-222222222222" }, change: { id: "33333333-3333-4333-8333-333333333333", specHash: "hash", status: "applying" } }),
    close: () => undefined,
  };
  const github = new GitHub(store, changes);
  const app = createApp({ allowPasswordSetupForTests: true,
    store, github, githubApp: fakeApp,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    publicDir: directory, sessionTtlMs: 60_000,
  });
  return { directory, store, app, github, changes, environmentId: environment.id, serviceId: service.serviceId, cookie: `kp_session=${session}`, dispose() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("GitHub App APIs require the owner session and exact trusted browser origin", async () => {
  const value = fixture();
  try {
    assert.equal((await value.app.request(request("/api/v1/github-app"))).status, 401);
    const status = await value.app.request(request("/api/v1/github-app", { headers: { cookie: value.cookie } }));
    assert.deepEqual(await status.json(), { configured: true, appId: 7, slug: "knotplane", publicUrl: "https://control.example.test", installUrl: "https://github.com/apps/knotplane/installations/new", webhookUrl: "https://control.example.test/api/v1/webhooks/github-app" });
    const badOrigin = await value.app.request(new Request("https://control.example.test/api/v1/github-app/manifest", {
      method: "POST", headers: { "content-type": "application/json", origin: "https://attacker.example", cookie: value.cookie }, body: JSON.stringify({ name: "Knotplane", publicUrl: "https://control.example.test" }),
    }));
    assert.equal(badOrigin.status, 403);
    const manifest = await value.app.request(json("/api/v1/github-app/manifest", { name: "Knotplane", publicUrl: "https://control.example.test" }, value.cookie));
    assert.equal(manifest.status, 200);
    const action = (await manifest.json() as { action: string }).action;
    assert.equal(action, "https://github.com/settings/apps/new?state=opaque-state");
    assert.equal(action.includes(value.cookie.slice("kp_session=".length)), false, "the session ID never reaches the GitHub action URL");
    const wrongUrl = await value.app.request(json("/api/v1/github-app/configure", { appId: 7, privateKey: "ignored", webhookSecret: appSecret, publicUrl: "https://other.example" }, value.cookie));
    assert.equal(wrongUrl.status, 400);
  } finally { value.dispose(); }
});

test("GitHub App connections use a verified installation, shared signature, and survive fan-out failures", async () => {
  const value = fixture();
  try {
    const rejectedLegacy = await value.app.request(json("/api/v1/git/connections", {
      serviceId: value.serviceId, repositoryId: 42, installationId: 9, branch: "main", secret: "a manually supplied secret that is long enough", autoDeploy: true, previews: true,
    }, value.cookie));
    assert.equal(rejectedLegacy.status, 409);
    const connection = await value.app.request(json("/api/v1/github-app/connections", {
      serviceId: value.serviceId, repositoryId: 42, installationId: 9, branch: "main", autoDeploy: true, previews: true,
    }, value.cookie));
    assert.equal(connection.status, 201);
    const saved = await connection.json() as { id: string; repository: string; installationId: number; webhookPath: string };
    assert.equal(saved.installationId, 9);
    assert.equal(saved.repository, "Knotplane/Example", "App canonical casing is retained");
    assert.equal(saved.webhookPath, "/api/v1/webhooks/github-app");
    const legacy = await value.app.request(request(`/api/v1/webhooks/github/${saved.id}`, { method: "POST" }));
    assert.equal(legacy.status, 404);
    const secondService = value.store.createService(value.environmentId, "bot", {
      source: { kind: "git", url: "https://github.com/knotplane/example.git", ref: "main" },
      kind: "bot", domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const secondConnection = await value.app.request(json("/api/v1/github-app/connections", {
      serviceId: secondService.serviceId, repositoryId: 42, installationId: 9, branch: "main", autoDeploy: true, previews: true,
    }, value.cookie));
    assert.equal(secondConnection.status, 201);
    const payload = JSON.stringify({ installation: { id: 9 }, ref: "refs/heads/main", after: "a".repeat(40), deleted: false, repository: { id: 42, full_name: "KNOTPLANE/EXAMPLE", pushed_at: 123 } });
    const signature = `sha256=${createHmac("sha256", appSecret).update(payload).digest("hex")}`;
    const delivery = "11111111-1111-4111-8111-111111111111";
    const webhook = () => new Request("https://control.example.test/api/v1/webhooks/github-app", { method: "POST", headers: { "content-type": "application/json", "x-github-event": "push", "x-github-delivery": delivery, "x-hub-signature-256": signature }, body: payload });
    value.changes.failServices.add("api");
    const partialFailure = await value.app.request(webhook());
    assert.equal(partialFailure.status, 422);
    const partialBody = await partialFailure.json() as { accepted: boolean; outcomes: Array<{ status: string }> };
    assert.equal(partialBody.accepted, false);
    assert.deepEqual(partialBody.outcomes.map((item) => item.status).sort(), ["applying", "failed"]);
    assert.equal(value.changes.plans, 1, "the other service receives the same delivery after one fails");
    value.changes.failServices.clear();
    assert.equal((await value.app.request(webhook())).status, 202, "a manual retry completes only the failed connection");
    assert.equal(value.changes.plans, 2, "only the previously failed service retries");
    assert.equal((await value.app.request(webhook())).status, 202, "a completed delivery is idempotent per connected service");
    assert.equal(value.changes.plans, 2, "an additional manual retry starts no deployment");
    value.changes.failServices.add("api");
    value.changes.failServices.add("bot");
    const allFailedPayload = JSON.stringify({ installation: { id: 9 }, ref: "refs/heads/main", after: "c".repeat(40), deleted: false, repository: { id: 42, full_name: "Knotplane/Example", pushed_at: 124 } });
    const allFailed = new Request("https://control.example.test/api/v1/webhooks/github-app", { method: "POST", headers: { "content-type": "application/json", "x-github-event": "push", "x-github-delivery": "55555555-5555-4555-8555-555555555555", "x-hub-signature-256": `sha256=${createHmac("sha256", appSecret).update(allFailedPayload).digest("hex")}` }, body: allFailedPayload });
    const allFailedResponse = await value.app.request(allFailed);
    assert.equal(allFailedResponse.status, 422);
    assert.deepEqual(await allFailedResponse.json(), { accepted: false, outcomes: [{ status: "failed" }, { status: "failed" }] });
    value.changes.failServices.clear();
    for (const [deliveryId, installationId, repository] of [
      ["33333333-3333-4333-8333-333333333333", 9, { id: 42, full_name: "Knotplane/other" }],
      ["44444444-4444-4444-8444-444444444444", 10, { id: 42, full_name: "Knotplane/Example" }],
    ] as const) {
      const unmatchedPayload = JSON.stringify({ installation: { id: installationId }, ref: "refs/heads/main", after: "b".repeat(40), deleted: false, repository });
      const unmatched = new Request("https://control.example.test/api/v1/webhooks/github-app", { method: "POST", headers: { "content-type": "application/json", "x-github-event": "push", "x-github-delivery": deliveryId, "x-hub-signature-256": `sha256=${createHmac("sha256", appSecret).update(unmatchedPayload).digest("hex")}` }, body: unmatchedPayload });
      assert.equal((await value.app.request(unmatched)).status, 202);
    }
    assert.equal(value.changes.plans, 2, "a different repository or installation never dispatches to a matching ID alone");
    const mismatch = new Request("https://control.example.test/api/v1/webhooks/github-app", { method: "POST", headers: { "content-type": "application/json", "x-github-event": "push", "x-github-delivery": "22222222-2222-4222-8222-222222222222", "x-hub-signature-256": "sha256=bad" }, body: payload });
    assert.equal((await value.app.request(mismatch)).status, 401);
    const manualService = value.store.createService(value.environmentId, "manual-bot", {
      source: { kind: "git", url: "https://github.com/knotplane/example.git", ref: "main" },
      kind: "bot", domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const manual = value.github.connect({ serviceId: manualService.serviceId, repositoryId: 42, branch: "main", secret: "a manually configured webhook secret", autoDeploy: true, previews: true });
    const disconnected = await value.app.request(json("/api/v1/github-app/disconnect", {}, value.cookie));
    assert.equal(disconnected.status, 200);
    assert.deepEqual(value.github.list().map((item) => item.id), [manual.id], "disconnect removes only App-created connections");
  } finally { value.dispose(); }
});

test("GitHub App callback pages are no-store and a configured WebAuthn origin can initialize over TLS termination", async () => {
  const value = fixture();
  try {
    const landing = await value.app.request(new Request("http://internal.local/github-app/callback?code=secret"));
    assert.equal(landing.status, 200);
    assert.equal(landing.headers.get("cache-control"), "no-store");
    assert.equal(landing.headers.get("referrer-policy"), "no-referrer");
  } finally { value.dispose(); }

  const directory = mkdtempSync(join(tmpdir(), "knotplane-public-origin-"));
  const store = new Store(directory);
  const passkeys = new PasskeyManager(store, { origin: "https://control.example.test", rpID: "example.test", rpName: "Knotplane" });
  const app = createApp({ allowPasswordSetupForTests: true, store, passkeys, agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient, reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler, resources: store.resources, resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler, publicDir: directory, sessionTtlMs: 60_000 });
  try {
    const response = await app.request(new Request("http://internal.local/api/v1/setup", { method: "POST", headers: { "content-type": "application/json", origin: "https://control.example.test" }, body: JSON.stringify({ token: store.setupToken(), password: "a safely long local password" }) }));
    assert.equal(response.status, 201);
    assert.match(response.headers.get("set-cookie") ?? "", /; Secure$/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
