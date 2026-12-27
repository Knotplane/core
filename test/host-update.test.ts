import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { HostUpdateControl } from "../src/control/host-update.ts";
import { Store } from "../src/control/store.ts";

function request(path: string, method: string, cookie?: string) {
  return new Request(`http://control.test${path}`, {
    method,
    headers: { origin: "http://control.test", ...(cookie ? { cookie } : {}) },
  });
}

test("host update is owner-only, same-origin, and writes only the fixed request format", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-host-update-"));
  const controlDirectory = join(directory, "host-update");
  mkdirSync(controlDirectory, { mode: 0o750 });
  const store = new Store(directory);
  const app = createApp({
    store,
    agent: { healthy: async () => true } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    publicDir: directory,
    sessionTtlMs: 60_000,
    hostUpdate: new HostUpdateControl(controlDirectory),
    allowPasswordSetupForTests: true,
  });
  try {
    const denied = await app.request(request("/api/v1/host-update", "GET"));
    assert.equal(denied.status, 401);

    const setup = await app.request(new Request("http://control.test/api/v1/setup", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://control.test" },
      body: JSON.stringify({ token: store.setupToken(), password: "a safely long local password" }),
    }));
    assert.equal(setup.status, 201);
    const cookie = setup.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    writeFileSync(join(controlDirectory, "status.json"), JSON.stringify({ version: 1, state: "idle", currentReleaseId: "v0.3.0", latestReleaseId: "v0.4.0", updateAvailable: true, checkedAt: "2026-12-27T00:00:00.000Z" }));
    const idle = await app.request(request("/api/v1/host-update", "GET", cookie));
    assert.deepEqual(await idle.json(), { available: true, status: { version: 1, state: "idle", currentReleaseId: "v0.3.0", latestReleaseId: "v0.4.0", updateAvailable: true, checkedAt: "2026-12-27T00:00:00.000Z" } });

    const crossOrigin = await app.request(new Request("http://control.test/api/v1/host-update", {
      method: "POST", headers: { origin: "https://attacker.test", cookie },
    }));
    assert.equal(crossOrigin.status, 403);

    const queued = await app.request(request("/api/v1/host-update", "POST", cookie));
    assert.equal(queued.status, 202);
    const body = await queued.json() as { state: string; requestId: string };
    assert.equal(body.state, "queued");
    const contents = readFileSync(join(controlDirectory, "request"), "utf8");
    assert.match(contents, /^version=1\noperation=update\nrequest_id=[0-9a-f-]{36}\nrequested_at=.+Z\nrequested_by=[0-9a-f-]{36}\n$/);
    assert.equal(contents.includes("command="), false);
    assert.equal(contents.includes("url="), false);

    const repeated = await app.request(request("/api/v1/host-update", "POST", cookie));
    assert.equal(repeated.status, 409);
    writeFileSync(join(controlDirectory, "status.json"), JSON.stringify({ version: 1, state: "succeeded", requestId: body.requestId, requestedAt: "2026-12-27T00:00:00.000Z", finishedAt: "2026-12-27T00:01:00.000Z", releaseId: "v0.4.0", currentReleaseId: "v0.4.0", latestReleaseId: "v0.4.0", updateAvailable: false, checkedAt: "2026-12-27T00:01:00.000Z" }));
    const status = await app.request(request("/api/v1/host-update", "GET", cookie));
    assert.deepEqual(await status.json(), { available: true, status: { version: 1, state: "succeeded", requestId: body.requestId, requestedAt: "2026-12-27T00:00:00.000Z", finishedAt: "2026-12-27T00:01:00.000Z", releaseId: "v0.4.0", currentReleaseId: "v0.4.0", latestReleaseId: "v0.4.0", updateAvailable: false, checkedAt: "2026-12-27T00:01:00.000Z" } });
    await assert.rejects(() => new HostUpdateControl(controlDirectory).request("00000000-0000-4000-8000-000000000001"), /公開済みリリース/);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("host update uses the account management entry point instead of network settings", () => {
  const root = join(import.meta.dirname, "..");
  const account = readFileSync(join(root, "web", "Account.tsx"), "utf8");
  const dashboard = readFileSync(join(root, "web", "Dashboard.tsx"), "utf8");
  assert.match(account, /id="host-update-open"/);
  assert.match(account, /title="本体の更新"/);
  assert.match(account, /eyebrow="Knotplane"/);
  assert.match(dashboard, /data-mobile-action="host-update"/);
  const networkModal = dashboard.slice(dashboard.indexOf('{modal === "network"'));
  assert.equal(networkModal.includes("<HostUpdate"), false);
  assert.equal(readFileSync(join(root, "web", "HostUpdate.tsx"), "utf8").includes("<h2>本体の更新</h2>"), false);
});
