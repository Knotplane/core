#!/usr/bin/env node
/**
 * Opt-in P1D–P2 verification. It only talks to a disposable, loopback
 * Compose project and creates one uniquely named project/environment.
 * It does not remove Docker data. The final group deletion is a product
 * lifecycle check and invalidates the capability created by this script.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const command = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const sitesUrl = new URL(process.env.KNOTPLANE_E2E_SITES_URL ?? "http://sites.localhost:4311/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "300000", 10);
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
let cookie = "";
let stage = "preflight";

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname)) throw new Error("KNOTPLANE_E2E_URL must use loopback");
  if (sitesUrl.protocol !== "http:" || !/^(?:sites\.localhost|localhost|127\.0\.0\.1|::1)$/.test(sitesUrl.hostname)) throw new Error("KNOTPLANE_E2E_SITES_URL must use a loopback site origin");
  if (!/^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(composeProject)) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must be dedicated");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be between 10000 and 600000");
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

async function compose(...args) {
  return (await command("docker", ["compose", "-p", composeProject, ...args], { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024 })).stdout;
}

async function api(path, { method = "POST", body, expect = 200, token } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  else if (cookie) headers.cookie = cookie;
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = (response.headers.get("content-type") ?? "").includes("application/json") ? await response.json() : await response.text();
  if (response.status !== expect) {
    const message = payload && typeof payload === "object" && "error" in payload ? String(payload.error).slice(0, 300) : `HTTP ${response.status}`;
    throw new Error(`${method} /${path.replace(/^\//, "")} returned ${response.status}: ${message}`);
  }
  const match = response.headers.get("set-cookie")?.match(/(?:^|,\s*)kp_session=([^;]+)/);
  if (match) cookie = `kp_session=${match[1]}`;
  return payload;
}

async function failure(path, body, status, token) {
  const response = await fetch(new URL(path, controlUrl), {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  });
  const payload = await response.json();
  assert.equal(response.status, status, `${path} should return ${status}`);
  assert.equal(typeof payload.error, "string", `${path} should return a structured error`);
}

async function siteGet(path) {
  const port = Number(sitesUrl.port || 80);
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: "127.0.0.1", port, path, method: "GET", headers: { host: sitesUrl.host } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({ status: response.statusCode ?? 500, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject); request.end();
  });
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

function platform(domain, action, body, options = {}) {
  return api(`platform/${domain}/${action}`, { body, ...options });
}

async function main() {
  requireOptIn();
  stage = "checking dedicated Compose project";
  assert.ok((await compose("ps", "--format", "json")).trim(), `Compose project ${composeProject} is not running`);
  await authenticate();

  stage = "creating isolated project and environment";
  const project = await api("projects", { body: { name: `platform-${runId}` }, expect: 201 });
  const environment = await api("environments", { body: { projectId: project.id, name: `development-${runId}` }, expect: 201 });
  const scope = { environmentId: environment.id };

  stage = "creating group and restricted child capability";
  const source = await platform("groups", "create", { ...scope, name: `source-${runId}`, maxResources: 10 });
  const grant = await platform("grants", "issue", { ...scope, groupId: source.id, audience: "builder", operations: ["databases.list"], expiresAt: Date.now() + 120_000 });
  assert.match(grant.token, /^kp_cap_/);
  await platform("databases", "list", { ...scope, groupId: source.id, audience: "builder" }, { token: grant.token });
  await failure("platform/databases/create", { ...scope, groupId: source.id, audience: "builder", name: "denied" }, 409, grant.token);
  await failure("platform/databases/list", { ...scope, groupId: source.id, audience: "wrong" }, 409, grant.token);

  stage = "creating micro database and isolated snapshot clone";
  const database = await platform("databases", "create", { ...scope, groupId: source.id, name: "orders" });
  await platform("databases", "insert", { ...scope, groupId: source.id, resourceId: database.id, id: "order-1", kind: "order", value: { total: 42 }, expectedRevision: 0 });
  const snapshot = await platform("snapshots", "create", { ...scope, groupId: source.id });
  const target = await platform("groups", "create", { ...scope, name: `clone-${runId}`, maxResources: 10 });
  const restored = await platform("snapshots", "restore", { ...scope, groupId: source.id, snapshotId: snapshot.id, targetGroupId: target.id });
  assert.equal(restored.targetGroupId, target.id);
  const cloned = (await platform("databases", "list", { ...scope, groupId: target.id }))[0];
  assert.ok(cloned && cloned.id !== database.id, "snapshot must allocate a distinct database");
  const copied = await platform("databases", "getRow", { ...scope, groupId: target.id, resourceId: cloned.id, id: "order-1" });
  assert.equal(copied.value.total, 42);
  await failure("platform/databases/getRow", { ...scope, groupId: source.id, resourceId: cloned.id, id: "order-1" }, 409);

  stage = "executing trusted worker idempotently";
  const code = Buffer.from("async (input) => ({ value: Number(input.n) * Number(input.n) })").toString("base64url");
  const worker = await platform("workers", "create", { ...scope, groupId: source.id, name: `square-${runId}`, trusted: true, code });
  const runInput = { ...scope, groupId: source.id, workerId: worker.id, input: { n: 7 }, idempotencyKey: "square" };
  const firstRun = await platform("workers", "run", runInput);
  assert.equal(firstRun.status, "succeeded");
  assert.equal(firstRun.output.value, 49);
  const replay = await platform("workers", "run", runInput);
  assert.equal(replay.id, firstRun.id, "worker idempotency must return the original run");

  stage = "running an isolated trusted sandbox and publishing its session preview";
  const sandbox = await platform("sessions", "create", { ...scope, groupId: source.id, name: `sandbox-${runId}` });
  await platform("sessions", "files", { ...scope, groupId: source.id, sessionId: sandbox.id, fileAction: "write", path: "package.json", content: JSON.stringify({ scripts: { build: "node build.mjs" } }) });
  await platform("sessions", "files", { ...scope, groupId: source.id, sessionId: sandbox.id, fileAction: "write", path: "build.mjs", content: 'import { writeFileSync } from "node:fs"; writeFileSync("index.html", "<main>Sandbox preview</main>"); process.stdout.write("built static preview")' });
  const sandboxRun = await platform("sessions", "sandbox", { ...scope, groupId: source.id, sessionId: sandbox.id, command: ["npm", "run", "build"], artifacts: ["index.html"], timeoutMs: 15_000 });
  assert.equal(sandboxRun.status, "succeeded"); assert.equal(sandboxRun.output.exitCode, 0); assert.match(sandboxRun.output.stdout, /built static preview/);
  const artifact = await platform("sessions", "files", { ...scope, groupId: source.id, sessionId: sandbox.id, fileAction: "read", path: sandboxRun.output.artifactPath });
  assert.match(artifact.content, /built static preview/);
  const preview = await platform("sessions", "preview", { ...scope, groupId: source.id, sessionId: sandbox.id, paths: ["index.html"] });
  const previewResponse = await siteGet(preview.urlPath);
  assert.equal(previewResponse.status, 200); assert.match(previewResponse.body, /Sandbox preview/);
  await failure("platform/sessions/sandbox", { ...scope, groupId: source.id, sessionId: sandbox.id, command: ["sh", "-c", "id"], artifacts: ["index.html"] }, 409);

  stage = "sending, receiving and acknowledging a queue message";
  const queue = await platform("queues", "create", { ...scope, groupId: source.id, name: `events-${runId}` });
  const sent = await platform("queues", "send", { ...scope, groupId: source.id, queueId: queue.id, body: { event: "checked" }, idempotencyKey: "event-1" });
  const received = await platform("queues", "receive", { ...scope, groupId: source.id, queueId: queue.id, limit: 1 });
  assert.equal(received.length, 1);
  assert.equal(received[0].id, sent.id);
  await platform("queues", "ack", { ...scope, groupId: source.id, queueId: queue.id, messageId: received[0].id, leaseToken: received[0].leaseToken });

  stage = "reclaiming source group and denying stale capability";
  await platform("groups", "delete", { ...scope, id: source.id });
  await failure("platform/databases/list", { ...scope, groupId: source.id, audience: "builder" }, 409, grant.token);
  process.stdout.write(`Knotplane P1D-P2 platform test passed for ${composeProject}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Knotplane platform E2E failed during ${stage}: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
