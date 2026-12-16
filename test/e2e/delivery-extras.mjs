#!/usr/bin/env node
/**
 * Opt-in P2 delivery verification. It uses only an already running disposable
 * Compose project and leaves its isolated project/data intact for inspection.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const command = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "300000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
let cookie = "";
let stage = "preflight";

class TerminalOperationError extends Error {}

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname)) throw new Error("KNOTPLANE_E2E_URL must use loopback");
  if (!/^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(composeProject)) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must be dedicated");
}

async function ownerPassword() {
  const configured = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
  if (!configured) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is required");
  const location = isAbsolute(configured) ? configured : resolve(coreDirectory, configured);
  if (relative(coreDirectory, location) === "" || !relative(coreDirectory, location).startsWith("..")) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be outside the repository");
  const metadata = await fs.lstat(location);
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be a regular mode-0600 file");
  const password = await fs.readFile(location, "utf8");
  if (password.length < 12 || password.length > 1024 || /[\r\n]/.test(password)) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE contains an invalid password");
  return password;
}

async function api(path, { method = "GET", body, expect = 200 } = {}) {
  const headers = { accept: "application/json", ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) };
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const payload = (response.headers.get("content-type") ?? "").includes("application/json") ? await response.json() : await response.text();
  if (response.status !== expect) throw new Error(`${method} ${path} returned ${response.status}: ${typeof payload === "object" && payload ? String(payload.error ?? "unexpected response") : payload}`);
  const session = response.headers.get("set-cookie")?.match(/(?:^|,\s*)kp_session=([^;]+)/);
  if (session) cookie = `kp_session=${session[1]}`;
  return payload;
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let last = "condition not met";
  while (Date.now() < deadline) {
    try { const value = await task(); if (value) return value; }
    catch (error) {
      if (error instanceof TerminalOperationError) throw error;
      last = error instanceof Error ? error.message : "unknown error";
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  throw new Error(`${label} timed out: ${last.slice(0, 300)}`);
}

async function state() { return api("state"); }

async function waitForOperation(operationId, expected = "succeeded") {
  return waitFor(`operation ${operationId}`, async () => {
    const operation = await api(`operations/${operationId}`);
    if (operation.state === "failed" && expected !== "failed") throw new TerminalOperationError(operation.error ?? "operation failed");
    if (operation.state === "succeeded" && expected !== "succeeded") throw new TerminalOperationError("operation unexpectedly succeeded");
    return operation.state === expected ? operation : null;
  });
}

async function authenticate() {
  const session = await waitFor("control plane listener", () => api("session"));
  const password = await ownerPassword();
  if (!session.initialized) {
    const setup = await command("docker", ["compose", "-p", composeProject, "exec", "-T", "control", "cat", "/data/setup-token"], { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024 });
    const token = setup.stdout.trim();
    assert.ok(token.length >= 24, "control did not provide a setup token");
    await api("setup", { method: "POST", body: { token, password }, expect: 201 });
  } else await api("login", { method: "POST", body: { password } });
  assert.equal((await api("session")).authenticated, true);
}

async function inspectExited(containerId, expectedExitCode) {
  const output = await command("docker", ["inspect", "--format", "{{json .State}}", containerId], { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  const inspected = JSON.parse(output.stdout);
  assert.equal(inspected.Status, "exited", `container ${containerId} must actually exit`);
  assert.equal(inspected.ExitCode, expectedExitCode, `container ${containerId} exit code`);
  assert.ok(inspected.StartedAt && !String(inspected.StartedAt).startsWith("0001-01-01"), `container ${containerId} must have started`);
}

async function ownedRevisionContainer(serviceId, revisionId) {
  const filters = ["label=io.knotplane.managed=true", `label=io.knotplane.service-id=${serviceId}`, `label=io.knotplane.revision-id=${revisionId}`];
  const output = await command("docker", ["ps", "-a", "--format", "{{.ID}}", ...filters.flatMap((filter) => ["--filter", filter])], { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  const ids = output.stdout.trim().split(/\s+/).filter(Boolean);
  assert.equal(ids.length, 1, `expected exactly one owned container for revision ${revisionId}`);
  return ids[0];
}

async function stoppedService(serviceId, label) {
  return waitFor(label, async () => {
    const current = await state();
    const service = current.services?.find((item) => item.id === serviceId);
    if (service?.state === "failed") throw new Error(service.lastError ?? `${label} failed`);
    return service?.state === "stopped" && service.containerId ? service : null;
  });
}

async function main() {
  requireOptIn();
  stage = "checking disposable Compose project";
  const running = await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"], { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  assert.ok(running.stdout.trim(), "dedicated Compose project must be running");
  await command("docker", ["image", "inspect", "mysql:8.4"], { cwd: coreDirectory, timeout: timeoutMs });

  stage = "authenticating owner";
  await authenticate();

  stage = "creating isolated development environment";
  const project = await api("projects", { method: "POST", body: { name: `delivery-${runId}` }, expect: 201 });
  const environment = await api("environments", { method: "POST", body: { projectId: project.id, name: `development-${runId}` }, expect: 201 });

  stage = "provisioning private MySQL";
  const mysql = await api("resources", { method: "POST", body: { environmentId: environment.id, name: "mysql", type: "mysql" }, expect: 202 });
  await waitFor("MySQL resource", async () => {
    const current = await state();
    const resource = current.resources?.find((item) => item.id === mysql.resourceId);
    if (resource?.state === "failed") throw new Error(resource.lastError ?? "MySQL failed");
    return resource?.state === "running" ? resource : null;
  });

  const firstCommand = ["sh", "-ec", "mkdir -p /state && printf persists > /state/value"];
  stage = "running a one-off Job with a named volume";
  const created = await api("services", { method: "POST", body: { environmentId: environment.id, name: "seed", kind: "job", image: "mysql:8.4", command: firstCommand, volumes: [{ name: "state", mountPath: "/state" }], variables: {}, bindings: {}, limits: {} }, expect: 202 });
  const firstOperation = await waitForOperation(created.operationId);
  await inspectExited((await stoppedService(created.serviceId, "first Job")).containerId, 0);
  await inspectExited(await ownedRevisionContainer(created.serviceId, firstOperation.revisionId), 0);

  stage = "redeploying Job and verifying the same volume";
  const redeployed = await api(`services/${created.serviceId}/deploy`, { method: "POST", body: { kind: "job", image: "mysql:8.4", command: ["sh", "-ec", "test \"$(cat /state/value)\" = persists"], volumes: [{ name: "state", mountPath: "/state" }], variables: {}, bindings: {}, limits: {} }, expect: 202 });
  const secondOperation = await waitForOperation(redeployed.operationId);
  await inspectExited((await stoppedService(created.serviceId, "second Job")).containerId, 0);
  await inspectExited(await ownedRevisionContainer(created.serviceId, secondOperation.revisionId), 0);

  stage = "failing a Job and checking the real nonzero exit";
  const failed = await api("services", { method: "POST", body: { environmentId: environment.id, name: "fails", kind: "job", image: "mysql:8.4", command: ["sh", "-ec", "exit 7"], variables: {}, bindings: {}, limits: {} }, expect: 202 });
  const failedOperation = await waitForOperation(failed.operationId, "failed");
  assert.match(failedOperation.error ?? "", /Job did not complete successfully/);
  await inspectExited(await ownedRevisionContainer(failed.serviceId, failedOperation.revisionId), 7);

  if (process.env.KNOTPLANE_E2E_POOL === "1") {
    stage = "provisioning an opted-in PostgreSQL pool and querying through it";
    await command("docker", ["image", "inspect", "postgres:16-alpine"], { cwd: coreDirectory, timeout: timeoutMs });
    const database = await api("resources", { method: "POST", body: { environmentId: environment.id, name: "pooled-postgres", type: "postgresql", pool: "pgbouncer" }, expect: 202 });
    await waitForOperation(database.operationId);
    const probe = await api("services", { method: "POST", body: { environmentId: environment.id, name: "pool-probe", kind: "job", image: "postgres:16-alpine", command: ["sh", "-ec", "PGCONNECT_TIMEOUT=5 psql \"$DB\" -X -At -w -c \"SELECT 1\""], variables: {}, bindings: { DB: database.resourceId }, limits: {} }, expect: 202 });
    await waitForOperation(probe.operationId);
    await inspectExited((await stoppedService(probe.serviceId, "PgBouncer probe Job")).containerId, 0);
  }
  process.stdout.write(`Knotplane delivery extras passed for ${composeProject}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Knotplane delivery extras failed during ${stage}: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
