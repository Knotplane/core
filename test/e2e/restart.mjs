#!/usr/bin/env node
/** Opt-in P1B check. Creates only fresh data in a disposable Compose project. */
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
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "240000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
const image = `knotplane-restart-frontend:${runId}`;
let cookie = "";
let stage = "preflight";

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
  if (!configured) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is required for restart verification");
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
  const isJson = (response.headers.get("content-type") ?? "").includes("application/json");
  const payload = isJson ? await response.json() : await response.text();
  if (response.status !== expect) throw new Error(`${method} /${path.replace(/^\//, "")} returned ${response.status}: ${typeof payload === "object" && payload && "error" in payload ? String(payload.error).slice(0, 300) : `HTTP ${response.status}`}`);
  const match = response.headers.get("set-cookie")?.match(/(?:^|,\s*)kp_session=([^;]+)/);
  if (match) cookie = `kp_session=${match[1]}`;
  return payload;
}

async function apiFailure(path, body, status) {
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const payload = await response.json();
  assert.equal(response.status, status, `POST ${path} should return ${status}`);
  assert.equal(typeof payload.error, "string", `POST ${path} should return a structured error`);
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try { const result = await task(); if (result) return result; }
    catch (error) { lastError = error instanceof Error ? error.message : "unknown error"; }
    await new Promise((done) => setTimeout(done, 750));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

function service(state, environmentId, name) { return state.services.find((item) => item.environmentId === environmentId && item.name === name); }
async function waitForChange(id) { return waitFor(`change ${id}`, async () => { const change = await api(`changes/${id}`); if (change.status === "partially_failed") throw new Error(JSON.stringify(change.items)); return change.status === "applied" ? change : null; }); }
async function waitForService(environmentId, name) { return waitFor(`service ${name}`, async () => { const current = service(await api("state"), environmentId, name); if (current?.state === "failed") throw new Error(current.lastError ?? "service reconciliation failed"); return current?.state === "running" && current.containerId ? current : null; }); }
async function inspect(containerId) { return JSON.parse(await command("docker", ["inspect", "--format", "{{json .State}}", containerId])); }
async function containersFor(serviceId) { const output = await command("docker", ["ps", "-aq", "--no-trunc", "--filter", `label=io.knotplane.service-id=${serviceId}`]); return output.trim() ? output.trim().split("\n") : []; }

function httpsGet(host) {
  return new Promise((resolvePromise, reject) => {
    const request = https.request({ hostname: "127.0.0.1", port: Number.parseInt(process.env.KNOTPLANE_E2E_HTTPS_PORT ?? "8443", 10), path: "/health", method: "GET", headers: { host }, servername: host, rejectUnauthorized: false, timeout: 8_000 }, (response) => {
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
  assert.ok((await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"])).trim(), `Compose project ${composeProject} is not running`);
  stage = "building a disposable restart probe";
  await command("docker", ["build", "--pull=false", "-t", image, resolve(coreDirectory, "test/e2e/frontend")]);
  stage = "authenticating owner";
  await api("login", { method: "POST", body: { password: await ownerPassword() } });

  stage = "creating an approved protected service";
  const project = await api("projects", { method: "POST", body: { name: `restart-${runId}` }, expect: 201 });
  const production = await api("environments", { method: "POST", body: { projectId: project.id, name: "production" }, expect: 201 });
  assert.equal(production.protected, true, "production must require approval");
  const hostname = `restart-${runId}.localhost`;
  const deploy = await api("changes", { method: "POST", body: { environmentId: production.id, services: [{ name: "restart-probe", kind: "web", image, port: 3000, domains: [hostname], bindings: {}, limits: { memoryMB: 64 } }] }, expect: 201 });
  assert.equal(deploy.status, "awaiting_approval");
  await api(`changes/${deploy.id}/approve`, { method: "POST", body: { specHash: deploy.specHash } });
  await api(`changes/${deploy.id}/apply`, { method: "POST", body: { specHash: deploy.specHash } });
  await waitForChange(deploy.id);
  const before = await waitForService(production.id, "restart-probe");
  const beforeState = await inspect(before.containerId);
  assert.equal(beforeState.Running, true);
  assert.equal((await httpsGet(hostname)).status, 200, "service must be healthy before restart");
  assert.deepEqual(await containersFor(before.id), [before.containerId], "service must have exactly one owned container before restart");

  stage = "staging restart without changing the running service";
  const restart = await api("changes", { method: "POST", body: { environmentId: production.id, actions: [{ serviceId: before.id, action: "restart" }] }, expect: 201 });
  assert.equal(restart.status, "awaiting_approval");
  assert.equal(restart.items.length, 1);
  assert.equal(restart.items[0].action, "restart");
  await apiFailure(`changes/${restart.id}/apply`, { specHash: restart.specHash }, 409);
  assert.deepEqual(await inspect(before.containerId), beforeState, "unapproved restart must not touch the container");
  await api(`changes/${restart.id}/approve`, { method: "POST", body: { specHash: restart.specHash } });
  assert.deepEqual(await inspect(before.containerId), beforeState, "approval alone must not touch the container");

  stage = "applying restart and restoring health";
  await api(`changes/${restart.id}/apply`, { method: "POST", body: { specHash: restart.specHash } });
  await waitForChange(restart.id);
  const after = await waitForService(production.id, "restart-probe");
  const afterState = await inspect(after.containerId);
  assert.equal(after.containerId, before.containerId, "restart must retain the owned container");
  assert.equal(after.revisionId, before.revisionId, "restart must retain the deployed revision");
  assert.equal(afterState.Running, true);
  assert.notEqual(afterState.StartedAt, beforeState.StartedAt, "restart must start the same container again");
  assert.equal((await httpsGet(hostname)).status, 200, "service must be healthy after restart");
  assert.deepEqual(await containersFor(after.id), [after.containerId], "restart must not create a second container");

  stage = "proving ordinary polling is inert";
  const settledStartedAt = afterState.StartedAt;
  for (let index = 0; index < 4; index += 1) await api("state");
  assert.equal((await inspect(after.containerId)).StartedAt, settledStartedAt, "ordinary polling must not restart the service");
  assert.deepEqual(await containersFor(after.id), [after.containerId], "ordinary polling must not create a second container");
  process.stdout.write(`Knotplane restart test passed for ${composeProject}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Knotplane restart E2E failed during ${stage}: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
