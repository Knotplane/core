import assert from "node:assert/strict";
import test from "node:test";
import {
  discardAfterMs,
  maxSnapshotBytes,
  mirrorObjectKey,
  mirrorSnapshot,
  staleAfterMs,
  statusPage,
  type R2Bucket,
} from "../status-worker/src/index.ts";

class MemoryR2 implements R2Bucket {
  values = new Map<string, string>();
  revisions = new Map<string, number>();
  async get(key: string) {
    const value = this.values.get(key);
    const revision = this.revisions.get(key) ?? 0;
    return value === undefined ? null : { httpEtag: `"v${revision}"`, text: async () => value };
  }
  async put(key: string, value: string, options?: { onlyIf?: Headers }) {
    const match = options?.onlyIf?.get("If-Match");
    const noneMatch = options?.onlyIf?.get("If-None-Match");
    const current = this.values.has(key) ? `"v${this.revisions.get(key) ?? 0}"` : null;
    if ((match && match !== current) || (noneMatch === "*" && current)) return null;
    this.values.set(key, value);
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    return { httpEtag: `"v${this.revisions.get(key)}"` };
  }
  async delete(key: string) {
    this.values.delete(key);
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
  }
}

const sourceUrl = "https://status.example.test/status/0123456789abcdef0123456789abcdef/snapshot.json";
const snapshot = {
  version: 1,
  title: "Example service",
  generatedAt: 1_000,
  services: [{ name: "API", state: "running" }],
};

const historySnapshot = {
  version: 1 as const,
  title: "Public project status",
  generatedAt: 10_000,
  services: [
    { name: "Public API", state: "failed" as const },
    { name: "Web Console", state: "running" as const },
  ],
  incidents: [
    { serviceIndex: 0, startedAt: 9_000, resolvedAt: null },
    { serviceIndex: 1, startedAt: 8_000, resolvedAt: 8_500 },
  ],
};

function env(bucket = new MemoryR2()) { return { STATUS_SNAPSHOT_URL: sourceUrl, STATUS_SNAPSHOTS: bucket }; }

test("mirror updates and the independent public page serves the saved snapshot", async () => {
  const current = env();
  const result = await mirrorSnapshot(current, async (input, init) => {
    assert.equal(String(input), sourceUrl);
    assert.equal(init?.redirect, "error");
    return Response.json(snapshot);
  }, 10_000);
  assert.equal(result, "updated");
  const page = await statusPage(current, 10_001);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Example service/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(await (await statusPage(current, 10_001)).text(), /No published incident history yet/);
});

test("mirror preserves public service names and published incident history", async () => {
  const current = env();
  assert.equal(await mirrorSnapshot(current, async () => Response.json(historySnapshot), 10_000), "updated");
  const html = await (await statusPage(current, 10_001)).text();
  assert.match(html, /Public API/);
  assert.match(html, /Web Console/);
  assert.match(html, /Incident history/);
  assert.match(html, /Ongoing/);
  assert.match(html, /Resolved/);
});

test("an old mirror does not assert that an unresolved incident remains current", async () => {
  const current = env();
  await mirrorSnapshot(current, async () => Response.json(historySnapshot), 10_000);
  const html = await (await statusPage(current, 10_000 + staleAfterMs + 1)).text();
  assert.match(html, /Status unavailable/);
  assert.match(html, /Last recorded ongoing/);
  assert.match(html, /Unresolved incidents may have changed/);
  assert.doesNotMatch(html, />Ongoing</);
});

test("invalid incident records are rejected before they reach the mirror", async () => {
  const current = env();
  assert.equal(
    await mirrorSnapshot(current, async () => Response.json({
      ...historySnapshot,
      incidents: [{ serviceIndex: 2, startedAt: 9_000, resolvedAt: null }],
    }), 10_000),
    "invalid-snapshot",
  );
  assert.equal((await statusPage(current, 10_001)).status, 503);
});

test("the largest supported published history fits within the mirror payload limit", async () => {
  const generatedAt = 2_000_000;
  // U+0001 is valid after parser trimming but expands to six bytes in JSON.
  // This covers the largest legal serialized names, rather than ordinary ASCII.
  const maxEscapedText = "\u0001".repeat(100);
  const largest = {
    version: 1 as const,
    title: maxEscapedText,
    generatedAt,
    services: Array.from({ length: 100 }, (_, index) => ({
      name: maxEscapedText,
      state: "running" as const,
    })),
    incidents: Array.from({ length: 120 }, (_, index) => ({
      serviceIndex: index % 100,
      startedAt: generatedAt - index,
      resolvedAt: index < 20 ? generatedAt - index + 1 : null,
    })),
  };
  assert.ok(new TextEncoder().encode(JSON.stringify(largest)).byteLength <= maxSnapshotBytes);
  const current = env();
  assert.equal(await mirrorSnapshot(current, async () => Response.json(largest), generatedAt), "updated");
  assert.equal((await statusPage(current, generatedAt)).status, 200);
});

test("a detected source failure immediately becomes unknown, and a stopped cron also becomes unknown", async () => {
  const current = env();
  await mirrorSnapshot(current, async () => Response.json(snapshot), 10_000);
  assert.equal(await mirrorSnapshot(current, async () => { throw new Error("offline"); }, 20_000), "retained");
  const immediatelyUnknown = await statusPage(current, 20_000);
  assert.equal(immediatelyUnknown.status, 200);
  assert.match(await immediatelyUnknown.text(), /status unavailable/i);
  const next = env();
  await mirrorSnapshot(next, async () => Response.json(snapshot), 10_000);
  const stale = await statusPage(next, 10_000 + staleAfterMs + 1);
  assert.equal(stale.status, 200);
  assert.match(await stale.text(), /status unavailable/i);
  await mirrorSnapshot(current, async () => Response.json({ ...snapshot, generatedAt: 1_001 }), 21_000);
  assert.match(await (await statusPage(current, 21_001)).text(), /All services running/);
  assert.equal((await statusPage(current, 10_000 + discardAfterMs + 1)).status, 503);
});

test("an unpublished or unauthorized source immediately removes its cached page", async () => {
  const current = env();
  await mirrorSnapshot(current, async () => Response.json(snapshot), 10_000);
  assert.equal(await mirrorSnapshot(current, async () => new Response(null, { status: 410 }), 11_000), "unpublished");
  assert.equal(typeof JSON.parse(current.STATUS_SNAPSHOTS.values.get(mirrorObjectKey)!).withdrawn, "string");
  assert.equal((await statusPage(current, 11_000)).status, 503);
  await mirrorSnapshot(current, async () => Response.json(snapshot), 12_000);
  assert.equal(await mirrorSnapshot(current, async () => new Response(null, { status: 403 }), 13_000), "unpublished");
  assert.equal((await statusPage(current, 13_000)).status, 503);
});

test("unpublishing retries a transient conditional-write exception", async () => {
  const bucket = new MemoryR2();
  await mirrorSnapshot(env(bucket), async () => Response.json(snapshot), 10_000);
  let attempts = 0;
  const current = {
    STATUS_SNAPSHOT_URL: sourceUrl,
    STATUS_SNAPSHOTS: {
      get: bucket.get.bind(bucket),
      put: async (key: string, value: string, options?: { onlyIf?: Headers }) => {
        attempts += 1;
        assert.equal(options?.onlyIf?.get("If-Match"), "\"v1\"");
        if (attempts === 1) throw new Error("transient write failure");
        return bucket.put(key, value, options);
      },
      delete: bucket.delete.bind(bucket),
    },
  };
  assert.equal(await mirrorSnapshot(current, async () => new Response(null, { status: 401 }), 11_000), "unpublished");
  assert.equal(attempts, 2);
  assert.equal((await statusPage(current, 11_000)).status, 503);
});

test("unpublishing deletes old data after repeated conditional-write exceptions", async () => {
  const bucket = new MemoryR2();
  bucket.values.set(mirrorObjectKey, JSON.stringify({ sourceUrl, retrievedAt: 10_000, failedAt: null, snapshot }));
  bucket.revisions.set(mirrorObjectKey, 1);
  let deletes = 0;
  const current = {
    STATUS_SNAPSHOT_URL: sourceUrl,
    STATUS_SNAPSHOTS: {
      get: bucket.get.bind(bucket),
      put: async () => { throw new Error("writes disabled"); },
      delete: async (key: string) => {
        deletes += 1;
        await bucket.delete(key);
      },
    },
  };
  assert.equal(await mirrorSnapshot(current, async () => new Response(null, { status: 401 }), 11_000), "unpublished");
  assert.equal(deletes, 1);
  assert.equal(bucket.values.has(mirrorObjectKey), false);
  assert.equal((await statusPage(current, 11_000)).status, 503);
});

test("a complete R2 failure reports retained because it cannot guarantee withdrawal", async () => {
  const bucket = new MemoryR2();
  bucket.values.set(mirrorObjectKey, JSON.stringify({ sourceUrl, retrievedAt: 10_000, failedAt: null, snapshot }));
  bucket.revisions.set(mirrorObjectKey, 1);
  const current = {
    STATUS_SNAPSHOT_URL: sourceUrl,
    STATUS_SNAPSHOTS: {
      get: bucket.get.bind(bucket),
      put: async () => { throw new Error("writes disabled"); },
      delete: async () => { throw new Error("deletes disabled"); },
    },
  };
  assert.equal(await mirrorSnapshot(current, async () => new Response(null, { status: 401 }), 11_000), "retained");
  assert.equal((await statusPage(current, 11_000)).status, 200);
});

test("a delayed withdrawal cannot overwrite a newer successful mirror", async () => {
  const bucket = new MemoryR2();
  await mirrorSnapshot(env(bucket), async () => Response.json(snapshot), 10_000);
  const current = env(bucket);
  const gate = responseGate();
  const delayedWithdrawal = mirrorSnapshot(current, async () => {
    gate.begin();
    return gate.response;
  }, 11_000);
  await gate.started;
  assert.equal(await mirrorSnapshot(current, async () => Response.json({ ...snapshot, generatedAt: 1_001 }), 11_001), "updated");
  gate.release(new Response(null, { status: 404 }));
  assert.equal(await delayedWithdrawal, "retained");
  assert.equal(JSON.parse(bucket.values.get(mirrorObjectKey)!).snapshot.generatedAt, 1_001);
  assert.equal((await statusPage(current, 11_002)).status, 200);
});

test("a delayed withdrawal from an empty cache cannot hide the first successful mirror", async () => {
  const current = env();
  const gate = responseGate();
  const delayedWithdrawal = mirrorSnapshot(current, async () => {
    gate.begin();
    return gate.response;
  }, 10_000);
  await gate.started;
  assert.equal(await mirrorSnapshot(current, async () => Response.json(snapshot), 10_001), "updated");
  gate.release(new Response(null, { status: 404 }));
  assert.equal(await delayedWithdrawal, "retained");
  assert.equal((await statusPage(current, 10_002)).status, 200);
});

test("invalid configuration or snapshot is never stored, and a changed source cannot reuse old data", async () => {
  const current = env();
  assert.equal(await mirrorSnapshot({ ...current, STATUS_SNAPSHOT_URL: "https://status.example.test/anything" }, async () => Response.json(snapshot)), "invalid-configuration");
  assert.equal(await mirrorSnapshot({ ...current, STATUS_SNAPSHOT_URL: "https://127.0.0.1/status/0123456789abcdef0123456789abcdef/snapshot.json" }, async () => Response.json(snapshot)), "invalid-configuration");
  assert.equal(await mirrorSnapshot(current, async () => Response.json({ ...snapshot, private: true })), "invalid-snapshot");
  assert.equal(current.STATUS_SNAPSHOTS.values.size, 0);
  await mirrorSnapshot(current, async () => Response.json(snapshot), 10_000);
  const changed = { ...current, STATUS_SNAPSHOT_URL: "https://status.example.test/status/ffffffffffffffffffffffffffffffff/snapshot.json" };
  assert.equal((await statusPage(changed, 10_001)).status, 503);
});

test("a syntactically valid but invalid snapshot immediately makes an existing page unknown", async () => {
  const current = env();
  await mirrorSnapshot(current, async () => Response.json(snapshot), 10_000);
  assert.equal(
    await mirrorSnapshot(current, async () => Response.json({ ...snapshot, private: true }), 11_000),
    "invalid-snapshot",
  );
  assert.match(await (await statusPage(current, 11_000)).text(), /status unavailable/i);
});

test("R2 failures return 503 and an unchanged generatedAt does not extend the freshness window", async () => {
  const current = env();
  await mirrorSnapshot(current, async () => Response.json(snapshot), 10_000);
  await mirrorSnapshot(current, async () => Response.json(snapshot), 20_000);
  const stale = await statusPage(current, 10_000 + staleAfterMs + 1);
  assert.match(await stale.text(), /status unavailable/i);
  const broken = {
    STATUS_SNAPSHOT_URL: sourceUrl,
    STATUS_SNAPSHOTS: {
      get: async () => { throw new Error("R2 unavailable"); },
      put: async () => undefined,
      delete: async () => undefined,
    },
  };
  assert.equal((await statusPage(broken, 10_000)).status, 503);
});

test("an already-old first snapshot is not treated as fresh", async () => {
  const current = env();
  await mirrorSnapshot(current, async () => Response.json({ ...snapshot, generatedAt: 1 }), staleAfterMs + 2);
  const page = await statusPage(current, staleAfterMs + 2);
  assert.match(await page.text(), /status unavailable/i);
});

function responseGate() {
  let release!: (value: Response) => void;
  let started!: () => void;
  return {
    response: new Promise<Response>((resolve) => { release = resolve; }),
    started: new Promise<void>((resolve) => { started = resolve; }),
    begin: () => started(),
    release: (response: Response) => release(response),
  };
}

test("a delayed first success cannot recreate a page after withdrawal", async () => {
  const current = env();
  const gate = responseGate();
  const delayed = mirrorSnapshot(current, async () => {
    gate.begin();
    return gate.response;
  }, 10_000);
  await gate.started;
  assert.equal(await mirrorSnapshot(current, async () => new Response(null, { status: 404 }), 10_001), "unpublished");
  gate.release(Response.json(snapshot));
  assert.equal(await delayed, "retained");
  assert.equal((await statusPage(current, 10_002)).status, 503);
});

test("a delayed existing-page success cannot recreate a page after withdrawal", async () => {
  const current = env();
  await mirrorSnapshot(current, async () => Response.json(snapshot), 10_000);
  const gate = responseGate();
  const delayed = mirrorSnapshot(current, async () => {
    gate.begin();
    return gate.response;
  }, 11_000);
  await gate.started;
  assert.equal(await mirrorSnapshot(current, async () => new Response(null, { status: 410 }), 11_001), "unpublished");
  gate.release(Response.json({ ...snapshot, generatedAt: 1_001 }));
  assert.equal(await delayed, "retained");
  assert.equal((await statusPage(current, 11_002)).status, 503);
});

test("a delayed failure cannot turn a withdrawn page back into an old failure record", async () => {
  const current = env();
  await mirrorSnapshot(current, async () => Response.json(snapshot), 10_000);
  const gate = responseGate();
  const delayed = mirrorSnapshot(current, async () => {
    gate.begin();
    return gate.response;
  }, 11_000);
  await gate.started;
  await mirrorSnapshot(current, async () => new Response(null, { status: 403 }), 11_001);
  gate.release(new Response("upstream failure", { status: 500 }));
  assert.equal(await delayed, "retained");
  assert.equal((await statusPage(current, 11_002)).status, 503);
});
