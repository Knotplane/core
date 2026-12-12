#!/usr/bin/env node
/**
 * Opt-in Railway-like P1A verification. It creates a unique project but
 * deliberately never cleans it up or removes any Docker data.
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
const frontendDirectory = resolve(coreDirectory, "test/e2e/frontend");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "240000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
const frontendImage = `knotplane-p1a-frontend:${runId}`;
const hostname = `p1a-${runId}.localhost`;
const sealedValue = `p1a-sealed-${randomUUID()}`;
let cookie = "";
let stage = "preflight";

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname)) throw new Error("KNOTPLANE_E2E_URL must use loopback");
  if (!/^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(composeProject)) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must be a dedicated knotplane-check or knotplane-e2e project");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be between 10000 and 600000");
}

async function command(file, args, options = {}) {
  const result = await execFileAsync(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options });
  return result.stdout;
}

async function ownerPassword() {
  const value = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
  if (!value) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is required for P1A verification");
  const location = isAbsolute(value) ? value : resolve(coreDirectory, value);
  if (relative(coreDirectory, location) === "" || !relative(coreDirectory, location).startsWith("..")) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be outside the repository");
  const details = await fs.lstat(location);
  if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be a regular mode-0600 file");
  const password = await fs.readFile(location, "utf8");
  if (password.length < 12 || password.length > 1024 || /[\r\n]/.test(password)) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE contains an invalid password");
  return password;
}

async function api(path, { method = "GET", body, expect = 200 } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const contentType = response.headers.get("content-type") ?? "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  if (response.status !== expect) {
    const message = payload && typeof payload === "object" && "error" in payload ? String(payload.error).slice(0, 300) : `HTTP ${response.status}`;
    throw new Error(`${method} /${path.replace(/^\//, "")} returned ${response.status}: ${message}`);
  }
  const match = response.headers.get("set-cookie")?.match(/(?:^|,\s*)kp_session=([^;]+)/);
  if (match) cookie = `kp_session=${match[1]}`;
  return payload;
}

async function apiFailure(path, options, status) {
  const headers = { accept: "application/json", "content-type": "application/json", ...(cookie ? { cookie } : {}) };
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { ...options, headers });
  const payload = await response.json();
  assert.equal(response.status, status, `${path} should return ${status}`);
  assert.equal(typeof payload.error, "string", `${path} should return structured error`);
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let error = "condition was not met";
  while (Date.now() < deadline) {
    try {
      const result = await task();
      if (result) return result;
    } catch (failure) {
      error = failure instanceof Error ? failure.message : "unknown error";
    }
    await new Promise((done) => setTimeout(done, 750));
  }
  throw new Error(`${label} timed out: ${error.slice(0, 300)}`);
}

function service(state, environmentId, name) {
  return state.services.find((item) => item.environmentId === environmentId && item.name === name);
}

async function waitForChange(id) {
  return waitFor(`change ${id}`, async () => {
    const change = await api(`changes/${id}`);
    if (change.status === "partially_failed") throw new Error(JSON.stringify(change.items));
    return change.status === "applied" ? change : null;
  });
}

async function waitForEnvironment(environmentId, names) {
  return waitFor(`environment ${environmentId}`, async () => {
    const state = await api("state");
    const services = names.map((name) => service(state, environmentId, name));
    if (services.some((item) => item?.state === "failed")) throw new Error("service reconciliation failed");
    return services.every((item) => item?.state === "running") ? { state, services } : null;
  });
}

function httpsGet(host, pathname = "/") {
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

function spec(environmentId, domain) {
  return {
    environmentId,
    resources: [{ name: "db", type: "postgresql" }, { name: "cache", type: "valkey" }],
    services: [
      { name: "backend", kind: "web", image: "knotplane-counter:local", port: 3000, domains: [], bindings: { DB: "db", CACHE: "cache" }, variables: { P1A_SEALED: sealedValue }, limits: { memoryMB: 128 } },
      { name: "frontend", kind: "web", image: frontendImage, port: 3000, domains: [domain], bindings: {}, links: { BACKEND: "backend" }, limits: { memoryMB: 64 } },
    ],
  };
}

async function main() {
  requireOptIn();
  stage = "checking disposable Compose project";
  const compose = await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"]);
  assert.ok(compose.trim(), `Compose project ${composeProject} is not running`);
  await command("docker", ["image", "inspect", "knotplane-counter:local"]);
  stage = "building isolated frontend fixture";
  await command("docker", ["build", "--pull=false", "-t", frontendImage, frontendDirectory]);
  stage = "authenticating owner";
  const password = await ownerPassword();
  await api("login", { method: "POST", body: { password } });
  assert.equal((await api("session")).authenticated, true);

  stage = "creating protected application environment";
  const project = await api("projects", { method: "POST", body: { name: `p1a-${runId}` }, expect: 201 });
  const production = await api("environments", { method: "POST", body: { projectId: project.id, name: "production" }, expect: 201 });
  assert.equal(production.protected, true, "production must be protected");
  await apiFailure("resources", { method: "POST", body: JSON.stringify({ environmentId: production.id, name: "direct-db", type: "postgresql" }) }, 409);

  stage = "staging and approving the application graph";
  const planned = await api("changes", { method: "POST", body: spec(production.id, hostname), expect: 201 });
  assert.equal(planned.status, "awaiting_approval");
  assert.equal(JSON.stringify(planned).includes("DATABASE_URL"), false, "change response must not expose runtime credentials");
  await apiFailure(`changes/${planned.id}/approve`, { method: "POST", body: JSON.stringify({ specHash: `${planned.specHash}wrong` }) }, 409);
  const approved = await api(`changes/${planned.id}/approve`, { method: "POST", body: { specHash: planned.specHash } });
  assert.equal(approved.status, "approved");
  const applied = await api(`changes/${planned.id}/apply`, { method: "POST", body: { specHash: planned.specHash } });
  assert.equal(applied.status, "applying");
  await waitForChange(planned.id);
  const productionReady = await waitForEnvironment(production.id, ["backend", "frontend"]);
  assert.equal(JSON.stringify(productionReady.state).includes(sealedValue), false, "state must not expose a sealed value");
  assert.deepEqual(service(productionReady.state, production.id, "frontend").links, { BACKEND: "backend" });

  stage = "calling backend through the frontend binding";
  const productionHealth = await httpsGet(hostname, "/health");
  assert.equal(productionHealth.status, 200, "production must be ready before the counter request");
  const first = await httpsGet(hostname);
  assert.equal(first.status, 200, `frontend returned ${first.status}`);
  const firstPayload = JSON.parse(first.body);
  assert.equal(firstPayload.hits, 1);
  assert.equal(firstPayload.cachedHits, "1");
  const second = await httpsGet(hostname);
  assert.equal(second.status, 200);
  assert.equal(JSON.parse(second.body).hits, 2);

  stage = "creating an isolated preview environment";
  const preview = await api("previews", { method: "POST", body: { sourceEnvironmentId: production.id, name: `preview-${runId}`, ttlHours: 1 }, expect: 201 });
  await waitForChange(preview.change.id);
  const previewReady = await waitForEnvironment(preview.environment.id, ["backend", "frontend"]);
  const previewFrontend = service(previewReady.state, preview.environment.id, "frontend");
  const previewHost = previewFrontend.domains[0];
  assert.ok(previewHost.endsWith(".localhost"), "preview needs a unique local URL");
  assert.notEqual(previewHost, hostname, "preview must not reuse production domain");
  assert.deepEqual(previewFrontend.links, { BACKEND: "backend" });
  assert.deepEqual(service(previewReady.state, preview.environment.id, "backend").variableNames, [], "preview must not copy source sealed values");
  const previewHealth = await httpsGet(previewHost, "/health");
  assert.equal(previewHealth.status, 200, "preview must be ready before the counter request");
  const previewRequest = await httpsGet(previewHost);
  assert.equal(previewRequest.status, 200);
  assert.equal(JSON.parse(previewRequest.body).hits, 1, "preview DB must start independently from production");
  const productionAfterPreview = await httpsGet(hostname);
  assert.equal(JSON.parse(productionAfterPreview.body).hits, 3, "preview must not write production DB");

  stage = "closing preview without deleting its data";
  const closed = await api(`previews/${preview.environment.id}/close`, { method: "POST", body: {} });
  assert.ok(closed.closedAt, "preview close must be recorded");
  await waitFor("closed preview workloads", async () => {
    const state = await api("state");
    const previewServices = state.services.filter((item) => item.environmentId === preview.environment.id);
    const previewResources = state.resources.filter((item) => item.environmentId === preview.environment.id);
    return previewServices.every((item) => item.state === "stopped") && previewResources.every((item) => item.state === "stopped") ? state : null;
  });
  const unavailable = await httpsGet(previewHost);
  assert.ok(unavailable.status === 404 || unavailable.status === 502 || unavailable.status === 503, `closed preview route returned ${unavailable.status}`);

  stage = "complete";
  process.stdout.write(`Knotplane P1A application graph test passed for ${composeProject}.\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "unknown error";
  process.stderr.write(`Knotplane P1A E2E failed during ${stage}: ${message}\n`);
  process.exitCode = 1;
});
