#!/usr/bin/env node
/**
 * Opt-in GitHub App-style deployment proof against a disposable local
 * Knotplane Compose instance. This script creates only resources named with
 * its random run id and removes its GitHub hook, refs, pull request, and
 * Knotplane Git connection in finally. It never targets main.
 *
 * The Agent must have the operator-configured read-only private Git mirror
 * for Knotplane/core. See delivery.ts PrivateGitMirrorOptions. Running this
 * test without that explicit operator setup is intentionally refused by the
 * deployment rather than falling back to an authenticated GitHub clone.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { isAbsolute, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const base = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-e2e-live-github";
const passwordFile = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "300000", 10);
const httpsPort = Number.parseInt(process.env.KNOTPLANE_E2E_HTTPS_PORT ?? "8443", 10);
const relayPort = 25317;
const repository = "Knotplane/core";
const repositoryUrl = "https://github.com/Knotplane/core.git";
const runId = `${Date.now().toString(36)}${randomUUID().replaceAll("-", "").slice(0, 10)}`;
const branch = `codex/kp-e2e-${runId}`;
const prBranch = `codex/kp-e2e-pr-${runId}`;
const hostname = `github-${runId}.localhost`;
const relayPath = `/github-${randomBytes(24).toString("hex")}`;
const proofPath = `/health-${randomBytes(24).toString("hex")}`;
const secret = randomBytes(32).toString("base64url");
const hookName = `knotplane-live-${runId}`;
let cookie = "";
let stage = "preflight";
let connectionId = null;
let hookId = null;
let pullNumber = null;
let relay;
let tunnel;
let tunnelUrl = null;
let webhookPath = null;
let firstSha = null;
let secondSha = null;
let ownedBranch = null;
let ownedPrBranch = null;
let pullClosed = false;
let passed = false;

function required(value, label) {
  if (!value) throw new Error(`${label} is required`);
  return value;
}

function checkOptIn() {
  if (process.env.KNOTPLANE_LIVE_GITHUB_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_LIVE_GITHUB_E2E=1.");
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!/^(127\.0\.0\.1|localhost|::1)$/.test(base.hostname)) throw new Error("KNOTPLANE_E2E_URL must use loopback");
  if (!/^knotplane-e2e-[a-z0-9_-]+$/.test(composeProject)) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must be a dedicated knotplane-e2e project");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 60_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be 60000 through 600000");
  if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) throw new Error("Knotplane HTTPS ingress port is invalid");
}

async function ownerPassword() {
  const configured = required(passwordFile, "KNOTPLANE_E2E_PASSWORD_FILE");
  const location = isAbsolute(configured) ? configured : resolve(coreDirectory, configured);
  if (relative(coreDirectory, location) === "" || !relative(coreDirectory, location).startsWith("..")) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be outside the repository");
  const details = await fs.lstat(location);
  if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be a regular mode-0600 file");
  const password = await fs.readFile(location, "utf8");
  if (password.length < 12 || password.length > 1024 || /[\r\n]/.test(password)) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is invalid");
  return password;
}

async function command(file, args, options = {}) {
  const result = await execFileAsync(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options });
  return result.stdout;
}

async function ghApi(path, method, body) {
  // --input - keeps every secret and JSON body out of argv and shell history.
  const args = ["api", path, "--method", method];
  if (body !== undefined) args.push("--input", "-");
  const task = execFileAsync("gh", args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  task.child.stdin.end(body === undefined ? "" : JSON.stringify(body));
  const { stdout } = await task;
  return stdout.trim() ? JSON.parse(stdout) : null;
}

function isNotFound(error) {
  const message = error instanceof Error ? `${error.message} ${error.stderr ?? ""}` : String(error);
  return /(?:HTTP )?404\b|Not Found/i.test(message);
}

export async function githubRef(get, name) {
  try { return await get(name); }
  catch (error) { if (isNotFound(error)) return null; throw error; }
}

export async function assertRefsAbsent(get, names) {
  for (const name of names) {
    if (await githubRef(get, name)) throw new Error(`Refusing to use existing temporary ref ${name}`);
  }
}

export async function createOwnedRef({ get, push, name, sha }) {
  await assertRefsAbsent(get, [name]);
  // The empty lease permits creation only. A concurrent creator or existing
  // ref makes Git reject the push before it can replace anyone else's work.
  const output = await push(["push", "--porcelain", "origin", `--force-with-lease=refs/heads/${name}:`, `${sha}:refs/heads/${name}`]);
  if (!isNewBranchPush(output, name)) throw new Error(`Temporary ref ${name} was not newly created`);
  const created = await githubRef(get, name);
  if (created?.object?.sha !== sha) throw new Error(`Temporary ref ${name} was not created at its expected commit`);
  return { name, sha };
}

export function isNewBranchPush(output, name) {
  const destination = `:refs/heads/${name}`;
  return typeof output === "string" && output.split(/\r?\n/).some((line) => {
    const fields = line.split("\t");
    const separator = fields[1]?.lastIndexOf(":") ?? -1;
    return fields.length === 3 && fields[0] === "*" && separator > 0 && fields[1].slice(separator) === destination;
  });
}

export async function removeOwnedRef({ get, push, ref }) {
  const current = await githubRef(get, ref.name);
  if (!current || current.object?.sha !== ref.sha) return false;
  // Recheck the expected SHA in Git itself. This protects a ref changed after
  // the read above from a cleanup deletion.
  await push(["push", "origin", `--force-with-lease=refs/heads/${ref.name}:${ref.sha}`, `:refs/heads/${ref.name}`]);
  return true;
}

function tunnelFailure(error) {
  const cause = error && typeof error === "object" ? error.cause : null;
  const code = cause && typeof cause === "object" && typeof cause.code === "string" ? cause.code :
    error && typeof error === "object" && typeof error.code === "string" ? error.code : "unknown";
  const processState = tunnel ? `cloudflared exit=${tunnel.exitCode ?? "running"} signal=${tunnel.signalCode ?? "none"}` : "cloudflared unavailable";
  return `public relay request failed (${code}; ${processState})`;
}

async function publicProof() {
  try {
    const proof = await fetch(`${tunnelUrl}${proofPath}`, { redirect: "error" });
    return proof.status === 200 && (await proof.text()) === '{"ok":true}';
  } catch (error) { throw new Error(tunnelFailure(error)); }
}

async function api(path, { method = "GET", body, expect = 200 } = {}) {
  const headers = { accept: "application/json", ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) };
  const response = await fetch(new URL(path.replace(/^\//, ""), base), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const setCookie = response.headers.get("set-cookie")?.match(/kp_session=([^;]+)/);
  if (setCookie) cookie = `kp_session=${setCookie[1]}`;
  const contentType = response.headers.get("content-type") ?? "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  if (response.status !== expect) {
    const message = payload && typeof payload === "object" && "error" in payload ? String(payload.error) : String(payload);
    throw new Error(`${method} /${path} returned ${response.status}: ${message.slice(0, 240)}`);
  }
  return payload;
}

async function waitFor(label, check) {
  const deadline = Date.now() + timeoutMs;
  let failure = "condition was not met";
  while (Date.now() < deadline) {
    try { const value = await check(); if (value) return value; }
    catch (error) { failure = error instanceof Error ? error.message : "unknown error"; }
    await new Promise((done) => setTimeout(done, 1_000));
  }
  throw new Error(`${label} timed out: ${failure.slice(0, 240)}`);
}

function signed(event, payload) {
  const body = JSON.stringify(payload);
  return { body, headers: {
    "content-type": "application/json", "x-github-event": event, "x-github-delivery": randomUUID(),
    "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
  } };
}

function createRelay() {
  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://relay.local");
      if (request.method === "GET" && url.pathname === proofPath) {
        const upstream = await new Promise((resolve, reject) => {
          const check = https.request({ hostname: "127.0.0.1", port: httpsPort, path: "/health", method: "GET", headers: { host: hostname }, servername: hostname, rejectUnauthorized: false, timeout: 8_000 }, (incoming) => {
            const chunks = [];
            incoming.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            incoming.on("end", () => resolve({ status: incoming.statusCode ?? 502, contentType: incoming.headers["content-type"] ?? "text/plain", body: Buffer.concat(chunks) }));
          });
          check.once("timeout", () => check.destroy(new Error("Ingress proof timed out")));
          check.once("error", reject);
          check.end();
        });
        response.writeHead(upstream.status, { "content-type": upstream.contentType });
        response.end(upstream.body);
        return;
      }
      if (request.method !== "POST" || url.pathname !== relayPath || !webhookPath) { response.writeHead(404).end(); return; }
      const chunks = []; let length = 0;
      for await (const chunk of request) { const value = Buffer.from(chunk); length += value.length; if (length > 1_048_576) { response.writeHead(413).end(); return; } chunks.push(value); }
      const raw = Buffer.concat(chunks);
      const supplied = String(request.headers["x-hub-signature-256"] ?? "");
      const expected = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
      if (supplied.length !== expected.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) { response.writeHead(401).end(); return; }
      const event = request.headers["x-github-event"];
      let payload;
      try { payload = JSON.parse(raw.toString("utf8")); } catch { response.writeHead(400).end(); return; }
      const validPush = event === "push" && payload?.repository?.full_name === repository && payload?.ref === `refs/heads/${branch}` && payload?.after === firstSha;
      const validPull = event === "pull_request" && payload?.repository?.full_name === repository && payload?.pull_request?.base?.ref === branch && payload?.pull_request?.head?.sha === secondSha;
      if (!validPush && !validPull) { response.writeHead(403).end(); return; }
      const headers = { "content-type": "application/json", "x-github-event": String(event), "x-github-delivery": String(request.headers["x-github-delivery"] ?? ""), "x-hub-signature-256": supplied };
      const upstream = await fetch(new URL(webhookPath, base.origin), { method: "POST", headers, body: raw });
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      response.end(await upstream.text());
    } catch { response.writeHead(502).end(); }
  });
}

async function startTunnel() {
  const { spawn } = await import("node:child_process");
  tunnel = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", `http://127.0.0.1:${relayPort}`], { stdio: ["ignore", "pipe", "pipe"] });
  let transcript = "";
  const seen = (part) => { transcript = `${transcript}${part}`.slice(-8_192); const match = transcript.match(/https:\/\/[-a-z0-9]+\.trycloudflare\.com/i); if (match) tunnelUrl = match[0]; };
  tunnel.stdout.on("data", (chunk) => seen(String(chunk)));
  tunnel.stderr.on("data", (chunk) => seen(String(chunk)));
  await waitFor("cloudflared quick tunnel", () => tunnelUrl);
}

function deploymentSpec(environmentId, ref) {
  return { environmentId, services: [{ name: "demo", kind: "web", git: { url: repositoryUrl, ref, subdirectory: "demo" }, port: 3000, domains: [hostname], variables: {}, bindings: {}, limits: {} }] };
}

async function applyProtected(change) {
  assert.equal(change.status, "awaiting_approval");
  await api(`changes/${change.id}/approve`, { method: "POST", body: { specHash: change.specHash } });
  await api(`changes/${change.id}/apply`, { method: "POST", body: { specHash: change.specHash } });
  await waitFor(`change ${change.id}`, async () => {
    const state = await api("state"); const found = state.changes.find((item) => item.id === change.id);
    if (found?.status === "partially_failed") throw new Error("protected deployment failed");
    return found?.status === "applied";
  });
}

async function main() {
  checkOptIn();
  stage = "checking local GitHub and tunnel prerequisites";
  await command("gh", ["auth", "status"]);
  await command("cloudflared", ["--version"]);
  assert.equal((await command("git", ["remote", "get-url", "--push", "origin"])).trim(), repositoryUrl, "live E2E must run from Knotplane/core origin");
  stage = "checking local Git snapshots";
  const [baseSha, previous, current] = (await Promise.all([command("git", ["rev-parse", "HEAD~2"]), command("git", ["rev-parse", "HEAD~1"]), command("git", ["rev-parse", "HEAD"])])).map((value) => value.trim());
  assert.match(baseSha, /^[a-f0-9]{40}$/); firstSha = previous; secondSha = current;
  assert.ok((await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"])).trim(), "dedicated Compose project is not running");
  stage = "authenticating owner";
  await api("login", { method: "POST", body: { password: await ownerPassword() } });
  stage = "creating isolated Knotplane project";
  const project = await api("projects", { method: "POST", body: { name: `live-github-${runId}` }, expect: 201 });
  const production = await api("environments", { method: "POST", body: { projectId: project.id, name: "production" }, expect: 201 });
  await applyProtected(await api("changes", { method: "POST", body: deploymentSpec(production.id, baseSha), expect: 201 }));
  const state = await api("state");
  const service = state.services.find((item) => item.environmentId === production.id && item.name === "demo");
  assert.ok(service?.id, "initial demo service was not created");
  relay = createRelay();
  await new Promise((resolve, reject) => { relay.once("error", reject); relay.listen(relayPort, "127.0.0.1", resolve); });
  stage = "starting constrained webhook relay";
  await startTunnel();
  stage = "proving public tunnel reachability before GitHub mutation";
  await waitFor("public relay proof", publicProof);
  const getRef = (name) => ghApi(`repos/${repository}/git/ref/heads/${name}`, "GET");
  const push = (args) => command("git", args);
  stage = "checking exclusive ownership of temporary refs";
  await assertRefsAbsent(getRef, [branch, prBranch]);
  stage = "connecting production deployment";
  const repositoryInfo = await ghApi(`repos/${repository}`, "GET");
  assert.equal(repositoryInfo?.full_name, repository, "GitHub repository identity changed");
  assert.equal(repositoryInfo?.permissions?.admin, true, "GitHub token needs repository administration permission for a temporary webhook");
  const connection = await api("git/connections", { method: "POST", expect: 201, body: { serviceId: service.id, repositoryId: repositoryInfo.id, branch, secret, autoDeploy: true, previews: true } });
  connectionId = connection.id; webhookPath = connection.webhookPath;
  stage = "creating GitHub test webhook and branch";
  await ghApi(`repos/${repository}/hooks`, "POST", { name: "web", active: true, events: ["push", "pull_request"], config: { url: `${tunnelUrl}${relayPath}`, content_type: "json", secret, insecure_ssl: "0" } }).then((hook) => { hookId = hook.id; });
  ownedBranch = await createOwnedRef({ get: getRef, push, name: branch, sha: firstSha });
  stage = "waiting for GitHub push deployment";
  await waitFor("production Git deployment", async () => {
    const latest = await api("state");
    const current = latest.gitConnections.find((item) => item.id === connectionId);
    const change = latest.changes.find((item) => item.id === current?.lastChangeId);
    if (change?.status === "partially_failed") throw new Error("Git push deployment failed");
    return current?.lastSha === firstSha && change?.status === "applied";
  });
  stage = "proving ingress via the isolated relay";
  await waitFor("external relay proof", publicProof);
  stage = "creating draft pull request preview";
  ownedPrBranch = await createOwnedRef({ get: getRef, push, name: prBranch, sha: secondSha });
  const pull = await ghApi(`repos/${repository}/pulls`, "POST", { title: hookName, head: prBranch, base: branch, draft: true, body: "Knotplane live E2E temporary pull request" });
  pullNumber = pull.number;
  const preview = await waitFor("PR preview deployment", async () => {
    const latest = await api("state");
    const environment = latest.environments.find((item) => item.sourceEnvironmentId === production.id && !item.closedAt && item.name.includes(String(pullNumber)));
    const previewService = environment && latest.services.find((item) => item.environmentId === environment.id && item.name === "demo");
    return previewService?.state === "running" ? environment : null;
  });
  stage = "closing draft pull request";
  await ghApi(`repos/${repository}/pulls/${pullNumber}`, "PATCH", { state: "closed" });
  pullClosed = true;
  await waitFor("closed PR preview", async () => (await api("state")).environments.find((item) => item.id === preview.id)?.closedAt ? true : null);
  passed = true;
}

async function run() {
  await main().catch((error) => { process.stderr.write(`Knotplane live GitHub E2E failed during ${stage}: ${error instanceof Error ? error.message : "unknown error"}\n`); process.exitCode = 1; }).finally(async () => {
  if (tunnel) tunnel.kill("SIGTERM");
  if (relay) await new Promise((resolve) => relay.close(resolve));
  if (cookie && connectionId) await api(`git/connections/${connectionId}/disconnect`, { method: "POST", body: {}, expect: 204 }).catch(() => { process.exitCode = 1; });
  if (pullNumber && !pullClosed) await ghApi(`repos/${repository}/pulls/${pullNumber}`, "PATCH", { state: "closed" }).catch(() => { process.exitCode = 1; });
  if (hookId) await ghApi(`repos/${repository}/hooks/${hookId}`, "DELETE").catch(() => { process.exitCode = 1; });
  const getRef = (name) => ghApi(`repos/${repository}/git/ref/heads/${name}`, "GET");
  const push = (args) => command("git", args);
  if (ownedPrBranch) await removeOwnedRef({ get: getRef, push, ref: ownedPrBranch }).catch(() => { process.exitCode = 1; });
  if (ownedBranch) await removeOwnedRef({ get: getRef, push, ref: ownedBranch }).catch(() => { process.exitCode = 1; });
  if (passed && !process.exitCode) process.stdout.write("Knotplane live GitHub E2E passed.\n");
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void run();
