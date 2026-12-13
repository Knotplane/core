#!/usr/bin/env node
/**
 * Opt-in P1B PostgreSQL point-in-time recovery check. It creates data only in
 * a dedicated Compose project and restores only into a fresh Environment.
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
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "600000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
const image = `knotplane-pitr-fixture:${runId}`;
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
  if (!configured) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is required for PITR verification");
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

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try {
      const result = await task();
      if (result) return result;
    } catch (error) {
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

async function pitr(environmentId, action, body = {}) {
  return api(`platform/pitr/${action}`, { method: "POST", body: { environmentId, ...body } });
}

async function waitForRestore(environmentId, restoreId) {
  return waitFor(`PITR restore ${restoreId}`, async () => {
    const list = await pitr(environmentId, "list");
    const restore = list.restores.find((item) => item.id === restoreId);
    if (!restore) throw new TerminalFailure("PITR restore disappeared");
    if (restore.status === "failed") throw new TerminalFailure(restore.error ?? "PITR restore failed");
    return restore.status === "succeeded" ? restore : null;
  });
}

async function main() {
  requireOptIn();
  stage = "checking dedicated Compose project";
  assert.ok((await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"])).trim(), `Compose project ${composeProject} is not running`);
  stage = "building a disposable application fixture";
  await command("docker", ["build", "--pull=false", "-t", image, fixtureDirectory]);
  stage = "authenticating owner";
  await api("login", { method: "POST", body: { password: await ownerPassword() } });

  stage = "provisioning an isolated PITR-enabled source database";
  const project = await api("projects", { method: "POST", body: { name: `pitr-${runId}` }, expect: 201 });
  const sourceEnvironment = await api("environments", { method: "POST", body: { projectId: project.id, name: "source" }, expect: 201 });
  const sourceDb = await createResource(sourceEnvironment.id, "app-db", "postgresql");
  // This call proves the newly-created Resource was created while the operator
  // enabled PITR. It deliberately fails rather than silently testing a normal DB.
  const configured = await pitr(sourceEnvironment.id, "configure", { resourceId: sourceDb });
  assert.deepEqual(configured, { resourceId: sourceDb, enabled: true, immutable: true });
  const sourceCache = await createResource(sourceEnvironment.id, "app-cache", "valkey");
  const sourceHost = `pitr-source-${runId}.localhost`;
  const sourceFixture = await createFixture(sourceEnvironment.id, "writer", sourceHost, sourceDb, sourceCache);

  stage = "writing a baseline row and creating a physical baseline";
  const baselineKey = `baseline-${runId}`;
  const atTargetKey = `at-target-${runId}`;
  const afterTargetKey = `after-target-${runId}`;
  const baselineRow = await fixture(sourceHost, baselineKey, "write");
  assert.equal(baselineRow.status, 200); assert.equal(baselineRow.ok, true);
  const baseline = await pitr(sourceEnvironment.id, "create-baseline", { resourceId: sourceDb });
  assert.equal(baseline.status, "succeeded", "physical PITR baseline must complete");
  assert.equal(baseline.resourceId, sourceDb);

  stage = "writing rows on either side of the recovery timestamp";
  const atTargetRow = await fixture(sourceHost, atTargetKey, "write");
  assert.equal(atTargetRow.status, 200); assert.equal(atTargetRow.ok, true);
  // The timestamp is after the first committed row, then the later mutation is
  // separated so the recovery point must contain exactly the intended prefix.
  const targetTime = new Date(Date.now() + 1_000).toISOString();
  await new Promise((done) => setTimeout(done, 1_500));
  const afterTargetRow = await fixture(sourceHost, afterTargetKey, "write");
  assert.equal(afterTargetRow.status, 200); assert.equal(afterTargetRow.ok, true);

  stage = "restoring into a new isolated environment";
  const targetName = `pitr-recovered-${runId}`;
  const queued = await pitr(sourceEnvironment.id, "restore", {
    baselineId: baseline.id,
    targetTime,
    environmentName: targetName,
  });
  assert.equal(queued.status, "queued");
  assert.notEqual(queued.targetEnvironmentId, sourceEnvironment.id, "PITR must create a separate target Environment");
  assert.notEqual(queued.targetResourceId, sourceDb, "PITR must create a separate target Resource");
  const completed = await waitForRestore(sourceEnvironment.id, queued.id);
  assert.equal(completed.targetTime, targetTime);
  await waitForResource(completed.targetResourceId);
  const state = await api("state");
  const targetEnvironment = state.environments.find((item) => item.id === completed.targetEnvironmentId);
  const targetDb = state.resources.find((item) => item.id === completed.targetResourceId);
  assert.equal(targetEnvironment?.projectId, project.id, "PITR target must remain in the test project");
  assert.equal(targetEnvironment?.name, targetName);
  assert.equal(targetDb?.environmentId, targetEnvironment?.id);
  assert.equal(targetDb?.type, "postgresql");
  assert.equal(targetDb?.state, "running");

  stage = "checking source and recovered rows through fresh bindings";
  const targetCache = await createResource(targetEnvironment.id, "app-cache", "valkey");
  const targetHost = `pitr-target-${runId}.localhost`;
  const targetFixture = await createFixture(targetEnvironment.id, "reader", targetHost, targetDb.id, targetCache);
  assert.deepEqual(await readBoundPostgres(targetFixture.containerId, baselineKey), { found: true, value: baselineRow.value }, "target must retain the pre-baseline source row");
  assert.deepEqual(await readBoundPostgres(targetFixture.containerId, atTargetKey), { found: true, value: atTargetRow.value }, "target must include the row committed before targetTime");
  assert.deepEqual(await readBoundPostgres(targetFixture.containerId, afterTargetKey), { found: false, value: null }, "target must exclude the row committed after targetTime");
  assert.deepEqual(await readBoundPostgres(sourceFixture.containerId, afterTargetKey), { found: true, value: afterTargetRow.value }, "PITR must not change the source database");
  process.stdout.write(`Knotplane PostgreSQL PITR isolated recovery test passed for ${composeProject}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Knotplane PITR E2E failed during ${stage}: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
