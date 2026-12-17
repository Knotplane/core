import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Store } from "../src/control/store.ts";
import { Groups } from "../src/control/groups.ts";
import { install as installS3 } from "../src/control/s3-storage.ts";
import {
  execute,
  install,
  isGlobalIpv4,
  withinDeadline,
} from "../src/control/media-tools.ts";

test("URL fetches accept only global IPv4 ranges", () => {
  for (const address of ["8.8.8.8", "1.1.1.1"]) {
    assert.equal(isGlobalIpv4(address), true);
  }
  for (
    const address of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.1.1",
      "172.16.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "::1",
    ]
  ) assert.equal(isGlobalIpv4(address), false);
});

test("browser source fetching has one deadline across DNS and HTTPS", async () => {
  await assert.rejects(
    () => withinDeadline(() => new Promise<never>(() => {}), Date.now() + 1, "deadline expired"),
    /deadline expired/,
  );
});

test("media preserves the source, scopes artifacts to its Group, and caches identical transforms", async () => {
  const dir = mkdtempSync(join(tmpdir(), "knotplane-media-")),
    store = new Store(dir);
  try {
    const project = store.createProject("Media"),
      environment = store.createEnvironment(project.id, "development"),
      group = new Groups(store).create(environment.id, { name: "media" });
    installS3(store);
    install(store);
    const storeId = randomUUID(), now = Date.now();
    store.db.prepare(
      "INSERT INTO platform_s3_stores(id,environment_id,group_id,name,backend,provider_secret,versioning,quota_bytes,used_bytes,expires_at,revision,created_at,updated_at) VALUES(?,?,?,'assets','local',NULL,1,?,0,NULL,1,?,?)",
    ).run(storeId, environment.id, group.id, 1024 * 1024, now, now);
    const original = Buffer.from("fake image"),
      version = randomBytes(18).toString("base64url");
    store.db.prepare(
      "INSERT INTO platform_s3_objects(id,store_id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at) VALUES(?,?,?,?,?,'image/png',?,?,1,0,?)",
    ).run(
      randomUUID(),
      storeId,
      "source.png",
      version,
      original,
      createHash("sha256").update(original).digest("hex"),
      original.length,
      now,
    );
    const calls: unknown[] = [];
    const ctx: any = {
      store,
      environmentId: environment.id,
      projectId: project.id,
      groupId: group.id,
      owner: true,
      agent: {
        platform: async (...args: unknown[]) => {
          calls.push(args);
          return {
            body: Buffer.from("converted").toString("base64url"),
            contentType: "image/webp",
          };
        },
      },
    };
    const input = {
      storeId,
      sourceKey: "source.png",
      format: "webp",
      width: 100,
      height: 100,
    };
    const first = await execute(ctx, "images", "transform", input) as any,
      second = await execute(ctx, "images", "transform", input) as any;
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(calls.length, 1);
    const stored = store.db.prepare(
      "SELECT body FROM platform_s3_objects WHERE store_id=? AND object_key='source.png' AND is_current=1",
    ).get(storeId) as { body: Uint8Array };
    assert.equal(Buffer.from(stored.body).toString(), "fake image");
    await assert.rejects(
      () =>
        execute(ctx, "browser", "capture", {
          storeId,
          sourceKey: "source.png",
          url: "https://blocked.example/",
        }),
      /allowlisted|static HTML/,
    );
    store.db.prepare(
      "INSERT INTO platform_s3_objects(id,store_id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at) VALUES(?,?,?,?,?,'image/png',?,?,1,0,?)",
    ).run(
      randomUUID(),
      storeId,
      "media/results/source.png",
      randomBytes(18).toString("base64url"),
      original,
      createHash("sha256").update(original).digest("hex"),
      original.length,
      now,
    );
    await assert.rejects(
      () =>
        execute(ctx, "images", "transform", {
          storeId,
          sourceKey: "media/results/source.png",
          resultKey: "media/results/source.png",
          format: "webp",
        }),
      /must not overwrite/,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent identical transforms retain one cached result and one quota charge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "knotplane-media-race-")),
    store = new Store(dir);
  try {
    const project = store.createProject("Race"),
      environment = store.createEnvironment(project.id, "development"),
      group = new Groups(store).create(environment.id, { name: "race" });
    installS3(store);
    install(store);
    const storeId = randomUUID(),
      now = Date.now(),
      original = Buffer.from("source"),
      version = randomBytes(18).toString("base64url");
    store.db.prepare(
      "INSERT INTO platform_s3_stores(id,environment_id,group_id,name,backend,provider_secret,versioning,quota_bytes,used_bytes,expires_at,revision,created_at,updated_at) VALUES(?,?,?,'assets','local',NULL,1,?,0,NULL,1,?,?)",
    ).run(storeId, environment.id, group.id, 1024 * 1024, now, now);
    store.db.prepare(
      "INSERT INTO platform_s3_objects(id,store_id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at) VALUES(?,?,?,?,?,'image/png',?,?,1,0,?)",
    ).run(
      randomUUID(),
      storeId,
      "source.png",
      version,
      original,
      createHash("sha256").update(original).digest("hex"),
      original.length,
      now,
    );
    let arrivals = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ctx: any = {
      store,
      environmentId: environment.id,
      projectId: project.id,
      groupId: group.id,
      owner: true,
      agent: {
        platform: async () => {
          arrivals += 1;
          if (arrivals === 2) release();
          await gate;
          return {
            body: Buffer.from("result").toString("base64url"),
            contentType: "image/webp",
          };
        },
      },
    };
    const input = {
      storeId,
      sourceKey: "source.png",
      resultKey: "media/results/race.webp",
      format: "webp",
    };
    const [first, second] = await Promise.all([
      execute(ctx, "images", "transform", input) as Promise<any>,
      execute(ctx, "images", "transform", input) as Promise<any>,
    ]);
    assert.equal([first.cached, second.cached].filter(Boolean).length, 1);
    const resultCount = store.db.prepare(
      "SELECT count(*) AS count FROM platform_s3_objects WHERE store_id=? AND object_key='media/results/race.webp'",
    ).get(storeId) as { count: number };
    assert.equal(resultCount.count, 1);
    const usage = store.db.prepare(
      "SELECT used_bytes FROM platform_s3_stores WHERE id=?",
    )
      .get(storeId) as { used_bytes: number };
    assert.equal(
      usage.used_bytes,
      original.length + Buffer.byteLength("result"),
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
