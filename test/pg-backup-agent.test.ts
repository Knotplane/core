import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ResourceReconciler,
  validatePostgresBackupRequest,
  type ManagedResourceRequest,
} from "../src/agent/resources.ts";
import { PreviewResourceCleanup } from "../src/agent/preview-resource-cleanup.ts";
import { decodeDockerStdoutStream } from "../src/agent/docker.ts";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";

const source: ManagedResourceRequest = {
  instanceId: "2badd766-fef1-4ce6-b15b-d90afe6a37ab",
  projectId: "a6bc9f77-c9fd-45d3-b340-68b3d1d68dc8",
  environmentId: "d2b20f4c-72f1-48b1-b1c7-e8a2bc2a2c61",
  resourceId: "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8",
  revisionId: "b3f3e7b5-412e-4be3-bc3b-15ccb96288a4",
  name: "source-db",
  type: "postgresql",
  desired: "running",
  credentials: {
    adminPassword: "A12345678901234567890123",
    applicationUser: "app_cc641b9ad1b1",
    applicationPassword: "B12345678901234567890123",
    database: "db_cc641b9ad1b1",
  },
};
const target: ManagedResourceRequest = {
  ...source,
  environmentId: "d0b20f4c-72f1-48b1-b1c7-e8a2bc2a2c61",
  resourceId: "dc641b9a-d1b1-4ec5-9f7c-5b63e5422af8",
  revisionId: "d3f3e7b5-412e-4be3-bc3b-15ccb96288a4",
  name: "restore-db",
  credentials: {
    adminPassword: "C12345678901234567890123",
    applicationUser: "app_dc641b9ad1b1",
    applicationPassword: "D12345678901234567890123",
    database: "db_dc641b9ad1b1",
  },
};
const backupId = "e3f3e7b5-412e-4be3-bc3b-15ccb96288a4";

function labels(request: ManagedResourceRequest): Record<string, string> {
  return {
    "io.knotplane.managed": "true",
    "io.knotplane.kind": "resource",
    "io.knotplane.resource-type": "postgresql",
    "io.knotplane.instance-id": request.instanceId,
    "io.knotplane.project-id": request.projectId,
    "io.knotplane.environment-id": request.environmentId,
    "io.knotplane.resource-id": request.resourceId,
    "io.knotplane.revision-id": request.revisionId,
  };
}

function frame(value: Buffer, stream = 1): Buffer {
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(value.length, 4);
  return Buffer.concat([header, value]);
}

class FakeDocker implements DockerTransport {
  readonly calls: Array<{ method: string; path: string; body: unknown }> = [];
  readonly archiveBodies: Buffer[] = [];
  private readonly containerLabels = new Map([["source", labels(source)], ["target", labels(target)]]);
  private readonly commands = new Map<string, string[]>();
  private nextExec = 0;
  databaseIsEmpty = true;
  dumpStream: Buffer | null = null;
  lastMaximumBytes: number | undefined;
  async request(method: string, requestPath: string, body?: unknown): Promise<DockerResponse> {
    this.calls.push({ method, path: requestPath, body });
    if (requestPath.startsWith("/containers/json?")) {
      return { status: 200, body: requestPath.includes(source.resourceId) ? [{ Id: "source", Labels: this.containerLabels.get("source") }] : [] };
    }
    if (method === "GET" && requestPath.startsWith("/volumes/knotplane-resource-")) return { status: 200, body: { Labels: this.containerLabels.get("source") } };
    if ((method === "POST" && requestPath.startsWith("/containers/source/stop")) ||
      (method === "DELETE" && (requestPath.startsWith("/containers/source?") || requestPath.startsWith("/volumes/knotplane-resource-")))) return { status: 204, body: {} };
    const inspect = requestPath.match(/^\/containers\/([^/]+)\/json$/);
    if (inspect) return { status: 200, body: { Id: inspect[1], Config: { Image: "postgres:16-alpine", Labels: this.containerLabels.get(inspect[1]) }, State: { Running: true, Health: { Status: "healthy" } } } };
    const create = requestPath.match(/^\/containers\/([^/]+)\/exec$/);
    if (create) {
      const id = `exec-${++this.nextExec}`;
      this.commands.set(id, (body as { Cmd: string[] }).Cmd);
      return { status: 201, body: { Id: id } };
    }
    if (/^\/exec\/exec-\d+\/json$/.test(requestPath)) return { status: 200, body: { ExitCode: 0 } };
    return { status: 500, body: { message: `unexpected ${method} ${requestPath}` } };
  }
  async requestBuffer(method: string, requestPath: string, body?: unknown, _contentType?: string, maximumBytes?: number): Promise<{ status: number; body: Buffer }> {
    this.calls.push({ method, path: requestPath, body });
    if (requestPath.includes("/archive")) {
      assert.ok(Buffer.isBuffer(body));
      this.archiveBodies.push(body);
      return { status: 200, body: Buffer.alloc(0) };
    }
    const id = requestPath.match(/^\/exec\/(exec-\d+)\/start$/)?.[1];
    if (!id) return { status: 500, body: Buffer.alloc(0) };
    const command = this.commands.get(id) ?? [];
    if (command[0] === "pg_dump") {
      this.lastMaximumBytes = maximumBytes;
      return { status: 200, body: this.dumpStream ?? Buffer.concat([frame(Buffer.from("PGDMP\u0001private row\n", "utf8")), frame(Buffer.from("untrusted stderr", "utf8"), 2)]) };
    }
    if (command[0] === "psql") return { status: 200, body: frame(Buffer.from(this.databaseIsEmpty ? "0\n" : "1\n")) };
    if (command[0] === "pg_restore" || command[0] === "rm") return { status: 200, body: Buffer.alloc(0) };
    return { status: 200, body: frame(Buffer.alloc(0)) };
  }
}

test("preview cleanup removes only the exact owned resource containers and named volume", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "knotplane-pg-cleanup-"));
  const docker = new FakeDocker();
  try {
    const cleanup = new PreviewResourceCleanup(docker, path.join(directory, "backups"));
    await cleanup.destroyResource({ ...source, desired: "stopped" });
    const deleted = docker.calls.filter((call) => call.method === "DELETE").map((call) => call.path);
    assert.ok(deleted.some((path) => path.startsWith("/containers/source?")));
    assert.ok(deleted.includes(`/volumes/knotplane-resource-${source.resourceId}`));
    assert.equal(deleted.some((path) => path.includes(target.resourceId)), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("encrypts a PostgreSQL dump outside the source volume with private key material", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "knotplane-pg-backup-"));
  const docker = new FakeDocker();
  try {
    const reconciler = new ResourceReconciler(docker, { dataDirectory: path.join(directory, "keys"), backupDirectory: path.join(directory, "backups"), backupLimit: 1024 * 1024 });
    const result = await reconciler.backupPostgres({ resource: source, containerId: "source", backupId, sourceResourceId: source.resourceId });
    assert.equal(result.checksum.length, 64);
    const encrypted = await readFile(path.join(directory, "backups", `${backupId}.kpgb`));
    assert.equal(encrypted.includes(Buffer.from("private row")), false);
    assert.equal((await stat(path.join(directory, "keys", "postgres-backup.key"))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(directory, "backups", `${backupId}.kpgb`))).mode & 0o777, 0o600);
    const dump = docker.calls.find((call) => (call.body as { Cmd?: string[] })?.Cmd?.[0] === "pg_dump");
    assert.deepEqual((dump?.body as { Cmd: string[] }).Cmd.slice(0, 4), ["pg_dump", "--format=custom", "--no-owner", "--no-acl"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("allows practical Docker framing overhead but limits decoded stdout exactly", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "knotplane-pg-backup-"));
  const docker = new FakeDocker();
  try {
    const maximum = 1024 * 1024;
    const payload = Buffer.alloc(maximum, 0x61);
    docker.dumpStream = Buffer.concat(Array.from({ length: 1024 }, (_, index) => frame(payload.subarray(index * 1024, (index + 1) * 1024))));
    const reconciler = new ResourceReconciler(docker, { dataDirectory: path.join(directory, "keys"), backupDirectory: path.join(directory, "backups"), backupLimit: maximum });
    await reconciler.backupPostgres({ resource: source, containerId: "source", backupId, sourceResourceId: source.resourceId });
    assert.ok((docker.lastMaximumBytes ?? 0) > maximum + 4096, "framing budget must exceed the old raw limit");
    docker.dumpStream = Buffer.concat([frame(Buffer.alloc(maximum + 1, 0x62))]);
    await assert.rejects(() => reconciler.backupPostgres({ resource: source, containerId: "source", backupId: "f3f3e7b5-412e-4be3-bc3b-15ccb96288a4", sourceResourceId: source.resourceId }), /size limit/);
    docker.dumpStream = Buffer.from([1, 0, 0, 0, 0, 0, 0, 4, 0x61]);
    await assert.rejects(() => reconciler.backupPostgres({ resource: source, containerId: "source", backupId: "a3f3e7b5-412e-4be3-bc3b-15ccb96288a4", sourceResourceId: source.resourceId }), /malformed/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("strict Docker stdout decoding permits an empty successful exec but rejects partial frames", () => {
  assert.deepEqual(decodeDockerStdoutStream(Buffer.alloc(0), true), Buffer.alloc(0));
  for (let length = 1; length < 8; length += 1)
    assert.throws(() => decodeDockerStdoutStream(Buffer.alloc(length), true), /malformed/);
  assert.throws(() => decodeDockerStdoutStream(Buffer.from([1, 0, 0, 0, 0, 0, 0, 4, 0x61]), true), /malformed/);
});

test("restores only a verified encrypted backup into a fresh distinct resource", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "knotplane-pg-backup-"));
  const docker = new FakeDocker();
  try {
    const reconciler = new ResourceReconciler(docker, { dataDirectory: path.join(directory, "keys"), backupDirectory: path.join(directory, "backups"), backupLimit: 1024 * 1024 });
    const saved = await reconciler.backupPostgres({ resource: source, containerId: "source", backupId, sourceResourceId: source.resourceId });
    const restored = await reconciler.restorePostgres({ resource: target, containerId: "target", backupId, sourceResourceId: source.resourceId, checksum: saved.checksum });
    assert.equal(restored.checksum, saved.checksum);
    assert.equal(docker.archiveBodies.length, 1);
    assert.equal(docker.archiveBodies[0].includes(Buffer.from("private row")), true);
    assert.equal(docker.archiveBodies[0].includes(Buffer.from("untrusted stderr")), false);
    const restore = docker.calls.find((call) => (call.body as { Cmd?: string[] })?.Cmd?.[0] === "pg_restore");
    assert.deepEqual((restore?.body as { Cmd: string[] }).Cmd.slice(0, 5), ["pg_restore", "--no-owner", "--no-acl", "--single-transaction", "--exit-on-error"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("restores a verified encrypted archive copied back from configured offsite storage", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "knotplane-pg-backup-"));
  const original = process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY;
  const docker = new FakeDocker();
  try {
    const backups = path.join(directory, "backups");
    const offsite = path.join(directory, "offsite");
    const reconciler = new ResourceReconciler(docker, { dataDirectory: path.join(directory, "keys"), backupDirectory: backups, backupLimit: 1024 * 1024 });
    const saved = await reconciler.backupPostgres({ resource: source, containerId: "source", backupId, sourceResourceId: source.resourceId });
    const encrypted = await readFile(path.join(backups, `${backupId}.kpgb`));
    await mkdir(offsite, { mode: 0o700 }); await chmod(offsite, 0o700);
    await writeFile(path.join(offsite, `${backupId}.kpgb`), encrypted, { mode: 0o600 });
    await rm(path.join(backups, `${backupId}.kpgb`));
    process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY = offsite;
    const restored = await reconciler.restorePostgres({ resource: target, containerId: "target", backupId, sourceResourceId: source.resourceId, checksum: saved.checksum });
    assert.equal(restored.checksum, saved.checksum);
    assert.deepEqual(await readFile(path.join(backups, `${backupId}.kpgb`)), encrypted);
  } finally {
    if (original === undefined) delete process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY; else process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY = original;
    await rm(directory, { recursive: true, force: true });
  }
});

test("refuses tampered backups, a non-empty target, source overwrite, and foreign containers", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "knotplane-pg-backup-"));
  const docker = new FakeDocker();
  try {
    const reconciler = new ResourceReconciler(docker, { dataDirectory: path.join(directory, "keys"), backupDirectory: path.join(directory, "backups"), backupLimit: 1024 * 1024 });
    const saved = await reconciler.backupPostgres({ resource: source, containerId: "source", backupId, sourceResourceId: source.resourceId });
    docker.databaseIsEmpty = false;
    await assert.rejects(() => reconciler.restorePostgres({ resource: target, containerId: "target", backupId, sourceResourceId: source.resourceId, checksum: saved.checksum }), /not empty/);
    docker.databaseIsEmpty = true;
    await writeFile(path.join(directory, "backups", `${backupId}.kpgb`), "tampered", { mode: 0o600 });
    await assert.rejects(() => reconciler.restorePostgres({ resource: target, containerId: "target", backupId, sourceResourceId: source.resourceId, checksum: saved.checksum }), /checksum/);
    assert.throws(() => validatePostgresBackupRequest({ resource: source, containerId: "source", backupId, sourceResourceId: source.resourceId, checksum: saved.checksum }, "restore"), /cannot restore over/);
    await assert.rejects(() => reconciler.backupPostgres({ resource: source, containerId: "target", backupId: "f3f3e7b5-412e-4be3-bc3b-15ccb96288a4", sourceResourceId: source.resourceId }), /ownership labels/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("never replaces an encrypted backup or silently creates a missing restore key", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "knotplane-pg-backup-"));
  const docker = new FakeDocker();
  try {
    const reconciler = new ResourceReconciler(docker, { dataDirectory: path.join(directory, "keys"), backupDirectory: path.join(directory, "backups"), backupLimit: 1024 * 1024 });
    const saved = await reconciler.backupPostgres({ resource: source, containerId: "source", backupId, sourceResourceId: source.resourceId });
    await assert.rejects(() => reconciler.backupPostgres({ resource: source, containerId: "source", backupId, sourceResourceId: source.resourceId }), /already exists/);
    await rm(path.join(directory, "keys", "postgres-backup.key"));
    await assert.rejects(() => reconciler.restorePostgres({ resource: target, containerId: "target", backupId, sourceResourceId: source.resourceId, checksum: saved.checksum }), /key is unavailable/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
