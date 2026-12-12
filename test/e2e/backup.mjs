#!/usr/bin/env node
/**
 * Opt-in P1B PostgreSQL snapshot check. It creates isolated data only in a
 * dedicated Compose project. The source database is never overwritten.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const fixtureDirectory = resolve(coreDirectory, "test/e2e/fixture");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "300000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
const image = `knotplane-backup-fixture:${runId}`;
let cookie = "";
let stage = "preflight";

class TerminalFailure extends Error {}

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname)) throw new Error("KNOTPLANE_E2E_URL must use loopback");
  if (!/^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(composeProject)) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must be dedicated");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be between 10000 and 600000");
}

async function command(file, args, options = {}) {
  const result = await execFileAsync(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options });
  return result.stdout;
}

async function ownerPassword() {
  const configured = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
  if (!configured) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is required for backup verification");
  const location = isAbsolute(configured) ? configured : resolve(coreDirectory, configured);
  if (relative(coreDirectory, location) === "" || !relative(coreDirectory, location).startsWith("..")) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be outside the repository");
  const details = await fs.lstat(location);
  if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be a regular mode-0600 file");
  const password = await fs.readFile(location, "utf8");
  if (password.length < 12 || password.length > 1024 || /[\r\n]/.test(password)) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE contains an invalid password");
  return password;
}

async function api(path, { method = "GET", body, expect = 200 } = {}) {
  const headers = { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) };
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const payload = (response.headers.get("content-type") ?? "").includes("application/json") ? await response.json() : await response.text();
  if (response.status !== expect) {
    const message = payload && typeof payload === "object" && "error" in payload ? String(payload.error).slice(0, 300) : `HTTP ${response.status}`;
    throw new Error(`${method} /${path.replace(/^\//, "")} returned ${response.status}: ${message}`);
  }
  const match = response.headers.get("set-cookie")?.match(/(?:^|,\s*)kp_session=([^;]+)/);
  if (match) cookie = `kp_session=${match[1]}`;
  return payload;
}

async function apiFailure(path, body, status) {
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  });
  const payload = await response.json();
  assert.equal(response.status, status, `POST /${path} should return ${status}`);
  assert.equal(typeof payload.error, "string", `POST /${path} should return a structured error`);
  assert.equal(JSON.stringify(payload).includes("postgresql://"), false, "failure response must not expose a database URL");
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try { const result = await task(); if (result) return result; }
    catch (error) {
      if (error instanceof TerminalFailure) throw error;
      lastError = error instanceof Error ? error.message : "unknown error";
    }
    await new Promise((done) => setTimeout(done, 750));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

async function waitForResource(id) {
  return waitFor(`resource ${id}`, async () => {
    const resource = (await api("state")).resources.find((item) => item.id === id);
    if (resource?.state === "failed") throw new TerminalFailure(resource.lastError ?? "resource failed");
    return resource?.state === "running" ? resource : null;
  });
}

async function waitForService(operationId) {
  return waitFor(`service operation ${operationId}`, async () => {
    const operation = await api(`operations/${operationId}`);
    if (operation.state === "failed" || operation.state === "cancelled") throw new TerminalFailure(operation.error ?? "service operation failed");
    return operation.state === "succeeded" ? operation : null;
  });
}

async function waitForBackup(id) {
  return waitFor(`backup job ${id}`, async () => {
    const job = await api(`backups/${id}`);
    if (job.status === "failed") throw new TerminalFailure(job.error ?? "backup job failed");
    return job.status === "succeeded" ? job : null;
  });
}

async function httpsRequest(host, pathname) {
  return new Promise((resolvePromise, reject) => {
    const request = https.request({
      hostname: "127.0.0.1", port: Number.parseInt(process.env.KNOTPLANE_E2E_HTTPS_PORT ?? "8443", 10), path: pathname, method: "GET",
      headers: { host }, servername: host, rejectUnauthorized: false, timeout: 8_000,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolvePromise({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.once("timeout", () => request.destroy(new Error("HTTPS request timed out")));
    request.once("error", reject);
    request.end();
  });
}

async function fixture(host, key, mode) {
  const response = await httpsRequest(host, `/verify-bindings?key=${encodeURIComponent(key)}&mode=${mode}`);
  let payload;
  try { payload = JSON.parse(response.body); } catch { throw new Error(`fixture returned non-JSON HTTP ${response.status}`); }
  return { ...payload, status: response.status };
}

async function resourceContainer(resourceId) {
  const output = await command("docker", ["ps", "-q", "--no-trunc", "--filter", `label=io.knotplane.resource-id=${resourceId}`]);
  const ids = output.trim() ? output.trim().split("\n") : [];
  assert.equal(ids.length, 1, "resource must have exactly one owned running container");
  return ids[0];
}

async function serviceContainer(serviceId) {
  const output = await command("docker", ["ps", "-q", "--no-trunc", "--filter", `label=io.knotplane.service-id=${serviceId}`]);
  const ids = output.trim() ? output.trim().split("\n") : [];
  assert.equal(ids.length, 1, "fixture must have exactly one owned running container");
  return ids[0];
}

async function readBoundPostgres(serviceContainerId, key) {
  const program = [
    "import { Client } from 'pg';",
    "const client = new Client({ connectionString: process.env.DB, connectionTimeoutMillis: 5000 });",
    "await client.connect();",
    "try { const result = await client.query('SELECT value FROM knotplane_e2e WHERE key = $1', [process.argv[1]]); process.stdout.write(JSON.stringify({ found: result.rowCount === 1, value: result.rows[0]?.value ?? null })); } finally { await client.end(); }",
  ].join(" ");
  const output = await command("docker", ["exec", serviceContainerId, "node", "--input-type=module", "-e", program, key]);
  return JSON.parse(output);
}

async function createResource(environmentId, name, type) {
  const created = await api("resources", { method: "POST", body: { environmentId, name, type }, expect: 202 });
  await waitForResource(created.resourceId);
  return created.resourceId;
}

async function createFixture(environmentId, name, hostname, dbId, cacheId) {
  const created = await api("services", {
    method: "POST",
    body: { environmentId, name, image, kind: "web", port: 3000, domains: [hostname], variables: {}, bindings: { DB: dbId, CACHE: cacheId }, limits: { memoryMB: 96 } },
    expect: 202,
  });
  await waitForService(created.operationId);
  await waitFor(`fixture ${name}`, async () => (await httpsRequest(hostname, "/health")).status === 200 ? true : null);
  return { serviceId: created.serviceId, containerId: await serviceContainer(created.serviceId) };
}

async function main() {
  requireOptIn();
  stage = "checking dedicated Compose project";
  assert.ok((await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"])).trim(), `Compose project ${composeProject} is not running`);
  stage = "building a disposable application fixture";
  await command("docker", ["build", "--pull=false", "-t", image, fixtureDirectory]);
  stage = "authenticating owner";
  await api("login", { method: "POST", body: { password: await ownerPassword() } });

  stage = "provisioning an isolated source database";
  const project = await api("projects", { method: "POST", body: { name: `backup-${runId}` }, expect: 201 });
  const sourceEnvironment = await api("environments", { method: "POST", body: { projectId: project.id, name: "development" }, expect: 201 });
  const sourceDb = await createResource(sourceEnvironment.id, "app-db", "postgresql");
  const sourceCache = await createResource(sourceEnvironment.id, "app-cache", "valkey");
  const sourceHost = `backup-source-${runId}.localhost`;
  await createFixture(sourceEnvironment.id, "writer", sourceHost, sourceDb, sourceCache);

  stage = "writing the source snapshot through the bound application role";
  const snapshotKey = `snapshot-${runId}`;
  const afterSnapshotKey = `after-${runId}`;
  const sourceSnapshot = await waitFor("source snapshot write", async () => {
    const result = await fixture(sourceHost, snapshotKey, "write");
    return result.status === 200 && result.ok ? result : null;
  });
  assert.match(sourceSnapshot.value, /^fixture-/);

  stage = "creating an encrypted logical backup";
  const backup = await api("backups", { method: "POST", body: { resourceId: sourceDb }, expect: 202 });
  assert.equal(backup.kind, "backup");
  const completedBackup = await waitForBackup(backup.id);
  assert.equal(completedBackup.resourceId, sourceDb);
  assert.ok(Number.isSafeInteger(completedBackup.bytes) && completedBackup.bytes > 0, "backup must record byte size");
  assert.match(completedBackup.checksum, /^[a-f0-9]{64}$/i, "backup must record a SHA-256 checksum");
  assert.equal(JSON.stringify(completedBackup).includes("postgresql://"), false, "backup metadata must not expose credentials");

  stage = "changing the live source after the snapshot";
  const sourceAfter = await fixture(sourceHost, afterSnapshotKey, "write");
  assert.equal(sourceAfter.status, 200);
  const sourceDbContainer = await resourceContainer(sourceDb);
  await command("docker", ["restart", sourceDbContainer]);
  await waitForResource(sourceDb);
  const sourceStillReads = await waitFor("source after PostgreSQL restart", async () => {
    const result = await fixture(sourceHost, afterSnapshotKey, "read");
    return result.status === 200 && result.ok ? result : null;
  });
  assert.equal(sourceStillReads.value, sourceAfter.value, "source mutation must survive its resource restart");

  stage = "rejecting a restore that could overwrite the source environment";
  await apiFailure(`backups/${completedBackup.id}/restore`, { environmentName: sourceEnvironment.name }, 409);

  stage = "restoring to a new isolated environment";
  const targetName = `recovered-${runId}`;
  const restore = await api(`backups/${completedBackup.id}/restore`, { method: "POST", body: { environmentName: targetName }, expect: 202 });
  assert.equal(restore.kind, "restore");
  assert.equal(restore.backupId, completedBackup.id);
  const completedRestore = await waitForBackup(restore.id);
  assert.equal(completedRestore.targetEnvironmentName, targetName);
  assert.notEqual(completedRestore.targetEnvironmentId, sourceEnvironment.id, "restore must use a new environment");
  assert.notEqual(completedRestore.targetResourceId, sourceDb, "restore must use a new resource ID");
  const restoredState = await api("state");
  const targetEnvironment = restoredState.environments.find((item) => item.id === completedRestore.targetEnvironmentId);
  const targetDb = restoredState.resources.find((item) => item.id === completedRestore.targetResourceId);
  assert.equal(targetEnvironment?.projectId, project.id, "restore must remain in the same project");
  assert.equal(targetEnvironment?.name, targetName);
  assert.equal(targetDb?.environmentId, targetEnvironment?.id);
  assert.equal(targetDb?.name, "app-db");
  assert.equal(targetDb?.type, "postgresql");
  assert.equal(targetDb?.state, "running");

  stage = "checking restored data through a fresh application binding";
  const targetCache = await createResource(targetEnvironment.id, "app-cache", "valkey");
  const targetHost = `backup-target-${runId}.localhost`;
  const targetFixture = await createFixture(targetEnvironment.id, "reader", targetHost, targetDb.id, targetCache);
  const restoredSnapshot = await readBoundPostgres(targetFixture.containerId, snapshotKey);
  assert.deepEqual(restoredSnapshot, { found: true, value: sourceSnapshot.value }, "restored database must contain the snapshot row");
  const absentPostSnapshotRow = await readBoundPostgres(targetFixture.containerId, afterSnapshotKey);
  assert.deepEqual(absentPostSnapshotRow, { found: false, value: null }, "restored database must exclude data written after the snapshot");
  const sourceRemainsNewer = await fixture(sourceHost, afterSnapshotKey, "read");
  assert.equal(sourceRemainsNewer.status, 200, "restore must not alter the live source database");

  stage = "rejecting another restore into the same target environment";
  await apiFailure(`backups/${completedBackup.id}/restore`, { environmentName: targetName }, 409);
  process.stdout.write(`Knotplane PostgreSQL backup and isolated restore test passed for ${composeProject}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Knotplane backup E2E failed during ${stage}: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
