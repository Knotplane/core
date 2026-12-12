#!/usr/bin/env node
/** Opt-in P1B pre-deploy check. It leaves all created data in the disposable project. */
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
const frontendDirectory = resolve(coreDirectory, "test/e2e/frontend");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "240000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
const image = `knotplane-predeploy-frontend:${runId}`;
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
  if (!configured) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is required for pre-deploy verification");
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
    try { const result = await task(); if (result) return result; }
    catch (error) {
      if (error instanceof TerminalFailure) throw error;
      lastError = error instanceof Error ? error.message : "unknown error";
    }
    await new Promise((done) => setTimeout(done, 750));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

async function waitForChange(id, expected) {
  return waitFor(`change ${id}`, async () => {
    const change = await api(`changes/${id}`);
    if (change.status === "applied" || change.status === "partially_failed") {
      if (change.status === expected) return change;
      throw new TerminalFailure(`change completed as ${change.status}, expected ${expected}`);
    }
    return null;
  });
}

async function httpsGet(host) {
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

function spec(host, preDeploy, variables = {}) {
  return { name: "predeploy-web", kind: "web", image, port: 3000, domains: [host], bindings: {}, variables, limits: { memoryMB: 64 }, preDeploy };
}

async function applyProtected(change) {
  assert.equal(change.status, "awaiting_approval");
  await api(`changes/${change.id}/approve`, { method: "POST", body: { specHash: change.specHash } });
  const applied = await api(`changes/${change.id}/apply`, { method: "POST", body: { specHash: change.specHash } });
  assert.equal(applied.status, "applying");
}

async function main() {
  requireOptIn();
  stage = "checking dedicated Compose project";
  assert.ok((await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"])).trim(), `Compose project ${composeProject} is not running`);
  stage = "building a disposable web fixture";
  await command("docker", ["build", "--pull=false", "-t", image, frontendDirectory]);
  stage = "authenticating owner";
  await api("login", { method: "POST", body: { password: await ownerPassword() } });

  stage = "deploying an approved pre-deploy command";
  const project = await api("projects", { method: "POST", body: { name: `predeploy-${runId}` }, expect: 201 });
  const production = await api("environments", { method: "POST", body: { projectId: project.id, name: "production" }, expect: 201 });
  assert.equal(production.protected, true);
  const hostname = `predeploy-${runId}.localhost`;
  const safeToken = `predeploy-${randomUUID()}`;
  const initial = await api("changes", {
    method: "POST", body: { environmentId: production.id, services: [spec(hostname, ["node", "-e", "if (!process.env.PRE_DEPLOY_TOKEN) process.exit(17)"], { PRE_DEPLOY_TOKEN: safeToken })] }, expect: 201,
  });
  assert.equal(JSON.stringify(initial).includes(safeToken), false, "change response must not expose a pre-deploy secret");
  await applyProtected(initial);
  await waitForChange(initial.id, "applied");
  const initialState = await api("state");
  const initialService = initialState.services.find((item) => item.environmentId === production.id && item.name === "predeploy-web");
  assert.equal(initialService?.state, "running");
  assert.ok(initialService?.revisionId);
  assert.equal((await httpsGet(hostname)).status, 200, "initial route must serve after successful pre-deploy");

  stage = "rejecting a failed pre-deploy while keeping the current route live";
  const failed = await api("changes", {
    method: "POST", body: { environmentId: production.id, services: [spec(hostname, ["node", "-e", "process.exit(23)"], { PRE_DEPLOY_TOKEN: safeToken, DEPLOY_ATTEMPT: "failed" })] }, expect: 201,
  });
  assert.equal(JSON.stringify(failed).includes(safeToken), false, "failed plan must not expose a pre-deploy secret");
  await applyProtected(failed);
  const failedChange = await waitForChange(failed.id, "partially_failed");
  assert.ok(failedChange.items.some((item) => item.status === "failed"), "change must record the failed pre-deploy item");
  assert.equal(JSON.stringify(failedChange).includes(safeToken), false, "failure record must not expose a pre-deploy secret");
  const afterFailure = await api("state");
  const unchanged = afterFailure.services.find((item) => item.id === initialService.id);
  assert.equal(unchanged?.state, "running", "failed pre-deploy must keep the old revision running");
  assert.equal(unchanged?.revisionId, initialService.revisionId, "failed pre-deploy must not switch revision");
  assert.equal((await httpsGet(hostname)).status, 200, "failed pre-deploy must preserve the public route");

  stage = "checking failed transient jobs are not left running";
  const serviceContainers = (await command("docker", ["ps", "-aq", "--no-trunc", "--filter", `label=io.knotplane.service-id=${initialService.id}`])).trim().split("\n").filter(Boolean);
  assert.equal(serviceContainers.length, 1, "failed pre-deploy must not leave another service container");
  process.stdout.write(`Knotplane pre-deploy test passed for ${composeProject}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Knotplane pre-deploy E2E failed during ${stage}: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
