import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";
import {
  environmentNetworkName,
  Reconciler,
  type ReconcileRequest,
  validateReconcileRequest,
} from "../src/agent/reconciler.ts";

const request: ReconcileRequest = {
  instanceId: "2badd766-fef1-4ce6-b15b-d90afe6a37ab",
  projectId: "a6bc9f77-c9fd-45d3-b340-68b3d1d68dc8",
  environmentId: "d2b20f4c-72f1-48b1-b1c7-e8a2bc2a2c61",
  serviceId: "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8",
  revisionId: "b3f3e7b5-412e-4be3-bc3b-15ccb96288a4",
  image: "busybox:1.36",
  desired: "running",
};

type Container = {
  id: string;
  labels: Record<string, string>;
  image: string;
  running: boolean;
  status: "created" | "running" | "exited";
  startedAt?: string;
  exitCode?: number;
  health?: "starting" | "healthy" | "unhealthy";
  networkAliases?: string[];
  job?: boolean;
};

class FakeDocker implements DockerTransport {
  readonly calls: Array<{ method: string; path: string; body: unknown }> = [];
  readonly buffers: Array<{ method: string; path: string; body: Buffer; contentType?: string }> = [];
  readonly containers = new Map<string, Container>();
  readonly networks = new Map<string, Record<string, string>>();
  readonly volumes = new Map<string, Record<string, string>>();
  imagePresent = true;
  conflictOnCreate = false;
  ingressProbeFailures = 0;
  failRevisionId: string | null = null;
  preDeployExitCode: number | null = 0;
  createdExitCode: number | undefined;
  private nextId = 1;
  private nextExecId = 1;
  private readonly execExitCodes = new Map<string, number>();

  async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<DockerResponse> {
    this.calls.push({ method, path, body });
    if (path === "/_ping") return { status: 200, body: "OK" };
    if (path.startsWith("/containers/json")) {
      if (
        decodeURIComponent(path).includes("com.docker.compose.service=ingress")
      ) {
        return {
          status: 200,
          body: [{
            Id: "ingress-1",
            Labels: {
              "com.docker.compose.service": "ingress",
              "com.docker.compose.project": "test-project",
            },
          }],
        };
      }
      return {
        status: 200,
        body: [...this.containers.values()].map((container) => ({
          Id: container.id,
          Labels: container.labels,
          Image: container.image,
          State: container.status,
        })),
      };
    }
    if (path.startsWith("/images/")) {
      return this.imagePresent
        ? {
          status: 200,
          body: {
            Id: "image-1",
            RepoDigests: [
              "busybox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            ],
          },
        }
        : { status: 404, body: { message: "No such image" } };
    }
    if (path.startsWith("/networks/") && method === "GET") {
      const name = decodeURIComponent(path.slice("/networks/".length));
      const labels = this.networks.get(name);
      return labels
        ? { status: 200, body: { Labels: labels } }
        : { status: 404, body: { message: "not found" } };
    }
    if (path.startsWith("/volumes/") && method === "GET") {
      const name = decodeURIComponent(path.slice("/volumes/".length));
      const labels = this.volumes.get(name);
      return labels ? { status: 200, body: { Name: name, Labels: labels } } : { status: 404, body: { message: "not found" } };
    }
    if (path === "/volumes/create" && method === "POST") {
      const value = body as { Name: string; Labels: Record<string, string> };
      if (this.volumes.has(value.Name)) return { status: 409, body: { message: "already exists" } };
      this.volumes.set(value.Name, value.Labels);
      return { status: 201, body: { Name: value.Name } };
    }
    if (path === "/networks/create" && method === "POST") {
      const value = body as {
        Name: string;
        Labels: Record<string, string>;
        Internal: boolean;
      };
      if (this.networks.has(value.Name)) {
        return { status: 409, body: { message: "already exists" } };
      }
      assert.equal(value.Internal, false);
      this.networks.set(value.Name, value.Labels);
      return { status: 201, body: { Id: value.Name } };
    }
    if (path.includes("/connect") && method === "POST") {
      return { status: 200, body: {} };
    }
    if (path.startsWith("/containers/create") && method === "POST") {
      if (this.conflictOnCreate) {
        return { status: 409, body: { message: "name conflict" } };
      }
      const value = body as {
        Image: string;
        Entrypoint?: string[];
        Labels: Record<string, string>;
        HostConfig: { NetworkMode: string; RestartPolicy?: { Name?: string } };
        NetworkingConfig?: { EndpointsConfig?: Record<string, { Aliases?: string[] }> };
      };
      const id = `container-${this.nextId++}`;
      const health =
        value.Labels["io.knotplane.revision-id"] === this.failRevisionId
          ? "unhealthy"
          : undefined;
      this.containers.set(id, {
        id,
        image: value.Image,
        labels: value.Labels,
        running: false,
        status: "created",
        health,
        networkAliases: Object.values(value.NetworkingConfig?.EndpointsConfig ?? {})[0]?.Aliases,
        job: Array.isArray(value.Entrypoint) && value.Labels["io.knotplane.pre-deploy"] !== "true",
      });
      return { status: 201, body: { Id: id } };
    }
    const removeMatch = path.match(/^\/containers\/([^/?]+)\?force=true(?:&v=true)?$/);
    if (removeMatch && method === "DELETE") {
      this.containers.delete(decodeURIComponent(removeMatch[1]));
      return { status: 204, body: "" };
    }
    if (path === "/containers/ingress-1/exec" && method === "POST") {
      const execId = `exec-${this.nextExecId++}`;
      this.execExitCodes.set(execId, this.ingressProbeFailures-- > 0 ? 1 : 0);
      return { status: 201, body: { Id: execId } };
    }
    const execMatch = path.match(/^\/exec\/([^/]+)\/(start|json)$/);
    if (execMatch) {
      if (execMatch[2] === "start") return { status: 200, body: "" };
      return {
        status: 200,
        body: { ExitCode: this.execExitCodes.get(execMatch[1]) ?? 1 },
      };
    }
    const match = path.match(/^\/containers\/([^/]+)\/(json|start|stop)/);
    if (match) {
      const container = this.containers.get(decodeURIComponent(match[1]));
      if (!container) return { status: 404, body: { message: "not found" } };
      if (match[2] === "json") {
        return {
          status: 200,
          body: {
            Id: container.id,
            Config: { Image: container.image, Labels: container.labels },
            State: {
              Running: container.running,
              Status: container.status,
              ...(container.startedAt ? { StartedAt: container.startedAt } : {}),
              ...(container.exitCode === undefined ? (container.status === "created" && this.createdExitCode !== undefined ? { ExitCode: this.createdExitCode } : {}) : { ExitCode: container.exitCode }),
              ...(container.health
                ? { Health: { Status: container.health } }
                : {}),
            },
            NetworkSettings: { Networks: { [environmentNetworkName(request.environmentId)]: { Aliases: container.networkAliases } } },
          },
        };
      }
      if (match[2] === "start") {
        if (container.running) return { status: 304, body: {} };
        if ((container.labels["io.knotplane.pre-deploy"] === "true" && this.preDeployExitCode !== null) || container.job) {
          container.running = false;
          container.status = "exited";
          container.startedAt = "2026-12-16T00:00:00.000000000Z";
          container.exitCode = container.job ? 0 : this.preDeployExitCode!;
          return { status: 204, body: "" };
        }
        container.running = true;
        container.status = "running";
        container.startedAt = "2026-12-16T00:00:00.000000000Z";
        return { status: 204, body: "" };
      }
      if (!container.running) return { status: 304, body: {} };
      container.running = false;
      container.status = "exited";
      container.exitCode ??= 143;
      return { status: 204, body: "" };
    }
    return { status: 500, body: { message: `Unhandled ${method} ${path}` } };
  }

  async requestBuffer(method: string, path: string, body?: unknown, contentType?: string): Promise<{ status: number; body: Buffer }> {
    this.buffers.push({ method, path, body: Buffer.isBuffer(body) ? body : Buffer.alloc(0), contentType });
    return { status: 200, body: Buffer.from('{"stream":"done"}\n') };
  }
}

test("reconciles a locally available image without exposing ports or mounts", async () => {
  const docker = new FakeDocker();
  const result = await new Reconciler(docker).reconcile(request);

  assert.equal(result.containerId, "container-1");
  assert.equal(result.state, "running");
  const create = docker.calls.find((call) =>
    call.path.startsWith("/containers/create")
  );
  assert.ok(create);
  if (!create) throw new Error("Expected container creation request");
  assert.deepEqual(create.body, {
    Image: "busybox:1.36",
    Labels: {
      "io.knotplane.managed": "true",
      "io.knotplane.instance-id": request.instanceId,
      "io.knotplane.project-id": request.projectId,
      "io.knotplane.environment-id": request.environmentId,
      "io.knotplane.service-id": request.serviceId,
      "io.knotplane.revision-id": request.revisionId,
      "io.knotplane.image-id": "image-1",
      "io.knotplane.image-digest":
        "busybox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
    HostConfig: { NetworkMode: `knotplane-env-${request.environmentId}` },
    NetworkingConfig: {
      EndpointsConfig: { [`knotplane-env-${request.environmentId}`]: {} },
    },
  });
});

test("publishes an explicitly selected IPv4 host port without a Traefik route", async () => {
  const docker = new FakeDocker();
  await new Reconciler(docker).reconcile({
    ...request,
    kind: "web",
    port: 3000,
    domains: [],
    exposure: { kind: "direct", hostPort: 4312, bindAddress: "192.168.1.20" },
  });
  const create = docker.calls.find((call) => call.path.startsWith("/containers/create"));
  assert.ok(create);
  const payload = create!.body as { ExposedPorts?: Record<string, unknown>; HostConfig?: { PortBindings?: Record<string, Array<{ HostIp: string; HostPort: string }>> } };
  assert.deepEqual(payload.ExposedPorts, { "3000/tcp": {} });
  assert.deepEqual(payload.HostConfig?.PortBindings, { "3000/tcp": [{ HostIp: "192.168.1.20", HostPort: "4312" }] });
  assert.equal(docker.calls.some((call) => call.path.includes("/routes")), false);
});

test("maintains one Cloudflare connector without persisting its token in Docker labels", async () => {
  const docker = new FakeDocker();
  const tunnel = { tunnelId: "2badd766-fef1-4ce6-b15b-d90afe6a37ab", token: "connector-secret" };
  const previousImage = process.env.KNOTPLANE_CLOUDFLARED_IMAGE;
  const previousOriginDirectory = process.env.KNOTPLANE_TUNNEL_ORIGIN_DIRECTORY;
  const previousCaDirectory = process.env.KNOTPLANE_TUNNEL_CA_DIRECTORY;
  const previousCaKeyDirectory = process.env.KNOTPLANE_TUNNEL_CA_KEY_DIRECTORY;
  const certificateDirectory = mkdtempSync(join(tmpdir(), "knotplane-tunnel-origin-"));
  process.env.KNOTPLANE_CLOUDFLARED_IMAGE = `cloudflare/cloudflared@sha256:${"a".repeat(64)}`;
  process.env.KNOTPLANE_TUNNEL_ORIGIN_DIRECTORY = join(certificateDirectory, "origin");
  process.env.KNOTPLANE_TUNNEL_CA_DIRECTORY = join(certificateDirectory, "ca");
  process.env.KNOTPLANE_TUNNEL_CA_KEY_DIRECTORY = join(certificateDirectory, "ca-key");
  try {
    const reconciler = new Reconciler(docker);
    await reconciler.ensureCloudflareConnector(tunnel);
    await reconciler.ensureCloudflareConnector(tunnel);
    const creates = docker.calls.filter((call) => call.path.startsWith("/containers/create"));
    assert.equal(creates.length, 1);
    const labels = (creates[0]?.body as { Labels: Record<string, string> }).Labels;
    assert.equal(labels["io.knotplane.cloudflared"], "true");
    assert.equal(labels["io.knotplane.cloudflared-origin-tls"], "v1");
    assert.equal(Object.values(labels).includes("connector-secret"), false);
    const payload = creates[0]?.body as { HostConfig: { Mounts?: Array<{ Source: string; Target: string; ReadOnly: boolean }> } };
    assert.deepEqual(payload.HostConfig.Mounts, [{ Type: "volume", Source: "knotplane_tunnel-ca", Target: "/etc/cloudflared/tunnel-ca", ReadOnly: true }]);
    const authority = JSON.parse(readFileSync(join(certificateDirectory, "ca-key", "current.json"), "utf8")) as { certificate: string };
    writeFileSync(join(certificateDirectory, "ca", authority.certificate), "invalid certificate\n");
    await reconciler.ensureCloudflareConnector(tunnel);
    assert.equal(docker.calls.filter((call) => call.path.startsWith("/containers/create")).length, 3, "a rotated CA restarts cloudflared for the transition and the retired CA bundle");
    assert.equal(docker.calls.some((call) => call.method === "DELETE" && call.path.includes("container-1")), true);
  } finally {
    if (previousImage === undefined) delete process.env.KNOTPLANE_CLOUDFLARED_IMAGE;
    else process.env.KNOTPLANE_CLOUDFLARED_IMAGE = previousImage;
    if (previousOriginDirectory === undefined) delete process.env.KNOTPLANE_TUNNEL_ORIGIN_DIRECTORY;
    else process.env.KNOTPLANE_TUNNEL_ORIGIN_DIRECTORY = previousOriginDirectory;
    if (previousCaDirectory === undefined) delete process.env.KNOTPLANE_TUNNEL_CA_DIRECTORY;
    else process.env.KNOTPLANE_TUNNEL_CA_DIRECTORY = previousCaDirectory;
    if (previousCaKeyDirectory === undefined) delete process.env.KNOTPLANE_TUNNEL_CA_KEY_DIRECTORY;
    else process.env.KNOTPLANE_TUNNEL_CA_KEY_DIRECTORY = previousCaKeyDirectory;
    rmSync(certificateDirectory, { recursive: true, force: true });
  }
});

test("shares one connector creation across concurrent Cloudflare requests", async () => {
  const docker = new FakeDocker();
  const previousImage = process.env.KNOTPLANE_CLOUDFLARED_IMAGE;
  const previousOriginDirectory = process.env.KNOTPLANE_TUNNEL_ORIGIN_DIRECTORY;
  const previousCaDirectory = process.env.KNOTPLANE_TUNNEL_CA_DIRECTORY;
  const previousCaKeyDirectory = process.env.KNOTPLANE_TUNNEL_CA_KEY_DIRECTORY;
  const certificateDirectory = mkdtempSync(join(tmpdir(), "knotplane-tunnel-concurrent-"));
  process.env.KNOTPLANE_CLOUDFLARED_IMAGE = `cloudflare/cloudflared@sha256:${"a".repeat(64)}`;
  process.env.KNOTPLANE_TUNNEL_ORIGIN_DIRECTORY = join(certificateDirectory, "origin");
  process.env.KNOTPLANE_TUNNEL_CA_DIRECTORY = join(certificateDirectory, "ca");
  process.env.KNOTPLANE_TUNNEL_CA_KEY_DIRECTORY = join(certificateDirectory, "ca-key");
  try {
    const reconciler = new Reconciler(docker);
    await Promise.all([
      reconciler.ensureCloudflareConnector({ tunnelId: "2badd766-fef1-4ce6-b15b-d90afe6a37ab", token: "connector-secret" }),
      reconciler.ensureCloudflareConnector({ tunnelId: "2badd766-fef1-4ce6-b15b-d90afe6a37ab", token: "connector-secret" }),
    ]);
    assert.equal(docker.calls.filter((call) => call.path.startsWith("/containers/create")).length, 1);
  } finally {
    if (previousImage === undefined) delete process.env.KNOTPLANE_CLOUDFLARED_IMAGE; else process.env.KNOTPLANE_CLOUDFLARED_IMAGE = previousImage;
    if (previousOriginDirectory === undefined) delete process.env.KNOTPLANE_TUNNEL_ORIGIN_DIRECTORY; else process.env.KNOTPLANE_TUNNEL_ORIGIN_DIRECTORY = previousOriginDirectory;
    if (previousCaDirectory === undefined) delete process.env.KNOTPLANE_TUNNEL_CA_DIRECTORY; else process.env.KNOTPLANE_TUNNEL_CA_DIRECTORY = previousCaDirectory;
    if (previousCaKeyDirectory === undefined) delete process.env.KNOTPLANE_TUNNEL_CA_KEY_DIRECTORY; else process.env.KNOTPLANE_TUNNEL_CA_KEY_DIRECTORY = previousCaKeyDirectory;
    rmSync(certificateDirectory, { recursive: true, force: true });
  }
});

test("direct exposure removes a stale Traefik route and releases the prior revision port first", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-direct-route-"));
  try {
    writeFileSync(join(directory, `service-${request.serviceId}.yml`), "stale route\n");
    const docker = new FakeDocker();
    const reconciler = new Reconciler(docker, directory);
    const first = { ...request, kind: "web" as const, port: 3000, domains: [], exposure: { kind: "direct" as const, hostPort: 4312, bindAddress: "127.0.0.1" } };
    await reconciler.reconcile(first);
    const second = { ...first, revisionId: "c9ad69e5-5609-4d29-a462-31436b2b9e2f" };
    await reconciler.reconcile(second);
    assert.equal(existsSync(join(directory, `service-${request.serviceId}.yml`)), false);
    const creates = docker.calls.map((call, index) => ({ call, index })).filter(({ call }) => call.path.startsWith("/containers/create"));
    const secondCreate = creates[1]?.index ?? -1;
    const previousStop = docker.calls.findIndex((call) => call.path === "/containers/container-1/stop?t=10");
    assert.ok(previousStop >= 0 && previousStop < secondCreate);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a failed direct cutover restores the prior container and leaves its Traefik route", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-direct-rollback-"));
  try {
    writeFileSync(join(directory, `service-${request.serviceId}.yml`), "prior route\n");
    const docker = new FakeDocker();
    const reconciler = new Reconciler(docker, directory);
    const first = { ...request, kind: "web" as const, port: 3000, domains: [], exposure: { kind: "direct" as const, hostPort: 4312, bindAddress: "127.0.0.1" } };
    await reconciler.reconcile(first);
    // Model an earlier Traefik revision that is being migrated to direct.
    writeFileSync(join(directory, `service-${request.serviceId}.yml`), "prior route\n");
    const failedRevision = "c9ad69e5-5609-4d29-a462-31436b2b9e2f";
    docker.failRevisionId = failedRevision;
    await assert.rejects(reconciler.reconcile({ ...first, revisionId: failedRevision }), /health check failed/);
    assert.equal(existsSync(join(directory, `service-${request.serviceId}.yml`)), true);
    assert.equal(docker.containers.get("container-1")?.running, true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("creates a service-owned named volume once and mounts it into later revisions", async () => {
  const docker = new FakeDocker();
  const reconciler = new Reconciler(docker);
  const volumes = [{ name: "uploads", mountPath: "/var/lib/uploads" }];
  await reconciler.reconcile({ ...request, volumes });
  await reconciler.reconcile({ ...request, revisionId: "c9ad69e5-5609-4d29-a462-31436b2b9e2f", volumes });
  const expected = `knotplane-volume-${request.serviceId.replaceAll("-", "")}-uploads`;
  assert.equal(docker.volumes.size, 1);
  assert.ok(docker.volumes.has(expected));
  const created = docker.calls.filter((call) => call.path.startsWith("/containers/create")).at(-1);
  const mount = (created?.body as { HostConfig?: { Mounts?: Array<unknown> } }).HostConfig?.Mounts?.[0];
  assert.deepEqual(mount, { Type: "volume", Source: expected, Target: "/var/lib/uploads", ReadOnly: false });
  assert.equal(docker.containers.get("container-1")?.running, false, "a prior revision cannot retain a writable volume");
  assert.equal(docker.containers.get("container-2")?.running, true);
});

test("rejects unsafe or ambiguous service volumes before contacting Docker", () => {
  for (const volumes of [
    [{ name: "data", mountPath: "/" }],
    [{ name: "data", mountPath: "/tmp//data" }],
    [{ name: "data", mountPath: "/tmp/data" }, { name: "data", mountPath: "/tmp/other" }],
    [{ name: "data", mountPath: "/tmp/data" }, { name: "other", mountPath: "/tmp/data" }],
  ]) assert.throws(() => validateReconcileRequest({ ...request, volumes }), /volumes/);
});

test("runs a job once and retains its terminal container for logs", async () => {
  const docker = new FakeDocker();
  const result = await new Reconciler(docker).reconcile({
    ...request,
    kind: "job",
    command: ["node", "scripts/seed.mjs"],
  });
  assert.deepEqual(result, {
    containerId: "container-1", state: "stopped", image: "busybox:1.36",
    imageDigest: "busybox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  });
  const created = docker.calls.find((call) => call.path.startsWith("/containers/create"));
  assert.deepEqual((created?.body as { Entrypoint?: string[] }).Entrypoint, ["node", "scripts/seed.mjs"]);
  assert.deepEqual((created?.body as { HostConfig?: { RestartPolicy?: { Name?: string } } }).HostConfig?.RestartPolicy, { Name: "no" });
  const repeats = await new Reconciler(docker).reconcile({
    ...request, kind: "job", command: ["node", "scripts/seed.mjs"],
  });
  assert.equal(repeats.containerId, "container-1");
  assert.equal(docker.calls.filter((call) => call.path.startsWith("/containers/create")).length, 1);
});

test("a created Job with Docker's default ExitCode zero is started once, while an old ambiguous Job fails closed", async () => {
  const docker = new FakeDocker();
  docker.createdExitCode = 0;
  const reconciler = new Reconciler(docker);
  await reconciler.reconcile({ ...request, kind: "job", command: ["node", "seed.mjs"] });
  assert.equal(docker.calls.filter((call) => call.path === "/containers/container-1/start").length, 1, "created ExitCode=0 must not be treated as completion");
  await reconciler.reconcile({ ...request, kind: "job", command: ["node", "seed.mjs"] });
  assert.equal(docker.calls.filter((call) => call.path === "/containers/container-1/start").length, 1, "a completed revision is never run twice");

  const legacy = docker.containers.get("container-1")!;
  legacy.status = "created";
  legacy.running = false;
  legacy.startedAt = undefined;
  legacy.exitCode = undefined;
  delete legacy.labels["io.knotplane.job-state"];
  await assert.rejects(
    reconciler.reconcile({ ...request, kind: "job", command: ["node", "seed.mjs"] }),
    /incompatible Agent/,
  );
  assert.equal(docker.calls.filter((call) => call.path === "/containers/container-1/start").length, 1, "an old pseudo-completed Job cannot execute late after upgrade");
});

test("an exited Job with Docker's zero StartedAt fails closed instead of being accepted as complete", async () => {
  const docker = new FakeDocker();
  const reconciler = new Reconciler(docker);
  await reconciler.reconcile({ ...request, kind: "job", command: ["node", "seed.mjs"] });
  const completed = docker.containers.get("container-1")!;
  completed.running = false;
  completed.status = "exited";
  completed.startedAt = "0001-01-01T00:00:00Z";
  completed.exitCode = 0;

  await assert.rejects(
    reconciler.reconcile({ ...request, kind: "job", command: ["node", "seed.mjs"] }),
    /invalid non-terminal state/,
  );
  assert.equal(docker.calls.filter((call) => call.path === "/containers/container-1/start").length, 1, "a zero-time Job must not be treated as completed or rerun");
});

test("adds a stable private DNS alias for a validated web service", async () => {
  const docker = new FakeDocker();
  const previousProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
  process.env.KNOTPLANE_COMPOSE_PROJECT = "test-project";
  try {
    const result = await new Reconciler(docker).reconcile({
      ...request, kind: "web", port: 3000, domains: [], serviceName: "backend",
    });
    assert.equal(result.privateAlias, true);
  } finally {
    if (previousProject === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT;
    else process.env.KNOTPLANE_COMPOSE_PROJECT = previousProject;
  }
  const created = docker.calls.find((call) => call.path.startsWith("/containers/create"));
  const endpoints = (created?.body as { NetworkingConfig?: { EndpointsConfig?: Record<string, { Aliases?: string[] }> } })
    .NetworkingConfig?.EndpointsConfig;
  assert.ok(endpoints);
  const aliases = Object.values(endpoints)[0].Aliases ?? [];
  assert.ok(aliases.includes("backend.knotplane.internal"));
  assert.throws(() => validateReconcileRequest({ ...request, serviceName: "Backend" }), /lowercase DNS label/);
});

test("adds a private-only DNS alias for an RPC bot without publishing an ingress route", async () => {
  const docker = new FakeDocker();
  const result = await new Reconciler(docker).reconcile({
    ...request,
    kind: "bot",
    serviceName: "cube-bot",
    env: {
      KNOTPLANE_RPC: JSON.stringify({
        environmentId: request.environmentId,
        service: "cube-bot",
        provider: { port: 3001, versions: {}, grants: [], auditKey: "a".repeat(43) },
        bindings: {},
      }),
    },
  });
  assert.equal(result.privateAlias, true);
  const created = docker.calls.find((call) => call.path.startsWith("/containers/create"));
  const endpoints = (created?.body as { NetworkingConfig?: { EndpointsConfig?: Record<string, { Aliases?: string[] }> } })
    .NetworkingConfig?.EndpointsConfig;
  assert.ok(Object.values(endpoints ?? {})[0]?.Aliases?.includes("cube-bot.knotplane.internal"));
  assert.equal(docker.calls.some((call) => call.path.includes("/containers/ingress-1/exec")), false);
});

test("a restart reconcile reuses the verified managed container", async () => {
  const docker = new FakeDocker();
  const reconciler = new Reconciler(docker);
  await reconciler.reconcile(request);
  const firstCreateCount =
    docker.calls.filter((call) => call.path.startsWith("/containers/create"))
      .length;

  const result = await reconciler.reconcile(request);
  assert.equal(result.containerId, "container-1");
  assert.equal(result.state, "running");
  assert.equal(
    docker.calls.filter((call) => call.path.startsWith("/containers/create"))
      .length,
    firstCreateCount,
  );
});

test("a manual restart stops and starts only the current owned container", async () => {
  const docker = new FakeDocker();
  const reconciler = new Reconciler(docker);
  await reconciler.reconcile(request);
  const beforeCreates = docker.calls.filter((call) => call.path.startsWith("/containers/create")).length;
  const result = await reconciler.restart({ ...request, containerId: "container-1" });
  assert.deepEqual(result, { containerId: "container-1", state: "running" });
  assert.equal(docker.containers.get("container-1")?.running, true);
  assert.equal(docker.calls.filter((call) => call.path.startsWith("/containers/container-1/stop")).length, 1);
  assert.equal(docker.calls.filter((call) => call.path === "/containers/container-1/start").length, 2);
  assert.equal(docker.calls.filter((call) => call.path.startsWith("/containers/create")).length, beforeCreates);
  await assert.rejects(
    reconciler.restart({ ...request, containerId: "missing" }),
    /no longer the current managed revision/,
  );
});

test("concurrent retries share one service reconciliation", async () => {
  const docker = new FakeDocker();
  const reconciler = new Reconciler(docker);
  const first = reconciler.reconcile(request);
  const second = reconciler.reconcile(request);

  assert.equal(first, second);
  await first;
  assert.equal(
    docker.calls.filter((call) => call.path.startsWith("/containers/create"))
      .length,
    1,
  );
});

test("stopping keeps the managed container for later recovery", async () => {
  const docker = new FakeDocker();
  const reconciler = new Reconciler(docker);
  await reconciler.reconcile(request);

  const result = await reconciler.reconcile({ ...request, desired: "stopped" });
  assert.deepEqual(result, { containerId: "container-1", state: "stopped" });
  assert.equal(docker.containers.get("container-1")?.running, false);
});

test("a desired-state revision may stop its service's prior container revision", async () => {
  const docker = new FakeDocker();
  const reconciler = new Reconciler(docker);
  await reconciler.reconcile(request);

  const result = await reconciler.reconcile({
    ...request,
    desired: "stopped",
    revisionId: "c9ad69e5-5609-4d29-a462-31436b2b9e2f",
  });
  assert.deepEqual(result, { containerId: "container-1", state: "stopped" });
});

test("refuses a conflicting Docker network and never creates an unmanaged container", async () => {
  const docker = new FakeDocker();
  docker.networks.set(`knotplane-env-${request.environmentId}`, {
    "io.knotplane.managed": "false",
  });

  await assert.rejects(
    new Reconciler(docker).reconcile(request),
    /conflicting ownership labels/,
  );
  assert.equal(docker.containers.size, 0);
});

test("does not pull an unavailable image", async () => {
  const docker = new FakeDocker();
  docker.imagePresent = false;

  await assert.rejects(
    new Reconciler(docker).reconcile(request),
    /No such image/,
  );
  assert.equal(
    docker.calls.some((call) => call.path.includes("/images/create")),
    false,
  );
});

test("rejects dangerous request values before contacting Docker", () => {
  assert.throws(
    () => validateReconcileRequest({ ...request, image: "busybox; rm -rf /" }),
    /local Docker image reference/,
  );
  assert.throws(
    () => validateReconcileRequest({ ...request, serviceId: "not-a-uuid" }),
    /serviceId must be a UUID/,
  );
  for (
    const url of [
      "git@github.com:acme/demo.git",
      "https://github.com/acme/demo",
      "https://github.com:8443/acme/demo.git",
      "https://owner:token@github.com/acme/demo.git",
      "https://github.com/acme/demo.git?ref=main",
      "https://github.com/acme/demo.git#main",
    ]
  ) {
    assert.throws(
      () =>
        validateReconcileRequest({
          ...request,
          image: undefined,
          source: { kind: "git", url },
          kind: "bot",
        }),
      /public HTTPS Git URL/,
    );
  }
  assert.throws(
    () =>
      validateReconcileRequest({
        ...request,
        image: undefined,
        source: {
          kind: "git",
          url: "https://github.com/acme/demo.git",
          ref: "bad ref",
        },
        kind: "bot",
      }),
    /ref contains unsupported characters/,
  );
  assert.throws(
    () =>
      validateReconcileRequest({
        ...request,
        image: undefined,
        source: {
          kind: "git",
          url: "https://github.com/acme/demo.git",
          subdirectory: "../outside",
        },
        kind: "bot",
      }),
    /subdirectory must stay inside the repository/,
  );
  assert.throws(
    () =>
      validateReconcileRequest({
        ...request,
        source: { kind: "image", image: "busybox:1.36" },
      }),
    /source or a legacy image/,
  );
  const archive = { id: "c9ad69e5-5609-4d29-a462-31436b2b9e2f", sha256: "a".repeat(64) };
  assert.throws(
    () => validateReconcileRequest({ ...request, githubArchive: archive }),
    /requires a Git source pinned to a full commit SHA/,
  );
  assert.throws(
    () => validateReconcileRequest({
      ...request, image: undefined,
      source: { kind: "git", url: "https://github.com/acme/demo.git", ref: "main" },
      kind: "bot", githubArchive: archive,
    }),
    /requires a Git source pinned to a full commit SHA/,
  );
  assert.deepEqual(validateReconcileRequest({
    ...request, image: undefined,
    source: { kind: "git", url: "https://github.com/acme/demo.git", ref: "a".repeat(40) },
    kind: "bot", githubArchive: archive,
  }).githubArchive, archive);
  assert.deepEqual(
    validateReconcileRequest({
      ...request,
      image: undefined,
      source: {
        kind: "git",
        url: "https://github.com/acme/demo.git",
        ref: "main",
        subdirectory: "apps/worker/",
      },
      kind: "bot",
    }).source,
    {
      kind: "git",
      url: "https://github.com/acme/demo.git",
      ref: "main",
      subdirectory: "apps/worker",
    },
  );
});

test("web readiness retries ingress TCP probes until the application accepts connections", async () => {
  const docker = new FakeDocker();
  docker.ingressProbeFailures = 2;
  const previousProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
  process.env.KNOTPLANE_COMPOSE_PROJECT = "test-project";
  try {
    const result = await new Reconciler(docker).reconcile({
      ...request,
      image: undefined,
      source: { kind: "image", image: "busybox:1.36" },
      kind: "web",
      port: 3000,
      domains: [],
    });
    assert.equal(result.state, "running");
    assert.equal(
      docker.calls.filter((call) => call.path === "/containers/ingress-1/exec")
        .length,
      3,
    );
  } finally {
    if (previousProject === undefined) {
      delete process.env.KNOTPLANE_COMPOSE_PROJECT;
    } else process.env.KNOTPLANE_COMPOSE_PROJECT = previousProject;
  }
});

test("a failed bot revision stops its candidate and restores the prior bot", async () => {
  const docker = new FakeDocker();
  const reconciler = new Reconciler(docker);
  await reconciler.reconcile(request);
  const failedRevision = "c9ad69e5-5609-4d29-a462-31436b2b9e2f";
  docker.failRevisionId = failedRevision;

  await assert.rejects(
    reconciler.reconcile({ ...request, revisionId: failedRevision }),
    /health check failed/,
  );
  assert.equal(docker.containers.get("container-1")?.running, true);
  assert.equal(docker.containers.get("container-2")?.running, false);
});

test("a failed health check leaves an already-running applied revision in place", async () => {
  const docker = new FakeDocker();
  const reconciler = new Reconciler(docker);
  await reconciler.reconcile(request);
  const applied = docker.containers.get("container-1");
  if (!applied) throw new Error("Expected initial service container");
  applied.health = "unhealthy";

  await assert.rejects(reconciler.reconcile(request), /health check failed/);
  assert.equal(applied.running, true);
});

function temporaryStateDirectory(): string {
  return mkdtempSync(join(tmpdir(), "knotplane-pre-deploy-"));
}

test("runs a pre-deploy argv once with the immutable image before creating its service", async () => {
  const docker = new FakeDocker();
  const directory = temporaryStateDirectory();
  try {
    const reconciler = new Reconciler(docker, ".routes", directory, 0);
    const result = await reconciler.reconcile({
      ...request,
      env: { CHECK_URL: "http://db.knotplane.internal:5432" },
      preDeploy: ["/app/check", "--read-only"],
    });
    assert.equal(result.containerId, "container-2");
    const creates = docker.calls.filter((call) => call.path.startsWith("/containers/create"));
    assert.equal(creates.length, 2);
    assert.deepEqual(creates[0].body, {
      Image: "image-1",
      Entrypoint: ["/app/check", "--read-only"],
      Cmd: [],
      Env: ["CHECK_URL=http://db.knotplane.internal:5432"],
      Labels: {
        "io.knotplane.managed": "true",
        "io.knotplane.instance-id": request.instanceId,
        "io.knotplane.project-id": request.projectId,
        "io.knotplane.environment-id": request.environmentId,
        "io.knotplane.service-id": request.serviceId,
        "io.knotplane.revision-id": request.revisionId,
        "io.knotplane.image-id": "image-1",
        "io.knotplane.pre-deploy": "true",
      },
      HostConfig: {
        NetworkMode: `knotplane-env-${request.environmentId}`,
        RestartPolicy: { Name: "no" },
      },
      NetworkingConfig: {
        EndpointsConfig: { [`knotplane-env-${request.environmentId}`]: {} },
      },
    });
    assert.equal(docker.containers.has("container-1"), false, "the command container is removed");

    await reconciler.reconcile({ ...request, preDeploy: ["/app/check", "--read-only"] });
    assert.equal(
      docker.calls.filter((call) => call.path.startsWith("/containers/create")).length,
      2,
      "the successful pre-deploy command is not rerun for this revision",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed or interrupted pre-deploy preserves the previously running revision and fails closed", async () => {
  const docker = new FakeDocker();
  const directory = temporaryStateDirectory();
  try {
    const reconciler = new Reconciler(docker, ".routes", directory, 0);
    await reconciler.reconcile(request);
    docker.preDeployExitCode = 1;
    const nextRevision = "c9ad69e5-5609-4d29-a462-31436b2b9e2f";
    await assert.rejects(
      reconciler.reconcile({ ...request, revisionId: nextRevision, preDeploy: ["/app/check"] }),
      /Pre-deploy did not complete safely/,
    );
    assert.equal(docker.containers.get("container-1")?.running, true);
    assert.equal(docker.containers.size, 1, "failed pre-deploy cannot create a candidate service");
    const createsAfterFailure = docker.calls.filter((call) => call.path.startsWith("/containers/create")).length;
    await assert.rejects(
      reconciler.reconcile({ ...request, revisionId: nextRevision, preDeploy: ["/app/check"] }),
      /Pre-deploy did not complete safely/,
    );
    assert.equal(
      docker.calls.filter((call) => call.path.startsWith("/containers/create")).length,
      createsAfterFailure,
      "a failed command is never implicitly retried",
    );

    docker.preDeployExitCode = null;
    const timedOutRevision = "e2e9bb18-a1ec-49c2-b9da-bc53a83b7af9";
    await assert.rejects(
      reconciler.reconcile({ ...request, revisionId: timedOutRevision, preDeploy: ["/app/check"] }),
      /Pre-deploy did not complete safely/,
    );
    assert.equal(docker.containers.get("container-1")?.running, true);
    assert.equal(docker.containers.size, 1, "timed-out commands are removed before a service can start");

    const interruptedRevision = "d342bb18-a1ec-49c2-b9da-bc53a83b7af9";
    const markerDirectory = join(directory, "pre-deploy");
    await import("node:fs/promises").then(({ mkdir, writeFile }) => Promise.all([
      mkdir(markerDirectory, { recursive: true }),
      writeFile(
        join(markerDirectory, `${request.instanceId}-${request.serviceId}-${interruptedRevision}.json`),
        JSON.stringify({ status: "running", instanceId: request.instanceId, serviceId: request.serviceId, revisionId: interruptedRevision }),
      ),
    ]));
    docker.containers.set("abandoned-pre-deploy", {
      id: "abandoned-pre-deploy",
      image: "image-1",
      running: true,
      status: "running",
      startedAt: "2026-12-16T00:00:00.000000000Z",
      labels: {
        "io.knotplane.managed": "true",
        "io.knotplane.pre-deploy": "true",
        "io.knotplane.instance-id": request.instanceId,
        "io.knotplane.project-id": request.projectId,
        "io.knotplane.environment-id": request.environmentId,
        "io.knotplane.service-id": request.serviceId,
        "io.knotplane.revision-id": interruptedRevision,
      },
    });
    await assert.rejects(
      reconciler.reconcile({ ...request, revisionId: interruptedRevision, preDeploy: ["/app/check"] }),
      /Pre-deploy did not complete safely/,
    );
    assert.equal(docker.containers.get("container-1")?.running, true);
    assert.equal(docker.containers.has("abandoned-pre-deploy"), false, "only the exact owned abandoned job is cleaned");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects unsafe pre-deploy command shapes before it can contact Docker", () => {
  for (const preDeploy of [[], ["   "], ["ok\nno"], ["ok", "\u0000"], Array.from({ length: 65 }, () => "x")]) {
    assert.throws(
      () => validateReconcileRequest({ ...request, preDeploy }),
      /preDeploy/,
    );
  }
  assert.deepEqual(
    validateReconcileRequest({ ...request, preDeploy: ["/app/check", "--read-only"] }).preDeploy,
    ["/app/check", "--read-only"],
  );
});

test("builds a full-SHA GitHub App source only from the staged archive", async () => {
  const stateDirectory = temporaryStateDirectory();
  const archiveDirectory = join(stateDirectory, "github-builds");
  const id = "e9ad69e5-5609-4d29-a462-31436b2b9e2f";
  const archive = gzipSync(tarContext([
    { name: "repository-a/", type: "5" },
    { name: "repository-a/Dockerfile", body: "FROM scratch\n" },
  ]));
  mkdirSync(archiveDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(join(archiveDirectory, `${id}.tar.gz`), archive, { mode: 0o600 });
  const docker = new FakeDocker();
  try {
    await new Reconciler(docker, ".routes", stateDirectory, 0, archiveDirectory).reconcile({
      ...request,
      image: undefined,
      source: { kind: "git", url: "https://github.com/acme/private.git", ref: "a".repeat(40) },
      kind: "bot",
      githubArchive: { id, sha256: createHash("sha256").update(archive).digest("hex") },
    });
    assert.equal(docker.buffers.length, 1);
    assert.equal(docker.buffers[0]?.contentType, "application/x-tar");
    assert.equal(docker.buffers[0]?.path.includes("remote="), false);
  } finally { rmSync(stateDirectory, { recursive: true, force: true }); }
});

function tarContext(entries: Array<{ name: string; body?: string; type?: string }>): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? "");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, "utf8");
    const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, "0") + "\0";
    header.write(octal(0o644, 8), 100, "ascii");
    header.write(octal(body.length, 12), 124, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = (entry.type ?? "0").charCodeAt(0);
    header.write("ustar", 257, "ascii");
    header.write(octal(header.reduce((sum, byte) => sum + byte, 0), 8), 148, "ascii");
    chunks.push(header, body);
    const padding = (512 - (body.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}
