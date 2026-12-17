import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { removeGroup } from "../src/control/automation.ts";
import { Store } from "../src/control/store.ts";

test("automation cleanup initializes the separated template schema for an unused group", () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-template-cleanup-"));
  const store = new Store(directory);
  try {
    const project = store.createProject("Templates");
    const environment = store.createEnvironment(project.id, "Development");
    removeGroup(store, environment.id);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
