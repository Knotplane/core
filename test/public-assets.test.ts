import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

function fixture(publicDir: string) {
  const store = new Store(mkdtempSync(join(tmpdir(), "knotplane-public-store-")));
  const app = createApp({
    store,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    publicDir,
    sessionTtlMs: 60_000,
  });
  return { app, store };
}

test("serves Vite assets and known SPA routes without widening missing routes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-public-assets-"));
  const { app, store } = fixture(directory);
  try {
    writeFileSync(join(directory, "index.html"), "<main id=\"root\"></main>");
    writeFileSync(join(directory, "app.js"), "export {};\n");
    writeFileSync(join(directory, "app.js.map"), "{}");
    const asset = await app.request("http://control.test/app.js");
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type") ?? "", /text\/javascript/);
    assert.equal(asset.headers.get("cache-control"), "no-store");
    assert.equal(await asset.text(), "export {};\n");
    for (const route of ["/", "/setup", "/login", "/canvas", "/platform/runtime", "/github-app/callback", "/github-app/installed"]) {
      const response = await app.request(`http://control.test${route}`);
      assert.equal(response.status, 200, route);
      assert.equal(await response.text(), "<main id=\"root\"></main>");
      if (route.startsWith("/github-app/")) assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    }
    for (const route of ["/api/missing", "/assets/missing.js", "/missing.js", "/app.js.map", "/unknown"]) {
      assert.equal((await app.request(`http://control.test${route}`)).status, 404, route);
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
