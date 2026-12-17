import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  collectRuntimeAlerts,
  runtimeAlertConfig,
  type RuntimeAlertProbe,
} from "../src/control/alert-monitor.ts";
import { Store } from "../src/control/store.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-alert-monitor-"));
  const store = new Store(directory);
  const project = store.createProject("Monitoring");
  const environment = store.createEnvironment(project.id, "production");
  const service = store.createService(environment.id, "web", {
    source: { kind: "image", image: "nginx:alpine" },
    kind: "web",
    port: 3000,
    domains: ["app.example.test"],
    variables: {},
    bindings: {},
    limits: {},
  }, null);
  return {
    store,
    environment,
    service,
    cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test("runtime monitoring uses only the fixed ingress and emits opaque conditions", async () => {
  const item = fixture();
  const calls: Array<[string, number, string]> = [];
  const probe: RuntimeAlertProbe = {
    async freeBytes() { return 99; },
    async certificateExpiry(host, port, servername) {
      calls.push([host, port, servername]);
      return 2_000;
    },
  };
  try {
    item.store.db.prepare("UPDATE services SET state = 'failed', last_error = 'never disclose this value'")
      .run();
    const tlsService = item.store.createService(item.environment.id, "tls-web", {
      source: { kind: "image", image: "nginx:alpine" },
      kind: "web",
      port: 3000,
      domains: ["tls.example.test"],
      variables: {},
      bindings: {},
      limits: {},
    }, null);
    item.store.db.prepare("UPDATE services SET state = 'running' WHERE id = ?")
      .run(tlsService.serviceId);
    const conditions = await collectRuntimeAlerts(item.store, {
      minimumFreeBytes: 100,
      tlsIngressHost: "127.0.0.1",
      tlsIngressPort: 8443,
      tlsWarningMs: 1_000,
      monitorIntervalMs: 60_000,
      tlsProbeLimit: 8,
    }, probe, 1_500);
    assert.deepEqual(conditions.map((condition) => condition.event).sort(), [
      "service.failed",
      "storage.low",
      "tls.expiring",
    ]);
    assert.deepEqual(calls, [["127.0.0.1", 8443, "tls.example.test"]]);
    assert.equal(JSON.stringify(conditions).includes("never disclose"), false);
  } finally { item.cleanup(); }
});

test("runtime TLS monitoring stays disabled for an invalid ingress setting", async () => {
  const config = runtimeAlertConfig({
    KNOTPLANE_ALERT_TLS_INGRESS_HOST: "untrusted.example.test",
  } as NodeJS.ProcessEnv);
  assert.equal(config.tlsIngressHost, null);
  assert.equal(runtimeAlertConfig({ KNOTPLANE_ALERT_TLS_INGRESS_HOST: "203.0.113.8" } as NodeJS.ProcessEnv).tlsIngressHost, null);
  assert.equal(runtimeAlertConfig({ KNOTPLANE_ALERT_TLS_PROBE_LIMIT: "200" } as NodeJS.ProcessEnv).tlsProbeLimit, 64);
});
