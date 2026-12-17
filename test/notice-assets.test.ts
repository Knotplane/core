import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

const root = join(import.meta.dirname, "..");

test("the web build emits bundled dependency licenses at a stable public path", async () => {
  const config = readFileSync(join(root, "vite.config.ts"), "utf8");
  assert.match(config, /license:\s*\{\s*fileName:\s*"third-party-licenses\.txt"/s);
  assert.match(config, /Bundled dependency licenses: \/third-party-licenses\.txt/);

  const publicDir = mkdtempSync(join(tmpdir(), "knotplane-notice-assets-"));
  const storeDir = mkdtempSync(join(tmpdir(), "knotplane-notice-store-"));
  const store = new Store(storeDir);
  try {
    writeFileSync(join(publicDir, "third-party-licenses.txt"), "Example dependency license\n");
    const app = createApp({
      store,
      agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
      reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
      resources: store.resources,
      resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
      publicDir,
      sessionTtlMs: 60_000,
    });

    const response = await app.request("http://control.test/third-party-licenses.txt");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "Example dependency license\n");
  } finally {
    store.close();
    rmSync(publicDir, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
});
