import assert from "node:assert/strict";
import test from "node:test";
import { benchmarkConfig, benchmarkFailure, fetchWithDeadline, hasDedicatedBenchmarkTarget, hasExpectedControlInstanceId, hasMatchingControlBinding, hasRequiredRunningServices, isTerminalBenchmarkFailure, percentile, summarizeMeasurements, terminalBenchmarkFailure } from "./e2e/release-benchmark-lib.mjs";

test("release benchmark controls are bounded and explicit", () => {
  assert.deepEqual(benchmarkConfig({}), { durationSeconds: 0, iterations: 1, intervalSeconds: 30 });
  assert.deepEqual(benchmarkConfig({ KNOTPLANE_BENCHMARK_DURATION_SECONDS: "3600", KNOTPLANE_BENCHMARK_ITERATIONS: "12", KNOTPLANE_BENCHMARK_INTERVAL_SECONDS: "60" }), { durationSeconds: 3600, iterations: 12, intervalSeconds: 60 });
  assert.throws(() => benchmarkConfig({ KNOTPLANE_BENCHMARK_ITERATIONS: "0" }), /ITERATIONS/);
  assert.throws(() => benchmarkConfig({ KNOTPLANE_BENCHMARK_DURATION_SECONDS: "10", KNOTPLANE_BENCHMARK_INTERVAL_SECONDS: "30" }), /at least/);
});

test("release benchmark statistics use nearest-rank p50 and p95", () => {
  assert.equal(percentile([100, 10, 20, 30], 0.5), 20);
  assert.equal(percentile([100, 10, 20, 30], 0.95), 100);
  assert.equal(percentile([], 0.5), null);
  assert.deepEqual(summarizeMeasurements({ deploy: [40, 10, 20], restart: [] }), {
    deploy: { count: 3, p50Ms: 20, p95Ms: 40, maxMs: 40 },
    restart: { count: 0, p50Ms: null, p95Ms: null, maxMs: null },
  });
});

test("release benchmark refuses non-isolated targets", () => {
  const passwordPath = "/private/tmp/release-owner";
  assert.equal(hasDedicatedBenchmarkTarget({ enabled: "1", composeProject: "knotplane-e2e-release", controlUrl: new URL("http://127.0.0.1:4310/api/v1/"), passwordPath }), true);
  assert.equal(hasDedicatedBenchmarkTarget({ enabled: "1", composeProject: "knotplane-check", controlUrl: new URL("http://127.0.0.1:4310/api/v1/"), passwordPath }), false);
  assert.equal(hasDedicatedBenchmarkTarget({ enabled: "1", composeProject: "knotplane", controlUrl: new URL("https://example.com/api/v1/"), passwordPath }), false);
});

test("release benchmark rejects a mismatched control port or instance before side effects", () => {
  const instanceId = "c18cae15-90dd-4d08-b335-2ba4295c2283";
  const controlUrl = new URL("http://127.0.0.1:4310/api/v1/");
  assert.equal(hasMatchingControlBinding({ controlUrl, controlContainerIds: ["control-id"], ports: [{ HostIp: "127.0.0.1", HostPort: "4310" }] }), true);
  assert.equal(hasMatchingControlBinding({ controlUrl, controlContainerIds: ["control-id"], ports: [{ HostIp: "127.0.0.1", HostPort: "4311" }] }), false);
  assert.equal(hasExpectedControlInstanceId(instanceId, instanceId), true);
  assert.equal(hasExpectedControlInstanceId(instanceId, "31110f1e-67b0-45b5-9cf9-6718d8ed31d8"), false);
  const running = ["control", "agent", "ingress"].map((Service) => ({ Service, State: "running" }));
  assert.equal(hasRequiredRunningServices(running), true);
  assert.equal(hasRequiredRunningServices(running.filter((item) => item.Service !== "ingress")), false);
});

test("release benchmark fetch timeout and redirect policy apply before a request can mutate state", async () => {
  let received;
  const stalledFetch = (_url, options) => new Promise((_resolve, reject) => {
    received = options;
    options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  await assert.rejects(() => fetchWithDeadline(stalledFetch, new URL("http://127.0.0.1:4310/api/v1/session"), { method: "GET" }, 20), /timed out/);
  assert.equal(received.redirect, "error");
  assert.ok(received.signal.aborted);
});

test("release benchmark preserves the original stage and classifies terminal state safely", () => {
  const terminal = terminalBenchmarkFailure("operation_failed");
  assert.ok(isTerminalBenchmarkFailure(terminal));
  const failure = benchmarkFailure("measuring service deploy and restart 1", terminal);
  assert.equal(failure.benchmarkStage, "measuring service deploy and restart 1");
  assert.equal(failure.benchmarkFailureClass, "operation_failed");
});
