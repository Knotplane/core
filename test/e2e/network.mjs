#!/usr/bin/env node
/**
 * Opt-in private-network verification. This only creates new uniquely named
 * workloads in the supplied disposable Compose project and never removes data.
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
const image = `knotplane-network-frontend:${runId}`;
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
  if (!value) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is required for network verification");
  const location = isAbsolute(value) ? value : resolve(coreDirectory, value);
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

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try {
      const result = await task();
      if (result) return result;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "unknown error";
    }
    await new Promise((done) => setTimeout(done, 750));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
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

async function waitForServices(environmentId, names) {
  return waitFor(`services in ${environmentId}`, async () => {
    const state = await api("state");
    const rows = names.map((name) => service(state, environmentId, name));
    if (rows.some((item) => item?.state === "failed")) throw new Error("service reconciliation failed");
    return rows.every((item) => item?.state === "running" && item.containerId) ? { state, rows } : null;
  });
}

async function applyChange(body) {
  const planned = await api("changes", { method: "POST", body, expect: 201 });
  if (planned.status === "awaiting_approval") await api(`changes/${planned.id}/approve`, { method: "POST", body: { specHash: planned.specHash } });
  const applied = await api(`changes/${planned.id}/apply`, { method: "POST", body: { specHash: planned.specHash } });
  assert.equal(applied.status, "applying");
  await waitForChange(planned.id);
  return planned;
}

async function requestFrom(containerId, url) {
  const source = "const url=process.argv[1];try{const r=await fetch(url);console.log(JSON.stringify({ok:r.ok,status:r.status,body:await r.text()}))}catch(e){console.log(JSON.stringify({ok:false,error:e instanceof Error?e.message:String(e)}))}";
  const output = await command("docker", ["exec", containerId, "node", "--input-type=module", "-e", source, url]);
  return JSON.parse(output);
}

async function variable(containerId, name) {
  const output = await command("docker", ["exec", containerId, "node", "-e", `process.stdout.write(process.env[${JSON.stringify(name)}] ?? "")`]);
  return output;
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

function web(name, domain, links = {}) {
  return { name, kind: "web", image, port: 3000, domains: domain ? [domain] : [], bindings: {}, links, limits: { memoryMB: 64 } };
}

async function main() {
  requireOptIn();
  stage = "checking dedicated Compose project";
  assert.ok((await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"])).trim(), `Compose project ${composeProject} is not running`);
  stage = "building a disposable network probe";
  await command("docker", ["build", "--pull=false", "-t", image, frontendDirectory]);
  stage = "authenticating owner";
  await api("login", { method: "POST", body: { password: await ownerPassword() } });

  stage = "creating same-environment services";
  const project = await api("projects", { method: "POST", body: { name: `network-${runId}` }, expect: 201 });
  const primary = await api("environments", { method: "POST", body: { projectId: project.id, name: "development" }, expect: 201 });
  const aHost = `network-a-${runId}.localhost`;
  await applyChange({ environmentId: primary.id, services: [web("network-a", aHost), web("network-b")] });
  const primaryReady = await waitForServices(primary.id, ["network-a", "network-b"]);
  const [networkA, networkB] = primaryReady.rows;
  assert.equal((await httpsGet(aHost)).status, 200, "public route must reach the same private-network service");

  stage = "proving two-way direct private HTTP";
  const aToB = await requestFrom(networkA.containerId, "http://network-b.knotplane.internal:3000/health");
  const bToA = await requestFrom(networkB.containerId, "http://network-a.knotplane.internal:3000/health");
  assert.deepEqual(aToB, { ok: true, status: 200, body: "{\"ok\":true}\n" });
  assert.deepEqual(bToA, { ok: true, status: 200, body: "{\"ok\":true}\n" });

  stage = "proving optional reciprocal URL references";
  await applyChange({ environmentId: primary.id, services: [web("mutual-a", undefined, { PEER_URL: "mutual-b" }), web("mutual-b", undefined, { PEER_URL: "mutual-a" })] });
  const mutualReady = await waitForServices(primary.id, ["mutual-a", "mutual-b"]);
  const [mutualA, mutualB] = mutualReady.rows;
  assert.equal(await variable(mutualA.containerId, "PEER_URL"), "http://mutual-b.knotplane.internal:3000");
  assert.equal(await variable(mutualB.containerId, "PEER_URL"), "http://mutual-a.knotplane.internal:3000");
  assert.equal((await requestFrom(mutualA.containerId, await variable(mutualA.containerId, "PEER_URL") + "/health")).status, 200);
  assert.equal((await requestFrom(mutualB.containerId, await variable(mutualB.containerId, "PEER_URL") + "/health")).status, 200);

  stage = "proving environment isolation";
  const isolated = await api("environments", { method: "POST", body: { projectId: project.id, name: "staging" }, expect: 201 });
  await applyChange({ environmentId: isolated.id, services: [web("isolated-probe")] });
  const isolatedReady = await waitForServices(isolated.id, ["isolated-probe"]);
  const crossEnvironment = await requestFrom(isolatedReady.rows[0].containerId, "http://network-b.knotplane.internal:3000/health");
  assert.equal(crossEnvironment.ok, false, `a service must not reach another environment: ${JSON.stringify(crossEnvironment)}`);

  stage = "complete";
  process.stdout.write(`Knotplane private network test passed for ${composeProject}.\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "unknown error";
  process.stderr.write(`Knotplane private network E2E failed during ${stage}: ${message}\n`);
  process.exitCode = 1;
});
