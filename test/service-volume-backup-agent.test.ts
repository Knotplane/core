import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ServiceVolumeBackups, validateVolumeTar } from "../src/agent/service-volume-backups.ts";
import type { DockerTransport } from "../src/agent/docker.ts";

function tar(name: string | null, data = Buffer.alloc(0)): Buffer {
  if (name === null) return Buffer.alloc(1024);
  const header = Buffer.alloc(512); header.write(name, 0, "utf8"); header.write("0000644\0", 100, "ascii");
  header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, "ascii"); header[156] = "0".charCodeAt(0);
  return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512), Buffer.alloc(1024)]);
}
function scope(serviceId: string, environmentId: string, containerId: string) {
  return { instanceId: "11111111-1111-4111-8111-111111111111", projectId: "22222222-2222-4222-8222-222222222222", environmentId, serviceId, volumeName: "state", mountPath: "/var/lib/state", containerId };
}
function labels(input: ReturnType<typeof scope>) {
  return { "io.knotplane.managed": "true", "io.knotplane.instance-id": input.instanceId, "io.knotplane.project-id": input.projectId, "io.knotplane.environment-id": input.environmentId, "io.knotplane.service-id": input.serviceId, "io.knotplane.volume-name": input.volumeName };
}
function containerLabels(input: ReturnType<typeof scope>) {
  const { "io.knotplane.volume-name": _volumeName, ...service } = labels(input);
  return service;
}

test("Agent encrypts a stopped managed Volume archive and restores only into an empty verified target", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-volume-agent-"));
  const source = scope("33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444", "source-container");
  const target = scope("55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666", "target-container");
  const backupId = "77777777-7777-4777-8777-777777777777";
  let written: Buffer | null = null;
  const docker: DockerTransport = {
    request: async (method, requestPath) => {
      if (method === "GET" && requestPath.includes("/json")) {
        const current = requestPath.includes("source-container") ? source : target;
        return { status: 200, body: { Id: current.containerId, State: { Running: false }, Config: { Labels: containerLabels(current) }, Mounts: [{ Type: "volume", Name: `knotplane-volume-${current.serviceId.replaceAll("-", "")}-state`, Destination: current.mountPath }] } };
      }
      if (method === "GET" && requestPath.startsWith("/volumes/")) {
        const current = requestPath.includes(source.serviceId.replaceAll("-", "")) ? source : target;
        return { status: 200, body: { Labels: labels(current) } };
      }
      return { status: 404, body: { message: "unexpected" } };
    },
    requestBuffer: async (method, requestPath, body) => {
      if (method === "GET" && requestPath.includes("source-container")) return { status: 200, body: tar("note.txt", Buffer.from("safe data")) };
      if (method === "GET" && requestPath.includes("target-container")) return { status: 200, body: tar(null) };
      if (method === "PUT" && requestPath.includes("target-container")) { written = Buffer.from(body as Buffer); return { status: 200, body: Buffer.alloc(0) }; }
      return { status: 404, body: Buffer.alloc(0) };
    },
  };
  try {
    const backups = new ServiceVolumeBackups(docker, { dataDirectory: directory, backupDirectory: join(directory, "backups"), backupLimit: 1024 * 1024 });
    const backup = await backups.backup({ backupId, source });
    assert.equal(backup.bytes > 100, true); assert.match(backup.checksum, /^[a-f0-9]{64}$/);
    assert.deepEqual(await backups.verify({ backupId, checksum: backup.checksum, source }), { verified: true, bytes: backup.bytes, checksum: backup.checksum });
    const restored = await backups.restore({ backupId, checksum: backup.checksum, source, target });
    assert.equal(restored.checksum, backup.checksum); assert.deepEqual(written, tar("note.txt", Buffer.from("safe data")));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("archive validation rejects traversal and malformed archives", () => {
  const traversal = tar("../escape", Buffer.from("no"));
  assert.throws(() => validateVolumeTar(traversal, 1024 * 1024), /invalid/);
  assert.throws(() => validateVolumeTar(Buffer.alloc(512), 1024 * 1024), /invalid/);
});

test("Agent mirrors only to a pre-existing safe offsite directory and can recover from it after local loss", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-volume-offsite-"));
  const offsite = join(directory, "offsite"); mkdirSync(offsite, { mode: 0o700 });
  const prior = process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY; process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY = offsite;
  const source = scope("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "source-container");
  const target = scope("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "dddddddd-dddd-4ddd-8ddd-dddddddddddd", "target-container");
  const backupId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const docker: DockerTransport = {
    request: async (method, requestPath) => {
      const current = requestPath.includes("source-container") || requestPath.includes(source.serviceId.replaceAll("-", "")) ? source : target;
      if (method === "GET" && requestPath.includes("/json")) return { status: 200, body: { Id: current.containerId, State: { Running: false }, Config: { Labels: containerLabels(current) }, Mounts: [{ Type: "volume", Name: `knotplane-volume-${current.serviceId.replaceAll("-", "")}-state`, Destination: current.mountPath }] } };
      if (method === "GET" && requestPath.startsWith("/volumes/")) return { status: 200, body: { Labels: labels(current) } };
      return { status: 404, body: {} };
    },
    requestBuffer: async (method, requestPath, body) => {
      if (method === "GET" && requestPath.includes("source-container")) return { status: 200, body: tar("value", Buffer.from("offsite")) };
      if (method === "GET") return { status: 200, body: tar(null) };
      if (method === "PUT") { assert.deepEqual(body, tar("value", Buffer.from("offsite"))); return { status: 200, body: Buffer.alloc(0) }; }
      return { status: 404, body: Buffer.alloc(0) };
    },
  };
  try {
    const backups = new ServiceVolumeBackups(docker, { dataDirectory: directory, backupDirectory: join(directory, "local"), backupLimit: 1024 * 1024 });
    const backup = await backups.backup({ backupId, source });
    assert.equal(backup.offsiteCopied, true); assert.ok(existsSync(join(offsite, `${backupId}.kpvb`)));
    rmSync(join(directory, "local", `${backupId}.kpvb`));
    await backups.verify({ backupId, checksum: backup.checksum, source });
    await backups.restore({ backupId, checksum: backup.checksum, source, target });
    await backups.delete({ backupId, checksum: backup.checksum, offsiteCopied: true });
    assert.equal(existsSync(join(offsite, `${backupId}.kpvb`)), false);
  } finally { if (prior === undefined) delete process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY; else process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY = prior; rmSync(directory, { recursive: true, force: true }); }
});
