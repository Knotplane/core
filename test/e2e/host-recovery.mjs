#!/usr/bin/env node
/** Opt-in same-Docker cold-host drill. It only removes UUID-labelled fixture volumes after export. */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { promisify } from "node:util";
const run = promisify(execFile); const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Set KNOTPLANE_E2E=1 to run the host recovery drill");
const image = process.env.KNOTPLANE_HOST_RECOVERY_HELPER_IMAGE ?? "node:24.15.0-bookworm-slim";
const largeBytes = process.env.KNOTPLANE_HOST_RECOVERY_LARGE_BYTES === undefined ? 0 : Number(process.env.KNOTPLANE_HOST_RECOVERY_LARGE_BYTES);
if (!Number.isSafeInteger(largeBytes) || largeBytes < 0 || largeBytes > 2 * 1024 * 1024 * 1024) throw new Error("KNOTPLANE_HOST_RECOVERY_LARGE_BYTES must be an integer from 0 to 2 GiB");
const source = `hostsource${Date.now().toString(36)}`; const target = `hostrestore${Date.now().toString(36)}`; const instanceId = randomUUID(); const marker = `wal-${instanceId}`; const directory = await mkdtemp(join(tmpdir(), "knotplane-host-recovery-")); const key = join(directory, "key"); const archive = join(directory, "host.kphr"); const reexport = join(directory, "reexport.kphr");
const volumes = ["knotplane-data", "knotplane-agent", "knotplane-routes", "knotplane-certificates", "knotplane-backups"].map((role) => `${source}_${role}`); const managed = `knotplane-volume-${instanceId.replaceAll("-", "")}-state`; volumes.push(managed);
async function docker(args) { return run("docker", args, { cwd: root, timeout: 120_000, maxBuffer: 1024 * 1024 }); }
try {
  await docker(["image", "inspect", image]);
  await writeFile(key, randomBytes(32), { mode: 0o600 }); await chmod(key, 0o600);
  for (const role of ["knotplane-data", "knotplane-agent", "knotplane-routes", "knotplane-certificates", "knotplane-backups"]) await docker(["volume", "create", "--label", `com.docker.compose.project=${source}`, "--label", `com.docker.compose.volume=${role}`, `${source}_${role}`]);
  await docker(["volume", "create", "--label", "io.knotplane.managed=true", "--label", `io.knotplane.instance-id=${instanceId}`, "--label", "io.knotplane.project-id=00000000-0000-4000-8000-000000000001", "--label", "io.knotplane.environment-id=00000000-0000-4000-8000-000000000002", "--label", "io.knotplane.service-id=00000000-0000-4000-8000-000000000003", "--label", "io.knotplane.volume-name=state", managed]);
  await docker(["run", "--rm", "-v", `${source}_knotplane-data:/data`, "-v", `${directory}:/snapshot`, image, "node", "-e", `const fs=require('node:fs');const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/snapshot/fixture.sqlite');db.exec('PRAGMA journal_mode=WAL;CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT NOT NULL)');db.prepare('INSERT INTO settings VALUES (?,?)').run('instance_id','${instanceId}');db.prepare('INSERT INTO settings VALUES (?,?)').run('wal_marker','${marker}');for(const suffix of ['','-wal','-shm'])fs.copyFileSync('/snapshot/fixture.sqlite'+suffix,'/data/control.sqlite'+suffix);db.close()`]);
  await docker(["run", "--rm", "-v", `${source}_knotplane-data:/data:ro`, image, "sh", "-ec", "test -s /data/control.sqlite-wal"]);
  await docker(["run", "--rm", "-v", `${source}_knotplane-data:/data:ro`, image, "sh", "-ec", `cp /data/control.sqlite /tmp/no-wal.sqlite; node -e \"const {DatabaseSync}=require('node:sqlite');try{const db=new DatabaseSync('/tmp/no-wal.sqlite',{readOnly:true});const row=db.prepare(\\\"SELECT value FROM settings WHERE key='wal_marker'\\\").get();process.exit(row?1:0)}catch{process.exit(0)}\"`]);
  await docker(["run", "--rm", "-v", `${managed}:/data`, image, "sh", "-ec", "printf app-state >/data/value"]);
  let largeDigest = null;
  if (largeBytes) { await docker(["run", "--rm", "-v", `${managed}:/data`, image, "sh", "-ec", `head -c ${largeBytes} /dev/zero >/data/large.bin`]); const hash = createHash("sha256"); const block = Buffer.alloc(1024 * 1024); for (let offset = 0; offset < largeBytes; offset += block.length) hash.update(block.subarray(0, Math.min(block.length, largeBytes - offset))); largeDigest = hash.digest("hex"); }
  await run("node", ["scripts/host-recovery.mjs", "export", "--project", source, "--instance-id", instanceId, "--output", archive, "--key-file", key, "--helper-image", image], { cwd: root, timeout: 120_000 });
  for (const volume of volumes) await docker(["volume", "rm", volume]);
  await run("node", ["scripts/host-recovery.mjs", "import", "--target-project", target, "--input", archive, "--key-file", key, "--helper-image", image], { cwd: root, timeout: 120_000 });
  await docker(["run", "--rm", "-v", `${target}_knotplane-data:/source:ro`, "-v", `${directory}:/out`, image, "sh", "-ec", "for f in /source/control.sqlite /source/control.sqlite-wal /source/control.sqlite-shm /source/control.sqlite-journal; do [ -f \"$f\" ] && cp \"$f\" /out/; done; true"]);
  const control = await docker(["run", "--rm", "-v", `${directory}:/data`, image, "node", "-e", "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/data/control.sqlite',{readOnly:true});process.stdout.write(db.prepare(\"SELECT value FROM settings WHERE key='instance_id'\").get().value+'|'+db.prepare(\"SELECT value FROM settings WHERE key='wal_marker'\").get().value)"]); const app = await docker(["run", "--rm", "-v", `${managed}:/data:ro`, image, "cat", "/data/value"]); const labels = JSON.parse((await docker(["volume", "inspect", managed])).stdout)[0].Labels; const systemLabels = JSON.parse((await docker(["volume", "inspect", `${target}_knotplane-data`])).stdout)[0].Labels;
  const restoredLarge = largeDigest ? (await docker(["run", "--rm", "-v", `${managed}:/data:ro`, image, "sha256sum", "/data/large.bin"])).stdout.split(/\s+/)[0] : null;
  assert.equal(control.stdout, `${instanceId}|${marker}`); assert.equal(app.stdout, "app-state"); assert.equal(restoredLarge, largeDigest); assert.equal(labels["io.knotplane.managed"], "true"); assert.equal(labels["io.knotplane.instance-id"], instanceId); assert.equal(systemLabels["com.docker.compose.project"], target); assert.equal(systemLabels["com.docker.compose.volume"], "knotplane-data");
  await run("node", ["scripts/host-recovery.mjs", "export", "--project", target, "--instance-id", instanceId, "--output", reexport, "--key-file", key, "--helper-image", image], { cwd: root, timeout: 120_000 });
  assert.ok((await readFile(reexport)).length > 0); process.stdout.write("Knotplane encrypted cold-host recovery drill passed.\n");
} finally { for (const volume of [...volumes, ...["knotplane-data", "knotplane-agent", "knotplane-routes", "knotplane-certificates", "knotplane-backups"].map((role) => `${target}_${role}`)]) await docker(["volume", "rm", "-f", volume]).catch(() => undefined); await rm(directory, { recursive: true, force: true }); }
