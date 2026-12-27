import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";
import { execute as executeScaling, ScalingAgent } from "../src/agent/scaling.ts";
import { createWakeProxyServer } from "../src/agent/wake-proxy.ts";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler as ControlReconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Platform } from "../src/control/platform.ts";
import { execute as executeScaleControl, tick as tickScaleControl } from "../src/control/scaling.ts";
import { Store } from "../src/control/store.ts";

const request = {
  instanceId: "2badd766-fef1-4ce6-b15b-d90afe6a37ab",
  projectId: "a6bc9f77-c9fd-45d3-b340-68b3d1d68dc8",
  environmentId: "d2b20f4c-72f1-48b1-b1c7-e8a2bc2a2c61",
  serviceId: "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8",
  revisionId: "b3f3e7b5-412e-4be3-bc3b-15ccb96288a4",
  serviceName: "web", source: { kind: "image", image: "busybox:1.36" }, kind: "web",
  port: 3000, domains: ["scale.example.test"], env: { SECRET: "never-persist" }, limits: {}, desired: "running",
};

type Container = { id: string; labels: Record<string, string>; image: string; env?: string[]; running: boolean; networks: string[]; health?: string; healthSequence?: string[] };
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((done) => { resolve = done; }), resolve };
}

class Docker implements DockerTransport {
  containers = new Map<string, Container>();
  calls: Array<{ method: string; path: string; body: unknown }> = [];
  next = 1;
  stopGate: { entered: Deferred<void>; release: Deferred<void> } | undefined;
  stopCount = 0;
  cpuPercent = 0;
  async request(method: string, path: string, body?: unknown): Promise<DockerResponse> {
    this.calls.push({ method, path, body });
    if (path.startsWith("/images/")) return { status: 200, body: { Id: "image-1", RepoDigests: [] } };
    if (path.startsWith("/networks/") && method === "GET") return { status: 404, body: {} };
    if (path === "/networks/create") return { status: 201, body: {} };
    if (path.includes("/connect")) return { status: 200, body: {} };
    if (path.startsWith("/containers/json")) {
      const decoded = decodeURIComponent(path);
      if (decoded.includes("com.docker.compose.service=ingress")) return { status: 200, body: [{ Id: "ingress", Labels: { "com.docker.compose.service": "ingress", "com.docker.compose.project": "scale-test" } }] };
      if (decoded.includes("com.docker.compose.service=agent")) return { status: 200, body: [{ Id: "agent", Labels: { "com.docker.compose.service": "agent", "com.docker.compose.project": "scale-test" } }] };
      return { status: 200, body: [...this.containers.values()].map((container) => ({ Id: container.id, State: container.running ? "running" : "exited", Labels: container.labels })) };
    }
    if (path.startsWith("/containers/create")) {
      const value = body as { Image: string; Env?: string[]; Labels: Record<string, string>; NetworkingConfig?: { EndpointsConfig?: Record<string, unknown> } };
      const id = `c${this.next++}`;
      this.containers.set(id, { id, labels: value.Labels, image: value.Image, env: value.Env, running: false, networks: Object.keys(value.NetworkingConfig?.EndpointsConfig ?? {}) });
      return { status: 201, body: { Id: id } };
    }
    if (path.includes("/stats?stream=false")) return { status: 200, body: {
      cpu_stats: { cpu_usage: { total_usage: this.cpuPercent }, system_cpu_usage: 100, online_cpus: 1 },
      precpu_stats: { cpu_usage: { total_usage: 0 }, system_cpu_usage: 0 },
    } };
    if (path === "/containers/agent/json") return { status: 200, body: { NetworkSettings: { Networks: { "scale-test_management": {} } } } };
    const match = path.match(/^\/containers\/([^/?]+)\/(json|start|stop)/);
    if (match) {
      const container = this.containers.get(decodeURIComponent(match[1]));
      if (!container) return { status: 404, body: {} };
      if (match[2] === "json") {
        const health = container.healthSequence?.shift() ?? container.health;
        return { status: 200, body: {
          Id: container.id, Config: { Image: container.image, Env: container.env, Labels: container.labels },
          State: { Running: container.running, ...(health === undefined ? {} : { Health: { Status: health } }) },
        } };
      }
      if (match[2] === "start") { container.running = true; return { status: 204, body: {} }; }
      this.stopCount += 1;
      if (this.stopGate) {
        this.stopGate.entered.resolve();
        await this.stopGate.release.promise;
        this.stopGate = undefined;
      }
      container.running = false; return { status: 204, body: {} };
    }
    if (path.startsWith("/exec/")) return { status: 200, body: { ExitCode: 0 } };
    if (path === "/containers/ingress/exec") return { status: 201, body: { Id: "probe" } };
    if (method === "DELETE") {
      const id = decodeURIComponent(path.match(/^\/containers\/([^?]+)/)?.[1] ?? "");
      this.containers.delete(id);
      return { status: 204, body: {} };
    }
    return { status: 200, body: {} };
  }
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port");
  return address.port;
}

async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("scaling owns labelled web replicas, persists no runtime env, and wakes a zero set", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-"));
  const priorProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
  process.env.KNOTPLANE_COMPOSE_PROJECT = "scale-test";
  try {
    const docker = new Docker();
    const agent = new ScalingAgent(docker, directory, join(directory, "routes"), 0);
    const result = await agent.execute("sync", { request, replicas: 3, idleMs: 30_000 }) as { runningReplicas: number };
    assert.equal(result.runningReplicas, 3);
    assert.equal([...docker.containers.values()].filter((item) => item.labels["io.knotplane.scale-replica"] !== undefined).length, 2);
    const replicaCreate = docker.calls.find((call) =>
      call.path.startsWith("/containers/create") &&
      (call.body as { Labels?: Record<string, string> }).Labels?.["io.knotplane.scale-replica"] === "1",
    )?.body as { NetworkingConfig?: { EndpointsConfig?: Record<string, { Aliases?: string[] }> } } | undefined;
    assert.ok(replicaCreate);
    assert.deepEqual(Object.values(replicaCreate.NetworkingConfig?.EndpointsConfig ?? {})[0]?.Aliases,
      ["knotplane-revision-b3f3e7b5412e4be3bc3b15ccb96288a4", "web.knotplane.internal"]);
    const state = readFileSync(join(directory, "scaling", "policies.json"), "utf8");
    assert.equal(state.includes("never-persist"), false);
    assert.match(readFileSync(join(directory, "routes", `service-${request.serviceId}.yml`), "utf8"), /knotplane-wake-/);
    await agent.execute("sync", { request, replicas: 3, idleMs: 30_000 });
    assert.equal([...docker.containers.values()].filter((item) => item.labels["io.knotplane.scale-replica"] !== undefined).length, 2);
    await agent.execute("tick", {});
    const policy = JSON.parse(state).policies[request.serviceId] as { token: string };
    const woken = await agent.execute("wake", { serviceId: request.serviceId, token: policy.token }) as { replicas: number };
    assert.equal(woken.replicas, 3);
  } finally {
    if (priorProject === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT;
    else process.env.KNOTPLANE_COMPOSE_PROJECT = priorProject;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("GitHub App scaling reuses an exact primary and never falls back to a Git build", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-app-source-"));
  const priorProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
  process.env.KNOTPLANE_COMPOSE_PROJECT = "scale-test";
  const appRequest = {
    ...request,
    source: { kind: "git" as const, url: "https://github.com/acme/private.git", ref: "a".repeat(40) },
    githubArchive: { id: "11111111-1111-4111-8111-111111111111", sha256: "b".repeat(64) },
    githubAppSource: true,
  };
  try {
    const docker = new Docker();
    let clock = 0;
    const agent = new ScalingAgent(docker, directory, join(directory, "routes"), 0, {
      now: () => clock,
      sleep: async (milliseconds) => { clock += milliseconds; },
    });
    await assert.rejects(
      () => agent.execute("sync", { request: appRequest, replicas: 2, idleMs: 30_000 }),
      /already deployed primary revision/,
    );
    assert.equal(docker.calls.some((call) => call.path.startsWith("/build")), false);
    const primary: Container = {
      id: "primary", image: "knotplane-build-existing:latest", running: true, env: ["APP=1"], networks: [],
      labels: {
        "io.knotplane.managed": "true",
        "io.knotplane.instance-id": appRequest.instanceId,
        "io.knotplane.project-id": appRequest.projectId,
        "io.knotplane.environment-id": appRequest.environmentId,
        "io.knotplane.service-id": appRequest.serviceId,
        "io.knotplane.revision-id": appRequest.revisionId,
      },
    };
    docker.containers.set(primary.id, primary);
    await agent.execute("sync", { request: appRequest, replicas: 2, idleMs: 30_000, wakeTimeoutMs: 1_000 });
    assert.equal(docker.calls.some((call) => call.path.startsWith("/build")), false);
    assert.equal([...docker.containers.values()].filter((item) => item.labels["io.knotplane.scale-replica"] !== undefined).length, 1);
    await agent.execute("sync", { request: appRequest, replicas: 3, idleMs: 30_000, wakeTimeoutMs: 1_000 });
    assert.equal([...docker.containers.values()].filter((item) => item.labels["io.knotplane.scale-replica"] !== undefined).length, 2);
    const policy = readFileSync(join(directory, "scaling", "policies.json"), "utf8");
    assert.match(policy, /"githubAppSource":true/);
    assert.doesNotMatch(policy, /githubArchive/);
    const token = (JSON.parse(policy) as { policies: Record<string, { token: string }> }).policies[appRequest.serviceId]?.token;
    assert.ok(token);
    await agent.execute("wake", { serviceId: appRequest.serviceId, token });
    assert.equal(docker.calls.some((call) => call.path.startsWith("/build")), false);
    const policyAfterWake = readFileSync(join(directory, "scaling", "policies.json"), "utf8");
    const wakeRoute = readFileSync(join(directory, "routes", `service-${appRequest.serviceId}.yml`), "utf8");
    docker.containers.delete(primary.id);
    await assert.rejects(
      () => agent.execute("remove", { request: appRequest }),
      /scale removal requires an already deployed primary revision/,
    );
    assert.equal(readFileSync(join(directory, "scaling", "policies.json"), "utf8"), policyAfterWake);
    assert.equal(readFileSync(join(directory, "routes", `service-${appRequest.serviceId}.yml`), "utf8"), wakeRoute);
    assert.equal([...docker.containers.values()].filter((item) => item.labels["io.knotplane.scale-replica"] !== undefined).length, 2);
    primary.running = false;
    primary.healthSequence = ["starting", "starting", "healthy"];
    docker.containers.set(primary.id, primary);
    await agent.execute("remove", { request: appRequest });
    assert.ok(docker.calls.some((call) => call.path === "/containers/primary/start"));
    const route = readFileSync(join(directory, "routes", `service-${appRequest.serviceId}.yml`), "utf8");
    assert.match(route, /knotplane-revision-/);
    assert.doesNotMatch(route, /knotplane-wake-/);
    await agent.execute("sync", { request: appRequest, replicas: 2, idleMs: 30_000, wakeTimeoutMs: 1_000 });
    const unhealthyPolicy = readFileSync(join(directory, "scaling", "policies.json"), "utf8");
    const unhealthyRoute = readFileSync(join(directory, "routes", `service-${appRequest.serviceId}.yml`), "utf8");
    primary.health = "unhealthy";
    await assert.rejects(() => agent.execute("remove", { request: appRequest }), /primary health check failed/);
    assert.equal(readFileSync(join(directory, "scaling", "policies.json"), "utf8"), unhealthyPolicy);
    assert.equal(readFileSync(join(directory, "routes", `service-${appRequest.serviceId}.yml`), "utf8"), unhealthyRoute);
    assert.equal([...docker.containers.values()].filter((item) => item.labels["io.knotplane.scale-replica"] !== undefined).length, 1);
    primary.health = "starting";
    primary.healthSequence = undefined;
    clock = 0;
    await assert.rejects(() => agent.execute("remove", { request: appRequest }), /timed out before it became ready/);
    assert.equal(readFileSync(join(directory, "scaling", "policies.json"), "utf8"), unhealthyPolicy);
    assert.equal(readFileSync(join(directory, "routes", `service-${appRequest.serviceId}.yml`), "utf8"), unhealthyRoute);
    assert.equal([...docker.containers.values()].filter((item) => item.labels["io.knotplane.scale-replica"] !== undefined).length, 1);
    docker.containers.delete(primary.id);
    const discarded = await agent.execute("remove", { request: appRequest, discard: true }) as { discarded: boolean };
    assert.equal(discarded.discarded, true);
    assert.equal((JSON.parse(readFileSync(join(directory, "scaling", "policies.json"), "utf8")) as { policies: Record<string, unknown> }).policies[appRequest.serviceId], undefined);
    assert.throws(() => readFileSync(join(directory, "routes", `service-${appRequest.serviceId}.yml`), "utf8"), /ENOENT/);
    assert.equal([...docker.containers.values()].filter((item) => item.labels["io.knotplane.scale-replica"] !== undefined).length, 0);
    assert.equal(docker.calls.some((call) => call.path.startsWith("/build")), false);
  } finally {
    if (priorProject === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT;
    else process.env.KNOTPLANE_COMPOSE_PROJECT = priorProject;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("scale-to-zero requires an idle timeout and only accepts public web requests", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-"));
  try {
    const agent = new ScalingAgent(new Docker(), directory, join(directory, "routes"), 0);
    await assert.rejects(() => agent.execute("sync", { request, replicas: 0 }), /idle timeout/);
    await assert.rejects(() => agent.execute("sync", { request, replicas: 2, minReplicas: 3, maxReplicas: 3, idleMs: 30_000 }), /within minReplicas/);
    await assert.rejects(() => agent.execute("sync", { request, replicas: 2, minReplicas: 1, maxReplicas: 2, wakeTimeoutMs: 999, idleMs: 30_000 }), /wakeTimeoutMs/);
    await assert.rejects(() => agent.execute("sync", { request, replicas: 2, minReplicas: 1, maxReplicas: 2, wakeConcurrency: 65, idleMs: 30_000 }), /wakeConcurrency/);
    await assert.rejects(() => agent.execute("sync", { request: { ...request, kind: "bot" }, replicas: 1 }), /Only running web services/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("scaling keeps the configured floor when idle and exposes wake limits", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-limits-"));
  const priorProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
  process.env.KNOTPLANE_COMPOSE_PROJECT = "scale-test";
  try {
    const docker = new Docker();
    const agent = new ScalingAgent(docker, directory, join(directory, "routes"), 0);
    await agent.execute("sync", { request, replicas: 3, minReplicas: 1, maxReplicas: 4, idleMs: 30_000, wakeTimeoutMs: 4_000, wakeConcurrency: 2 });
    const statePath = join(directory, "scaling", "policies.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { policies: Record<string, { lastAccessAt: number }> };
    state.policies[request.serviceId]!.lastAccessAt = 0;
    writeFileSync(statePath, JSON.stringify(state), "utf8");
    await agent.execute("tick", {});
    const status = await agent.execute("status", { serviceId: request.serviceId }) as { runningReplicas: number; desiredReplicas: number; wakeReplicas: number; idle: boolean; minReplicas: number; maxReplicas: number; wakeTimeoutMs: number; wakeConcurrency: number };
    assert.equal(status.runningReplicas, 1);
    assert.equal(status.desiredReplicas, 1);
    assert.equal(status.wakeReplicas, 3);
    assert.equal(status.idle, true);
    assert.equal(status.minReplicas, 1);
    assert.equal(status.maxReplicas, 4);
    assert.equal(status.wakeTimeoutMs, 4_000);
    assert.equal(status.wakeConcurrency, 2);
  } finally {
    if (priorProject === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT;
    else process.env.KNOTPLANE_COMPOSE_PROJECT = priorProject;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("autoscaling uses bounded CPU samples and host reservations before changing replicas", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-autoscale-"));
  const priorProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
  const priorCpu = process.env.KNOTPLANE_SCALE_HOST_CPU_BUDGET;
  const priorMemory = process.env.KNOTPLANE_SCALE_HOST_MEMORY_MB_BUDGET;
  process.env.KNOTPLANE_COMPOSE_PROJECT = "scale-test";
  process.env.KNOTPLANE_SCALE_HOST_CPU_BUDGET = "4";
  process.env.KNOTPLANE_SCALE_HOST_MEMORY_MB_BUDGET = "4096";
  try {
    const docker = new Docker();
    let clock = 0;
    const agent = new ScalingAgent(docker, directory, join(directory, "routes"), 0, {
      now: () => clock,
      sleep: async () => undefined,
    });
    await agent.execute("sync", { request: { ...request, limits: { cpu: 1, memoryMB: 256 } }, replicas: 1, minReplicas: 1, maxReplicas: 3, autoscale: { targetCpuPercent: 60, cooldownMs: 10_000 } });
    docker.cpuPercent = 90;
    clock = 10_000;
    const up = await agent.execute("tick", {}) as { adjusted: Array<{ replicas: number; reason: string }> };
    assert.deepEqual(up.adjusted, [{ serviceId: request.serviceId, replicas: 2, reason: "cpu" }]);
    docker.cpuPercent = 10;
    clock = 21_000;
    const down = await agent.execute("tick", {}) as { adjusted: Array<{ replicas: number; reason: string }> };
    assert.deepEqual(down.adjusted, [{ serviceId: request.serviceId, replicas: 1, reason: "low-load" }]);
  } finally {
    if (priorProject === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT; else process.env.KNOTPLANE_COMPOSE_PROJECT = priorProject;
    if (priorCpu === undefined) delete process.env.KNOTPLANE_SCALE_HOST_CPU_BUDGET; else process.env.KNOTPLANE_SCALE_HOST_CPU_BUDGET = priorCpu;
    if (priorMemory === undefined) delete process.env.KNOTPLANE_SCALE_HOST_MEMORY_MB_BUDGET; else process.env.KNOTPLANE_SCALE_HOST_MEMORY_MB_BUDGET = priorMemory;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("autoscaling receives concurrency from the authenticated public proxy channel", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-autoscale-concurrency-"));
  const priorProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
  const priorCpu = process.env.KNOTPLANE_SCALE_HOST_CPU_BUDGET;
  const priorMemory = process.env.KNOTPLANE_SCALE_HOST_MEMORY_MB_BUDGET;
  process.env.KNOTPLANE_COMPOSE_PROJECT = "scale-test";
  process.env.KNOTPLANE_SCALE_HOST_CPU_BUDGET = "4";
  process.env.KNOTPLANE_SCALE_HOST_MEMORY_MB_BUDGET = "4096";
  try {
    const docker = new Docker();
    let clock = 0;
    const agent = new ScalingAgent(docker, directory, join(directory, "routes"), 0, { now: () => clock, sleep: async () => undefined });
    await agent.execute("sync", { request: { ...request, limits: { cpu: 1, memoryMB: 256 } }, replicas: 1, minReplicas: 1, maxReplicas: 3, autoscale: { targetConcurrency: 1, cooldownMs: 10_000 } });
    const token = (JSON.parse(readFileSync(join(directory, "scaling", "policies.json"), "utf8")) as { policies: Record<string, { token: string }> }).policies[request.serviceId]?.token;
    assert.ok(token);
    await agent.execute("access", { serviceId: request.serviceId, token, delta: 1 });
    await agent.execute("access", { serviceId: request.serviceId, token, delta: 1 });
    clock = 10_000;
    const tick = await agent.execute("tick", {}) as { adjusted: Array<{ reason: string; replicas: number }> };
    assert.deepEqual(tick.adjusted.map(({ reason, replicas }) => ({ reason, replicas })), [{ reason: "concurrency", replicas: 2 }]);
    const status = await agent.execute("status", { serviceId: request.serviceId }) as { activeRequests: number };
    assert.equal(status.activeRequests, 2);
  } finally {
    if (priorProject === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT; else process.env.KNOTPLANE_COMPOSE_PROJECT = priorProject;
    if (priorCpu === undefined) delete process.env.KNOTPLANE_SCALE_HOST_CPU_BUDGET; else process.env.KNOTPLANE_SCALE_HOST_CPU_BUDGET = priorCpu;
    if (priorMemory === undefined) delete process.env.KNOTPLANE_SCALE_HOST_MEMORY_MB_BUDGET; else process.env.KNOTPLANE_SCALE_HOST_MEMORY_MB_BUDGET = priorMemory;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a shared Agent writer serializes an idle tick with wake, sync, and removal", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-race-"));
  const priorData = process.env.DATA_DIR;
  const priorRoutes = process.env.KNOTPLANE_ROUTE_DIRECTORY;
  const priorProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
  process.env.DATA_DIR = directory;
  process.env.KNOTPLANE_ROUTE_DIRECTORY = join(directory, "routes");
  process.env.KNOTPLANE_COMPOSE_PROJECT = "scale-test";
  try {
    const docker = new Docker();
    await executeScaling(docker, "sync", { request, replicas: 3, idleMs: 30_000 });
    const policyPath = join(directory, "scaling", "policies.json");
    const state = JSON.parse(readFileSync(policyPath, "utf8")) as { policies: Record<string, { lastAccessAt: number; token: string }> };
    state.policies[request.serviceId]!.lastAccessAt = 0;
    writeFileSync(policyPath, JSON.stringify(state), "utf8");
    const entered = deferred<void>();
    const release = deferred<void>();
    docker.stopGate = { entered, release };
    const tick = executeScaling(docker, "tick", {});
    await entered.promise;
    // These arrive while tick is blocked in Docker. They must run in this
    // order after it, using one state owner, with the duplicate tick coalesced.
    const wake = executeScaling(docker, "wake", { serviceId: request.serviceId, token: state.policies[request.serviceId]!.token });
    const sync = executeScaling(docker, "sync", { request, replicas: 2, idleMs: 30_000 });
    const remove = executeScaling(docker, "remove", { request });
    const duplicateTick = executeScaling(docker, "tick", {});
    release.resolve();
    await Promise.all([tick, wake, sync, remove, duplicateTick]);
    const finalState = JSON.parse(readFileSync(policyPath, "utf8")) as { policies: Record<string, unknown> };
    assert.equal(finalState.policies[request.serviceId], undefined);
    assert.equal([...docker.containers.values()].some((item) => item.labels["io.knotplane.scale-replica"] !== undefined), false);
    assert.equal([...docker.containers.values()].some((item) => item.labels["io.knotplane.scale-proxy"] === "true"), false);
    // The first tick stops three replicas and the following scale-down stops
    // one. The concurrent interval did not add another stale three-stop pass.
    assert.equal(docker.stopCount, 4);
  } finally {
    if (priorData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = priorData;
    if (priorRoutes === undefined) delete process.env.KNOTPLANE_ROUTE_DIRECTORY; else process.env.KNOTPLANE_ROUTE_DIRECTORY = priorRoutes;
    if (priorProject === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT; else process.env.KNOTPLANE_COMPOSE_PROJECT = priorProject;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("wake proxy wakes once then forwards a real HTTP request without hop-by-hop headers", async () => {
  let wakes = 0;
  let accesses = 0;
  let received: { body?: string; transferEncoding?: string; connection?: string } = {};
  const agent = http.createServer(async (request, response) => {
    assert.equal(request.method, "POST");
    if (request.url === "/wake") wakes += 1;
    else if (request.url === "/platform/scaling/access") accesses += 1;
    else assert.fail(`unexpected agent request ${request.url}`);
    response.writeHead(200).end();
  });
  const backend = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    received = { body: Buffer.concat(chunks).toString("utf8"), transferEncoding: request.headers["transfer-encoding"], connection: request.headers.connection };
    response.writeHead(201, { connection: "x-hop-secret", "x-hop-secret": "removed", "x-scale": "forwarded" }).end("created");
  });
  const agentPort = await listen(agent);
  const backendPort = await listen(backend);
  const proxy = createWakeProxyServer({
    agentUrl: `http://127.0.0.1:${agentPort}`,
    serviceId: request.serviceId,
    token: "a".repeat(32),
    backendHost: "127.0.0.1",
    backendPort,
  });
  const proxyPort = await listen(proxy);
  try {
    const response = await fetch(`http://127.0.0.1:${proxyPort}/orders`, {
      method: "POST", headers: { "content-type": "text/plain", connection: "keep-alive" }, body: "create-one",
    });
    assert.equal(response.status, 201);
    assert.equal(await response.text(), "created");
    assert.equal(response.headers.get("x-scale"), "forwarded");
    assert.equal(response.headers.get("x-hop-secret"), null);
    assert.equal(wakes, 1);
    assert.ok(accesses >= 1);
    assert.equal(received.body, "create-one");
    assert.equal(received.transferEncoding, undefined);
  } finally {
    await Promise.all([close(proxy), close(backend), close(agent)]);
  }
});

test("a control tick snapshot cannot re-enable scaling after owner removal", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-control-race-"));
  const store = new Store(directory);
  const removeEntered = deferred<void>();
  const releaseRemove = deferred<void>();
  let syncs = 0;
  const agent = {
    healthy: async () => true,
    logs: async () => ({ logs: "" }),
    reconcile: async () => undefined,
    platform: async (_domain: string, action: string) => {
      if (action === "sync") { syncs += 1; return { runningReplicas: 1 }; }
      if (action === "remove") { removeEntered.resolve(); await releaseRemove.promise; return { removed: true }; }
      if (action === "status") return null;
      return {};
    },
  } as unknown as AgentClient;
  try {
    store.completeSetup("test-password-hash");
    const project = store.createProject("Scale control race");
    const environment = store.createEnvironment(project.id, "Development");
    const created = store.createService(environment.id, "web", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: ["scale-control-race.example.test"], variables: {}, bindings: {}, limits: {},
    }, null);
    const context = { store, agent, backups: {} as never, changes: {} as never, environmentId: environment.id, projectId: project.id, groupId: environment.id, owner: true };
    await assert.rejects(
      () => executeScaleControl(context, "scale", "configure", { serviceId: created.serviceId, replicas: 1, autoscale: { targetCpuPercent: 70 } }),
      /CPU and memory limits/,
    );
    await executeScaleControl(context, "scale", "configure", { serviceId: created.serviceId, replicas: 1 });
    await assert.rejects(
      () => executeScaleControl({ ...context, groupId: "00000000-0000-4000-8000-000000000000" }, "scale", "configure", { serviceId: created.serviceId, replicas: 1 }),
      /Group is unavailable/,
    );
    assert.equal((store.db.prepare("SELECT group_id FROM scale_policies WHERE service_id = ?").get(created.serviceId) as { group_id: string }).group_id, environment.id);
    const removing = executeScaleControl(context, "scale", "remove", { serviceId: created.serviceId });
    await removeEntered.promise;
    // tick snapshots the old row but waits on the same service writer.
    const ticking = tickScaleControl({ store, agent, backups: {} as never, changes: {} as never });
    releaseRemove.resolve();
    await Promise.all([removing, ticking]);
    assert.equal(syncs, 1);
    assert.equal(store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id = ?").get(created.serviceId), undefined);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the authenticated Hono route accepts a UUID service and sends one scoped sync to the Agent", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-control-"));
  const store = new Store(directory);
  const calls: Array<Record<string, unknown>> = [];
  const agent = {
    healthy: async () => true,
    logs: async () => ({ logs: "" }),
    platform: async (domain: string, action: string, input: Record<string, unknown>) => {
      calls.push({ domain, action, input });
      return { runningReplicas: 2 };
    },
  } as unknown as AgentClient;
  try {
    const owner = store.completeSetup("test-password-hash");
    const cookie = `kp_session=${store.createSession(owner, 60_000)}`;
    const project = store.createProject("Scale API");
    const environment = store.createEnvironment(project.id, "Development");
    const created = store.createService(environment.id, "web", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: ["scale-api.example.test"], variables: { PRIVATE: "kept-with-agent" }, bindings: {}, limits: {},
    }, null);
    const app = createApp({
      store, agent, platform: new Platform({ store, agent, backups: {} as never, changes: {} as never }),
      reconciler: { reconcileOne: async () => undefined } as unknown as ControlReconciler,
      resources: store.resources, resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
      publicDir: directory, sessionTtlMs: 60_000,
    });
    const response = await app.request(new Request("http://control.test/api/v1/platform/scale/configure", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://control.test", cookie },
      body: JSON.stringify({ environmentId: environment.id, serviceId: created.serviceId, replicas: 2 }),
    }));
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.domain, "scaling");
    assert.equal(calls[0]?.action, "sync");
    const sent = calls[0]?.input as { request?: { serviceId?: string; env?: Record<string, string> } };
    assert.equal(sent.request?.serviceId, created.serviceId);
    assert.equal(sent.request?.env?.PRIVATE, "kept-with-agent");
    const persisted = store.db.prepare("SELECT replicas FROM scale_policies WHERE service_id = ?").get(created.serviceId) as { replicas: number };
    assert.equal(persisted.replicas, 2);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("control marks GitHub App scale policies as primary-only and skips an ordinary reconcile on remove", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-app-control-"));
  const store = new Store(directory);
  const calls: Array<{ kind: string; request?: Record<string, unknown>; discard?: boolean }> = [];
  let restoresPrimary = true;
  const agent = {
    healthy: async () => true,
    logs: async () => ({ logs: "" }),
    platform: async (_domain: string, action: string, input: { request?: Record<string, unknown>; discard?: boolean }) => {
      calls.push({ kind: `platform:${action}`, request: input.request, discard: input.discard });
      if (action === "remove") return { removed: true, restoredPrimary: restoresPrimary };
      return { runningReplicas: 1 };
    },
    reconcile: async (input: Record<string, unknown>) => { calls.push({ kind: "reconcile", request: input }); },
  } as unknown as AgentClient;
  try {
    const project = store.createProject("Scale App source");
    const environment = store.createEnvironment(project.id, "Development");
    const created = store.createService(environment.id, "web", {
      source: { kind: "git", url: "https://github.com/acme/private.git", ref: "a".repeat(40) }, kind: "web", port: 3000,
      domains: ["scale-app-source.example.test"], variables: {}, bindings: {}, limits: {},
    }, null);
    store.markGitHubAppSource(created.serviceId, "acme/private");
    const context = { store, agent, backups: {} as never, changes: {} as never, environmentId: environment.id, projectId: project.id, groupId: environment.id, owner: true };
    await executeScaleControl(context, "scale", "configure", { serviceId: created.serviceId, replicas: 1 });
    assert.equal(calls[0]?.request?.githubAppSource, true);
    await tickScaleControl({ store, agent, backups: {} as never, changes: {} as never });
    assert.equal(calls.filter((call) => call.kind === "platform:sync").every((call) => call.request?.githubAppSource === true), true);
    restoresPrimary = false;
    await assert.rejects(
      () => executeScaleControl(context, "scale", "remove", { serviceId: created.serviceId }),
      /did not restore its primary revision/,
    );
    assert.ok(store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id = ?").get(created.serviceId));
    restoresPrimary = true;
    await executeScaleControl(context, "scale", "remove", { serviceId: created.serviceId });
    assert.equal(store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id = ?").get(created.serviceId), undefined);
    await executeScaleControl(context, "scale", "configure", { serviceId: created.serviceId, replicas: 1 });
    store.db.prepare("UPDATE services SET desired = 'stopped' WHERE id = ?").run(created.serviceId);
    await tickScaleControl({ store, agent, backups: {} as never, changes: {} as never });
    assert.equal(calls.filter((call) => call.kind === "platform:remove").at(-1)?.discard, true);
    assert.equal(store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id = ?").get(created.serviceId), undefined);
    assert.equal(calls.some((call) => call.kind === "reconcile"), false);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an RPC receiver cannot be placed behind the public scale-to-zero wake proxy", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-rpc-"));
  const store = new Store(directory);
  try {
    const project = store.createProject("Scale RPC boundary");
    const environment = store.createEnvironment(project.id, "Development");
    const receiver = store.createService(environment.id, "receiver", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: ["receiver.scale.test"], variables: {}, bindings: {}, limits: {},
      rpc: { port: 3001, versions: { v1: { getStats: { input: [], output: "null" } } } },
    }, null);
    const context = {
      store,
      agent: { platform: async () => ({}) } as unknown as AgentClient,
      backups: {} as never, changes: {} as never,
      environmentId: environment.id, projectId: project.id, groupId: environment.id, owner: true,
    };
    await assert.rejects(
      () => executeScaleControl(context, "scale", "configure", { serviceId: receiver.serviceId, replicas: 0, idleMs: 30_000 }),
      /RPC provider cannot use the scale policy/,
    );
    assert.equal(store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id = ?").get(receiver.serviceId), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a failed scale publication rolls back its policy and ingress reservation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-atomic-write-"));
  const store = new Store(directory);
  try {
    const project = store.createProject("Scale atomic writes");
    const environment = store.createEnvironment(project.id, "Development");
    const service = store.createService(environment.id, "web", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: ["scale-atomic.example.test"], variables: {}, bindings: {}, limits: {},
    }, null);
    const context = {
      store,
      agent: {
        platform: async () => { throw new Error("wake proxy unavailable"); },
      } as unknown as AgentClient,
      backups: {} as never, changes: {} as never,
      environmentId: environment.id, projectId: project.id, groupId: environment.id, owner: true,
    };
    await assert.rejects(
      () => executeScaleControl(context, "scale", "configure", {
        serviceId: service.serviceId, replicas: 1,
      }),
      /wake proxy unavailable/,
    );
    assert.equal(store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id=?").get(service.serviceId), undefined);
    const ownerTable = store.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ingress_policy_owners'",
    ).get();
    assert.equal(
      ownerTable
        ? store.db.prepare("SELECT 1 FROM ingress_policy_owners WHERE service_id=?").get(service.serviceId)
        : undefined,
      undefined,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a pending scale publication cannot roll back an unrelated project", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-scale-unrelated-write-"));
  const store = new Store(directory);
  let entered!: () => void;
  let rejectSync!: (error: Error) => void;
  const enteredSync = new Promise<void>((resolve) => { entered = resolve; });
  try {
    const project = store.createProject("Scale isolated write");
    const environment = store.createEnvironment(project.id, "Development");
    const service = store.createService(environment.id, "web", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000,
      domains: ["scale-isolated.example.test"], variables: {}, bindings: {}, limits: {},
    }, null);
    const context = {
      store,
      agent: {
        platform: async () => {
          entered();
          return new Promise<never>((_resolve, reject) => { rejectSync = reject; });
        },
      } as unknown as AgentClient,
      backups: {} as never, changes: {} as never,
      environmentId: environment.id, projectId: project.id, groupId: environment.id, owner: true,
    };
    const configuring = executeScaleControl(context, "scale", "configure", {
      serviceId: service.serviceId, replicas: 1,
    });
    await enteredSync;
    const unrelated = store.createProject("Must survive scale failure");
    rejectSync(new Error("wake proxy unavailable"));
    await assert.rejects(configuring, /wake proxy unavailable/);
    assert.ok(store.db.prepare("SELECT 1 FROM projects WHERE id=?").get(unrelated.id));
    assert.equal(store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id=?").get(service.serviceId), undefined);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
