import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Store } from "../src/control/store.ts";
import { PasskeyManager } from "../src/control/passkeys.ts";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";

test("first-owner passkey setup requires the exact origin, setup token, browser binding, and a single-use ceremony", async () => {
  const dir = mkdtempSync(`${tmpdir()}/knotplane-setup-passkey-`);
  try {
    const origin = "https://control.example.test";
    const store = new Store(dir);
    const passkeys = new PasskeyManager(store, { origin, rpID: "control.example.test", rpName: "Knotplane" });
    const app = createApp({
      store, passkeys, publicDir: dir, sessionTtlMs: 60_000,
      agent: { healthy: async () => true } as unknown as AgentClient,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
      resources: store.resources,
      resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    });
    const token = store.setupToken()!;
    const post = (action: "options" | "verify", body: Record<string, unknown>, cookie = "", browserOrigin: string | null = origin) =>
      app.request(new Request(`http://local-control/api/v1/setup/passkey/${action}`, {
        method: "POST", headers: { "content-type": "application/json", cookie, ...(browserOrigin ? { origin: browserOrigin } : {}) },
        body: JSON.stringify(body),
      }));
    const oldSetup = await app.request(new Request("http://local-control/api/v1/setup", {
      method: "POST", headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ token, password: "another safely long password" }),
    }));
    assert.equal(oldSetup.status, 410);
    assert.equal(store.owner(), null);
    const verifyBody = { token, response: {}, recoveryKey: `kp-recovery-${"A".repeat(32)}` };
    assert.equal((await post("options", { token }, "", "https://wrong.example.test")).status, 403);
    assert.equal((await post("options", { token }, "", null)).status, 403);
    assert.equal((await post("options", { token: "wrong" })).status, 401);
    const options = await post("options", { token });
    assert.equal(options.status, 200);
    const header = options.headers.get("set-cookie")!;
    assert.match(header, /^kp_setup_passkey=[^;]+; Path=\/api\/v1\/setup\/passkey; HttpOnly; SameSite=Strict; Max-Age=300; Secure$/);
    const cookie = header.split(";")[0]!;
    const [id, binding] = cookie.slice("kp_setup_passkey=".length).split(".", 2);
    const { publicKey } = await options.json();
    assert.equal(Buffer.from(publicKey.user.id, "base64url").toString(), id);
    assert.equal(publicKey.authenticatorSelection.userVerification, "required");
    assert.equal(publicKey.authenticatorSelection.residentKey, "required");
    assert.equal((await post("verify", verifyBody, cookie, "https://wrong.example.test")).status, 403);
    assert.equal((await post("verify", { ...verifyBody, token: "wrong" }, cookie)).status, 401);
    assert.equal((await post("verify", verifyBody)).status, 400);
    assert.equal((await post("verify", { ...verifyBody, recoveryKey: "short" }, cookie)).status, 400);
    assert.equal((await post("verify", { ...verifyBody, adminDomain: "other.example.test" }, cookie)).status, 400);
    assert.ok(store.db.prepare("SELECT id FROM passkey_challenges WHERE id = ?").get(id!));
    await assert.rejects(passkeys.verifySetupRegistration("other-token", `${id}.${binding}`, {}), /expired or invalid/);
    const invalid = await post("verify", verifyBody, cookie);
    assert.equal(invalid.status, 400);
    assert.match(invalid.headers.get("set-cookie")!, /Max-Age=0; Secure/);
    assert.equal(store.db.prepare("SELECT id FROM passkey_challenges WHERE id = ?").get(id!), undefined);
    await assert.rejects(passkeys.verifySetupRegistration(token, `${id}.${binding}`, {}), /expired or invalid/);
    assert.equal(store.owner(), null);
    assert.equal(store.setupToken(), token);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed first-passkey write rolls back owner setup without consuming the setup token", () => {
  const dir = mkdtempSync(`${tmpdir()}/knotplane-setup-atomic-`);
  try {
    const store = new Store(dir);
    const token = store.setupToken();
    assert.throws(() => store.completeSetup("unused", undefined, {
      ownerId: "provisional-owner",
      save: () => { throw new Error("simulated credential save failure"); },
    }), /simulated credential save failure/);
    assert.equal(store.initialized(), false);
    assert.equal(store.owner(), null);
    assert.equal(store.setupToken(), token);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
