#!/usr/bin/env node
/**
 * Opt-in proof for the production Railpack path. The outer process builds a
 * disposable Linux Agent target; the inner process uses only that target's
 * fixed Railpack/Buildx binaries and Docker socket. No account, token, host
 * Railpack injection, or user Docker context is accepted.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { createAgentServer } from "../../src/agent/main.ts";
import { decodeDockerLogStream, UnixDockerTransport } from "../../src/agent/docker.ts";
import { Reconciler as AgentReconciler } from "../../src/agent/reconciler.ts";
import { AgentClient } from "../../src/control/agent-client.ts";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const testFile = fileURLToPath(import.meta.url);
const enabled = process.env.KNOTPLANE_E2E === "1" && process.env.KNOTPLANE_E2E_RAILPACK === "1";
if (!enabled) throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_RAILPACK=1.");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "600000", 10);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 60_000 || timeoutMs > 600_000)
  throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be 60000 through 600000");
const dockerSocket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
if (!isAbsolute(dockerSocket)) throw new Error("DOCKER_SOCKET must be an absolute Unix socket path");
const dockerHost = `unix://${dockerSocket}`;
const hostDockerCli = process.env.KNOTPLANE_E2E_DOCKER_CLI ?? (process.platform === "darwin" ? "/usr/local/bin/docker" : "/usr/bin/docker");
let dockerCli = hostDockerCli;
const hostBuildxCandidates = process.env.KNOTPLANE_E2E_DOCKER_BUILDX_BIN
  ? [process.env.KNOTPLANE_E2E_DOCKER_BUILDX_BIN]
  : [
    "/Applications/Docker.app/Contents/Resources/cli-plugins/docker-buildx",
    "/usr/libexec/docker/cli-plugins/docker-buildx",
    "/usr/lib/docker/cli-plugins/docker-buildx",
    "/usr/local/lib/docker/cli-plugins/docker-buildx",
  ];
if (!isAbsolute(hostDockerCli) || hostBuildxCandidates.some((path) => !isAbsolute(path)))
  throw new Error("Docker CLI and Buildx paths must be absolute");

function octal(value, length) { return value.toString(8).padStart(length - 1, "0") + "\0"; }
function tar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body, "utf8");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, "utf8");
    header.write(octal(0o644, 8), 100, "ascii");
    header.write(octal(body.length, 12), 124, "ascii");
    header.write(octal(0, 12), 136, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = "0".charCodeAt(0);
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
async function eventually(label, task) {
  const deadline = Date.now() + timeoutMs;
  let last = "condition was not met";
  while (Date.now() < deadline) {
    try { const value = await task(); if (value) return value; }
    catch (error) { last = error instanceof Error ? error.message : String(error); }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  throw new Error(`${label} timed out: ${last.slice(0, 500)}`);
}
async function dockerVersion(docker) {
  const response = await docker.request("GET", "/version");
  if (response.status < 200 || response.status >= 300) throw new Error("Local Docker daemon is unavailable");
}
function dockerEnvironment(config) {
  return { PATH: "/usr/local/bin:/usr/bin:/bin", DOCKER_CONFIG: config, DOCKER_HOST: dockerHost };
}
async function dockerCommand(args, config) {
  return execFileAsync(dockerCli, args, {
    cwd: coreDirectory, env: dockerEnvironment(config), timeout: timeoutMs, maxBuffer: 1024 * 1024,
  });
}
async function executablePath(candidates, label) {
  for (const path of candidates) {
    const resolved = await realpath(path).catch(() => null);
    const metadata = resolved ? await lstat(resolved).catch(() => null) : null;
    if (resolved && metadata?.isFile() && !metadata.isSymbolicLink() && (metadata.mode & 0o111) !== 0) return resolved;
  }
  throw new Error(`${label} must identify an executable regular file`);
}

async function runOuter() {
  const suffix = randomUUID().replaceAll("-", "");
  const image = `knotplane-railpack-agent-e2e-${suffix}:latest`;
  const container = `knotplane-railpack-agent-e2e-${suffix}`;
  const network = `knotplane-railpack-agent-e2e-${suffix}`;
  const root = await mkdtemp(join(tmpdir(), "knotplane-railpack-outer-"));
  const config = join(root, "docker-config");
  await mkdir(config, { recursive: true, mode: 0o700 });
  let passed = false;
  try {
    await lstat(dockerSocket);
    dockerCli = await executablePath([hostDockerCli], "KNOTPLANE_E2E_DOCKER_CLI");
    const hostBuildxPlugin = await executablePath(hostBuildxCandidates, "KNOTPLANE_E2E_DOCKER_BUILDX_BIN");
    const plugins = join(config, "cli-plugins");
    await mkdir(plugins, { recursive: true, mode: 0o700 });
    await copyFile(hostBuildxPlugin, join(plugins, "docker-buildx"));
    await chmod(join(plugins, "docker-buildx"), 0o700);
    await dockerCommand(["buildx", "build", "--load", "--progress=plain", "--target", "agent", "--pull=false", "-t", image, "."], config);
    // Railpack may fetch a public, pinned build dependency (mise). Keep that
    // traffic inside this one disposable bridge—not a user network or Compose.
    await dockerCommand(["network", "create", network], config);
    await dockerCommand([
      "run", "--name", container, "--rm", "--network", network,
      "--mount", `type=bind,src=${dockerSocket},dst=/var/run/docker.sock,readonly=false`,
      "--mount", `type=bind,src=${testFile},dst=/app/test/e2e/github-railpack.mjs,readonly`,
      "-e", "KNOTPLANE_E2E=1", "-e", "KNOTPLANE_E2E_RAILPACK=1", "-e", "KNOTPLANE_E2E_RAILPACK_IN_AGENT=1",
      "-e", "DOCKER_SOCKET=/var/run/docker.sock", image,
      "node", "--experimental-strip-types", "test/e2e/github-railpack.mjs",
    ], config);
    passed = true;
  } finally {
    // Both names have this run's random suffix, never a user-selected target.
    await dockerCommand(["rm", "--force", container], config).catch(() => undefined);
    await dockerCommand(["network", "rm", network], config).catch(() => undefined);
    await dockerCommand(["image", "rm", "--force", image], config).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
  if (passed) console.log("Knotplane GitHub App Railpack E2E passed.");
}

async function cleanupInnerDocker(docker, instanceId, image) {
  const filters = encodeURIComponent(JSON.stringify({ label: [`io.knotplane.instance-id=${instanceId}`] }));
  const containers = await docker.request("GET", `/containers/json?all=1&filters=${filters}`);
  if (containers.status === 200 && Array.isArray(containers.body)) for (const container of containers.body) if (container && typeof container.Id === "string") {
    const removed = await docker.request("DELETE", `/containers/${container.Id}?force=true&v=true`);
    if (removed.status !== 204 && removed.status !== 404) throw new Error(`Dedicated container cleanup returned ${removed.status}`);
  }
  const networks = await docker.request("GET", `/networks?filters=${filters}`);
  if (networks.status === 200 && Array.isArray(networks.body)) for (const network of networks.body) if (network && typeof network.Id === "string") {
    const removed = await docker.request("DELETE", `/networks/${network.Id}`);
    if (removed.status !== 204 && removed.status !== 404) throw new Error(`Dedicated network cleanup returned ${removed.status}`);
  }
  const removed = await docker.request("DELETE", `/images/${encodeURIComponent(image)}?force=true`);
  if (removed.status !== 200 && removed.status !== 404) throw new Error(`Dedicated image cleanup returned ${removed.status}`);
}

async function privateNetworkMarker(docker, instanceId, environmentId, marker) {
  const name = `knotplane-railpack-probe-${randomUUID().replaceAll("-", "")}`;
  const network = `knotplane-env-${environmentId}`;
  const created = await docker.request("POST", `/containers/create?name=${encodeURIComponent(name)}`, {
    Image: "node:24.15.0-bookworm-slim",
    Cmd: ["node", "-e", "fetch('http://railpack-e2e.knotplane.internal:3000/').then(async response => { if (!response.ok) throw new Error('HTTP ' + response.status); process.stdout.write(await response.text()); }).catch(error => { process.stderr.write(String(error)); process.exitCode = 1; })"],
    Labels: { "io.knotplane.instance-id": instanceId, "io.knotplane.e2e-probe": "railpack" }, HostConfig: { NetworkMode: network },
  });
  if (created.status !== 201 || !created.body || typeof created.body !== "object" || typeof created.body.Id !== "string")
    throw new Error("Could not create a dedicated private-network HTTP probe");
  const id = created.body.Id;
  const started = await docker.request("POST", `/containers/${id}/start`);
  if (started.status !== 204) throw new Error(`Dedicated private-network HTTP probe start returned ${started.status}`);
  const completed = await eventually("private-network HTTP probe", async () => {
    const inspected = await docker.request("GET", `/containers/${id}/json`);
    if (inspected.status !== 200) throw new Error("Dedicated private-network HTTP probe disappeared");
    return inspected.body?.State?.Running === false ? inspected.body : null;
  });
  if (completed.State?.ExitCode !== 0) throw new Error("Dedicated private-network HTTP probe failed");
  if (!docker.requestBuffer) throw new Error("Docker transport cannot read the private-network HTTP probe");
  const logs = await docker.requestBuffer("GET", `/containers/${id}/logs?stdout=true&stderr=true`, undefined, undefined, 32 * 1024);
  if (logs.status !== 200) throw new Error(`Dedicated private-network HTTP probe logs returned ${logs.status}`);
  assert.equal(decodeDockerLogStream(logs.body).toString("utf8"), marker, "private-network HTTP marker mismatch");
}

async function runInner() {
  const marker = `railpack-github-archive-${randomUUID()}`;
  const instanceId = randomUUID(), projectId = randomUUID(), environmentId = randomUUID();
  const serviceId = randomUUID(), revisionId = randomUUID(), archiveId = randomUUID();
  const image = `knotplane-build-${serviceId}-${revisionId}:latest`;
  const archive = gzipSync(tar([
    { name: "railpack-private-app/README.md", body: "No Dockerfile exists in this archive.\n" },
    { name: "railpack-private-app/apps/web/package.json", body: JSON.stringify({ name: "railpack-private-app", private: true, scripts: { start: "node server.mjs" } }) },
    { name: "railpack-private-app/apps/web/server.mjs", body: `import { createServer } from "node:http";\nconst marker = ${JSON.stringify(marker)};\ncreateServer((_request, response) => response.end(marker)).listen(Number(process.env.PORT ?? 3000), "0.0.0.0", () => console.log(marker));\n` },
  ]));
  let root, server, passed = false;
  try {
    const docker = new UnixDockerTransport(dockerSocket, timeoutMs);
    await dockerVersion(docker);
    root = await mkdtemp(join(tmpdir(), "knotplane-github-railpack-"));
    const archiveDirectory = join(root, "github-builds");
    await mkdir(archiveDirectory, { recursive: true, mode: 0o700 });
    await writeFile(join(archiveDirectory, `${archiveId}.tar.gz`), archive, { flag: "wx", mode: 0o600 });
    const digest = createHash("sha256").update(archive).digest("hex");
    const socket = join(root, "agent.sock");
    server = createAgentServer(new AgentReconciler(docker, join(root, "routes"), join(root, "state"), timeoutMs, archiveDirectory));
    await listen(server, socket);
    const agent = new AgentClient(socket, timeoutMs);
    assert.equal(await agent.healthy(), true, "dedicated Agent Unix socket is unavailable");
    const result = await agent.reconcile({
      instanceId, projectId, environmentId, serviceId, revisionId, serviceName: "railpack-e2e",
      source: { kind: "git", url: "https://github.com/knotplane/railpack-private-app.git", ref: "a".repeat(40), subdirectory: "apps/web" },
      // A private RPC bot gets the service DNS alias without asking this
      // isolated E2E to discover or use a running ingress instance.
      kind: "bot", domains: [], env: { KNOTPLANE_RPC: JSON.stringify({ service: "railpack-e2e", provider: { port: 3000 } }) }, limits: {},
      githubArchive: { id: archiveId, sha256: digest }, desired: "running",
    });
    assert.equal(result.state, "running");
    assert.equal(result.privateAlias, true, "Agent did not provision the private service alias");
    assert.ok(result.containerId, "Railpack build did not create a running test container");
    const inspection = await docker.request("GET", `/containers/${result.containerId}/json`);
    assert.equal(inspection.status, 200, "could not inspect the dedicated Railpack container");
    assert.equal(inspection.body?.Config?.Image, image, "Agent did not run the isolated Railpack image");
    assert.equal(inspection.body?.Config?.Labels?.["io.knotplane.instance-id"], instanceId, "container ownership is incorrect");
    const logs = await eventually("Railpack-built Node application output", async () => {
      const output = await agent.logs({ instanceId, projectId, environmentId, serviceId, tail: 100 });
      return output.logs.includes(marker) ? output.logs : null;
    });
    assert.ok(logs.includes(marker), "the Dockerfile-free Node application did not run");
    await privateNetworkMarker(docker, instanceId, environmentId, marker);
    passed = true;
  } finally {
    try { await cleanupInnerDocker(new UnixDockerTransport(dockerSocket, timeoutMs), instanceId, image); }
    catch (error) { process.stderr.write(`Could not remove this run's Docker resources: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
    await close(server).catch(() => {});
    if (root) await rm(root, { recursive: true, force: true });
  }
  if (passed && !process.exitCode) console.log("Inner Railpack Agent proof passed.");
}

try {
  if (process.env.KNOTPLANE_E2E_RAILPACK_IN_AGENT === "1") await runInner();
  else await runOuter();
} catch (error) {
  process.stderr.write(`Knotplane GitHub App Railpack E2E failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
process.exit(process.exitCode ?? 0);
