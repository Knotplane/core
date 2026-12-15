#!/usr/bin/env node
/**
 * Source half of the manual off-host recovery drill. It deliberately uses a
 * fresh Docker resource, writes only generated fixture rows, and exports one
 * authenticated encrypted envelope. The envelope holds an already encrypted
 * .kpgb archive and the test-only archive key needed on a different host.
 */
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ResourceReconciler } from "../../src/agent/resources.ts";
import { UnixDockerTransport } from "../../src/agent/docker.ts";
import { execute as recovery } from "../../src/agent/recovery.ts";

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const artifact = requiredPath("KNOTPLANE_OFFHOST_ARTIFACT");
const key = drillKey();
const runId = randomUUID();
const temporary = await fs.mkdtemp("/tmp/knotplane-offhost-source-");
const backupDirectory = resolve(temporary, "backups");
const offsiteDirectory = resolve(temporary, "offsite");
const agentDirectory = resolve(temporary, "agent");
const resourceId = randomUUID();
const source = resource({ resourceId, environmentId: randomUUID(), projectId: randomUUID(), instanceId: randomUUID() });
const snapshotKey = `snapshot-${runId}`;
const laterKey = `later-${runId}`;
const snapshotValue = `offhost-${randomBytes(18).toString("hex")}`;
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
function resource({ resourceId: id, environmentId, projectId, instanceId }) {
  return {
    instanceId, projectId, environmentId, resourceId: id, revisionId: randomUUID(), name: "recovery-source", type: "postgresql", desired: "running",
    credentials: { adminPassword: token("a"), applicationUser: token("app_"), applicationPassword: token("p"), database: token("db_") },
  };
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

async function writeRow(container, keyName, value) {
  if (!/^[a-z0-9-]{1,128}$/.test(keyName) || !/^[a-z0-9-]{1,128}$/.test(value)) throw new Error("Fixture values are invalid");
  const sql = `CREATE TABLE IF NOT EXISTS knotplane_offhost_drill (key text PRIMARY KEY, value text NOT NULL); INSERT INTO knotplane_offhost_drill(key,value) VALUES ('${keyName}', '${value}') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`;
  await command("docker", ["exec", "-e", `PGPASSWORD=${source.credentials.applicationPassword}`, container, "psql", "-v", "ON_ERROR_STOP=1", "-U", source.credentials.applicationUser, "-d", source.credentials.database, "-c", sql]);
}

function seal(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("Knotplane off-host recovery drill v1", "utf8"));
  const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
  const header = Buffer.from(JSON.stringify({ magic: "KNOTPLANE_OFFHOST_DRILL_V1", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") }) + "\n", "utf8");
  return Buffer.concat([header, ciphertext]);
}

async function cleanup() {
  if (containerId) await command("docker", ["rm", "-f", containerId]).catch(() => undefined);
  await command("docker", ["volume", "rm", "-f", `knotplane-resource-${resourceId}`]).catch(() => undefined);
  await command("docker", ["network", "rm", `knotplane-env-${source.environmentId}`]).catch(() => undefined);
  await fs.rm(temporary, { recursive: true, force: true });
}

try {
  await fs.mkdir(dirname(artifact), { recursive: true, mode: 0o700 });
  await fs.mkdir(backupDirectory, { recursive: true, mode: 0o700 });
  await fs.mkdir(offsiteDirectory, { recursive: true, mode: 0o700 });
  const reconciler = new ResourceReconciler(new UnixDockerTransport("/var/run/docker.sock"), { dataDirectory: agentDirectory, backupDirectory });
  const reconciled = await reconciler.reconcile(source);
  assert.ok(reconciled.containerId, "source resource did not start");
  containerId = reconciled.containerId;
  await writeRow(containerId, snapshotKey, snapshotValue);
  const backupId = randomUUID();
  const saved = await reconciler.backupPostgres({ resource: source, containerId, backupId, sourceResourceId: source.resourceId });
  await writeRow(containerId, laterKey, `later-${randomBytes(18).toString("hex")}`);
  const originalOffsite = process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY;
  const originalBackupDirectory = process.env.KNOTPLANE_BACKUP_DIRECTORY;
  process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY = offsiteDirectory;
  process.env.KNOTPLANE_BACKUP_DIRECTORY = backupDirectory;
  try {
    const copied = await recovery(new UnixDockerTransport("/var/run/docker.sock"), "offsite-copy", { backupId, checksum: saved.checksum });
    assert.equal(copied.copied, true, "offsite copy did not complete");
  } finally {
    if (originalOffsite === undefined) delete process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY;
    else process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY = originalOffsite;
    if (originalBackupDirectory === undefined) delete process.env.KNOTPLANE_BACKUP_DIRECTORY;
    else process.env.KNOTPLANE_BACKUP_DIRECTORY = originalBackupDirectory;
  }
  const localArchive = resolve(backupDirectory, `${backupId}.kpgb`);
  const offsiteArchive = resolve(offsiteDirectory, `${backupId}.kpgb`);
  const archive = await fs.readFile(offsiteArchive);
  assert.equal(createHash("sha256").update(archive).digest("hex"), saved.checksum, "offsite archive checksum differs");
  await fs.rm(localArchive);
  await assert.rejects(() => fs.access(localArchive), /ENOENT/, "local archive was not removed after offsite copy");
  const archiveKey = await fs.readFile(resolve(agentDirectory, "postgres-backup.key"));
  assert.equal(archiveKey.length, 32, "test backup key is invalid");
  const envelope = {
    version: 1,
    sourceHostMarker: await hostMarker(),
    backupId,
    checksum: saved.checksum,
    source: { instanceId: source.instanceId, projectId: source.projectId, sourceResourceId: source.resourceId },
    snapshot: { key: snapshotKey, value: snapshotValue, absentKey: laterKey },
    archive: archive.toString("base64"),
    archiveKey: archiveKey.toString("base64"),
  };
  await fs.writeFile(artifact, seal(Buffer.from(JSON.stringify(envelope), "utf8")), { mode: 0o600, flag: "wx" });
  await fs.chmod(artifact, 0o600);
  process.stdout.write(`Off-host source backup prepared: checksum ${saved.checksum.slice(0, 12)}…\n`);
} finally {
  await cleanup();
}
