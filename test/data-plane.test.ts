import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  cleanupGroup,
  execute,
  install,
  siteAsset,
  tick,
} from "../src/control/data-plane.ts";
import { Store } from "../src/control/store.ts";
import { Groups } from "../src/control/groups.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-data-plane-"));
  const store = new Store(directory);
  const project = store.createProject("Data plane test");
  const environment = store.createEnvironment(project.id, "development");
  store.db.exec(
    "CREATE TABLE platform_groups (id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, name TEXT NOT NULL, expires_at INTEGER, pinned INTEGER NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL)",
  );
  const group = { id: "00000000-0000-4000-8000-000000000001" };
  store.db
    .prepare(
      "INSERT INTO platform_groups(id,environment_id,name,expires_at,pinned,state,created_at) VALUES(?,?,?,NULL,0,'active',?)",
    )
    .run(group.id, environment.id, "source", Date.now());
  install(store);
  const context = {
    store,
    agent: {},
    backups: {},
    changes: {},
    environmentId: environment.id,
    projectId: project.id,
    groupId: group.id,
    owner: true,
  } as unknown as PlatformContext;
  return { directory, store, context };
}
async function call(
  context: PlatformContext,
  domain: string,
  action: string,
  input: Record<string, unknown> = {},
) {
  return execute(context, domain, action, input);
}

test("micro data resources are isolated, revision guarded, and export/import only scoped records", async () => {
  const { directory, store, context } = fixture();
  try {
    const database = (await call(context, "databases", "create", {
      name: "orders",
    })) as { id: string; revision: number };
    const written = (await call(context, "databases", "insert", {
      resourceId: database.id,
      id: "order-1",
      kind: "order",
      value: { total: 24 },
      expectedRevision: 0,
    })) as { revision: number };
    assert.equal(written.revision, 1);
    assert.deepEqual(
      (
        (await call(context, "databases", "getRow", {
          resourceId: database.id,
          id: "order-1",
        })) as { value: unknown }
      ).value,
      { total: 24 },
    );
    assert.deepEqual(
      (
        (await call(context, "databases", "select", {
          resourceId: database.id,
          kind: "order",
        })) as Array<{ id: string }>
      ).map((item) => item.id),
      ["order-1"],
    );
    await assert.rejects(
      () =>
        call(context, "databases", "insert", {
          resourceId: database.id,
          id: "order-1",
          kind: "order",
          value: {},
          expectedRevision: 7,
        }),
      /conflict/,
    );
    const archive = (await call(context, "databases", "export", {
      resourceId: database.id,
    })) as { rows: unknown[] };
    assert.equal(archive.rows.length, 1);
    const otherId = "00000000-0000-4000-8000-000000000002";
    store.db
      .prepare(
        "INSERT INTO platform_groups(id,environment_id,name,expires_at,pinned,state,created_at) VALUES(?,?,?,NULL,0,'active',?)",
      )
      .run(otherId, context.environmentId, "other", Date.now());
    const other = { ...context, groupId: otherId };
    const imported = (await call(other, "databases", "create", {
      name: "orders-copy",
    })) as { id: string; revision: number };
    await call(other, "databases", "import", {
      resourceId: imported.id,
      expectedRevision: imported.revision,
      data: archive,
    });
    assert.deepEqual(
      (
        (await call(other, "databases", "getRow", {
          resourceId: imported.id,
          id: "order-1",
        })) as { value: unknown }
      ).value,
      { total: 24 },
    );
    await assert.rejects(
      () =>
        call(other, "databases", "getRow", {
          resourceId: database.id,
          id: "order-1",
        }),
      /unavailable/,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("buckets retain binary content without accepting unsafe keys", async () => {
  const { directory, store, context } = fixture();
  try {
    const bucket = (await call(context, "buckets", "create", {
      name: "assets",
    })) as { id: string };
    const put = (await call(context, "buckets", "put", {
      resourceId: bucket.id,
      key: "images/a.bin",
      base64: Buffer.from([0, 255, 7]).toString("base64url"),
      expectedRevision: 0,
    })) as { value: { base64: string } };
    assert.equal(put.value.base64, "AP8H");
    await assert.rejects(
      () =>
        call(context, "buckets", "put", {
          resourceId: bucket.id,
          key: "../private",
          base64: "AA",
          expectedRevision: 0,
        }),
      /key is invalid/,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a group share permits only the named read operation and expires with its source", async () => {
  const { directory, store, context } = fixture();
  try {
    const source = (await call(context, "documents", "create", { name: "shared" })) as { id: string };
    await call(context, "documents", "put", { resourceId: source.id, key: "one", value: { visible: true }, expectedRevision: 0 });
    const targetId = "00000000-0000-4000-8000-000000000003";
    store.db.prepare("INSERT INTO platform_groups(id,environment_id,name,expires_at,pinned,state,created_at) VALUES(?,?,?,NULL,0,'active',?)").run(targetId, context.environmentId, "reader", Date.now());
    const groups = new Groups(store);
    const sourceGroup = groups.get(context.groupId)!;
    groups.addMember(sourceGroup.id, "documents", source.id, "owned");
    groups.issueShare(sourceGroup.id, { targetGroupId: targetId, resourceKind: "documents", resourceId: source.id, operations: ["documents.get"], expiresAt: Date.now() + 60_000 });
    const target = { ...context, groupId: targetId, owner: false };
    assert.deepEqual((await call(target, "documents", "get", { resourceId: source.id, key: "one" }) as { value: unknown }).value, { visible: true });
    await assert.rejects(() => call(target, "documents", "put", { resourceId: source.id, key: "two", value: {}, expectedRevision: 0 }), /unavailable/);
    groups.delete(sourceGroup.id);
    await assert.rejects(() => call(target, "documents", "get", { resourceId: source.id, key: "one" }), /unavailable/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("site versions roll back without exposing a mutable site on the admin origin", async () => {
  const { directory, store, context } = fixture();
  try {
    const site = (await call(context, "sites", "create", {
      name: "landing",
    })) as { id: string; revision: number };
    const published = (await call(context, "sites", "publish", {
      resourceId: site.id,
      expectedRevision: site.revision,
      files: { "index.html": Buffer.from("one").toString("base64url") },
    })) as { revision: number; urlPath: string };
    assert.match(published.urlPath, /^\/sites\/[A-Za-z0-9_-]+\/$/);
    const publicId = published.urlPath.split("/")[2]!;
    assert.equal(
      siteAsset(store, publicId, "/index.html")?.body.toString("utf8"),
      "one",
    );
    assert.equal(siteAsset(store, publicId, "/../control.sqlite"), null);
    const second = (await call(context, "sites", "publish", {
      resourceId: site.id,
      expectedRevision: published.revision,
      files: { "index.html": Buffer.from("two").toString("base64url") },
    })) as { revision: number };
    const rollback = (await call(context, "sites", "rollback", {
      resourceId: site.id,
      expectedRevision: second.revision,
      toRevision: published.revision,
    })) as { revision: number };
    assert.equal(rollback.revision, second.revision + 1);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("snapshots restore data into a fresh group and expiry cleanup removes data", async () => {
  const { directory, store, context } = fixture();
  try {
    const source = (await call(context, "documents", "create", {
      name: "notes",
      ttlMs: 1_000,
    })) as { id: string };
    await call(context, "documents", "put", {
      resourceId: source.id,
      key: "first",
      value: { body: "private" },
      expectedRevision: 0,
    });
    const sql = (await call(context, "databases", "create", {
      name: "session-data",
    })) as { id: string };
    await call(context, "databases", "insert", {
      resourceId: sql.id,
      id: "a1",
      kind: "session",
      value: { points: 4 },
      expectedRevision: 0,
    });
    const snapshot = (await call(context, "snapshots", "create", {})) as {
      id: string;
    };
    const target = new Groups(store).create(context.environmentId, { name: "restored" }).id;
    await call(context, "snapshots", "restore", {
      snapshotId: snapshot.id,
      targetGroupId: target,
    });
    const restored = { ...context, groupId: target };
    const resources = (await call(restored, "documents", "list")) as Array<{
      id: string;
    }>;
    assert.equal(resources.length, 1);
    assert.deepEqual(
      (
        (await call(restored, "documents", "get", {
          resourceId: resources[0]!.id,
          key: "first",
        })) as { value: unknown }
      ).value,
      { body: "private" },
    );
    const restoredSql = (await call(restored, "databases", "list")) as Array<{
      id: string;
    }>;
    assert.deepEqual(
      (
        (await call(restored, "databases", "getRow", {
          resourceId: restoredSql[0]!.id,
          id: "a1",
        })) as { value: unknown }
      ).value,
      { points: 4 },
    );
    const owned = store.db.prepare("SELECT resource_kind FROM platform_group_members WHERE group_id = ? AND ownership = 'owned' ORDER BY resource_kind").all(target) as Array<{ resource_kind: string }>;
    assert.deepEqual(owned.map((member) => member.resource_kind), ["databases", "documents"]);
    const receiver = new Groups(store).create(context.environmentId, { name: "receiver" }).id;
    const share = new Groups(store).issueShare(target, { targetGroupId: receiver, resourceKind: "documents", resourceId: resources[0]!.id, operations: ["documents.get"], expiresAt: Date.now() + 60_000 });
    assert.equal(share.resourceId, resources[0]!.id);
    assert.deepEqual((await call({ ...context, groupId: receiver }, "documents", "get", { resourceId: resources[0]!.id, key: "first" }) as { value: unknown }).value, { body: "private" });
    const limited = new Groups(store).create(context.environmentId, { name: "limited", maxResources: 1 }).id;
    await assert.rejects(() => call(context, "snapshots", "restore", { snapshotId: snapshot.id, targetGroupId: limited }), /quota/);
    assert.equal((store.db.prepare("SELECT count(*) AS count FROM platform_data_resources WHERE group_id = ?").get(limited) as { count: number }).count, 0);
    assert.equal((store.db.prepare("SELECT count(*) AS count FROM platform_group_members WHERE group_id = ?").get(limited) as { count: number }).count, 0);
    store.db
      .prepare("UPDATE platform_data_resources SET expires_at=? WHERE id=?")
      .run(Date.now() - 1, source.id);
    await tick(context);
    assert.deepEqual(await call(context, "documents", "list"), []);
    cleanupGroup(store, target);
    assert.deepEqual(await call(restored, "databases", "list"), []);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("data resources enforce group quotas atomically and release memberships on delete or expiry", async () => {
  const { directory, store, context } = fixture();
  try {
    const groups = new Groups(store);
    const limited = groups.create(context.environmentId, {
      name: "limited",
      maxResources: 1,
    }).id;
    const limitedContext = { ...context, groupId: limited };
    const database = (await call(limitedContext, "databases", "create", {
      name: "first",
    })) as { id: string; revision: number };
    const firstPath = join(directory, "platform-micro", `${database.id}.sqlite`);
    assert.equal(existsSync(firstPath), true);

    await assert.rejects(
      () => call(limitedContext, "databases", "create", { name: "leaked" }),
      /quota/,
    );
    assert.equal(
      (
        store.db
          .prepare("SELECT count(*) AS count FROM platform_data_resources WHERE group_id=?")
          .get(limited) as { count: number }
      ).count,
      1,
    );
    assert.equal(
      (
        store.db
          .prepare("SELECT count(*) AS count FROM platform_group_members WHERE group_id=? AND ownership='owned'")
          .get(limited) as { count: number }
      ).count,
      1,
    );
    assert.deepEqual(readdirSync(join(directory, "platform-micro")).sort(), [`${database.id}.sqlite`]);

    const reader = groups.create(context.environmentId, { name: "reader" }).id;
    await call(limitedContext, "databases", "insert", {
      resourceId: database.id,
      id: "one",
      kind: "record",
      value: { visible: true },
      expectedRevision: 0,
    });
    groups.issueShare(limited, {
      targetGroupId: reader,
      resourceKind: "databases",
      resourceId: database.id,
      operations: ["databases.getRow"],
      expiresAt: Date.now() + 60_000,
    });
    assert.deepEqual(
      (
        (await call({ ...context, groupId: reader }, "databases", "getRow", {
          resourceId: database.id,
          id: "one",
        })) as { value: unknown }
      ).value,
      { visible: true },
    );

    await call(limitedContext, "databases", "deleteResource", {
      resourceId: database.id,
      expectedRevision: database.revision,
    });
    assert.equal(existsSync(firstPath), false);
    assert.equal(
      (
        store.db
          .prepare("SELECT count(*) AS count FROM platform_group_members WHERE resource_kind='databases' AND resource_id=?")
          .get(database.id) as { count: number }
      ).count,
      0,
    );
    assert.equal(
      (
        store.db
          .prepare("SELECT count(*) AS count FROM platform_group_grants WHERE resource_kind='databases' AND resource_id=? AND revoked_at IS NULL")
          .get(database.id) as { count: number }
      ).count,
      0,
    );
    await assert.rejects(
      () => call({ ...context, groupId: reader }, "databases", "getRow", { resourceId: database.id, id: "one" }),
      /unavailable/,
    );
    const replacement = (await call(limitedContext, "databases", "create", {
      name: "replacement",
    })) as { id: string };
    assert.equal(existsSync(join(directory, "platform-micro", `${replacement.id}.sqlite`)), true);

    const expiring = groups.create(context.environmentId, {
      name: "expiring",
      maxResources: 1,
    }).id;
    const expiringContext = { ...context, groupId: expiring };
    const document = (await call(expiringContext, "documents", "create", {
      name: "temporary",
    })) as { id: string };
    groups.issueShare(expiring, {
      targetGroupId: reader,
      resourceKind: "documents",
      resourceId: document.id,
      operations: ["documents.get"],
      expiresAt: Date.now() + 60_000,
    });
    store.db
      .prepare("UPDATE platform_data_resources SET expires_at=? WHERE id=?")
      .run(Date.now() - 1, document.id);
    await tick({ ...context, groupId: expiring } as unknown as Parameters<typeof tick>[0]);
    assert.equal(
      (
        store.db
          .prepare("SELECT count(*) AS count FROM platform_group_members WHERE resource_kind='documents' AND resource_id=?")
          .get(document.id) as { count: number }
      ).count,
      0,
    );
    assert.equal(
      (
        store.db
          .prepare("SELECT count(*) AS count FROM platform_group_grants WHERE resource_kind='documents' AND resource_id=? AND revoked_at IS NULL")
          .get(document.id) as { count: number }
      ).count,
      0,
    );
    await assert.rejects(
      () => call({ ...context, groupId: reader }, "documents", "get", { resourceId: document.id, key: "missing" }),
      /unavailable/,
    );
    await call(expiringContext, "documents", "create", { name: "after-expiry" });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("declared micro tables only accept schema-validated rows, indexed queries, and atomic batches", async () => {
  const { directory, store, context } = fixture();
  try {
    const database = await call(context, "databases", "create", { name: "catalog" }) as { id: string };
    await call(context, "databases", "createTable", {
      resourceId: database.id,
      table: "products",
      schema: { category: "string", price: "number", active: "boolean" },
      indexes: ["category"],
    });
    const first = await call(context, "databases", "putRow", {
      resourceId: database.id, table: "products", id: "one",
      value: { category: "books", price: 20, active: true }, expectedRevision: 0,
    }) as { revision: number };
    await call(context, "databases", "transaction", {
      resourceId: database.id,
      operations: [
        { type: "put", table: "products", id: "two", value: { category: "books", price: 10, active: false }, expectedRevision: 0 },
        { type: "put", table: "products", id: "three", value: { category: "music", price: 30, active: true }, expectedRevision: 0 },
      ],
    });
    assert.deepEqual(
      (await call(context, "databases", "queryRows", { resourceId: database.id, table: "products", where: { category: "books" } }) as Array<{ id: string }>).map((item) => item.id),
      ["one", "two"],
    );
    await assert.rejects(
      () => call(context, "databases", "putRow", { resourceId: database.id, table: "products", id: "bad", value: { category: "books", price: "bad", active: true }, expectedRevision: 0 }),
      /price must be number/,
    );
    await assert.rejects(
      () => call(context, "databases", "transaction", { resourceId: database.id, operations: [
        { type: "put", table: "products", id: "four", value: { category: "books", price: 4, active: true }, expectedRevision: 0 },
        { type: "delete", table: "products", id: "one", expectedRevision: first.revision + 9 },
      ] }),
      /conflict/,
    );
    assert.equal((await call(context, "databases", "queryRows", { resourceId: database.id, table: "products", where: { category: "books" } }) as Array<unknown>).length, 2);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("document collections use bounded schemas, indexed equality searches, batches, and snapshot restore", async () => {
  const { directory, store, context } = fixture();
  try {
    const document = await call(context, "documents", "create", { name: "profiles" }) as { id: string };
    await call(context, "documents", "createCollection", {
      resourceId: document.id, collection: "members",
      schema: { guild: "string", level: "number", enabled: "boolean" }, indexes: ["guild"],
    });
    await call(context, "documents", "batch", { resourceId: document.id, operations: [
      { type: "put", collection: "members", key: "a", value: { guild: "one", level: 2, enabled: true }, expectedRevision: 0 },
      { type: "put", collection: "members", key: "b", value: { guild: "two", level: 3, enabled: false }, expectedRevision: 0 },
    ] });
    assert.deepEqual(
      (await call(context, "documents", "query", { resourceId: document.id, collection: "members", where: { guild: "one" } }) as Array<{ key: string }>).map((item) => item.key),
      ["a"],
    );
    await assert.rejects(
      () => call(context, "documents", "put", { resourceId: document.id, collection: "members", key: "bad", value: { guild: "one", level: 1 }, expectedRevision: 0 }),
      /enabled is required/,
    );
    const snapshot = await call(context, "snapshots", "create", {}) as { id: string };
    const restoredGroup = new Groups(store).create(context.environmentId, { name: "document-restore" }).id;
    await call(context, "snapshots", "restore", { snapshotId: snapshot.id, targetGroupId: restoredGroup });
    const restored = { ...context, groupId: restoredGroup };
    const resources = await call(restored, "documents", "list") as Array<{ id: string }>;
    assert.deepEqual(
      (await call(restored, "documents", "query", { resourceId: resources[0]!.id, collection: "members", where: { guild: "two" } }) as Array<{ key: string }>).map((item) => item.key),
      ["b"],
    );
    const reader = new Groups(store).create(context.environmentId, { name: "document-reader" }).id;
    new Groups(store).issueShare(context.groupId, { targetGroupId: reader, resourceKind: "documents", resourceId: document.id, operations: ["documents.query"], expiresAt: Date.now() + 60_000 });
    assert.equal((await call({ ...context, groupId: reader }, "documents", "query", { resourceId: document.id, collection: "members", where: { guild: "one" } }) as Array<unknown>).length, 1);
    await assert.rejects(() => call({ ...context, groupId: reader }, "documents", "batch", { resourceId: document.id, operations: [] }), /unavailable/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
