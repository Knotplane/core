#!/usr/bin/env node
/**
 * Opt-in P2D verification. It creates an isolated public Web service inside a
 * dedicated local Compose project and proves the full zero-floor lifecycle:
 * idle to zero, first HTTPS request wake, then Group cleanup restoring the
 * ordinary direct route.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const command = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "300000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
const image = `knotplane-scale-frontend:${runId}`;
let cookie = "";
let stage = "preflight";

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname)) throw new Error("KNOTPLANE_E2E_URL must use loopback");
  if (!/^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(composeProject)) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must be dedicated");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be between 10000 and 600000");
}

async function commandOutput(file, args, options = {}) {
  const result = await command(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options });
  return result.stdout;
}

async function compose(...args) {
  return commandOutput("docker", ["compose", "-p", composeProject, ...args]);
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

async function api(path, { method = "POST", body, expect = 200 } = {}) {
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

function platform(domain, action, body) {
  return api(`platform/${domain}/${action}`, { body });
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try { const value = await task(); if (value) return value; }
    catch (error) { lastError = error instanceof Error ? error.message : "unknown error"; }
    await new Promise((done) => setTimeout(done, 750));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

async function authenticate() {
  const session = await waitFor("control plane listener", () => api("session", { method: "GET" }));
  const password = await ownerPassword();
  if (!session.initialized) {
    const token = (await compose("exec", "-T", "control", "cat", "/data/setup-token")).trim();
    assert.ok(token.length >= 24, "control did not provide setup token");
    await api("setup", { body: { token, password }, expect: 201 });
  } else await api("login", { body: { password } });
  assert.ok(cookie, "owner authentication did not issue a session");
}

async function waitForOperation(id) {
  return waitFor(`service operation ${id}`, async () => {
    const operation = await api(`operations/${id}`, { method: "GET" });
    if (operation.state === "failed") throw new Error(operation.error ?? "service reconciliation failed");
    return operation.state === "succeeded" ? operation : null;
  });
}

function service(state, environmentId, id) {
  return state.services.find((item) => item.environmentId === environmentId && item.id === id);
}

async function containersWithLabel(serviceId, label, all = false) {
  const output = await commandOutput("docker", ["ps", all ? "-aq" : "-q", "--filter", `label=io.knotplane.service-id=${serviceId}`, ...(label ? ["--filter", `label=${label}`] : [])]);
  return output.trim() ? output.trim().split("\n") : [];
}

function without(values, excluded) {
  const blocked = new Set(excluded);
  return values.filter((value) => !blocked.has(value));
}

function httpsGet(host) {
  return new Promise((resolvePromise, reject) => {
    const request = https.request({
      hostname: "127.0.0.1",
      port: Number.parseInt(process.env.KNOTPLANE_E2E_HTTPS_PORT ?? "8443", 10),
      path: "/health",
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

async function main() {
  requireOptIn();
  stage = "checking dedicated Compose project";
  assert.ok((await compose("ps", "--format", "json")).trim(), `Compose project ${composeProject} is not running`);
  stage = "building disposable public Web image";
  await commandOutput("docker", ["build", "--pull=false", "-t", image, resolve(coreDirectory, "test/e2e/frontend")]);
  stage = "authenticating owner";
  await authenticate();

  stage = "creating isolated project and public service";
  const project = await api("projects", { body: { name: `scale-${runId}` }, expect: 201 });
  const environment = await api("environments", { body: { projectId: project.id, name: `development-${runId}` }, expect: 201 });
  const scope = { environmentId: environment.id };
  const hostname = `scale-${runId}.localhost`;
  const created = await api("services", {
    body: {
      ...scope, name: `web-${runId}`, image, kind: "web", port: 3000, domains: [hostname],
      variables: {}, bindings: {}, limits: { memoryMB: 64 },
    },
    expect: 202,
  });
  await waitForOperation(created.operationId);
  await waitFor("ordinary route before scaling", async () => (await httpsGet(hostname)).status === 200);

  stage = "creating a Group-owned zero-floor policy";
  const group = await platform("groups", "create", { ...scope, name: `scale-${runId}`, maxResources: 1 });
  const policy = await platform("scale", "configure", {
    ...scope, groupId: group.id, serviceId: created.serviceId,
    replicas: 1, minReplicas: 0, maxReplicas: 1, idleMs: 30_000,
  });
  assert.equal(policy.status.runningReplicas, 1, "scale configure must make the initial replica healthy");
  assert.equal(policy.idleMs, 30_000);
  assert.equal(policy.minReplicas, 0);
  await waitFor("zero-floor wake proxy and initial replica", async () => {
    const [serviceContainers, proxies, response] = await Promise.all([
      containersWithLabel(created.serviceId),
      containersWithLabel(created.serviceId, "io.knotplane.scale-proxy=true"),
      httpsGet(hostname),
    ]);
    // This HTTPS response is intentionally the final access before the idle
    // observation. It updates the wake timestamp and starts the 30s clock.
    const directTargets = without(serviceContainers, proxies);
    return directTargets.length === 1 && proxies.length === 1 && response.status === 200;
  });

  stage = "waiting for 30 second idle scale-to-zero";
  await waitFor("idle zero replicas", async () => {
    const [serviceContainers, proxies, stoppedContainers, status] = await Promise.all([
      containersWithLabel(created.serviceId),
      containersWithLabel(created.serviceId, "io.knotplane.scale-proxy=true"),
      containersWithLabel(created.serviceId, "", true),
      platform("scale", "status", { ...scope, groupId: group.id, serviceId: created.serviceId }),
    ]);
    const directTargets = without(serviceContainers, proxies);
    return directTargets.length === 0 && proxies.length === 1 && stoppedContainers.length >= 1 &&
      status?.runningReplicas === 0 && status?.minReplicas === 0 && status?.idleMs === 30_000;
  });

  stage = "waking from the first HTTPS request";
  const coldResponse = await httpsGet(hostname);
  assert.equal(coldResponse.status, 200, `first HTTPS wake request failed: ${coldResponse.body.slice(0, 300)}`);
  assert.match(coldResponse.body, /"ok":true/);
  await waitFor("woken running replica", async () => {
    const [serviceContainers, proxies, status] = await Promise.all([
      containersWithLabel(created.serviceId),
      containersWithLabel(created.serviceId, "io.knotplane.scale-proxy=true"),
      platform("scale", "status", { ...scope, groupId: group.id, serviceId: created.serviceId }),
    ]);
    return without(serviceContainers, proxies).length === 1 && proxies.length === 1 && status?.runningReplicas === 1;
  });

  stage = "deleting Group and restoring the direct route";
  await platform("groups", "delete", { ...scope, id: group.id });
  await waitFor("scale policy cleanup", async () => {
    const [state, serviceContainers, proxies, allProxies, allReplicas, response] = await Promise.all([
      api("state", { method: "GET" }),
      containersWithLabel(created.serviceId),
      containersWithLabel(created.serviceId, "io.knotplane.scale-proxy=true"),
      containersWithLabel(created.serviceId, "io.knotplane.scale-proxy=true", true),
      containersWithLabel(created.serviceId, "io.knotplane.scale-replica=1", true),
      httpsGet(hostname),
    ]);
    const current = service(state, environment.id, created.serviceId);
    const directTargets = without(serviceContainers, proxies);
    return current?.state === "running" && current.containerId && directTargets.length === 1 && proxies.length === 0 && allProxies.length === 0 && allReplicas.length === 0 && response.status === 200;
  });
  process.stdout.write(`Knotplane Group scaling cleanup test passed for ${composeProject}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Knotplane Group scaling cleanup E2E failed during ${stage}: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
