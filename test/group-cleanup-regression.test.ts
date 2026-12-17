import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentClient } from "../src/control/agent-client.ts";
import { Groups } from "../src/control/groups.ts";
import { Platform } from "../src/control/platform.ts";
import { Store } from "../src/control/store.ts";

type PreparedDatabase = {
  prepare(sql: string): unknown;
  exec(sql: string): void;
};

function countCleanupRepairQueries(store: Store): {
  cleanupWrites: () => number;
  inactiveGroupScans: () => number;
  restore: () => void;
} {
  const database = store.db as unknown as PreparedDatabase;
  const originalPrepare = database.prepare;
  const originalExec = database.exec;
  let cleanupWrites = 0;
  let inactiveGroupScans = 0;
  const observe = (sql: string): void => {
    if (/\binsert\s+(?:or\s+\w+\s+)?into\s+platform_group_cleanup\b/i.test(sql)) {
      cleanupWrites += 1;
    }
    if (/^\s*select\s+id\s+from\s+platform_groups\s+where\s+state\s*(?:<>|!=)\s*'active'/i.test(sql)) inactiveGroupScans += 1;
  };
  database.prepare = function prepareWithCleanupCounter(sql: string): unknown {
    observe(sql);
    return originalPrepare.call(this, sql);
  };
  database.exec = function execWithCleanupCounter(sql: string): void {
    observe(sql);
    return originalExec.call(this, sql);
  };
  return {
    cleanupWrites: () => cleanupWrites,
    inactiveGroupScans: () => inactiveGroupScans,
    restore: () => {
      database.prepare = originalPrepare;
      database.exec = originalExec;
    },
  };
}

test("group cleanup repair runs at startup but not again during platform ticks", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-group-cleanup-regression-"));
  let store = new Store(directory);
  try {
    const groups = new Groups(store);
    const project = store.createProject("Cleanup regression");
    const environment = store.createEnvironment(project.id, "Development");
    const deleted = Array.from({ length: 18 }, (_, index) => {
      const group = groups.create(environment.id, { name: `deleted-${index}` });
      groups.delete(group.id);
      return group.id;
    });
    const active = groups.create(environment.id, { name: "active" });
    groups.completeCleanup(deleted[0]!, "runtime");
    groups.noteCleanupAttempt(deleted[1]!, "runtime");
    groups.failCleanup(deleted[1]!, "runtime", new Error("temporary cleanup failure"));

    // Simulate a database that predates one registered adapter. The repair
    // must happen when this database is opened again and preserve prior work.
    store.db.prepare("DELETE FROM platform_group_cleanup WHERE group_id = ? AND adapter = 'media-tools'").run(deleted[0]!);
    const beforeRestart = groups.cleanupState(deleted[1]!);
    store.close();

    store = new Store(directory);
    const startupCounter = countCleanupRepairQueries(store);
    const reopened = new Groups(store);
    assert.ok(startupCounter.cleanupWrites() <= 2, "startup repair performs a bounded number of cleanup inserts");
    startupCounter.restore();
    const restored = reopened.cleanupState(deleted[0]!);
    assert.equal(restored.find((task) => task.adapter === "media-tools")?.state, "pending");
    assert.deepEqual(reopened.cleanupState(deleted[1]!), beforeRestart, "repair preserves existing cleanup outcomes");
    assert.equal(reopened.cleanupState(active.id).length, 0, "repair does not create cleanup work for active Groups");

    const platform = new Platform({
      store,
      agent: { platform: async () => ({}) } as unknown as AgentClient,
      backups: {} as never,
      changes: {} as never,
    });
    const counter = countCleanupRepairQueries(store);
    try {
      await platform.tick();
      await platform.tick();
      assert.equal(counter.cleanupWrites(), 0, "steady-state ticks do not rerun cleanup repair");
      assert.equal(counter.inactiveGroupScans(), 0, "steady-state ticks do not rescan every inactive Group");
    } finally {
      counter.restore();
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("group schema initialization retries after a transaction rolls back", () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-group-cleanup-rollback-"));
  const store = new Store(directory);
  try {
    store.db.exec("BEGIN");
    new Groups(store);
    store.db.exec("ROLLBACK");
    assert.equal((store.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'platform_group_cleanup'").get() as { count: number }).count, 0);

    const groups = new Groups(store);
    const project = store.createProject("Rollback retry");
    const environment = store.createEnvironment(project.id, "Development");
    const group = groups.create(environment.id, { name: "deleted-after-rollback" });
    groups.delete(group.id);
    assert.equal(groups.cleanupState(group.id).length, 12, "the retry creates the complete cleanup lifecycle");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
