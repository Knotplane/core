import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Changes } from "../src/control/changes.ts";
import { Platform } from "../src/control/platform.ts";
import { execute } from "../src/control/templates.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";
import { Store } from "../src/control/store.ts";

test("core exposes the bundled catalog and plans its supported image source", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-templates-"));
  const store = new Store(directory);
  try {
    const project = store.createProject("Templates");
    const environment = store.createEnvironment(project.id, "Development");
    const context: PlatformContext = {
      store, changes: new Changes(store), agent: {} as PlatformContext["agent"], backups: {} as PlatformContext["backups"],
      environmentId: environment.id, projectId: project.id, groupId: environment.id, owner: true,
    };
    const catalog = await execute(context, "templates", "catalog", {}) as Array<Record<string, unknown>>;
    assert.equal(catalog[0]?.id, "nginx-web");
    const saved = await execute(context, "templates", "createFromCatalog", { catalogTemplateId: "nginx-web" }) as Record<string, unknown>;
    const plan = await execute(context, "templates", "plan", { templateId: saved.id }) as Record<string, unknown>;
    assert.equal(plan.status, "validated");
    assert.deepEqual((plan.items as Array<Record<string, unknown>>).map((item) => item.name), ["web"]);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the Platform router loads the separated templates module", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-template-platform-"));
  const store = new Store(directory);
  try {
    const project = store.createProject("Templates");
    const environment = store.createEnvironment(project.id, "Development");
    const platform = new Platform({
      store,
      changes: new Changes(store),
      agent: {} as PlatformContext["agent"],
      backups: {} as PlatformContext["backups"],
    });
    const catalog = await platform.executeOwner("templates", "catalog", { environmentId: environment.id });
    assert.equal((catalog as Array<Record<string, unknown>>)[0]?.id, "nginx-web");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
