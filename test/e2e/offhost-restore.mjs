#!/usr/bin/env node
/** Restores the encrypted source envelope on a separate host into a new DB. */
import assert from "node:assert/strict";
import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ResourceReconciler } from "../../src/agent/resources.ts";
import { UnixDockerTransport } from "../../src/agent/docker.ts";

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const artifact = requiredPath("KNOTPLANE_OFFHOST_ARTIFACT");
const key = drillKey();
const temporary = await fs.mkdtemp("/tmp/knotplane-offhost-destination-");
const backupDirectory = resolve(temporary, "backups");
const offsiteDirectory = resolve(temporary, "offsite");
const agentDirectory = resolve(temporary, "agent");
const targetId = randomUUID();
let target = null;
let containerId = null;

function required(name) {
  const value = process.env[name];
  if (!value || value.length > 512 || /[\r\n]/.test(value)) throw new Error(`${name} is required`);
  return value;
}
function requiredPath(name) {
  const value = required(name);
  if (!value.startsWith("/") || value.includes("\0")) throw new Error(`${name} must be an absolute path`);
  return value;
}
function drillKey() {
  const value = required("KNOTPLANE_DRILL_KEY");
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error("KNOTPLANE_DRILL_KEY must be exactly 64 hexadecimal characters");
  return Buffer.from(value, "hex");
}
function token(prefix) {
  const length = prefix === "db_" ? 15 : prefix === "app_" ? 16 : 64;
  return `${prefix}${randomBytes(32).toString("hex")}`.slice(0, length);
}
async function command(file, args, options = {}) {
  try {
    return (await execFileAsync(file, args, { cwd: root, timeout: 120_000, maxBuffer: 1024 * 1024, ...options })).stdout;
  } catch {
    throw new Error("Isolated Docker operation failed");
  }
}
async function hostMarker() {
  try {
    const bootId = await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8");
    return createHash("sha256").update(bootId.trim()).digest("hex");
  } catch {
    if (process.env.KNOTPLANE_OFFHOST_ALLOW_SAME_HOST === "1") return "local-same-host";
    throw new Error("This drill requires a Linux hosted runner");
  }
}
function open(value) {
  const end = value.indexOf(10);
  if (end < 2) throw new Error("Recovery artifact header is invalid");
  const header = JSON.parse(value.subarray(0, end).toString("utf8"));
  if (header.magic !== "KNOTPLANE_OFFHOST_DRILL_V1" || typeof header.iv !== "string" || typeof header.tag !== "string") throw new Error("Recovery artifact is invalid");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
  decipher.setAAD(Buffer.from("Knotplane off-host recovery drill v1", "utf8"));
  decipher.setAuthTag(Buffer.from(header.tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(value.subarray(end + 1)), decipher.final()]).toString("utf8"));
}
async function query(container, resource, keyName) {
  if (!/^[a-z0-9-]{1,128}$/.test(keyName)) throw new Error("Fixture key is invalid");
  const sql = `SELECT value FROM knotplane_offhost_drill WHERE key = '${keyName}'`;
  const output = await command("docker", ["exec", "-e", `PGPASSWORD=${resource.credentials.applicationPassword}`, container, "psql", "-At", "-v", "ON_ERROR_STOP=1", "-U", resource.credentials.applicationUser, "-d", resource.credentials.database, "-c", sql]);
  return output.trim();
}
async function cleanup() {
  if (containerId) await command("docker", ["rm", "-f", containerId]).catch(() => undefined);
  if (target) {
    await command("docker", ["volume", "rm", "-f", `knotplane-resource-${target.resourceId}`]).catch(() => undefined);
    await command("docker", ["network", "rm", `knotplane-env-${target.environmentId}`]).catch(() => undefined);
  }
  await fs.rm(temporary, { recursive: true, force: true });
}

try {
  const bundle = open(await fs.readFile(artifact));
  const sameHostAllowed = process.env.KNOTPLANE_OFFHOST_ALLOW_SAME_HOST === "1";
  if (bundle.version !== 1 || (!sameHostAllowed && bundle.sourceHostMarker === await hostMarker()) || !/^[a-f0-9-]{36}$/i.test(bundle.backupId) || !/^[a-f0-9]{64}$/i.test(bundle.checksum))
    throw new Error("Recovery artifact does not describe a distinct source host");
  if (!bundle.source || !/^[a-f0-9-]{36}$/i.test(bundle.source.instanceId) || !/^[a-f0-9-]{36}$/i.test(bundle.source.projectId) || !/^[a-f0-9-]{36}$/i.test(bundle.source.sourceResourceId))
    throw new Error("Recovery artifact source metadata is invalid");
  if (!bundle.snapshot || typeof bundle.snapshot.key !== "string" || typeof bundle.snapshot.value !== "string" || typeof bundle.snapshot.absentKey !== "string")
    throw new Error("Recovery artifact snapshot metadata is invalid");
  const archive = Buffer.from(bundle.archive, "base64");
  const archiveKey = Buffer.from(bundle.archiveKey, "base64");
  if (archive.length < 1 || archiveKey.length !== 32 || createHash("sha256").update(archive).digest("hex") !== bundle.checksum)
    throw new Error("Recovery artifact integrity check failed");
  await fs.mkdir(offsiteDirectory, { recursive: true, mode: 0o700 });
  await fs.mkdir(agentDirectory, { recursive: true, mode: 0o700 });
  await fs.writeFile(resolve(offsiteDirectory, `${bundle.backupId}.kpgb`), archive, { mode: 0o600 });
  await fs.writeFile(resolve(agentDirectory, "postgres-backup.key"), archiveKey, { mode: 0o600 });
  target = {
    instanceId: bundle.source.instanceId, projectId: bundle.source.projectId, environmentId: randomUUID(), resourceId: targetId, revisionId: randomUUID(), name: "recovery-target", type: "postgresql", desired: "running",
    credentials: { adminPassword: token("a"), applicationUser: token("app_"), applicationPassword: token("p"), database: token("db_") },
  };
  const originalOffsite = process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY;
  process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY = offsiteDirectory;
  try {
    const reconciler = new ResourceReconciler(new UnixDockerTransport("/var/run/docker.sock"), { dataDirectory: agentDirectory, backupDirectory });
    const reconciled = await reconciler.reconcile(target);
    assert.ok(reconciled.containerId, "destination resource did not start");
    containerId = reconciled.containerId;
    const restored = await reconciler.restorePostgres({ resource: target, containerId, backupId: bundle.backupId, sourceResourceId: bundle.source.sourceResourceId, checksum: bundle.checksum });
    assert.equal(restored.checksum, bundle.checksum, "destination restore checksum differs");
  } finally {
    if (originalOffsite === undefined) delete process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY;
    else process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY = originalOffsite;
  }
  assert.equal(await query(containerId, target, bundle.snapshot.key), bundle.snapshot.value, "snapshot row is missing after restore");
  assert.equal(await query(containerId, target, bundle.snapshot.absentKey), "", "post-backup source row was restored");
  process.stdout.write(`Off-host restore verified: checksum ${bundle.checksum.slice(0, 12)}…\n`);
} finally {
  await cleanup();
}
