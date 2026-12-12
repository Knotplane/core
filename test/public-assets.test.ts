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

test("serves the separately cache-controlled Canvas assets", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-public-assets-"));
  const store = new Store(directory);
  writeFileSync(join(directory, "canvas.js"), "window.canvasLoaded=true;\n");
  writeFileSync(join(directory, "canvas.css"), ".canvas { color: green; }\n");
  const app = createApp({
    store,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    publicDir: directory,
    sessionTtlMs: 60_000,
  });
  try {
    for (const [path, contentType, body] of [
      ["/canvas.js", "text/javascript", "window.canvasLoaded=true;\n"],
      ["/canvas.css", "text/css", ".canvas { color: green; }\n"],
    ]) {
      const response = await app.request(`http://control.test${path}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", new RegExp(contentType));
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(await response.text(), body);
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
