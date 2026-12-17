import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";
import { TrafficCollector } from "../src/control/traffic.ts";
import type { IngressTrafficBatch } from "../src/shared/ingress-traffic.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-traffic-"));
  const store = new Store(directory);
  const owner = store.completeSetup("test password hash");
  const session = store.createSession(owner, 60_000);
  const project = store.createProject("Traffic");
  const environment = store.createEnvironment(project.id, "production");
  const service = store.createService(environment.id, "web", {
    source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 8080, domains: [], variables: {}, bindings: {}, limits: {},
  }, null);
  let batches: IngressTrafficBatch[] = [];
  let failure: Error | null = null;
  const seenSince: number[] = [];
  const agent = {
    async ingressTraffic(since: number): Promise<IngressTrafficBatch> {
      seenSince.push(since);
      if (failure) throw failure;
      const batch = batches.shift();
      if (!batch) return { until: since + 1, truncated: false, rows: [] };
      return batch;
    },
  } as unknown as Pick<AgentClient, "ingressTraffic">;
  const traffic = new TrafficCollector(store, agent);
  const app = createApp({
    store, traffic,
    agent: agent as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    publicDir: directory, sessionTtlMs: 60_000,
  });
  return { store, serviceId: service.serviceId, traffic, app, cookie: `kp_session=${session}`, batches, seenSince, fail(error: Error | null) { failure = error; }, dispose() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("collects bounded anonymous ingress buckets and advances the exclusive cursor", async () => {
  const value = fixture();
  try {
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    value.batches.push({ until: minute + 60_000, truncated: false, rows: [{ serviceId: value.serviceId, minute, requests: 101, status2xx: 70, status3xx: 1, status4xx: 20, status5xx: 10, responses403: 20, responses429: 20, bytes: 1234, durationMs: 12.5 }] });
    await value.traffic.collect();
    value.batches.push({ until: minute + 120_000, truncated: false, rows: [{ serviceId: value.serviceId, minute: minute + 60_000, requests: 2, status2xx: 2, status3xx: 0, status4xx: 0, status5xx: 0, responses403: 0, responses429: 0, bytes: 20, durationMs: 1 }] });
    await value.traffic.collect();
    assert.equal(value.seenSince[1], minute + 60_000);
    const result = value.traffic.read(value.serviceId, 60, minute);
    assert.ok(result);
    assert.equal(result.state, "ok");
    assert.equal(result.buckets.length, 1);
    assert.equal(result.buckets[0].requests, 101);
    assert.equal(result.buckets[0].durationMs, 12.5);
    assert.deepEqual(result.events.map((event) => event.kind), ["request_spike", "many_403", "many_429", "many_5xx"]);
  } finally { value.dispose(); }
});

test("retains incomplete periods as partial and exposes unavailable collection without losing buckets", async () => {
  const value = fixture();
  try {
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    value.batches.push({ until: minute + 60_000, truncated: true, rows: [{ serviceId: value.serviceId, minute, requests: 1, status2xx: 1, status3xx: 0, status4xx: 0, status5xx: 0, responses403: 0, responses429: 0, bytes: 1, durationMs: 1 }] });
    await value.traffic.collect();
    value.batches.push({ until: minute + 120_000, truncated: false, rows: [] });
    await value.traffic.collect();
    assert.equal(value.traffic.read(value.serviceId, 60, minute + 60_000)?.state, "partial");
    value.fail(new Error("agent offline"));
    value.store.db.prepare(`INSERT INTO ingress_traffic_buckets(service_id,minute,requests,status_2xx,status_3xx,status_4xx,status_5xx,responses_403,responses_429,bytes,duration_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(value.serviceId, Date.now() - 25 * 60 * 60 * 1_000, 1, 1, 0, 0, 0, 0, 0, 1, 1);
    await value.traffic.collect();
    const unavailable = value.traffic.read(value.serviceId, 60, minute + 60_000);
    assert.equal(unavailable?.state, "unavailable");
    assert.equal(unavailable?.buckets[0]?.requests, 1);
    const expired = value.store.db.prepare("SELECT COUNT(*) AS count FROM ingress_traffic_buckets WHERE minute<?").get(Date.now() - 24 * 60 * 60 * 1_000) as { count: number };
    assert.equal(expired.count, 0);
  } finally { value.dispose(); }
});

test("traffic API is owner-only, validates scope, and does not cache", async () => {
  const value = fixture();
  try {
    const query = (serviceId: string, minutes: string, cookie?: string) => new Request(`http://control:4310/api/v1/observability/traffic?serviceId=${serviceId}&minutes=${minutes}`, { headers: cookie ? { cookie } : {} });
    assert.equal((await value.app.request(query(value.serviceId, "60"))).status, 401);
    const memberId = "11111111-1111-4111-8111-111111111111";
    value.store.db.prepare("INSERT INTO users(id,password_hash,created_at) VALUES(?,?,?)").run(memberId, "test", Date.now() + 1);
    const memberSession = value.store.createSession(memberId, 60_000);
    assert.equal((await value.app.request(query(value.serviceId, "60", `kp_session=${memberSession}`))).status, 403);
    assert.equal((await value.app.request(query(value.serviceId, "5", value.cookie))).status, 400);
    assert.equal((await value.app.request(query(value.serviceId, "60unexpected", value.cookie))).status, 400);
    assert.equal((await value.app.request(query("00000000-0000-4000-8000-000000000000", "60", value.cookie))).status, 404);
    const response = await value.app.request(query(value.serviceId, "60", value.cookie));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(Object.keys(await response.json() as Record<string, unknown>).sort(), ["buckets", "events", "from", "lastCollectedAt", "serviceId", "state", "until"]);
  } finally { value.dispose(); }
});

test("reuses the persisted exclusive cursor after restart without re-adding a bucket", async () => {
  const value = fixture();
  try {
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    value.batches.push({ until: minute + 60_000, truncated: false, rows: [{ serviceId: value.serviceId, minute, requests: 3, status2xx: 3, status3xx: 0, status4xx: 0, status5xx: 0, responses403: 0, responses429: 0, bytes: 30, durationMs: 3 }] });
    await value.traffic.collect();
    const restarted = new TrafficCollector(value.store, {
      ingressTraffic: async (since) => {
        assert.equal(since, minute + 60_000);
        return { until: minute + 120_000, truncated: false, rows: [] };
      },
    } as Pick<AgentClient, "ingressTraffic">);
    await restarted.collect();
    assert.equal(value.traffic.read(value.serviceId, 60, minute)?.buckets[0]?.requests, 3);
  } finally { value.dispose(); }
});

test("stopping a collection before closing the store prevents late Agent results from writing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-traffic-stop-"));
  const store = new Store(directory);
  let resolveBatch: ((batch: IngressTrafficBatch) => void) | undefined;
  const collector = new TrafficCollector(store, {
    ingressTraffic: async () => new Promise<IngressTrafficBatch>((resolve) => { resolveBatch = resolve; }),
  } as Pick<AgentClient, "ingressTraffic">);
  const stop = collector.start(60_000);
  try {
    stop();
    store.close();
    resolveBatch?.({ until: Date.now(), truncated: false, rows: [] });
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
