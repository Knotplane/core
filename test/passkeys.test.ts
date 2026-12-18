import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Store } from "../src/control/store.ts";
import { PasskeyManager, passkeyConfigFromEnvironment } from "../src/control/passkeys.ts";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";

function appForPasskeys(store: Store, passkeys: PasskeyManager | null) {
  return createApp({ allowPasswordSetupForTests: true,
    store, passkeys, publicDir: store.dataDir, sessionTtlMs: 60_000,
    agent: { healthy: async () => true } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
  });
}

function request(origin: string, path: string, body: unknown, cookie?: string): Request {
  return new Request(`http://internal-control${path}`, {
    method: "POST", headers: { "content-type": "application/json", origin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  });
}

test("WebAuthn configuration is explicit and only defaults on loopback", () => {
  assert.deepEqual(passkeyConfigFromEnvironment({ HOST: "localhost", PORT: "4310" }), {
    origin: "http://localhost:4310", rpID: "localhost", rpName: "Knotplane",
  });
  assert.equal(passkeyConfigFromEnvironment({ HOST: "0.0.0.0" }), null);
  assert.throws(() => passkeyConfigFromEnvironment({ KNOTPLANE_WEBAUTHN_ORIGIN: "https://control.example.com" }), /set together/);
  assert.throws(() => passkeyConfigFromEnvironment({ KNOTPLANE_WEBAUTHN_ORIGIN: "http://control.example.com", KNOTPLANE_WEBAUTHN_RP_ID: "control.example.com" }), /HTTPS/);
  assert.throws(() => passkeyConfigFromEnvironment({ KNOTPLANE_WEBAUTHN_ORIGIN: "https://control.example.com/admin", KNOTPLANE_WEBAUTHN_RP_ID: "control.example.com" }), /path/);
  assert.throws(() => passkeyConfigFromEnvironment({ KNOTPLANE_WEBAUTHN_ORIGIN: "https://control.example.com", KNOTPLANE_WEBAUTHN_RP_ID: "other.example.com" }), /match/);
});

test("passkey metadata never exposes public keys and revocation is owner-scoped", () => {
  const directory = mkdtempSync(`${tmpdir()}/knotplane-passkeys-`);
  try {
    const store = new Store(directory);
    const owner = store.completeSetup("scrypt$not-a-real-hash$not-a-real-hash");
    const manager = new PasskeyManager(store, { origin: "http://localhost:4310", rpID: "localhost", rpName: "Knotplane" });
    store.db.prepare("INSERT INTO passkeys(id, user_id, name, credential_id, public_key, counter, transports_json, backup_eligible, backed_up, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, NULL)")
      .run("11111111-1111-4111-8111-111111111111", owner, "Laptop", "abcdefghijklmnop", "private-key-material", 0, "[]", Date.now());
    const listed = manager.list(owner);
    assert.equal(listed.length, 1);
    assert.deepEqual({ id: listed[0]?.id, name: listed[0]?.name, lastUsedAt: listed[0]?.lastUsedAt }, { id: "11111111-1111-4111-8111-111111111111", name: "Laptop", lastUsedAt: null });
    assert.equal(typeof listed[0]?.createdAt, "number");
    assert.equal(manager.revoke("other-owner", "11111111-1111-4111-8111-111111111111"), false);
    assert.equal(manager.revoke(owner, "11111111-1111-4111-8111-111111111111"), true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("registration ceremony is session-bound, user-verifying, and single-use", async () => {
  const directory = mkdtempSync(`${tmpdir()}/knotplane-passkeys-`);
  try {
    const store = new Store(directory);
    const owner = store.completeSetup("scrypt$not-a-real-hash$not-a-real-hash");
    const manager = new PasskeyManager(store, { origin: "http://localhost:4310", rpID: "localhost", rpName: "Knotplane" });
    const ceremony = await manager.registrationOptions(owner, "session-a", "Laptop");
    const options = ceremony.options as { challenge: string; authenticatorSelection?: { residentKey?: string; userVerification?: string } };
    assert.ok(options.challenge);
    assert.equal(options.authenticatorSelection?.residentKey, "required");
    assert.equal(options.authenticatorSelection?.userVerification, "required");
    await assert.rejects(manager.verifyRegistration(owner, "session-b", {}, "Laptop"), /expired or invalid/);
    await assert.rejects(manager.verifyRegistration(owner, "session-a", {}, "Laptop"), /registration failed/);
    // The invalid verification consumed the ceremony; it cannot be replayed.
    await assert.rejects(manager.verifyRegistration(owner, "session-a", {}, "Laptop"), /expired or invalid/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("cookie policy uses the validated external origin without trusting proxy headers", async () => {
  const directory = mkdtempSync(`${tmpdir()}/knotplane-passkeys-`);
  try {
    const store = new Store(directory);
    const passkeys = new PasskeyManager(store, { origin: "https://control.example.test", rpID: "example.test", rpName: "Knotplane" });
    const app = appForPasskeys(store, passkeys);
    const setup = await app.request(request("http://internal-control", "/api/v1/setup", { token: store.setupToken(), password: "a safely long local password" }));
    assert.equal(setup.status, 201);
    const setupCookie = setup.headers.get("set-cookie")!;
    assert.match(setupCookie, /kp_session=/);
    assert.match(setupCookie, /; Secure/);
    const session = setupCookie.split(";")[0]!;

    const login = await app.request(request("http://internal-control", "/api/v1/login", { password: "a safely long local password" }));
    assert.equal(login.status, 200);
    assert.match(login.headers.get("set-cookie")!, /; Secure/);

    const logout = await app.request(request("http://internal-control", "/api/v1/logout", {}, session));
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get("set-cookie")!, /Max-Age=0; Secure/);

    const owner = store.owner()!;
    store.db.prepare("INSERT INTO passkeys(id, user_id, name, credential_id, public_key, counter, transports_json, backup_eligible, backed_up, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, 0, '[]', 0, 0, ?, NULL)")
      .run("22222222-2222-4222-8222-222222222222", owner.id, "Browser", "abcdefghijklmnop", "private-key-material", Date.now());
    const options = await app.request(request("https://control.example.test", "/api/v1/passkeys/authentication/options", {}));
    assert.equal(options.status, 200);
    const challengeCookie = options.headers.get("set-cookie")!;
    assert.match(challengeCookie, /kp_passkey_challenge=/);
    assert.match(challengeCookie, /; Secure/);
    const failed = await app.request(request("https://control.example.test", "/api/v1/passkeys/authentication/verify", { response: {} }, challengeCookie.split(";")[0]));
    assert.equal(failed.status, 401);
    assert.match(failed.headers.get("set-cookie")!, /Max-Age=0; Secure/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("direct HTTPS is secure while localhost HTTP remains usable", async () => {
  const make = () => {
    const directory = mkdtempSync(`${tmpdir()}/knotplane-passkeys-`);
    return { directory, store: new Store(directory) };
  };
  const direct = make();
  const local = make();
  try {
    const directApp = appForPasskeys(direct.store, null);
    const directResponse = await directApp.request(new Request("https://control.test/api/v1/setup", { method: "POST", headers: { "content-type": "application/json", origin: "https://control.test" }, body: JSON.stringify({ token: direct.store.setupToken(), password: "a safely long local password" }) }));
    assert.equal(directResponse.status, 201);
    assert.match(directResponse.headers.get("set-cookie")!, /; Secure/);

    const localApp = appForPasskeys(local.store, null);
    const localResponse = await localApp.request(new Request("http://localhost:4310/api/v1/setup", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:4310", "x-forwarded-proto": "https" }, body: JSON.stringify({ token: local.store.setupToken(), password: "a safely long local password" }) }));
    assert.equal(localResponse.status, 201);
    assert.doesNotMatch(localResponse.headers.get("set-cookie")!, /; Secure/);
  } finally {
    rmSync(direct.directory, { recursive: true, force: true });
    rmSync(local.directory, { recursive: true, force: true });
  }
});
