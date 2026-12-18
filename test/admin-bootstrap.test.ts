import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import { adminBootstrapFromEnvironment, isPublicIpv4 } from "../src/control/admin-bootstrap.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

function dependencies(store: Store, bootstrap = adminBootstrapFromEnvironment({ publicIp: undefined })) {
  return createApp({
    allowPasswordSetupForTests: true,
    store,
    adminBootstrap: bootstrap,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    publicDir: store.dataDir,
    sessionTtlMs: 60_000,
  });
}

function setupRequest(token: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request("http://control:4310/api/v1/setup", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://8.8.8.8", "x-knotplane-admin-origin": "https://8.8.8.8", ...headers },
    body: JSON.stringify({ token, password: "a safely long setup password", ...body }),
  });
}

test("public IPv4 bootstrap creates only a TLS admin route and accepts a matching setup origin", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-admin-bootstrap-"));
  const routes = join(directory, "routes");
  const store = new Store(join(directory, "data"));
  const bootstrap = adminBootstrapFromEnvironment({ publicIp: "8.8.8.8", routeDirectory: routes, resolve4: async () => ["8.8.8.8"] });
  try {
    bootstrap.publish();
    const route = readFileSync(join(routes, "knotplane-admin.yml"), "utf8");
    assert.match(route, /entryPoints:\n        - websecure/);
    assert.match(route, /rule: Host\("8\.8\.8\.8"\)/);
    assert.match(route, /X-Knotplane-Admin-Origin: "https:\/\/8\.8\.8\.8"/);
    assert.doesNotMatch(route, /entryPoints:\n        - web\n/);
    const app = dependencies(store, bootstrap);
    const response = await app.request(setupRequest(store.setupToken()!, { adminDomain: "control.example.test" }));
    assert.equal(response.status, 201);
    assert.match(response.headers.get("set-cookie") ?? "", /; Secure/);
    assert.equal(store.adminDomain(), "control.example.test");
    const updated = readFileSync(join(routes, "knotplane-admin.yml"), "utf8");
    assert.match(updated, /rule: Host\("control\.example\.test"\)/);
    assert.match(updated, /certResolver: letsencrypt/);
    assert.match(updated, /resolver: ipcert/);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("bootstrap does not resolve a requested domain before the setup token and rejects cross-router origins", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-admin-bootstrap-"));
  const routes = join(directory, "routes");
  const store = new Store(join(directory, "data"));
  let resolves = 0;
  const bootstrap = adminBootstrapFromEnvironment({ publicIp: "8.8.8.8", routeDirectory: routes, resolve4: async () => { resolves += 1; return ["8.8.8.8"]; } });
  try {
    const app = dependencies(store, bootstrap);
    const invalidToken = await app.request(setupRequest("wrong", { adminDomain: "control.example.test" }));
    assert.equal(invalidToken.status, 401);
    assert.equal(resolves, 0);
    const insecureOrigin = await app.request(setupRequest(store.setupToken()!, {}, { origin: "http://8.8.8.8" }));
    assert.equal(insecureOrigin.status, 403);
    const spoofed = await app.request(setupRequest(store.setupToken()!, {}, { "x-knotplane-admin-origin": "https://other.example.test" }));
    assert.equal(spoofed.status, 403);
    assert.equal(store.initialized(), false);
    const invalidDomain = await app.request(setupRequest(store.setupToken()!, { adminDomain: "localhost" }));
    assert.equal(invalidDomain.status, 400);
    assert.equal(resolves, 0);
    const mixed = adminBootstrapFromEnvironment({ publicIp: "8.8.8.8", routeDirectory: join(directory, "mixed-routes"), resolve4: async () => ["8.8.8.8", "9.9.9.9"] });
    assert.equal(await mixed.validateDomain("control.example.test"), null);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a marked HTTPS admin request without Origin supports a CLI while local HTTP stays local", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-admin-bootstrap-"));
  const store = new Store(join(directory, "data"));
  const bootstrap = adminBootstrapFromEnvironment({ publicIp: "8.8.8.8", routeDirectory: join(directory, "routes") });
  try {
    const app = dependencies(store, bootstrap);
    const session = await app.request(new Request("http://control:4310/api/v1/session"));
    assert.deepEqual(await session.json(), { initialized: false, authenticated: false, passkeysAvailable: false, adminDomainEnabled: true });
    const response = await app.request(new Request("http://control:4310/api/v1/setup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-knotplane-admin-origin": "https://8.8.8.8" },
      body: JSON.stringify({ token: store.setupToken(), password: "a safely long setup password" }),
    }));
    assert.equal(response.status, 201);
    assert.match(response.headers.get("set-cookie") ?? "", /; Secure/);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("invalid, private, documentation and non-canonical addresses never create an admin route", () => {
  for (const value of [
    "127.0.0.1", "10.0.0.1", "192.168.0.1", "192.0.0.1", "192.0.2.1",
    "192.88.99.1", "198.18.0.1", "198.19.255.255", "198.51.100.1",
    "203.0.113.1", "01.2.3.4", "8.08.8.8", "8.8.8", "not-an-ip",
  ]) assert.equal(isPublicIpv4(value), false, value);
  for (const value of ["8.8.8.8", "192.0.1.1", "192.88.98.1"]) assert.equal(isPublicIpv4(value), true, value);
  const directory = mkdtempSync(join(tmpdir(), "knotplane-admin-bootstrap-"));
  try {
    const routes = join(directory, "routes");
    writeFileSync(routes, "", { flag: "a" });
    assert.throws(() => adminBootstrapFromEnvironment({ publicIp: "10.0.0.1", routeDirectory: routes }), /public IPv4/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("disabled bootstrap removes only its stale managed admin route", () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-admin-bootstrap-"));
  const routes = join(directory, "routes");
  try {
    const enabled = adminBootstrapFromEnvironment({ publicIp: "8.8.8.8", routeDirectory: routes });
    enabled.publish();
    writeFileSync(join(routes, "user-route.yml"), "http: {}\n");
    const disabled = adminBootstrapFromEnvironment({ publicIp: undefined, routeDirectory: routes });
    assert.equal(disabled.enabled, false);
    assert.throws(() => readFileSync(join(routes, "knotplane-admin.yml")));
    assert.equal(readFileSync(join(routes, "user-route.yml"), "utf8"), "http: {}\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("public passkey enrollment uses a host-configured HTTPS domain before owner setup", async () => {
  const { resolvePasskeyAdminDomain } = await import("../src/control/admin-bootstrap.ts");
  const { PasskeyManager } = await import("../src/control/passkeys.ts");
  const directory = mkdtempSync(join(tmpdir(), "knotplane-passkey-admin-"));
  const routes = join(directory, "routes");
  const store = new Store(join(directory, "data"));
  const origin = "https://control.example.test";
  const bootstrap = adminBootstrapFromEnvironment({
    publicIp: "8.8.8.8", routeDirectory: routes,
    resolve4: async (name) => name === "control.example.test" ? ["8.8.8.8"] : ["9.9.9.9"],
  });
  try {
    assert.equal(await resolvePasskeyAdminDomain(bootstrap, "http://localhost:4310", null), undefined);
    await assert.rejects(resolvePasskeyAdminDomain(bootstrap, "https://8.8.8.8", null), /HTTPS domain/);
    await assert.rejects(resolvePasskeyAdminDomain(bootstrap, "https://bad.example.test", null), /resolve directly/);
    await assert.rejects(resolvePasskeyAdminDomain(bootstrap, origin, "changed.example.test"), /existing managed admin domain/);
    const domain = await resolvePasskeyAdminDomain(bootstrap, origin, null);
    assert.equal(domain, "control.example.test");
    bootstrap.publish(domain);
    assert.match(readFileSync(join(routes, "knotplane-admin.yml"), "utf8"), /rule: Host\("control\.example\.test"\)/);
    const app = createApp({
      store, adminBootstrap: bootstrap, passkeyAdminDomain: domain,
      passkeys: new PasskeyManager(store, { origin, rpID: "control.example.test", rpName: "Knotplane" }),
      agent: { healthy: async () => true } as unknown as AgentClient,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
      resources: store.resources,
      resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
      publicDir: store.dataDir, sessionTtlMs: 60_000,
    });
    const post = (requestOrigin: string, marker?: string) => app.request(new Request("http://control:4310/api/v1/setup/passkey/options", {
      method: "POST", headers: { "content-type": "application/json", origin: requestOrigin, ...(marker ? { "x-knotplane-admin-origin": marker } : {}) },
      body: JSON.stringify({ token: store.setupToken() }),
    }));
    assert.equal((await post(origin)).status, 403);
    assert.equal((await post("https://8.8.8.8", "https://8.8.8.8")).status, 403);
    const ready = await post(origin, origin);
    assert.equal(ready.status, 200);
    assert.match(ready.headers.get("set-cookie")!, /; Secure$/);
    const session = await app.request(new Request("http://control:4310/api/v1/session", { headers: { "x-knotplane-admin-origin": origin } }));
    assert.deepEqual(await session.json(), { initialized: false, authenticated: false, passkeysAvailable: true, adminDomainEnabled: true, passkeySetupOrigin: origin });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
