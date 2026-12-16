import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportOtlpMetrics, prometheusMetrics } from "../src/control/observability.ts";
import { Store } from "../src/control/store.ts";

test("metrics expose only bounded operational metadata and OTLP honors an allowlist", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-metrics-"));
  const store = new Store(directory);
  const priorEndpoint = process.env.KNOTPLANE_OTLP_METRICS_ENDPOINT;
  const priorAllowlist = process.env.KNOTPLANE_OTLP_METRICS_ALLOWLIST;
  try {
    const project = store.createProject("Metrics");
    const environment = store.createEnvironment(project.id, "Development");
    store.createService(environment.id, "worker", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: { SECRET: "hidden" }, bindings: {}, limits: {},
    }, null);
    const metrics = prometheusMetrics(store);
    assert.match(metrics, /knotplane_services/);
    assert.equal(metrics.includes("hidden"), false);
    process.env.KNOTPLANE_OTLP_METRICS_ENDPOINT = "https://collector.example.test/v1/metrics";
    process.env.KNOTPLANE_OTLP_METRICS_ALLOWLIST = "collector.example.test";
    let target = "";
    let payload = "";
    const result = await exportOtlpMetrics(store, (async (input, init) => {
      target = String(input);
      payload = String(init?.body);
      return new Response("", { status: 200 });
    }) as typeof fetch);
    assert.equal(target, "https://collector.example.test/v1/metrics");
    assert.match(payload, /knotplane_services/);
    assert.ok(result.exported > 0);
    process.env.KNOTPLANE_OTLP_METRICS_ENDPOINT = "https://outside.example.test/v1/metrics";
    await assert.rejects(() => exportOtlpMetrics(store), /not allowed/);
  } finally {
    if (priorEndpoint === undefined) delete process.env.KNOTPLANE_OTLP_METRICS_ENDPOINT; else process.env.KNOTPLANE_OTLP_METRICS_ENDPOINT = priorEndpoint;
    if (priorAllowlist === undefined) delete process.env.KNOTPLANE_OTLP_METRICS_ALLOWLIST; else process.env.KNOTPLANE_OTLP_METRICS_ALLOWLIST = priorAllowlist;
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
