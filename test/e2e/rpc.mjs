#!/usr/bin/env node
/**
 * Opt-in service-RPC verification. It builds one disposable fixture from the
 * emitted SDK only, then deploys a private bot and public caller in a new
 * protected Environment. It never targets an existing app, remote host, or
 * non-loopback Control plane.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const command = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const fixtureDirectory = resolve(coreDirectory, "test/e2e/rpc-fixture");
const sdkDist = resolve(coreDirectory, "../sdk/packages/rpc/dist");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const httpsPort = Number.parseInt(process.env.KNOTPLANE_E2E_HTTPS_PORT ?? "8443", 10);
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "300000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
const image = `knotplane-rpc-fixture:${runId}`;
let cookie = "";
let stage = "preflight";

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1" || process.env.KNOTPLANE_E2E_RPC !== "1")
    throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_RPC=1.");
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname)) throw new Error("KNOTPLANE_E2E_URL must use loopback");
  if (!/^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(composeProject)) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must be dedicated");
  if (!Number.isInteger(httpsPort) || httpsPort < 1024 || httpsPort > 65_535) throw new Error("KNOTPLANE_E2E_HTTPS_PORT is invalid");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be between 10000 and 600000");
}

async function run(file, args, options = {}) {
  return (await command(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options })).stdout;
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

async function api(path, { method = "GET", body, expect = 200 } = {}) {
  const headers = { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) };
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const payload = (response.headers.get("content-type") ?? "").includes("application/json") ? await response.json() : await response.text();
  if (response.status !== expect) {
    const message = payload && typeof payload === "object" && "error" in payload ? String(payload.error).slice(0, 240) : `HTTP ${response.status}`;
    throw new Error(`${method} /${path.replace(/^\//, "")} returned ${response.status}: ${message}`);
  }
  const match = response.headers.get("set-cookie")?.match(/(?:^|,\s*)kp_session=([^;]+)/);
  if (match) cookie = `kp_session=${match[1]}`;
  return payload;
}

async function postFailure(path, body, status) {
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const payload = await response.json();
  assert.equal(response.status, status, `${path} should return ${status}`);
  assert.equal(typeof payload.error, "string", `${path} should return a structured error`);
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try { const value = await task(); if (value) return value; }
    catch (failure) { lastError = failure instanceof Error ? failure.message : "unknown error"; }
    await new Promise((done) => setTimeout(done, 750));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 240)}`);
}

async function httpsJson(host, path) {
  return new Promise((resolvePromise, reject) => {
    const request = https.request({ hostname: "127.0.0.1", port: httpsPort, path, method: "GET", headers: { host }, servername: host, rejectUnauthorized: false, timeout: 8_000 }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        try { resolvePromise({ status: response.statusCode ?? 500, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch { reject(new Error("RPC fixture returned invalid JSON")); }
      });
    });
    request.once("timeout", () => request.destroy(new Error("HTTPS request timed out")));
    request.once("error", reject);
    request.end();
  });
}

async function httpsStatus(host, path) {
  return new Promise((resolvePromise, reject) => {
    const request = https.request({ hostname: "127.0.0.1", port: httpsPort, path, method: "GET", headers: { host }, servername: host, rejectUnauthorized: false, timeout: 8_000 }, (response) => {
      response.resume();
      response.on("end", () => resolvePromise(response.statusCode ?? 500));
    });
    request.once("timeout", () => request.destroy(new Error("HTTPS request timed out")));
    request.once("error", reject);
    request.end();
  });
}

function rpcContract() {
  return {
    port: 3101,
    versions: {
      v1: {
        getGuild: { input: ["string"], output: { nullable: { object: { id: "string", name: "string", memberCount: "number" } } }, timeoutMs: 1500, maxConcurrent: 8, routing: ["shard", "route"] },
        getStats: { input: [], output: { object: { guilds: "number", ping: "number" } }, timeoutMs: 1500, maxConcurrent: 8, routing: ["shard", "broadcast"] },
      },
    },
  };
}

function services(domain, bindings = { BOT: { service: "rpc-bot", version: "v1", methods: ["getGuild", "getStats"] } }) {
  return [
    { name: "rpc-bot", kind: "bot", image, variables: { KNOTPLANE_RPC_FIXTURE_ROLE: "bot" }, bindings: {}, rpc: rpcContract(), limits: { memoryMB: 64 } },
    { name: "rpc-web", kind: "web", image, port: 3000, domains: [domain], variables: { KNOTPLANE_RPC_FIXTURE_ROLE: "web" }, bindings: {}, rpcBindings: bindings, limits: { memoryMB: 64 } },
  ];
}

function service(state, environmentId, name) {
  return state.services.find((item) => item.environmentId === environmentId && item.name === name);
}

async function waitForChange(id) {
  return waitFor(`change ${id}`, async () => {
    const change = await api(`changes/${id}`);
    if (change.status === "partially_failed" || change.status === "rejected") throw new Error("RPC Change failed");
    return change.status === "applied" ? change : null;
  });
}

async function waitForService(environmentId, name) {
  return waitFor(`service ${name}`, async () => {
    const current = service(await api("state"), environmentId, name);
    if (current?.state === "failed") throw new Error(current.lastError ?? "service failed");
    return current?.state === "running" ? current : null;
  });
}

async function buildFixture() {
  const context = await fs.mkdtemp(resolve(tmpdir(), "knotplane-rpc-e2e-"));
  try {
    const dist = await fs.stat(sdkDist);
    if (!dist.isDirectory()) throw new Error("SDK RPC dist is required; run npm --prefix ../sdk run build first");
    await fs.access(resolve(sdkDist, "index.js"));
    await fs.copyFile(resolve(fixtureDirectory, "Dockerfile"), resolve(context, "Dockerfile"));
    await fs.copyFile(resolve(fixtureDirectory, "server.mjs"), resolve(context, "server.mjs"));
    await fs.cp(sdkDist, resolve(context, "rpc"), { recursive: true, force: false });
    await run("docker", ["build", "--pull=false", "-t", image, context]);
  } finally {
    await fs.rm(context, { recursive: true, force: true });
  }
}

async function main() {
  requireOptIn();
  stage = "checking dedicated Compose project";
  assert.ok((await run("docker", ["compose", "-p", composeProject, "ps", "--format", "json"])).trim(), `Compose project ${composeProject} is not running`);
  stage = "building a disposable emitted-SDK fixture";
  await buildFixture();
  stage = "authenticating owner";
  await api("login", { method: "POST", body: { password: await ownerPassword() } });

  stage = "proving cross-environment provider references are rejected";
  const project = await api("projects", { method: "POST", body: { name: `rpc-${runId}` }, expect: 201 });
  const isolated = await api("environments", { method: "POST", body: { projectId: project.id, name: `isolated-${runId}` }, expect: 201 });
  await postFailure("changes", {
    environmentId: isolated.id,
    services: [{ name: "other-web", kind: "web", image, port: 3000, domains: [`other-${runId}.localhost`], variables: { KNOTPLANE_RPC_FIXTURE_ROLE: "web" }, bindings: {}, rpcBindings: { BOT: { service: "rpc-bot", version: "v1", methods: ["getStats"] } }, limits: { memoryMB: 64 } }],
  }, 409);

  stage = "creating a protected private RPC release";
  const production = await api("environments", { method: "POST", body: { projectId: project.id, name: "production" }, expect: 201 });
  const domain = `rpc-${runId}.localhost`;
  const release = await api("changes", { method: "POST", body: { environmentId: production.id, services: services(domain) }, expect: 201 });
  assert.equal(release.status, "awaiting_approval");
  await postFailure(`changes/${release.id}/apply`, { specHash: release.specHash }, 409);
  await api(`changes/${release.id}/approve`, { method: "POST", body: { specHash: release.specHash } });
  await api(`changes/${release.id}/apply`, { method: "POST", body: { specHash: release.specHash } });
  await waitForChange(release.id);
  const bot = await waitForService(production.id, "rpc-bot");
  await waitForService(production.id, "rpc-web");
  await waitFor("typed RPC caller ingress", async () => (await httpsJson(domain, "/health")).status === 200);

  stage = "calling declared methods and rejecting unsigned transport";
  const called = await httpsJson(domain, "/call");
  assert.equal(called.status, 200);
  assert.deepEqual(called.body, { stats: { guilds: 2, ping: 7 }, guild: { id: "175928847299117063", name: "Knotplane fixture", memberCount: 42 } });
  const unsigned = await httpsJson(domain, "/unsigned");
  assert.equal(unsigned.status, 200); assert.equal(unsigned.body.status, 403);
  const invalid = await httpsJson(domain, "/invalid");
  assert.equal(invalid.status, 200); assert.equal(invalid.body.code, "invalid_input");
  const usage = await waitFor("receiver RPC usage", async () => {
    const current = await api(`services/${bot.id}/rpc/usage`);
    return current.items.some((item) => item.caller === "rpc-web" && item.method === "getStats" && item.outcome === "ok") ? current : null;
  });
  assert.ok(usage.items.some((item) => item.method === "getGuild" && item.outcome === "ok"));

  stage = "protecting binding removal, denying it before approval, and recovering it";
  const removed = await api(`services/${service(await api("state"), production.id, "rpc-web").id}/rpc/plan`, { method: "POST", body: { rpcBindings: {} }, expect: 201 });
  assert.equal(removed.status, "awaiting_approval");
  await postFailure(`changes/${removed.id}/apply`, { specHash: removed.specHash }, 409);
  await api(`changes/${removed.id}/approve`, { method: "POST", body: { specHash: removed.specHash } });
  await api(`changes/${removed.id}/apply`, { method: "POST", body: { specHash: removed.specHash } });
  await waitForChange(removed.id);
  await waitFor("removed Binding denial", async () => (await httpsStatus(domain, "/call")) !== 200);

  const restored = await api(`services/${service(await api("state"), production.id, "rpc-web").id}/rpc/plan`, { method: "POST", body: { rpcBindings: { BOT: { service: "rpc-bot", version: "v1", methods: ["getGuild", "getStats"] } } }, expect: 201 });
  assert.equal(restored.status, "awaiting_approval");
  await api(`changes/${restored.id}/approve`, { method: "POST", body: { specHash: restored.specHash } });
  await api(`changes/${restored.id}/apply`, { method: "POST", body: { specHash: restored.specHash } });
  await waitForChange(restored.id);
  await waitFor("restored Binding", async () => (await httpsJson(domain, "/call")).status === 200);
  process.stdout.write(`Knotplane isolated service-RPC test passed for ${composeProject}.\n`);
}

main().catch((failure) => {
  process.stderr.write(`Knotplane service-RPC E2E failed during ${stage}: ${failure instanceof Error ? failure.message : "unknown error"}\n`);
  process.exitCode = 1;
});
