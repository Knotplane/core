#!/usr/bin/env node
/**
 * Opt-in service Volume recovery drill. It operates only on a dedicated
 * Compose project and creates new, disposable Knotplane projects.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "300000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
const offsiteVolumeDrill = process.env.KNOTPLANE_E2E_VOLUME_OFFSITE === "1";
let cookie = "";
let stage = "preflight";

class TerminalFailure extends Error {}

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname)) throw new Error("KNOTPLANE_E2E_URL must use loopback");
  if (!/^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(composeProject)) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must be dedicated");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be between 10000 and 600000");
  if (process.env.KNOTPLANE_E2E_VOLUME_OFFSITE && process.env.KNOTPLANE_E2E_VOLUME_OFFSITE !== "1") throw new Error("KNOTPLANE_E2E_VOLUME_OFFSITE must be 1 when set");
}

async function command(file, args, options = {}) {
  return execFileAsync(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options });
}

async function ownerPassword() {
  const configured = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
  if (!configured) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is required");
  const location = isAbsolute(configured) ? configured : resolve(coreDirectory, configured);
  if (relative(coreDirectory, location) === "" || !relative(coreDirectory, location).startsWith("..")) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be outside the repository");
  const details = await fs.lstat(location);
  if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be a regular mode-0600 file");
  const password = await fs.readFile(location, "utf8");
  if (password.length < 12 || password.length > 1024 || /[\r\n]/.test(password)) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE contains an invalid password");
  return password;
}

async function api(path, { method = "GET", body, expect = 200, idempotencyKey } = {}) {
  const headers = {
    accept: "application/json",
    ...(body === undefined ? {} : { "content-type": "application/json" }),
    ...(cookie ? { cookie } : {}),
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
  };
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const payload = (response.headers.get("content-type") ?? "").includes("application/json") ? await response.json() : await response.text();
  if (response.status !== expect) {
    const message = payload && typeof payload === "object" && "error" in payload ? String(payload.error).slice(0, 300) : `HTTP ${response.status}`;
    throw new Error(`${method} /${path.replace(/^\//, "")} returned ${response.status}: ${message}`);
  }
  const session = response.headers.get("set-cookie")?.match(/(?:^|,\s*)kp_session=([^;]+)/);
  if (session) cookie = `kp_session=${session[1]}`;
  return payload;
}

async function apiFailure(path, body, status = 409) {
  const payload = await api(path, { method: "POST", body, expect: status });
  assert.equal(typeof payload?.error, "string", `${path} must return a structured error`);
  return payload;
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try {
      const value = await task();
      if (value) return value;
    } catch (error) {
      if (error instanceof TerminalFailure) throw error;
      lastError = error instanceof Error ? error.message : "unknown error";
    }
    await new Promise((done) => setTimeout(done, 750));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

async function state() { return api("state"); }

async function waitForService(serviceId, expected) {
  return waitFor(`service ${serviceId} to become ${expected}`, async () => {
    const service = (await state()).services.find((item) => item.id === serviceId);
    if (service?.state === "failed") throw new TerminalFailure(service.lastError ?? "service failed");
    return service?.state === expected ? service : null;
  });
}

async function waitForOperation(operationId) {
  return waitFor(`service operation ${operationId}`, async () => {
    const operation = await api(`operations/${operationId}`);
    if (operation.state === "failed" || operation.state === "cancelled") throw new TerminalFailure(operation.error ?? "service operation failed");
    return operation.state === "succeeded" ? operation : null;
  });
}

async function waitForVolumeJob(id, expected = "succeeded") {
  return waitFor(`service volume job ${id}`, async () => {
    const job = await api(`service-volume-backups/${id}`);
    if (job.status === "failed" && expected !== "failed") throw new TerminalFailure(job.error ?? "service volume job failed");
    if (job.status === "succeeded" && expected !== "succeeded") throw new TerminalFailure("service volume job unexpectedly succeeded");
    return job.status === expected ? job : null;
  });
}

async function authenticate() {
  const session = await waitFor("control plane listener", () => api("session"));
  const password = await ownerPassword();
  if (!session.initialized) {
    const result = await command("docker", ["compose", "-p", composeProject, "exec", "-T", "control", "cat", "/data/setup-token"]);
    const token = result.stdout.trim();
    assert.ok(token.length >= 24, "control did not provide a setup token");
    await api("setup", { method: "POST", body: { token, password }, expect: 201 });
  } else await api("login", { method: "POST", body: { password } });
  assert.equal((await api("session")).authenticated, true);
}

function jobSpec(environmentId, name, command) {
  return {
    environmentId, name, kind: "job", image: "mysql:8.4", command,
    volumes: [{ name: "state", mountPath: "/state" }], variables: {}, bindings: {}, limits: {},
  };
}

async function createStoppedVolumeService(environmentId, name, command) {
  const created = await api("services", { method: "POST", body: jobSpec(environmentId, name, command), expect: 202, idempotencyKey: `create:${runId}:${name}` });
  await waitForOperation(created.operationId);
  await waitForService(created.serviceId, "stopped");
  await stopService(created.serviceId, `stop:${runId}:${name}`);
  return created;
}

async function stopService(serviceId, idempotencyKey) {
  const stopped = await api(`services/${serviceId}/desired`, { method: "POST", body: { desired: "stopped" }, expect: 202, idempotencyKey });
  await waitForOperation(stopped.operationId);
  await waitForService(serviceId, "stopped");
}

async function runOnVolume(serviceId, command, key) {
  const deployed = await api(`services/${serviceId}/deploy`, {
    method: "POST", body: { kind: "job", image: "mysql:8.4", command, volumes: [{ name: "state", mountPath: "/state" }], variables: {}, bindings: {}, limits: {} },
    expect: 202, idempotencyKey: `${key}:${runId}`,
  });
  await waitForOperation(deployed.operationId);
  await waitForService(serviceId, "stopped");
  const logs = await api(`services/${serviceId}/logs?tail=40`);
  // A completed Job still has desired=running after deployment. Explicitly
  // preserve the stopped target contract before a restore is attempted.
  await stopService(serviceId, `stop:${key}:${runId}`);
  return logs;
}

function archiveIdentity(backup) {
  if (!backup || typeof backup.backupId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(backup.backupId) ||
    typeof backup.checksum !== "string" || !/^[a-f0-9]{64}$/i.test(backup.checksum)) throw new Error("Volume backup did not return a safe archive identity");
  return { backupId: backup.backupId, checksum: backup.checksum };
}

async function agentShell(script, args) {
  await command("docker", ["compose", "-p", composeProject, "exec", "-T", "agent", "sh", "-ec", script, "volume-recovery", ...args]);
}

/** Returns a cleanup that restores the local archive by rename. The archive is
 * never removed, and the offsite branch is unreachable without explicit opt-in. */
async function retainLocalArchiveOffsiteOnly(backup) {
  if (!offsiteVolumeDrill) return async () => undefined;
  const { backupId, checksum } = archiveIdentity(backup);
  const local = `/backups/${backupId}.kpvb`;
  const offsite = `/backups-offsite/${backupId}.kpvb`;
  const retained = `${local}.e2e-retained-${runId}`;
  await agentShell(`set -eu
local=$1
offsite=$2
retained=$3
expected=$4
test -f "$local" && test -f "$offsite" && test ! -e "$retained"
local_sum=$(sha256sum "$local" | awk '{print $1}')
offsite_sum=$(sha256sum "$offsite" | awk '{print $1}')
test "$local_sum" = "$expected" && test "$offsite_sum" = "$expected"
mv "$local" "$retained"`, [local, offsite, retained, checksum]);
  return async () => {
    await agentShell(`set -eu
local=$1
retained=$2
test ! -e "$local" && test -f "$retained"
mv "$retained" "$local"
test -f "$local" && test ! -e "$retained"`, [local, retained]);
  };
}

async function main() {
  requireOptIn();
  stage = "checking dedicated Compose project and cached fixture image";
  const running = await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"]);
  assert.ok(running.stdout.trim(), `Compose project ${composeProject} is not running`);
  await command("docker", ["image", "inspect", "mysql:8.4"]);

  stage = "authenticating owner";
  await authenticate();

  stage = "creating source and isolated recovery environments";
  const project = await api("projects", { method: "POST", body: { name: `volume-recovery-${runId}` }, expect: 201 });
  const sourceEnvironment = await api("environments", { method: "POST", body: { projectId: project.id, name: `source-${runId}` }, expect: 201 });
  const targetEnvironment = await api("environments", { method: "POST", body: { projectId: project.id, name: `recovery-${runId}` }, expect: 201 });
  const sourceValue = `source-${runId}`;
  const targetValue = `target-${runId}`;

  stage = "seeding a service-owned named Volume and stopping it";
  const source = await createStoppedVolumeService(sourceEnvironment.id, "source", ["sh", "-ec", `mkdir -p /state; printf '%s\\n' '${sourceValue}' > /state/value`]);
  const target = await createStoppedVolumeService(targetEnvironment.id, "target", ["sh", "-ec", "test ! -e /state/value"]);

  stage = "creating an encrypted named Volume archive";
  const initialBackup = await api("service-volume-backups", { method: "POST", body: { serviceId: source.serviceId, volumeName: "state" }, expect: 202, idempotencyKey: `backup:${runId}` });
  const backup = await waitForVolumeJob(initialBackup.id);
  assert.equal(backup.kind, "backup");
  assert.ok(backup.bytes > 0, "volume backup must record bytes");
  assert.match(backup.checksum, /^[a-f0-9]{64}$/i, "volume backup must record a checksum");
  const restoreLocalArchive = await retainLocalArchiveOffsiteOnly(backup);
  try {
    stage = offsiteVolumeDrill ? "verifying and restoring from the offsite Volume archive" : "verifying the encrypted Volume archive without restoring it";
    const verified = await api(`service-volume-backups/${backup.id}/verify`, { method: "POST" });
    assert.deepEqual(verified, { verified: true, bytes: backup.bytes, checksum: backup.checksum });

    stage = "rejecting a same-environment restore";
    const sameEnvironment = await apiFailure(`service-volume-backups/${backup.id}/restore`, { targetServiceId: source.serviceId, targetVolumeName: "state" });
    assert.equal(JSON.stringify(sameEnvironment).includes(sourceValue), false, "restore rejection must not disclose volume contents");

    stage = "rejecting a target outside the source project";
    const outsideProject = await api("projects", { method: "POST", body: { name: `volume-outside-${runId}` }, expect: 201 });
    const outsideEnvironment = await api("environments", { method: "POST", body: { projectId: outsideProject.id, name: `outside-${runId}` }, expect: 201 });
    const outside = await createStoppedVolumeService(outsideEnvironment.id, "outside", ["sh", "-ec", "test ! -e /state/value"]);
    await apiFailure(`service-volume-backups/${backup.id}/restore`, { targetServiceId: outside.serviceId, targetVolumeName: "state" });

    stage = "restoring into the empty stopped Volume in the other project environment";
    const requestedRestore = await api(`service-volume-backups/${backup.id}/restore`, { method: "POST", body: { targetServiceId: target.serviceId, targetVolumeName: "state" }, expect: 202, idempotencyKey: `restore:${runId}` });
    const restored = await waitForVolumeJob(requestedRestore.id);
    assert.equal(restored.kind, "restore");
    assert.equal(restored.targetEnvironmentId, targetEnvironment.id);
    assert.equal(restored.targetServiceId, target.serviceId);

    stage = "restarting the restored service and reading the restored value";
    const restoredLogs = await runOnVolume(target.serviceId, ["sh", "-ec", "cat /state/value"], "read-restored");
    assert.equal(String(restoredLogs.logs).includes(sourceValue), true, "restarted target must read the source Volume value");

    stage = "rejecting restore into a non-empty target Volume";
    const mutationLogs = await runOnVolume(target.serviceId, ["sh", "-ec", `printf '%s\\n' '${targetValue}' > /state/value; cat /state/value`], "write-target");
    assert.equal(String(mutationLogs.logs).includes(targetValue), true, "target mutation must be visible before rejection");
    const nonEmptyRequest = await api(`service-volume-backups/${backup.id}/restore`, { method: "POST", body: { targetServiceId: target.serviceId, targetVolumeName: "state" }, expect: 202, idempotencyKey: `restore-nonempty:${runId}` });
    const nonEmpty = await waitForVolumeJob(nonEmptyRequest.id, "failed");
    assert.equal(String(nonEmpty.error ?? "").includes(sourceValue), false, "failed restore must not disclose Volume data");
    const preservedLogs = await runOnVolume(target.serviceId, ["sh", "-ec", "cat /state/value"], "read-preserved");
    assert.equal(String(preservedLogs.logs).includes(targetValue), true, "failed restore must preserve the non-empty target Volume");
  } finally {
    await restoreLocalArchive();
  }

  stage = "creating and removing a stopped-volume backup policy";
  const policy = await api("service-volume-backups/policies", { method: "POST", body: { serviceId: source.serviceId, volumeName: "state", intervalMinutes: 5, retainCount: 1 }, expect: 201 });
  const sourceBackups = await waitFor("policy backup", async () => {
    const list = await api(`service-volume-backups?serviceId=${source.serviceId}`);
    const job = list.items.find((item) => item.kind === "backup" && item.policyId === policy.id);
    if (job?.status === "failed") throw new TerminalFailure(job.error ?? "policy backup failed");
    return job?.status === "succeeded" ? job : null;
  });
  assert.equal(sourceBackups.policyId, policy.id);
  assert.deepEqual((await api(`service-volume-backups?serviceId=${source.serviceId}`)).policies.map((item) => item.id), [policy.id]);
  assert.deepEqual(await api(`service-volume-backups/policies/${policy.id}`, { method: "DELETE" }), { deleted: true });
  assert.equal((await api(`service-volume-backups?serviceId=${source.serviceId}`)).policies.some((item) => item.id === policy.id), false);

  stage = "explicitly deleting an unreferenced volume archive";
  assert.deepEqual(await api(`service-volume-backups/${sourceBackups.id}`, { method: "DELETE" }), { deleted: true });
  const missing = await api(`service-volume-backups/${sourceBackups.id}`, { expect: 404 });
  assert.equal(typeof missing.error, "string", "explicitly deleted backup must be unavailable");
  process.stdout.write(`Knotplane named Volume backup and isolated restore passed for ${composeProject}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Knotplane named Volume recovery E2E failed during ${stage}: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
