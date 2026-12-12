import assert from "node:assert/strict";
import test from "node:test";
import { executePitr } from "../src/agent/pitr.ts";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";

const source = {
  instanceId: "2badd766-fef1-4ce6-b15b-d90afe6a37ab",
  projectId: "a6bc9f77-c9fd-45d3-b340-68b3d1b68dc8",
  environmentId: "d2b20f4c-72f1-48b1-b1c7-e8a2bc2a2c61",
  resourceId: "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8",
  revisionId: "b3f3e7b5-412e-4be3-bc3b-15ccb96288a4",
  name: "source-db", type: "postgresql", desired: "running", pitrEnabled: true, containerId: "source",
  credentials: { adminPassword: "A12345678901234567890123", applicationUser: "app_cc641b9ad1b1", applicationPassword: "B12345678901234567890123", database: "db_cc641b9ad1b1" },
};
const target = {
  ...source,
  environmentId: "d0b20f4c-72f1-48b1-b1c7-e8a2bc2a2c61",
  resourceId: "dc641b9a-d1b1-4ec5-9f7c-5b63e5422af8",
  revisionId: "d3f3e7b5-412e-4be3-bc3b-15ccb96288a4",
  name: "target-db", containerId: "target",
  credentials: { adminPassword: "C12345678901234567890123", applicationUser: "app_dc641b9ad1b1", applicationPassword: "D12345678901234567890123", database: "db_dc641b9ad1b1" },
  pitrEnabled: false,
};

function labels(resource: typeof source) {
  return {
    "io.knotplane.managed": "true", "io.knotplane.kind": "resource", "io.knotplane.resource-type": "postgresql",
    "io.knotplane.instance-id": resource.instanceId, "io.knotplane.resource-id": resource.resourceId,
  };
}

function frame(value: string): Buffer {
  const body = Buffer.from(value); const header = Buffer.alloc(8); header[0] = 1; header.writeUInt32BE(body.length, 4); return Buffer.concat([header, body]);
}

class Docker implements DockerTransport {
  calls: Array<{ method: string; path: string; body?: unknown }> = [];
  private next = 0;
  private readonly helpers = new Map<string, Record<string, unknown>>();
  private archivePolls = 0;
  private readonly commands = new Map<string, string[]>();
  async request(method: string, path: string, body?: unknown): Promise<DockerResponse> {
    this.calls.push({ method, path, body });
    if (method === "GET" && path.startsWith("/images/")) return { status: 200, body: {} };
    if (method === "GET" && path.startsWith("/containers/") && path.endsWith("/json")) {
      const raw = path.split("/")[2]!;
      if (raw === "source" || raw === "target") return { status: 200, body: { Id: raw, State: { Running: true }, Config: { Image: "postgres:16-alpine", Labels: labels(raw === "source" ? source : target) } } };
      if (this.helpers.get(raw)?.Entrypoint) return { status: 200, body: { State: { Running: true, ExitCode: 0 } } };
      return { status: 200, body: { State: { Running: false, ExitCode: 0 } } };
    }
    if (method === "GET" && path.startsWith("/volumes/")) return { status: 404, body: { message: "missing" } };
    if (method === "POST" && path === "/volumes/create") return { status: 201, body: {} };
    if (method === "POST" && path.startsWith("/containers/create")) {
      const id = `helper-${++this.next}`;
      this.helpers.set(id, body as Record<string, unknown>);
      return { status: 201, body: { Id: id } };
    }
    if (method === "POST" && path.endsWith("/exec")) {
      const id = `exec-${++this.next}`;
      this.commands.set(id, (body as { Cmd?: string[] }).Cmd ?? []);
      return { status: 201, body: { Id: id } };
    }
    if (method === "GET" && path.startsWith("/exec/")) return { status: 200, body: { ExitCode: 0 } };
    return { status: 204, body: {} };
  }
  async requestBuffer(method: string, path: string, body?: unknown): Promise<{ status: number; body: Buffer }> {
    this.calls.push({ method, path, body });
    if (path.includes("/archive")) return { status: 200, body: Buffer.alloc(0) };
    if (path.includes("/exec/") && path.endsWith("/start")) {
      const id = path.split("/")[2]!;
      const command = this.commands.get(id)?.join(" ") ?? "";
      if (command.includes("pg_walfile_name")) return { status: 200, body: frame("000000010000000000000001\n") };
      if (command.includes("last_archived_wal")) {
        this.archivePolls += 1;
        return { status: 200, body: frame("000000010000000000000001\n") };
      }
      if (command.includes("pg_is_in_recovery")) return { status: 200, body: frame("f\n") };
      if (command.includes("pg_dump")) return { status: 200, body: frame("PGDMP\n") };
      return { status: 200, body: frame("0\n") };
    }
    return { status: 200, body: Buffer.alloc(0) };
  }
}

test("PITR baseline uses an owned helper, a dedicated private volume, and PG16 pg_basebackup", async () => {
  const docker = new Docker();
  const baselineId = "e3f3e7b5-412e-4be3-bc3b-15ccb96288a4";
  const result = await executePitr(docker, "pitr-create-baseline", { source, baselineId }) as { status: string };
  assert.equal(result.status, "succeeded");
  const helpers = docker.calls.filter((call) => call.path.startsWith("/containers/create"));
  const init = helpers[0]!.body as Record<string, unknown>;
  const helper = helpers[1]!.body as Record<string, unknown>;
  assert.match(JSON.stringify(init.Cmd), /chown 70:70 \/pitr/);
  assert.equal(helper.Image, "postgres:16-alpine");
  assert.equal((helper.HostConfig as Record<string, unknown>).NetworkMode, `container:${source.containerId}`);
  assert.equal(helper.User, "70:70");
  assert.match(JSON.stringify(helper.Cmd), /pg_basebackup/);
  assert.match(JSON.stringify(helper.HostConfig), /knotplane-resource-/);
  assert.equal(JSON.stringify(helper).includes(source.credentials.applicationPassword), false);
});

test("PITR rejects source overwrite and recovery helpers have no network", async () => {
  const docker = new Docker();
  const baselineId = "e3f3e7b5-412e-4be3-bc3b-15ccb96288a4";
  const restoreId = "f3f3e7b5-412e-4be3-bc3b-15ccb96288a4";
  await executePitr(docker, "pitr-restore", { source, target, baselineId, restoreId, targetTime: new Date().toISOString() });
  const helper = docker.calls.find((call) => call.path.startsWith("/containers/create"))!.body as Record<string, unknown>;
  assert.equal((helper.HostConfig as Record<string, unknown>).NetworkMode, "none");
  assert.deepEqual(helper.Entrypoint, ["sh", "-ec"]);
  assert.match(JSON.stringify(helper.Cmd), /recovery_target_time/);
  await assert.rejects(() => executePitr(docker, "pitr-restore", { source, target: { ...source }, baselineId, restoreId, targetTime: new Date().toISOString() }), /fresh resource/);
});
