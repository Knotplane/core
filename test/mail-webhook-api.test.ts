import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execute } from "../src/control/automation.ts";
import { createApp } from "../src/control/app.ts";
import { boundedUtf8 } from "../src/control/body.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import { Changes } from "../src/control/changes.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

test("public mail webhook preserves raw HMAC bytes and hides rejected details", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-mail-route-"));
  const store = new Store(directory);
  const priorKey = process.env.KNOTPLANE_MAIL_INBOUND_SIGNING_KEY;
  process.env.KNOTPLANE_MAIL_INBOUND_SIGNING_KEY = "inbound-webhook-key-that-is-longer-than-thirty-two-";
  const app = createApp({
    store, publicDir: directory, sessionTtlMs: 60_000, resources: store.resources,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
  });
  try {
    const project = store.createProject("Mail API");
    const environment = store.createEnvironment(project.id, "Development");
    const context: PlatformContext = {
      store,
      agent: {} as PlatformContext["agent"],
      backups: {} as PlatformContext["backups"],
      changes: new Changes(store),
      environmentId: environment.id,
      projectId: project.id,
      groupId: environment.id,
      owner: true,
    };
    const mailbox = await execute(context, "mail", "create", {
      name: "incoming",
      allowedFrom: ["noreply@example.test"],
      inboundToken: "a-local-mailbox-token",
    }) as { id: string };
    const raw = JSON.stringify({
      mailboxId: mailbox.id,
      eventId: "inbound-api-event-1",
      from: "sender@example.test",
      to: "noreply@example.test",
      body: { text: "safe" },
    });
    const signature = createHmac("sha256", process.env.KNOTPLANE_MAIL_INBOUND_SIGNING_KEY)
      .update(raw)
      .digest("hex");
    const accepted = await app.request(new Request("http://control.test/api/v1/webhooks/mail/inbound", {
      method: "POST",
      headers: { "content-type": "application/json", "x-knotplane-signature": signature },
      body: raw,
    }));
    assert.equal(accepted.status, 204);
    const rejected = await app.request(new Request("http://control.test/api/v1/webhooks/mail/inbound", {
      method: "POST",
      headers: { "content-type": "application/json", "x-knotplane-signature": "0".repeat(64) },
      body: raw,
    }));
    assert.equal(rejected.status, 401);
    assert.deepEqual(await rejected.json(), { error: "Mail webhook rejected" });
    const oversized = await app.request(new Request("http://control.test/api/v1/webhooks/mail/inbound", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "262145", "x-knotplane-signature": signature },
      body: raw,
    }));
    assert.equal(oversized.status, 401);
    const malformedLength = await app.request(new Request("http://control.test/api/v1/webhooks/mail/inbound", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "not-a-length", "x-knotplane-signature": signature },
      body: raw,
    }));
    assert.equal(malformedLength.status, 401);
  } finally {
    if (priorKey === undefined) delete process.env.KNOTPLANE_MAIL_INBOUND_SIGNING_KEY;
    else process.env.KNOTPLANE_MAIL_INBOUND_SIGNING_KEY = priorKey;
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("bounded UTF-8 body reader rejects lying or chunked oversized peers before buffering", async () => {
  const limit = 32;
  const exact = new Uint8Array(limit).fill("x".charCodeAt(0));
  assert.equal(await boundedUtf8({
    headers: new Headers(),
    body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(exact); controller.close(); } }),
  }, limit, "test body"), "x".repeat(limit));

  let cancelled = false;
  await assert.rejects(
    () => boundedUtf8({
      headers: new Headers({ "content-length": "1" }),
      body: new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(limit + 1)); },
        cancel() { cancelled = true; },
      }),
    }, limit, "test body"),
    /size limit/,
  );
  assert.equal(cancelled, true);
  await assert.rejects(
    () => boundedUtf8({ headers: new Headers({ "content-length": "0x20" }), body: null }, limit, "test body"),
    /invalid Content-Length/,
  );
  await assert.rejects(
    () => boundedUtf8({
      headers: new Headers(),
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([0xc3, 0x28])); controller.close(); } }),
    }, limit, "test body"),
    /UTF-8/,
  );
});
