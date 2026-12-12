#!/usr/bin/env node
/**
 * Opt-in, stateful verification for a fresh local Knotplane Compose project.
 *
 * This script never creates a platform instance, never deletes Docker data,
 * and only persists an owner password in an explicit mode-0600 retry file.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import os from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const fixtureDirectory = resolve(coreDirectory, "test/e2e/fixture");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "180000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
const image = `knotplane-e2e-fixture:${runId}`;
const hostname = `test-${runId}.localhost`;
let sessionCookie = "";
let stage = "preflight";

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") {
    throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 for a disposable local Compose instance.");
  }
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname)) {
    throw new Error("KNOTPLANE_E2E_URL must use a loopback host");
  }
  if (!/^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(composeProject)) {
    throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must be a dedicated knotplane-check or knotplane-e2e project");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000) {
    throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be between 10000 and 600000");
  }
}

async function command(file, args, options = {}) {
  const result = await execFileAsync(file, args, {
    cwd: coreDirectory,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    ...options,
  });
  return result.stdout;
}

async function ownerPassword() {
  const configured = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
  const location = configured
    ? (isAbsolute(configured) ? configured : resolve(coreDirectory, configured))
    : resolve(await fs.mkdtemp(resolve(os.tmpdir(), "knotplane-e2e-")), "owner-password");
  if (relative(coreDirectory, location) === "" || !relative(coreDirectory, location).startsWith("..")) {
    throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be outside the repository");
  }
  try {
    const details = await fs.lstat(location);
    if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0) {
      throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be a regular mode-0600 file");
    }
    const password = await fs.readFile(location, "utf8");
    if (password.length < 12 || password.length > 1024 || /[\r\n]/.test(password)) {
      throw new Error("KNOTPLANE_E2E_PASSWORD_FILE contains an invalid password");
    }
    return password;
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }
  const password = `e2e-${randomUUID()}-Owner`;
  const handle = await fs.open(location, "wx", 0o600);
  try { await handle.writeFile(password, "utf8"); }
  finally { await handle.close(); }
  await fs.chmod(location, 0o600);
  return password;
}

function compose(...args) {
  return command("docker", ["compose", "-p", composeProject, ...args]);
}

async function api(path, { method = "GET", body, expect = 200, idempotencyKey } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (sessionCookie) headers.cookie = sessionCookie;
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const contentType = response.headers.get("content-type") ?? "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  if (response.status !== expect) {
    const safeMessage = payload && typeof payload === "object" && "error" in payload ? String(payload.error).slice(0, 300) : `HTTP ${response.status}`;
    throw new Error(`${method} /${path.replace(/^\//, "")} returned ${response.status}: ${safeMessage}`);
  }
  const issued = response.headers.get("set-cookie");
  const match = issued?.match(/(?:^|,\s*)kp_session=([^;]+)/);
  if (match) sessionCookie = `kp_session=${match[1]}`;
  return payload;
}

async function expectApiFailure(path, options, expectedStatus) {
  const headers = { accept: "application/json", "content-type": "application/json", ...(sessionCookie ? { cookie: sessionCookie } : {}) };
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { ...options, headers });
  const payload = await response.json();
  assert.equal(response.status, expectedStatus, `${path} should return ${expectedStatus}`);
  assert.equal(typeof payload.error, "string", `${path} should return a structured error`);
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try {
      const value = await task();
      if (value) return value;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "unknown error";
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 750));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

async function waitForServiceOperation(operationId) {
  return waitFor(`service operation ${operationId}`, async () => {
    const operation = await api(`operations/${operationId}`);
    if (operation.state === "failed" || operation.state === "cancelled") {
      throw new Error(`service operation failed: ${operation.error ?? "no reason"}`);
    }
    return operation.state === "succeeded" ? operation : null;
  });
}

async function waitForResource(resourceId) {
  return waitFor(`resource ${resourceId}`, async () => {
    const state = await api("state");
    const resource = state.resources.find((item) => item.id === resourceId);
    if (!resource) throw new Error("resource disappeared");
    if (resource.state === "failed") throw new Error(resource.lastError ?? "resource failed");
    return resource.state === "running" ? resource : null;
  });
}

async function secureRequest(pathname, host) {
  return new Promise((resolvePromise, reject) => {
    const request = https.request({
      hostname: "127.0.0.1",
      port: Number.parseInt(process.env.KNOTPLANE_E2E_HTTPS_PORT ?? "8443", 10),
      path: pathname,
      method: "GET",
      headers: { host },
      servername: host,
      rejectUnauthorized: false,
      timeout: 8_000,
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

async function runningContainerIds(label) {
  const output = await command("docker", ["ps", "-q", "--filter", `label=${label}`]);
  return output.split("\n").map((value) => value.trim()).filter(Boolean);
}

async function containerLimits(containerId) {
  const output = await command("docker", ["inspect", "--format", "{{json .HostConfig}}", containerId]);
  return JSON.parse(output);
}

async function main() {
  requireOptIn();
  stage = "checking disposable Compose project";
  const listed = await compose("ps", "--format", "json");
  assert.ok(listed.trim(), `Compose project ${composeProject} is not running`);

  stage = "checking pristine setup state";
  const initialSession = await waitFor("control plane listener", async () => api("session"));
  const password = await ownerPassword();
  if (!initialSession.initialized) {
    stage = "reading one-time setup token";
    const token = (await compose("exec", "-T", "control", "cat", "/data/setup-token")).trim();
    assert.ok(token.length >= 24, "control did not provide the setup token");
    stage = "initializing owner session";
    await api("setup", { method: "POST", body: { token, password }, expect: 201 });
  } else {
    stage = "logging in with the protected E2E owner credential";
    await api("login", { method: "POST", body: { password } });
  }
  assert.ok(sessionCookie, "setup did not create a session cookie");
  assert.equal((await api("session")).authenticated, true);

  stage = "building isolated application fixture";
  await command("docker", ["build", "--pull=false", "-t", image, fixtureDirectory]);

  stage = "creating project and isolated environments";
  const project = await api("projects", { method: "POST", body: { name: `e2e-${runId}` }, expect: 201 });
  const production = await api("environments", { method: "POST", body: { projectId: project.id, name: `production-${runId}` }, expect: 201 });
  const staging = await api("environments", { method: "POST", body: { projectId: project.id, name: `staging-${runId}` }, expect: 201 });

  stage = "provisioning PostgreSQL and Valkey";
  await expectApiFailure("resources", {
    method: "POST",
    body: JSON.stringify({ environmentId: production.id, name: `db-${runId}` }),
  }, 400);
  const postgres = await api("resources", { method: "POST", body: { environmentId: production.id, name: `db-${runId}`, type: "postgresql" }, expect: 202 });
  const cache = await api("resources", { method: "POST", body: { environmentId: production.id, name: `cache-${runId}`, type: "valkey" }, expect: 202 });
  await waitForResource(postgres.resourceId);
  await waitForResource(cache.resourceId);

  stage = "rejecting a cross-environment binding";
  await expectApiFailure("services", {
    method: "POST",
    body: JSON.stringify({
      environmentId: staging.id,
      name: `cross-${runId}`,
      image,
      kind: "bot",
      variables: {},
      bindings: { DB: postgres.resourceId },
      limits: {},
    }),
  }, 409);

  const secret = `e2e-secret-${randomUUID()}`;
  const serviceSpec = {
    environmentId: production.id,
    name: `web-${runId}`,
    image,
    kind: "web",
    port: 3000,
    domains: [hostname],
    variables: { E2E_SECRET: secret },
    bindings: { DB: postgres.resourceId, CACHE: cache.resourceId },
    limits: { cpu: 0.25, memoryMB: 128, pids: 64 },
  };

  stage = "creating a web service with encrypted variables and bindings";
  const createKey = randomUUID();
  const created = await api("services", { method: "POST", body: serviceSpec, expect: 202, idempotencyKey: createKey });
  const replay = await api("services", { method: "POST", body: serviceSpec, expect: 202, idempotencyKey: createKey });
  assert.deepEqual(replay, created, "same Idempotency-Key must replay the original service operation");
  await waitForServiceOperation(created.operationId);

  stage = "checking secret-safe state";
  const state = await api("state");
  assert.equal(JSON.stringify(state).includes(secret), false, "state response leaked a secret value");
  const web = state.services.find((item) => item.id === created.serviceId);
  assert.ok(web, "web service is missing from state");
  assert.deepEqual(web.variableNames, ["E2E_SECRET"]);
  assert.deepEqual(web.bindings, { DB: postgres.resourceId, CACHE: cache.resourceId });
  const webContainers = await runningContainerIds(`io.knotplane.service-id=${created.serviceId}`);
  assert.equal(webContainers.length, 1, "expected one running web container");
  const limits = await containerLimits(webContainers[0]);
  assert.equal(limits.NanoCpus, 250_000_000, "web CPU limit was not enforced");
  assert.equal(limits.Memory, 128 * 1024 * 1024, "web memory limit was not enforced");
  assert.equal(limits.PidsLimit, 64, "web process limit was not enforced");

  stage = "verifying HTTPS route and application bindings";
  const bindingCheck = await waitFor("HTTPS binding verification", async () => {
    const response = await secureRequest(`/verify-bindings?key=${runId}&mode=write`, hostname);
    if (response.status !== 200) throw new Error(`application returned HTTP ${response.status}`);
    const payload = JSON.parse(response.body);
    return payload.ok ? payload : null;
  });
  assert.equal(typeof bindingCheck.value, "string");

  stage = "checking resource persistence after scoped restart";
  const postgresContainers = await runningContainerIds(`io.knotplane.resource-id=${postgres.resourceId}`);
  const valkeyContainers = await runningContainerIds(`io.knotplane.resource-id=${cache.resourceId}`);
  assert.equal(postgresContainers.length, 1, "expected one running PostgreSQL resource container");
  assert.equal(valkeyContainers.length, 1, "expected one running Valkey resource container");
  await command("docker", ["restart", postgresContainers[0], valkeyContainers[0]]);
  await waitFor("bindings after resource restart", async () => {
    const response = await secureRequest(`/verify-bindings?key=${runId}&mode=read`, hostname);
    if (response.status !== 200) return null;
    const payload = JSON.parse(response.body);
    return payload.ok && payload.value === bindingCheck.value ? payload : null;
  });

  stage = "deploying and rolling back an immutable revision";
  const update = await api(`services/${created.serviceId}/deploy`, {
    method: "POST",
    body: { ...serviceSpec, variables: { E2E_SECRET: `${secret}-updated` } },
    expect: 202,
    idempotencyKey: randomUUID(),
  });
  await waitForServiceOperation(update.operationId);
  const rollback = await api(`services/${created.serviceId}/rollback`, { method: "POST", body: {}, expect: 202, idempotencyKey: randomUUID() });
  await waitForServiceOperation(rollback.operationId);

  stage = "running a bot and exercising stop/start";
  const bot = await api("services", {
    method: "POST",
    body: { environmentId: production.id, name: `bot-${runId}`, image, kind: "bot", variables: {}, bindings: {}, limits: { memoryMB: 64 } },
    expect: 202,
    idempotencyKey: randomUUID(),
  });
  await waitForServiceOperation(bot.operationId);
  const stop = await api(`services/${bot.serviceId}/desired`, { method: "POST", body: { desired: "stopped" }, expect: 202, idempotencyKey: randomUUID() });
  await waitForServiceOperation(stop.operationId);
  const start = await api(`services/${bot.serviceId}/desired`, { method: "POST", body: { desired: "running" }, expect: 202, idempotencyKey: randomUUID() });
  await waitForServiceOperation(start.operationId);
  const logs = await api(`services/${bot.serviceId}/logs?tail=20`);
  assert.equal(JSON.stringify(logs).includes(secret), false, "logs response leaked a service secret");

  stage = "restarting control and agent without duplicating workloads";
  await compose("restart", "control", "agent");
  await waitFor("control plane after restart", async () => (await api("session")).authenticated ? true : null);
  await waitFor("running web service after restart", async () => {
    const next = await api("state");
    const current = next.services.find((item) => item.id === created.serviceId);
    return current?.state === "running" ? current : null;
  });
  assert.equal((await runningContainerIds(`io.knotplane.service-id=${created.serviceId}`)).length, 1, "web service was duplicated after restart");
  assert.equal((await runningContainerIds(`io.knotplane.service-id=${bot.serviceId}`)).length, 1, "bot was duplicated after restart");
  assert.equal((await runningContainerIds(`io.knotplane.resource-id=${postgres.resourceId}`)).length, 1, "PostgreSQL resource was duplicated after restart");
  assert.equal((await runningContainerIds(`io.knotplane.resource-id=${cache.resourceId}`)).length, 1, "Valkey resource was duplicated after restart");

  stage = "complete";
  process.stdout.write(`Knotplane P0A-P0C smoke test passed for ${composeProject}.\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "unknown error";
  process.stderr.write(`Knotplane E2E failed during ${stage}: ${message}\n`);
  process.exitCode = 1;
});
