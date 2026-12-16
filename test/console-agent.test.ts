import assert from "node:assert/strict";
import test from "node:test";
import { ServiceConsole, validateConsoleTunnelInput } from "../src/agent/console.ts";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";

const scope = { instanceId: "2badd766-fef1-4ce6-b15b-d90afe6a37ab", projectId: "a6bc9f77-c9fd-45d3-b340-68b3d1b68dc8", environmentId: "d2b20f4c-72f1-48b1-b1c7-e8a2bc2a2c61", serviceId: "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8", revisionId: "b3f3e7b5-412e-4be3-bc3b-15ccb96288a4", containerId: "service-abc", kind: "web" as const, port: 3000 };
function labels(overrides: Record<string, string> = {}): Record<string, string> { return { "io.knotplane.managed": "true", "io.knotplane.instance-id": scope.instanceId, "io.knotplane.project-id": scope.projectId, "io.knotplane.environment-id": scope.environmentId, "io.knotplane.service-id": scope.serviceId, "io.knotplane.revision-id": scope.revisionId, ...overrides }; }
function frame(text: string): Buffer { const body = Buffer.from(text); const header = Buffer.alloc(8); header[0] = 1; header.writeUInt32BE(body.length, 4); return Buffer.concat([header, body]); }

class Docker implements DockerTransport {
  calls: Array<{ method: string; path: string; body?: unknown }> = [];
  running = true; owned = true;
  async request(method: string, path: string, body?: unknown): Promise<DockerResponse> {
    this.calls.push({ method, path, body });
    const actualLabels = this.owned ? labels() : labels({ "io.knotplane.revision-id": "deadbeef-dead-beef-dead-beefdeadbeef" });
    if (method === "GET" && path.startsWith("/containers/json")) return { status: 200, body: [{ Id: "service-abc", State: this.running ? "running" : "exited", Labels: actualLabels }] };
    if (method === "GET" && path === "/containers/service-abc/json") return { status: 200, body: { State: { Running: this.running }, Config: { Labels: actualLabels }, NetworkSettings: { Networks: { [`knotplane-env-${scope.environmentId}`]: { IPAddress: "172.30.0.9" } } } } };
    if (method === "POST" && path.endsWith("/exec")) return { status: 201, body: { Id: "exec-1" } };
    if (method === "GET" && path === "/exec/exec-1/json") return { status: 200, body: { ExitCode: 0 } };
    if (method === "POST" && path.startsWith("/containers/create")) return { status: 201, body: { Id: "proxy-1" } };
    return { status: 204, body: {} };
  }
  async requestBuffer(method: string, path: string, body?: unknown): Promise<{ status: number; body: Buffer }> { this.calls.push({ method, path, body }); return { status: 200, body: frame("ready\n") }; }
}

test("console exec independently verifies ownership and uses unprivileged argv execution", async () => {
  const docker = new Docker();
  const result = await new ServiceConsole(docker).execute({ ...scope, command: ["sh", "-lc", "pwd"] });
  assert.deepEqual(result, { exitCode: 0, output: "ready\n", truncated: false });
  const exec = docker.calls.find((call) => call.path.endsWith("/exec"))!.body as Record<string, unknown>;
  assert.equal(exec.User, "1000:1000"); assert.equal(exec.Privileged, false); assert.equal("Env" in exec, false);
});

test("console refuses stale, stopped, or unowned target containers before exec", async () => {
  const docker = new Docker(); docker.owned = false;
  await assert.rejects(() => new ServiceConsole(docker).execute({ ...scope, command: ["pwd"] }), /unavailable/);
  assert.equal(docker.calls.some((call) => call.path.endsWith("/exec")), false);
  docker.owned = true; docker.running = false;
  await assert.rejects(() => new ServiceConsole(docker).execute({ ...scope, command: ["pwd"] }), /unavailable/);
});

test("console tunnel only targets the declared web port and never publishes a host port", async () => {
  const docker = new Docker(); const prior = process.env.KNOTPLANE_COMPOSE_PROJECT; const priorPort = process.env.KNOTPLANE_CONSOLE_TUNNEL_PORT; process.env.KNOTPLANE_COMPOSE_PROJECT = "knotplane"; process.env.KNOTPLANE_CONSOLE_TUNNEL_PORT = "36432";
  try {
    const console = new ServiceConsole(docker, { now: () => 1_000 }); const tunnel = await console.openTunnel({ ...scope, targetPort: 3000, ttlMs: 30_000 });
    assert.equal(tunnel.host, "127.0.0.1"); assert.equal(tunnel.port, 36432); assert.equal(tunnel.expiresAt, 31_000);
    const create = docker.calls.find((call) => call.path.startsWith("/containers/create"))!.body as Record<string, unknown>;
    assert.equal("ExposedPorts" in create, false); assert.match(JSON.stringify(create), /console-tunnel/); assert.match(JSON.stringify(create), /knotplane_management/);
    await console.close();
  } finally { if (prior === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT; else process.env.KNOTPLANE_COMPOSE_PROJECT = prior; if (priorPort === undefined) delete process.env.KNOTPLANE_CONSOLE_TUNNEL_PORT; else process.env.KNOTPLANE_CONSOLE_TUNNEL_PORT = priorPort; }
  assert.throws(() => validateConsoleTunnelInput({ ...scope, targetPort: 9999 }), /declared HTTP port/);
});
