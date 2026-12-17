#!/usr/bin/env node
/**
 * Opt-in proof that the release ingress access-log contract can be aggregated
 * into anonymous, per-service traffic buckets. It never talks to a public CA,
 * DNS provider, or an existing Knotplane Compose project.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const runId = `${Date.now().toString(36)}${randomUUID().replaceAll("-", "").slice(0, 10)}`;
const project = `knotplane-e2e-traffic-${runId}`;
const hostname = `traffic-${runId}.test`;
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "120000", 10);
const traefikImage = "traefik:v3.8@sha256:941d9c397e4e3a22376d0c7d188c441375f42ff6314330a67ab9ea5a21c32968";
const nodeImage = "node@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d";

let temporaryDirectory;
let composeFile;
let stage = "preflight";
let store;
let previousComposeProject;

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 30_000 || timeoutMs > 600_000) {
    throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be 30000 through 600000");
  }
}

async function command(file, args, options = {}) {
  return execFileAsync(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options });
}
function compose(...args) { return command("docker", ["compose", "-p", project, "-f", composeFile, ...args]); }
function quote(value) { return JSON.stringify(value); }

async function freePort() {
  const server = net.createServer();
  await new Promise((resolvePromise, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolvePromise); });
  const address = server.address();
  await new Promise((resolvePromise) => server.close(resolvePromise));
  assert.ok(address && typeof address === "object");
  return address.port;
}

function composeYaml({ routesDirectory, httpsPort }) {
  return `services:
  app:
    image: ${nodeImage}
    command: ["node", "-e", ${quote("require('node:http').createServer((q,s)=>{const n=q.url==='\/forbidden'?403:q.url==='\/limited'?429:200;s.writeHead(n,{'content-type':'text/plain','content-length':'2'});s.end('ok')}).listen(8080,'0.0.0.0')")}]
  ingress:
    image: ${traefikImage}
    command:
      - --entrypoints.websecure.address=:443
      - --providers.file.directory=/etc/traefik/dynamic
      - --providers.file.watch=true
      - --providers.providersThrottleDuration=100ms
      - --api.dashboard=false
      - --log.level=INFO
      - --accesslog=true
      - --accesslog.format=json
      - --accesslog.fields.defaultmode=drop
      - --accesslog.fields.headers.defaultmode=drop
      - --accesslog.fields.names.RouterName=keep
      - --accesslog.fields.names.DownstreamStatus=keep
      - --accesslog.fields.names.DownstreamContentSize=keep
      - --accesslog.fields.names.Duration=keep
    volumes:
      - ${quote(`${routesDirectory}:/etc/traefik/dynamic:ro`)}
    ports:
      - "127.0.0.1:${httpsPort}:443"
`;
}

function request(port, path, headers = {}) {
  return new Promise((resolvePromise, reject) => {
    const request = https.request({ hostname: "127.0.0.1", port, path, headers: { host: hostname, ...headers }, rejectUnauthorized: false, servername: hostname, timeout: 8_000, agent: false }, (response) => {
      response.resume();
      response.once("end", () => resolvePromise(response.statusCode));
    });
    request.once("timeout", () => request.destroy(new Error("request timed out")));
    request.once("error", reject);
    request.end();
  });
}

async function waitFor(label, callback) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition not met";
  while (Date.now() < deadline) {
    try {
      const result = await callback();
      if (result) return result;
    } catch (error) { lastError = error instanceof Error ? error.message : "unknown error"; }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

async function dockerSocketPath() {
  const configured = process.env.DOCKER_HOST || (
    await command("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])
  ).stdout.trim();
  if (!configured.startsWith("unix://")) throw new Error("The ingress traffic proof requires a Unix Docker socket");
  return decodeURIComponent(configured.slice("unix://".length));
}

async function main() {
  requireOptIn();
  const releaseCompose = await fs.readFile(join(coreDirectory, "compose.release.yaml"), "utf8");
  for (const flag of ["--accesslog=true", "--accesslog.format=json", "--accesslog.fields.defaultmode=drop", "--accesslog.fields.headers.defaultmode=drop", "--accesslog.fields.names.RouterName=keep", "--accesslog.fields.names.DownstreamStatus=keep", "--accesslog.fields.names.DownstreamContentSize=keep", "--accesslog.fields.names.Duration=keep"]) {
    assert.ok(releaseCompose.includes(flag), `release ingress must retain ${flag}`);
  }
  const [{ TraefikRoutePublisher }, { aggregateIngressTraffic }, { Reconciler }, { UnixDockerTransport }, { Store }, { TrafficCollector }] = await Promise.all([
    import("../../src/agent/delivery.ts"),
    import("../../src/agent/ingress-traffic.ts"),
    import("../../src/agent/reconciler.ts"),
    import("../../src/agent/docker.ts"),
    import("../../src/control/store.ts"),
    import("../../src/control/traffic.ts"),
  ]);
  temporaryDirectory = await fs.mkdtemp(join(os.tmpdir(), "knotplane-e2e-traffic-"));
  await fs.chmod(temporaryDirectory, 0o700);
  store = new Store(join(temporaryDirectory, "data"));
  const projectRecord = store.createProject("Ingress traffic proof");
  const environment = store.createEnvironment(projectRecord.id, "production");
  const serviceId = store.createService(environment.id, "app", {
    source: { kind: "image", image: nodeImage }, kind: "web", port: 8080,
    domains: [hostname], variables: {}, bindings: {}, limits: {},
  }, null).serviceId;
  const routesDirectory = join(temporaryDirectory, "routes");
  await fs.mkdir(routesDirectory, { mode: 0o700 });
  composeFile = join(temporaryDirectory, "compose.yaml");
  const httpsPort = await freePort();
  await fs.writeFile(composeFile, composeYaml({ routesDirectory, httpsPort }), { mode: 0o600 });
  stage = "publishing a real dynamic service route";
  await new TraefikRoutePublisher(routesDirectory, 0).publish({ serviceId, hostnames: [hostname], port: 8080, target: "app" });
  stage = "starting isolated Traefik ingress";
  await compose("up", "-d", "app", "ingress");
  stage = "sending traffic through the dynamic HTTPS route";
  await waitFor("the public service route", async () => (await request(httpsPort, "/ready")) === 200);
  assert.equal(await request(httpsPort, "/forbidden"), 403);
  assert.equal(await request(httpsPort, "/limited"), 429);
  // Traefik writes the asynchronous access log before Docker makes it
  // available. A follow-up request gives the logger a bounded flush point.
  assert.equal(await request(httpsPort, "/normal?ingress-e2e-private-query" , {
    authorization: "Bearer ingress-e2e-private-token",
    cookie: "ingress_e2e_private_cookie=value",
  }), 200);
  const ingressId = (await compose("ps", "-q", "ingress")).stdout.trim();
  const log = await waitFor("an anonymized Traefik access log", async () => {
    const output = await command("docker", ["logs", "--timestamps", ingressId]);
    const combined = `${output.stdout}\n${output.stderr}`;
    return combined.includes(`service-${serviceId.replaceAll("-", "")}@file`) ? combined : null;
  });
  // The Agent intentionally excludes the most recent two seconds so Docker's
  // stream has settled. Run the production Reconciler path over the actual
  // Unix Docker API instead of only testing the pure parser.
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 3_200));
  stage = "collecting the settled Docker access log through the Agent reconciler";
  previousComposeProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
  process.env.KNOTPLANE_COMPOSE_PROJECT = project;
  const batch = await new Reconciler(new UnixDockerTransport(await dockerSocketPath())).ingressTraffic(Date.now() - 60_000);
  const until = batch.until;
  assert.equal(batch.truncated, false);
  assert.ok(until <= Date.now() - 1_500, "Agent must use a settled exclusive end cursor");
  assert.ok(batch.rows.length >= 1, "expected at least one retained minute bucket");
  assert.ok(batch.rows.every((row) => row.serviceId === serviceId), "only the current service route must be aggregated");
  assert.ok(batch.rows.every((row) => row.minute % 60_000 === 0));
  const row = batch.rows.reduce((total, item) => ({
    serviceId, minute: total.minute,
    requests: total.requests + item.requests,
    status2xx: total.status2xx + item.status2xx,
    status3xx: total.status3xx + item.status3xx,
    status4xx: total.status4xx + item.status4xx,
    status5xx: total.status5xx + item.status5xx,
    responses403: total.responses403 + item.responses403,
    responses429: total.responses429 + item.responses429,
    bytes: total.bytes + item.bytes,
    durationMs: total.durationMs + item.durationMs,
  }), { serviceId, minute: 0, requests: 0, status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, responses403: 0, responses429: 0, bytes: 0, durationMs: 0 });
  assert.ok(row.requests >= 4, "expected ready, normal, 403, and 429 traffic");
  assert.ok(row.status2xx >= 2);
  assert.equal(row.responses403, 1);
  assert.equal(row.responses429, 1);
  assert.equal(row.status4xx, 2);
  assert.ok(row.bytes >= 8);
  assert.ok(row.durationMs >= 0);
  // Exercise the real Control persistence contract as well as the Agent
  // parser. Decimal millisecond totals are valid and should remain usable.
  const collector = new TrafficCollector(store, { ingressTraffic: async () => batch });
  await collector.collect();
  const collected = collector.read(serviceId, 60, until - 1);
  assert.ok(collected, "the persisted service must be readable");
  assert.equal(collected.state, "ok");
  assert.equal(collected.buckets.reduce((sum, item) => sum + item.requests, 0), row.requests);
  assert.equal(collected.buckets.reduce((sum, item) => sum + item.responses403, 0), 1);
  assert.equal(collected.buckets.reduce((sum, item) => sum + item.responses429, 0), 1);
  assert.equal(collected.buckets.reduce((sum, item) => sum + item.durationMs, 0), row.durationMs);
  const serialized = JSON.stringify(log);
  for (const forbiddenField of ["RequestPath", "RequestHost", "ClientAddr", "RequestHeaders", "OriginStatus", "X-Forwarded-For"]) {
    assert.equal(serialized.includes(forbiddenField), false, `access log leaked ${forbiddenField}`);
  }
  for (const privateValue of ["ingress-e2e-private-query", "ingress-e2e-private-token", "ingress_e2e_private_cookie"]) {
    assert.equal(serialized.includes(privateValue), false, `access log leaked a request value`);
  }
  const noOverlap = aggregateIngressTraffic(log, until, until + 60_000, 1_000);
  assert.equal(noOverlap.rows.length, 0, "the exclusive end cursor must prevent duplicate collection");
  process.stdout.write(`Knotplane isolated ingress traffic proof passed for service ${serviceId}.\n`);
}

main().catch(async (error) => {
  process.stderr.write(`Knotplane ingress traffic proof failed during ${stage}: ${error instanceof Error ? error.message : "unknown error"}\n`);
  if (composeFile) {
    const logs = await compose("logs", "--no-color", "ingress", "app").catch(() => null);
    if (logs?.stdout) process.stderr.write(logs.stdout.slice(-8_000));
    if (logs?.stderr) process.stderr.write(logs.stderr.slice(-8_000));
  }
  process.exitCode = 1;
}).finally(async () => {
  if (previousComposeProject === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT;
  else process.env.KNOTPLANE_COMPOSE_PROJECT = previousComposeProject;
  store?.close();
  if (composeFile) await compose("down", "--volumes", "--remove-orphans").catch(() => undefined);
  if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive: true, force: true });
});
