import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CloudflareReconciler } from "../src/control/cloudflare.ts";
import { Store } from "../src/control/store.ts";

function response(result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ success: status < 300, result, errors: status < 300 ? [] : [{ message: "not found" }] }), { status, headers: { "content-type": "application/json" } });
}

test("publishes only an applied Cloudflare revision and removes only its owned DNS record", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-cloudflare-"));
  const store = new Store(directory);
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  let dnsPresent = false;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith("/cfd_tunnel") && method === "POST") return response({ id: "2badd766-fef1-4ce6-b15b-d90afe6a37ab" });
    if (url.endsWith("/token")) return response("connector-token");
    if (url.includes("/configurations")) return response({});
    if (url.includes("/dns_records?")) return response([]);
    if (url.endsWith("/dns_records") && method === "POST") { dnsPresent = true; return response({ id: "record-1", name: "api.example.test", type: "CNAME", content: "2badd766-fef1-4ce6-b15b-d90afe6a37ab.cfargotunnel.com" }); }
    if (url.endsWith("/dns_records/record-1") && method === "GET") return dnsPresent ? response({ id: "record-1", name: "api.example.test", type: "CNAME", content: "2badd766-fef1-4ce6-b15b-d90afe6a37ab.cfargotunnel.com" }) : response(null, 404);
    if (url.endsWith("/dns_records/record-1") && method === "DELETE") { dnsPresent = false; return response({ id: "record-1" }); }
    throw new Error(`Unexpected Cloudflare request ${method} ${url}`);
  };
  try {
    store.configureCloudflareNetwork({ accountId: "a".repeat(32), zoneId: "b".repeat(32), zoneName: "example.test", tunnelName: "knotplane-home", apiToken: "api-token" });
    const project = store.createProject("Cloudflare");
    const environment = store.createEnvironment(project.id, "Production");
    const created = store.createService(environment.id, "api", { source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 3000, domains: ["api.example.test"], exposure: { kind: "cloudflare" }, variables: {}, bindings: {}, limits: {} }, null);
    const cloudflare = new CloudflareReconciler(store, fetcher);
    await cloudflare.prepareService(["api.example.test"]);
    await cloudflare.reconcileRoutes();
    assert.equal(calls.some((call) => call.url.includes("/configurations")), true);
    assert.equal(calls.some((call) => call.url.endsWith("/dns_records") && call.method === "POST"), false, "pending service must not be public");
    const initial = store.nextOperation();
    assert.ok(initial);
    assert.equal(store.startOperation(initial.id), true);
    store.completeOperation(initial, { containerId: "service-1", state: "running" });
    await cloudflare.reconcileRoutes();
    const configurations = calls.filter((call) => call.url.includes("/configurations"));
    const configuration = configurations.at(-1)?.body as { config: { ingress: Array<{ hostname?: string; service?: string }> } };
    assert.deepEqual(configuration.config.ingress[0], {
      hostname: "api.example.test",
      service: "https://ingress:443",
      originRequest: {
        httpHostHeader: "api.example.test",
        originServerName: "tunnel-origin.knotplane.internal",
        caPool: "/etc/cloudflared/tunnel-ca/ca.pem",
      },
    });
    assert.equal(store.cloudflareDnsRecords().length, 1);
    const stopped = store.setDesired(created.serviceId, "stopped", null);
    const stopOperation = store.getOperation(stopped.operationId);
    assert.ok(stopOperation);
    assert.equal(store.startOperation(stopOperation.id), true);
    store.completeOperation(stopOperation, { containerId: "service-1", state: "stopped" });
    await cloudflare.reconcileRoutes();
    assert.equal(store.cloudflareDnsRecords().length, 0);
    assert.equal(calls.some((call) => call.method === "DELETE" && call.url.endsWith("/dns_records/record-1")), true);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("persists a newly created Tunnel ID before a token API retry", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-cloudflare-token-"));
  const store = new Store(directory);
  let creates = 0;
  let tokenAttempts = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/cfd_tunnel") && init?.method === "POST") { creates += 1; return response({ id: "2badd766-fef1-4ce6-b15b-d90afe6a37ab" }); }
    if (url.endsWith("/token")) { tokenAttempts += 1; return tokenAttempts === 1 ? response(null, 503) : response("connector-token"); }
    throw new Error(`Unexpected Cloudflare request ${url}`);
  };
  try {
    store.configureCloudflareNetwork({ accountId: "a".repeat(32), zoneId: "b".repeat(32), zoneName: "example.test", tunnelName: "knotplane-home", apiToken: "api-token" });
    const cloudflare = new CloudflareReconciler(store, fetcher);
    await assert.rejects(cloudflare.prepareService(["api.example.test"]));
    assert.equal(store.cloudflareNetwork()?.tunnelId, "2badd766-fef1-4ce6-b15b-d90afe6a37ab");
    await cloudflare.prepareService(["api.example.test"]);
    assert.equal(creates, 1);
    assert.equal(tokenAttempts, 2);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("recovers an orphaned Tunnel after a Control restart without creating another", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-cloudflare-recover-"));
  let store = new Store(directory);
  let creates = 0;
  let remoteName = "";
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes(`/cfd_tunnel?name=${encodeURIComponent(remoteName)}`)) return response([{ id: "2badd766-fef1-4ce6-b15b-d90afe6a37ab", name: remoteName }]);
    if (url.endsWith("/cfd_tunnel") && init?.method === "POST") { creates += 1; return response({ id: "3badd766-fef1-4ce6-b15b-d90afe6a37ab" }); }
    if (url.endsWith("/token")) return response("connector-token");
    throw new Error(`Unexpected Cloudflare request ${url}`);
  };
  try {
    store.configureCloudflareNetwork({ accountId: "a".repeat(32), zoneId: "b".repeat(32), zoneName: "example.test", tunnelName: "knotplane-home", apiToken: "api-token" });
    remoteName = `knotplane-home-${store.cloudflareCredentials()?.tunnelSuffix}`;
    // Simulate a Control process stopping after it sent the create request
    // but before it persisted the returned Tunnel ID.
    store.beginCloudflareTunnelProvision(store.cloudflareNetwork()!);
    store.close();
    store = new Store(directory);
    const cloudflare = new CloudflareReconciler(store, fetcher);
    await cloudflare.prepareService(["api.example.test"]);
    assert.equal(creates, 0);
    assert.equal(store.cloudflareNetwork()?.tunnelId, "2badd766-fef1-4ce6-b15b-d90afe6a37ab");
    assert.equal(store.cloudflareCredentials()?.provisioning, false);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("retries provisioning after a restart when Cloudflare has no orphaned Tunnel", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-cloudflare-retry-"));
  const store = new Store(directory);
  let creates = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/cfd_tunnel?name=knotplane-home")) return response([]);
    if (url.endsWith("/cfd_tunnel") && init?.method === "POST") { creates += 1; return response({ id: "2badd766-fef1-4ce6-b15b-d90afe6a37ab" }); }
    if (url.endsWith("/token")) return response("connector-token");
    throw new Error(`Unexpected Cloudflare request ${url}`);
  };
  try {
    store.configureCloudflareNetwork({ accountId: "a".repeat(32), zoneId: "b".repeat(32), zoneName: "example.test", tunnelName: "knotplane-home", apiToken: "api-token" });
    store.beginCloudflareTunnelProvision(store.cloudflareNetwork()!);
    await new CloudflareReconciler(store, fetcher).prepareService(["api.example.test"]);
    assert.equal(creates, 1);
    assert.equal(store.cloudflareCredentials()?.provisioning, false);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("does not adopt a legacy same-name Tunnel during restart recovery", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-cloudflare-legacy-name-"));
  const store = new Store(directory);
  let createdName = "";
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/cfd_tunnel?name=")) return response([{ id: "2badd766-fef1-4ce6-b15b-d90afe6a37ab", name: "knotplane-home" }]);
    if (url.endsWith("/cfd_tunnel") && init?.method === "POST") {
      createdName = String(JSON.parse(String(init.body)).name);
      return response({ id: "3badd766-fef1-4ce6-b15b-d90afe6a37ab" });
    }
    if (url.endsWith("/token")) return response("connector-token");
    throw new Error(`Unexpected Cloudflare request ${url}`);
  };
  try {
    store.configureCloudflareNetwork({ accountId: "a".repeat(32), zoneId: "b".repeat(32), zoneName: "example.test", tunnelName: "knotplane-home", apiToken: "api-token" });
    store.beginCloudflareTunnelProvision(store.cloudflareNetwork()!);
    await new CloudflareReconciler(store, fetcher).prepareService(["api.example.test"]);
    assert.match(createdName, /^knotplane-home-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    assert.equal(store.cloudflareNetwork()?.tunnelId, "3badd766-fef1-4ce6-b15b-d90afe6a37ab");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("shares one Tunnel creation across concurrent preparations", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-cloudflare-concurrent-"));
  const store = new Store(directory);
  let creates = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/cfd_tunnel") && init?.method === "POST") { creates += 1; await new Promise((resolve) => setTimeout(resolve, 10)); return response({ id: "2badd766-fef1-4ce6-b15b-d90afe6a37ab" }); }
    if (url.endsWith("/token")) return response("connector-token");
    throw new Error(`Unexpected Cloudflare request ${url}`);
  };
  try {
    store.configureCloudflareNetwork({ accountId: "a".repeat(32), zoneId: "b".repeat(32), zoneName: "example.test", tunnelName: "knotplane-home", apiToken: "api-token" });
    const cloudflare = new CloudflareReconciler(store, fetcher);
    const [first, second] = await Promise.all([cloudflare.prepareService(["api.example.test"]), cloudflare.prepareService(["api.example.test"])]);
    assert.equal(creates, 1);
    assert.equal(first.tunnelId, second.tunnelId);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("rejects a network settings change while a Tunnel is provisioning", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-cloudflare-settings-race-"));
  const store = new Store(directory);
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/cfd_tunnel") && init?.method === "POST") {
      assert.throws(() => store.configureCloudflareNetwork({ accountId: "c".repeat(32), zoneId: "d".repeat(32), zoneName: "other.test", tunnelName: "knotplane-other", apiToken: "new-token" }), /provisioning/);
      return response({ id: "2badd766-fef1-4ce6-b15b-d90afe6a37ab" });
    }
    if (url.endsWith("/token")) return response("connector-token");
    throw new Error(`Unexpected Cloudflare request ${url}`);
  };
  try {
    store.configureCloudflareNetwork({ accountId: "a".repeat(32), zoneId: "b".repeat(32), zoneName: "example.test", tunnelName: "knotplane-home", apiToken: "api-token" });
    await new CloudflareReconciler(store, fetcher).prepareService(["api.example.test"]);
    assert.equal(store.cloudflareNetwork()?.zoneName, "example.test");
    assert.equal(store.cloudflareNetwork()?.tunnelId, "2badd766-fef1-4ce6-b15b-d90afe6a37ab");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("allows replacing a token during provisioning and retries with the replacement", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-cloudflare-token-replacement-"));
  const store = new Store(directory);
  let attempts = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/cfd_tunnel") && init?.method === "POST") {
      attempts += 1;
      const token = new Headers(init.headers).get("authorization");
      if (attempts === 1) {
        assert.equal(token, "Bearer expired-token");
        store.configureCloudflareNetwork({ accountId: "a".repeat(32), zoneId: "b".repeat(32), zoneName: "example.test", tunnelName: "knotplane-home", apiToken: "replacement-token" });
        return response(null, 403);
      }
      assert.equal(token, "Bearer replacement-token");
      return response({ id: "2badd766-fef1-4ce6-b15b-d90afe6a37ab" });
    }
    if (url.endsWith("/token")) return response("connector-token");
    throw new Error(`Unexpected Cloudflare request ${url}`);
  };
  try {
    store.configureCloudflareNetwork({ accountId: "a".repeat(32), zoneId: "b".repeat(32), zoneName: "example.test", tunnelName: "knotplane-home", apiToken: "expired-token" });
    const cloudflare = new CloudflareReconciler(store, fetcher);
    await assert.rejects(cloudflare.prepareService(["api.example.test"]));
    await cloudflare.prepareService(["api.example.test"]);
    assert.equal(attempts, 2);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("does not place a user-owned CNAME into Tunnel ingress", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-cloudflare-owner-"));
  const store = new Store(directory);
  let configurationPuts = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/dns_records?")) return response([{ id: "foreign", name: "api.example.test", type: "CNAME", content: "outside.example.net" }]);
    if (url.includes("/configurations") && init?.method === "PUT") { configurationPuts += 1; return response({}); }
    throw new Error(`Unexpected Cloudflare request ${url}`);
  };
  try {
    store.configureCloudflareNetwork({ accountId: "a".repeat(32), zoneId: "b".repeat(32), zoneName: "example.test", tunnelName: "knotplane-home", apiToken: "api-token" });
    store.saveCloudflareTunnel("2badd766-fef1-4ce6-b15b-d90afe6a37ab", "connector-token");
    const project = store.createProject("Ownership");
    const environment = store.createEnvironment(project.id, "Production");
    store.createService(environment.id, "api", { source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 3000, domains: ["api.example.test"], exposure: { kind: "cloudflare" }, variables: {}, bindings: {}, limits: {} }, null);
    const operation = store.nextOperation();
    assert.ok(operation);
    assert.equal(store.startOperation(operation.id), true);
    store.completeOperation(operation, { containerId: "service-1", state: "running" });
    await assert.rejects(new CloudflareReconciler(store, fetcher).reconcileRoutes(), /already exists/);
    assert.equal(configurationPuts, 0);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
