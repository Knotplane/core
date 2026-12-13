#!/usr/bin/env node
/**
 * Opt-in, local-only proof of the private GitHub App import path.
 *
 * It starts Control and Agent objects against a disposable Store and Unix
 * socket, replaces GitHub with an in-process fetcher, and lets the real Agent
 * build and run a tiny Node image through the local Docker daemon. No GitHub
 * account, token, network request, existing Knotplane data, fixed port, or
 * pre-existing container is used.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createAgentServer } from "../../src/agent/main.ts";
import { Reconciler as AgentReconciler } from "../../src/agent/reconciler.ts";
import { UnixDockerTransport } from "../../src/agent/docker.ts";
import { AgentClient } from "../../src/control/agent-client.ts";
import { createApp } from "../../src/control/app.ts";
import { Changes } from "../../src/control/changes.ts";
import { GitHub } from "../../src/control/github.ts";
import { GitHubApp } from "../../src/control/github-app.ts";
import { GitHubSource } from "../../src/control/github-source.ts";
import { Reconciler as ControlReconciler } from "../../src/control/reconciler.ts";
import { ResourceReconciler } from "../../src/control/resource-reconciler.ts";
import { Store } from "../../src/control/store.ts";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const enabled = process.env.KNOTPLANE_E2E === "1" && process.env.KNOTPLANE_E2E_GITHUB_IMPORT_DOCKER === "1";
if (!enabled) throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_GITHUB_IMPORT_DOCKER=1.");

const dockerSocket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const sha = "a".repeat(40);
const installationId = 90210;
const repositoryId = 424242;
const repository = "Knotplane/ImportDockerE2E";
const webhookSecret = "github-import-docker-e2e-secret-which-is-not-real";
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "180000", 10);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 30_000 || timeoutMs > 600_000)
  throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be 30000 through 600000");

function octal(value, length) { return value.toString(8).padStart(length - 1, "0") + "\0"; }
function tar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? "", "utf8");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, "utf8");
    header.write(octal(entry.mode ?? 0o644, 8), 100, "ascii");
    header.write(octal(body.length, 12), 124, "ascii");
    header.write(octal(0, 12), 136, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = (entry.type ?? "0").charCodeAt(0);
    header.write("ustar", 257, "ascii");
    header.write("00", 263, "ascii");
    header.write(octal(header.reduce((sum, byte) => sum + byte, 0), 8), 148, "ascii");
    chunks.push(header, body);
    const padding = (512 - (body.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

const archive = gzipSync(tar([
  { name: "github-import-e2e/Dockerfile", body: "FROM node:22-alpine\nWORKDIR /app\nCOPY worker.mjs .\nCMD [\"node\", \"worker.mjs\"]\n" },
  { name: "github-import-e2e/worker.mjs", body: "setInterval(() => {}, 60000);\n" },
]));

function fakeGitHub(fetches) {
  return async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const authorization = new Headers(init.headers).get("authorization");
    fetches.push({ url: url.toString(), authorization });
    if (url.origin === "https://api.github.com" && url.pathname === "/app")
      return Response.json({ id: 7007, slug: "knotplane-import-e2e" });
    if (url.origin === "https://api.github.com" && url.pathname === "/app/installations")
      return Response.json([{ id: installationId }]);
    if (url.origin === "https://api.github.com" && url.pathname === `/app/installations/${installationId}/access_tokens`)
      return Response.json({ token: "installation-token-for-local-test" });
    if (url.origin === "https://api.github.com" && url.pathname === "/installation/repositories")
      return Response.json({ repositories: [{ id: repositoryId, full_name: repository, default_branch: "main", private: true }] });
    if (url.origin === "https://api.github.com" && url.pathname === `/repos/${repository}/git/ref/heads/main`)
      return Response.json({ object: { type: "commit", sha } });
    if (url.origin === "https://api.github.com" && url.pathname === `/repos/${repository}/tarball/${sha}`)
      return new Response(null, { status: 302, headers: { location: `https://codeload.github.com/${repository}/tar.gz/${sha}` } });
    if (url.origin === "https://codeload.github.com" && url.pathname === `/${repository}/tar.gz/${sha}`) {
      assert.equal(authorization, null, "the codeload archive redirect must not receive an installation token");
      return new Response(archive, { status: 200, headers: { "content-type": "application/x-gzip" } });
    }
    throw new Error(`Unexpected fake GitHub request: ${url}`);
  };
}

function jsonRequest(path, body, cookie, extraHeaders = {}) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost", cookie, ...extraHeaders },
    body: JSON.stringify(body),
  });
}

async function listen(server, path) {
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolveListen(); });
  });
}
async function close(server) {
  if (!server?.listening) return;
  await new Promise((resolveClose) => server.close(() => resolveClose()));
}
class FatalE2EError extends Error {}
async function eventually(label, task) {
  const deadline = Date.now() + timeoutMs;
  let latest = "condition was not met";
  while (Date.now() < deadline) {
    try {
      const value = await task();
      if (value) return value;
    } catch (error) {
      if (error instanceof FatalE2EError) throw error;
      latest = error instanceof Error ? error.message : "unknown error";
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  throw new Error(`${label} timed out: ${latest}`);
}

async function dockerVersion(docker) {
  const response = await docker.request("GET", "/version");
  if (response.status < 200 || response.status >= 300) throw new Error("Local Docker daemon is unavailable");
}
async function cleanupDocker(docker, instanceId, image) {
  const filters = encodeURIComponent(JSON.stringify({ label: [`io.knotplane.instance-id=${instanceId}`] }));
  const containers = await docker.request("GET", `/containers/json?all=1&filters=${filters}`);
  if (containers.status === 200 && Array.isArray(containers.body)) {
    for (const item of containers.body) if (item && typeof item.Id === "string") {
      const removed = await docker.request("DELETE", `/containers/${item.Id}?force=true&v=true`);
      if (removed.status !== 204 && removed.status !== 404) throw new Error(`Dedicated container cleanup returned ${removed.status}`);
    }
  }
  const networks = await docker.request("GET", `/networks?filters=${filters}`);
  if (networks.status === 200 && Array.isArray(networks.body)) {
    for (const item of networks.body) if (item && typeof item.Id === "string") {
      const removed = await docker.request("DELETE", `/networks/${item.Id}`);
      if (removed.status !== 204 && removed.status !== 404) throw new Error(`Dedicated network cleanup returned ${removed.status}`);
    }
  }
  if (image) {
    const removed = await docker.request("DELETE", `/images/${encodeURIComponent(image)}?force=true`);
    if (removed.status !== 200 && removed.status !== 404) throw new Error(`Dedicated image cleanup returned ${removed.status}`);
  }
}

let root;
let store;
let agentServer;
let image;
let instanceId;
let succeeded = false;
try {
  const docker = new UnixDockerTransport(dockerSocket, timeoutMs);
  await dockerVersion(docker);
  root = await mkdtemp(join(tmpdir(), "knotplane-github-import-docker-"));
  const agentSocket = join(root, "agent.sock");
  const fetches = [];
  store = new Store(join(root, "control"));
  instanceId = store.instanceId();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const appKey = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const githubApp = new GitHubApp(store, fakeGitHub(fetches));
  const agentReconciler = new AgentReconciler(docker, join(root, "routes"), join(root, "agent-state"), timeoutMs, join(root, "github-builds"));
  agentServer = createAgentServer(agentReconciler);
  await listen(agentServer, agentSocket);
  const agent = new AgentClient(agentSocket, timeoutMs);
  const source = new GitHubSource(store, githubApp, agentSocket);
  const controlReconciler = new ControlReconciler(store, agent, source);
  const changes = new Changes(store);
  const github = new GitHub(store, changes);
  const app = createApp({
    store, agent, reconciler: controlReconciler, changes, github, githubApp,
    resources: store.resources,
    resourceReconciler: new ResourceReconciler(store.resources, store, agent),
    publicDir: join(coreDirectory, "public"), sessionTtlMs: 60_000,
  });
  const ownerId = store.completeSetup("e2e-password-hash-is-not-used-for-login");
  const cookie = `kp_session=${store.createSession(ownerId, 60_000)}`;
  const project = store.createProject("GitHub import Docker E2E");
  const environment = store.createEnvironment(project.id, "development");

  const configured = await app.request(jsonRequest("/api/v1/github-app/configure", {
    appId: 7007, privateKey: appKey, webhookSecret, publicUrl: "http://localhost",
  }, cookie));
  if (configured.status !== 200) throw new Error(`GitHub App configuration failed: ${await configured.text()}`);

  const imported = await app.request(jsonRequest("/api/v1/github-app/import", {
    environmentId: environment.id, installationId, repositoryId, name: "import-e2e", kind: "bot", branch: "main",
    autoDeploy: true, previews: true,
  }, cookie, { "idempotency-key": randomUUID() }));
  if (imported.status !== 201) throw new Error(`GitHub App import failed: ${await imported.text()}`);
  const result = await imported.json();
  assert.equal(result.repository, repository);
  assert.equal(result.branch, "main");
  assert.equal(result.sha, sha);
  assert.ok(result.serviceId, "import did not create a service");

  const running = await eventually("private GitHub App import build", async () => {
    await controlReconciler.reconcileOne();
    const service = store.state().services.find((item) => item.id === result.serviceId);
    if (service?.state === "failed") throw new FatalE2EError(service.lastError ?? "service failed");
    return service?.state === "running" && service.containerId ? service : null;
  });
  const inspect = await docker.request("GET", `/containers/${running.containerId}/json`);
  assert.equal(inspect.status, 200, "Agent did not create the isolated test container");
  image = `knotplane-build-${running.id}-${running.revisionId}:latest`;
  assert.equal(inspect.body?.Config?.Image, image, "Agent did not build the exact isolated import image");
  assert.equal(inspect.body?.State?.Running, true, "imported image is not running");
  assert.equal(inspect.body?.Config?.Labels?.["io.knotplane.instance-id"], instanceId, "test container has an unexpected owner");
  assert.equal((await readdir(join(root, "github-builds"))).length, 0, "Control did not remove the staged App archive after handoff");
  assert.ok(fetches.some((entry) => entry.url.includes(`/tarball/${sha}`)), "the immutable App archive was not requested");
  assert.ok(fetches.some((entry) => entry.url.includes("codeload.github.com")), "the archive redirect was not consumed locally");
  assert.equal(fetches.some((entry) => entry.url.includes("github.com") && entry.authorization?.includes("installation-token") && entry.url.includes("codeload")), false, "an installation token reached codeload");
  succeeded = true;
} catch (error) {
  process.stderr.write(`Knotplane GitHub App import Docker E2E failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (instanceId) {
    try { await cleanupDocker(new UnixDockerTransport(dockerSocket, timeoutMs), instanceId, image); }
    catch (error) { process.stderr.write(`Could not remove this run's Docker resources: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
  }
  await close(agentServer).catch(() => {});
  store?.close();
  if (root) await rm(root, { recursive: true, force: true });
}
if (succeeded && !process.exitCode) console.log("Knotplane GitHub App import Docker E2E passed.");
await new Promise((resolveFlush) => setImmediate(resolveFlush));
process.exit(process.exitCode ?? 0);
