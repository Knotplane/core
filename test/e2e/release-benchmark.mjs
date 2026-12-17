#!/usr/bin/env node
/**
 * Opt-in single-host release benchmark. It operates only against a dedicated
 * loopback Compose project and records only timing and container resource
 * figures. A run reuses one Project, Environment and Web Service; each
 * iteration creates and deletes only its Resource Group as a cleanup check.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { benchmarkConfig, benchmarkFailure, classifyBenchmarkFailure, fetchWithDeadline, hasDedicatedBenchmarkTarget, hasExpectedControlInstanceId, hasMatchingControlBinding, hasRequiredRunningServices, isTerminalBenchmarkFailure, summarizeMeasurements, terminalBenchmarkFailure, validBenchmarkInstanceId } from "./release-benchmark-lib.mjs";

const command = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const frontendDirectory = resolve(coreDirectory, "test/e2e/frontend");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "300000", 10);
const passwordFile = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
const expectedInstanceId = process.env.KNOTPLANE_BENCHMARK_INSTANCE_ID;
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
const image = `knotplane-release-benchmark:${runId}`;
const configuration = benchmarkConfig();
let cookie = "";
let stage = "preflight";

function requireOptIn() {
  if (!hasDedicatedBenchmarkTarget({ enabled: process.env.KNOTPLANE_E2E, composeProject, controlUrl, passwordPath: passwordFile }))
    throw new Error("Set KNOTPLANE_E2E=1 with a dedicated knotplane-e2e-* loopback target and KNOTPLANE_E2E_PASSWORD_FILE");
  if (!validBenchmarkInstanceId(expectedInstanceId))
    throw new Error("KNOTPLANE_BENCHMARK_INSTANCE_ID must be the dedicated Control instance UUID");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000)
    throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be between 10000 and 600000");
}

async function commandOutput(file, args, options = {}) {
  return (await command(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options })).stdout;
}
async function compose(...args) { return commandOutput("docker", ["compose", "-p", composeProject, ...args]); }
function elapsed(startedAt) { return Number(process.hrtime.bigint() - startedAt) / 1_000_000; }
async function measured(samples, name, action) {
  const startedAt = process.hrtime.bigint();
  const value = await action();
  samples[name].push(elapsed(startedAt));
  return value;
}

async function ownerPassword() {
  if (!passwordFile) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is required");
  const location = isAbsolute(passwordFile) ? passwordFile : resolve(coreDirectory, passwordFile);
  if (relative(coreDirectory, location) === "" || !relative(coreDirectory, location).startsWith("..")) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be outside the repository");
  const details = await fs.lstat(location);
  if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be a regular mode-0600 file");
  const password = await fs.readFile(location, "utf8");
  if (password.length < 12 || password.length > 1024 || /[\r\n]/.test(password)) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE contains an invalid password");
  return password;
}

async function verifyControlTarget() {
  const controlIds = (await compose("ps", "-q", "control")).trim().split("\n").filter(Boolean);
  if (controlIds.length !== 1) throw new Error("Dedicated Compose project must have exactly one running Control container");
  const inspection = JSON.parse(await commandOutput("docker", ["inspect", controlIds[0]]));
  const ports = inspection[0]?.NetworkSettings?.Ports?.["4310/tcp"];
  if (!hasMatchingControlBinding({ controlUrl, controlContainerIds: controlIds, ports }))
    throw new Error("KNOTPLANE_E2E_URL must match exactly one loopback binding of the dedicated Control container");
  const readInstanceId = "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('/data/control.sqlite', { readOnly: true }); const row = db.prepare(\"SELECT value FROM settings WHERE key = 'instance_id'\").get(); db.close(); if (typeof row?.value !== 'string') process.exit(2); process.stdout.write(row.value);";
  const observedInstanceId = (await compose("exec", "-T", "control", "node", "--input-type=module", "-e", readInstanceId)).trim();
  if (!hasExpectedControlInstanceId(expectedInstanceId, observedInstanceId))
    throw new Error("KNOTPLANE_BENCHMARK_INSTANCE_ID does not match the dedicated Control database");
}

async function verifyRequiredComposeServices() {
  const output = (await compose("ps", "--format", "json")).trim();
  const containers = output ? output.split("\n").map((line) => JSON.parse(line)) : [];
  if (!hasRequiredRunningServices(containers))
    throw new Error("Dedicated Compose project must have one running Control, Agent, and Ingress container");
}

async function api(path, { method = "POST", body, expect = 200 } = {}) {
  const headers = { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) };
  const requestUrl = new URL(path.replace(/^\//, ""), controlUrl);
  const response = await fetchWithDeadline(fetch, requestUrl, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, timeoutMs);
  if (response.status !== expect) {
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429)
      throw terminalBenchmarkFailure("http_client");
    const failure = new Error("Control API request failed");
    failure.benchmarkFailureClass = "http_server";
    throw failure;
  }
  const payload = (response.headers.get("content-type") ?? "").includes("application/json")
    ? await response.json()
    : await response.text();
  const session = response.headers.get("set-cookie")?.match(/(?:^|,\s*)kp_session=([^;]+)/);
  if (session) cookie = `kp_session=${session[1]}`;
  return payload;
}
function platform(domain, action, body, options = {}) { return api(`platform/${domain}/${action}`, { body, ...options }); }
async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try { const value = await task(); if (value) return value; }
    catch (error) {
      if (isTerminalBenchmarkFailure(error)) throw error;
      lastError = classifyBenchmarkFailure(error);
    }
    await new Promise((done) => setTimeout(done, 300));
  }
  throw terminalBenchmarkFailure(lastError === "timeout" ? "timeout" : "wait_timeout");
}
async function waitForOperation(id) {
  return waitFor(`service operation ${id}`, async () => {
    const operation = await api(`operations/${id}`, { method: "GET" });
    if (operation.state === "failed") throw terminalBenchmarkFailure("operation_failed");
    return operation.state === "succeeded" ? operation : null;
  });
}
async function waitForService(environmentId, serviceId, state) {
  return waitFor(`service ${serviceId} ${state}`, async () => {
    const current = (await api("state", { method: "GET" })).services.find((item) => item.environmentId === environmentId && item.id === serviceId);
    if (current?.state === "failed") throw terminalBenchmarkFailure("service_failed");
    return current?.state === state ? current : null;
  });
}
async function authenticate() {
  const session = await waitFor("control plane listener", () => api("session", { method: "GET" }));
  const password = await ownerPassword();
  if (!session.initialized) {
    const token = (await compose("exec", "-T", "control", "cat", "/data/setup-token")).trim();
    assert.ok(token.length >= 24, "control did not provide a setup token");
    await api("setup", { body: { token, password }, expect: 201 });
  } else await api("login", { body: { password } });
  assert.ok(cookie, "owner authentication did not issue a session");
}

async function containerUsage() {
  const containers = (await compose("ps", "--format", "json")).trim().split("\n").map((line) => JSON.parse(line)).filter((item) => item.Service === "control" || item.Service === "agent").map((item) => ({ service: item.Service, name: item.Name }));
  const readings = [];
  for (const container of containers) {
    const output = await commandOutput("docker", ["stats", "--no-stream", "--format", "{{json .}}", container.name]);
    const value = JSON.parse(output.trim());
    readings.push({ service: container.service, cpu: value.CPUPerc, memory: value.MemUsage });
  }
  return readings.sort((left, right) => left.service.localeCompare(right.service));
}

async function measureServiceLifecycle(scope, samples) {
  const startedDeploy = process.hrtime.bigint();
  const deployment = scope.serviceId
    ? await api(`services/${scope.serviceId}/deploy`, { body: scope.serviceSpec, expect: 202 })
    : await api("services", { body: { environmentId: scope.environment.id, ...scope.serviceSpec }, expect: 202 });
  scope.serviceId ??= deployment.serviceId;
  await waitForOperation(deployment.operationId);
  const running = await waitForService(scope.environment.id, scope.serviceId, "running");
  samples.serviceDeploy.push(elapsed(startedDeploy));
  assert.ok(running.containerId, "deployed service must have a managed container");

  const startedRestart = process.hrtime.bigint();
  const stop = await api(`services/${scope.serviceId}/desired`, { body: { desired: "stopped" }, expect: 202 });
  await waitForOperation(stop.operationId);
  await waitForService(scope.environment.id, scope.serviceId, "stopped");
  const restart = await api(`services/${scope.serviceId}/desired`, { body: { desired: "running" }, expect: 202 });
  await waitForOperation(restart.operationId);
  await waitForService(scope.environment.id, scope.serviceId, "running");
  samples.serviceRestartRecovery.push(elapsed(startedRestart));
}

async function stopBenchmarkService(scope) {
  if (!scope?.serviceId) return;
  stage = "stopping benchmark service";
  const stop = await api(`services/${scope.serviceId}/desired`, { body: { desired: "stopped" }, expect: 202 });
  await waitForOperation(stop.operationId);
  await waitForService(scope.environment.id, scope.serviceId, "stopped");
}

async function createBenchmarkScope() {
  const project = await api("projects", { body: { name: `release-benchmark-${runId}` }, expect: 201 });
  const environment = await api("environments", { body: { projectId: project.id, name: `development-${runId}` }, expect: 201 });
  const hostname = `release-benchmark-${runId}.localhost`;
  return {
    project,
    environment,
    serviceId: null,
    serviceSpec: { name: `web-${runId}`, kind: "web", image, port: 3000, domains: [hostname], variables: {}, bindings: {}, limits: { memoryMB: 64 } },
  };
}

async function runIteration(index, scope, samples, resourceUsage) {
  const suffix = `${runId}-${index}`;
  stage = `creating benchmark scope ${index}`;
  const environmentScope = { environmentId: scope.environment.id };
  let group = null;
  let operationFailure = null;
  try {
    group = await measured(samples, "groupCreate", () => platform("groups", "create", { ...environmentScope, name: `measure-${suffix}`, maxResources: 8 }));
    stage = `measuring Micro DB create ${index}`;
    const database = await measured(samples, "microDatabaseCreate", () => platform("databases", "create", { ...environmentScope, groupId: group.id, name: `metrics-${suffix}` }));
    await measured(samples, "microDatabaseWrite", () => platform("databases", "insert", { ...environmentScope, groupId: group.id, resourceId: database.id, id: "sample", kind: "benchmark", value: { index }, expectedRevision: 0 }));

    stage = `measuring static Site publish ${index}`;
    const site = await measured(samples, "siteCreate", () => platform("sites", "create", { ...environmentScope, groupId: group.id, name: `site-${suffix}` }));
    await measured(samples, "sitePublish", () => platform("sites", "publish", { ...environmentScope, groupId: group.id, resourceId: site.id, expectedRevision: site.revision, files: { "index.html": Buffer.from(`<main>release benchmark ${index}</main>`).toString("base64url") } }));

    stage = `measuring dynamic Worker cold run ${index}`;
    const code = Buffer.from("async (input) => ({ index: Number(input.index) + 1 })").toString("base64url");
    const worker = await platform("workers", "create", { ...environmentScope, groupId: group.id, name: `worker-${suffix}`, trusted: true, code });
    const firstRun = await measured(samples, "workerColdRun", () => platform("workers", "run", { ...environmentScope, groupId: group.id, workerId: worker.id, input: { index }, idempotencyKey: `cold-${index}` }));
    assert.equal(firstRun.status, "succeeded");

    stage = `measuring service deploy and restart ${index}`;
    await measureServiceLifecycle(scope, samples);
    resourceUsage.push(await containerUsage());
  } catch (error) {
    operationFailure = benchmarkFailure(stage, error);
  }
  let cleanupFailure = null;
  if (group) {
    stage = `checking group cleanup ${index}`;
    try {
      await measured(samples, "groupCleanup", () => platform("groups", "delete", { ...environmentScope, id: group.id }));
      await platform("databases", "list", { ...environmentScope, groupId: group.id }, { expect: 409 });
    } catch (error) {
      cleanupFailure = benchmarkFailure(stage, error);
    }
  }
  if (operationFailure) throw operationFailure;
  if (cleanupFailure) throw cleanupFailure;
}

async function main() {
  requireOptIn();
  stage = "checking dedicated Compose services";
  await verifyRequiredComposeServices();
  stage = "verifying dedicated Control port and instance ownership";
  await verifyControlTarget();
  await commandOutput("docker", ["build", "--pull=false", "-t", image, frontendDirectory]);
  await authenticate();
  const samples = { groupCreate: [], groupCleanup: [], microDatabaseCreate: [], microDatabaseWrite: [], siteCreate: [], sitePublish: [], workerColdRun: [], serviceDeploy: [], serviceRestartRecovery: [] };
  const resourceUsage = [];
  const deadline = configuration.durationSeconds ? Date.now() + configuration.durationSeconds * 1_000 : null;
  const failures = [];
  let attempts = 0, completed = 0, scope;
  try {
    stage = "creating reusable benchmark service scope";
    scope = await createBenchmarkScope();
    // A duration run is time-bounded rather than iteration-bounded. This keeps
    // the default one-shot behavior but cannot accidentally end a soak after
    // only its first successful sample.
    while (deadline ? Date.now() < deadline : attempts < configuration.iterations) {
      attempts += 1;
      try {
        await runIteration(attempts, scope, samples, resourceUsage);
        completed += 1;
      } catch (error) {
        failures.push({ iteration: attempts, stage: error?.benchmarkStage ?? stage, classification: classifyBenchmarkFailure(error) });
      }
      const remaining = deadline ? deadline - Date.now() : null;
      if (remaining !== null) {
        if (remaining < configuration.intervalSeconds * 1_000) break;
        await new Promise((done) => setTimeout(done, configuration.intervalSeconds * 1_000));
      } else if (attempts < configuration.iterations) {
        await new Promise((done) => setTimeout(done, configuration.intervalSeconds * 1_000));
      }
    }
  } finally {
    await stopBenchmarkService(scope);
  }
  process.stdout.write(`${JSON.stringify({ kind: "knotplane.release-benchmark", version: 1, runId, attempts, iterations: completed, failures, configuration, timings: summarizeMeasurements(samples), containerUsage: resourceUsage })}\n`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`Knotplane release benchmark failed during ${error?.benchmarkStage ?? stage}: ${classifyBenchmarkFailure(error)}\n`);
  process.exitCode = 1;
});
