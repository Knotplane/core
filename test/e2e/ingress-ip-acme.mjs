#!/usr/bin/env node
/**
 * Opt-in proof for Traefik's short-lived IP certificate path.
 *
 * This never contacts a public CA. Pebble performs a real HTTP-01 validation
 * against an RFC1918 address on an internal, disposable Docker network. The
 * HTTPS client deliberately has no SNI name and verifies that the default
 * generated certificate contains the IP subject alternative name.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const runId = `${Date.now().toString(36)}${randomUUID().replaceAll("-", "").slice(0, 10)}`;
const project = `knotplane-e2e-ip-acme-${runId}`;
const networkName = `${project}_proof`;
const proofIp = "172.30.254.10";
const pebbleIp = "172.30.254.2";
const body = `knotplane-ip-acme-${randomBytes(16).toString("hex")}`;
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "180000", 10);
// Official images, also used by the DNS ACME proof. They are intentionally
// separate from the production release image so this fixture stays isolated.
const pebbleImage = "ghcr.io/letsencrypt/pebble@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef";
const traefikImage = "traefik:v3.8@sha256:941d9c397e4e3a22376d0c7d188c441375f42ff6314330a67ab9ea5a21c32968";
const nodeImage = "node@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d";

let temporaryDirectory;
let composeFile;
let stage = "preflight";

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 30_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be 30000 through 600000");
}

async function command(file, args, options = {}) {
  return execFileAsync(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options });
}
function compose(...args) { return command("docker", ["compose", "-p", project, "-f", composeFile, ...args]); }
function quote(value) { return JSON.stringify(value); }

function composeYaml({ caPath, dynamicPath, certificateDirectory }) {
  return `services:
  pebble:
    image: ${pebbleImage}
    command: ["-strict=false", "-config", "/test/acme-config.json"]
    environment:
      PEBBLE_VA_NOSLEEP: "1"
      PEBBLE_WFE_NONCEREJECT: "0"
    volumes:
      - ${quote(`${join(temporaryDirectory, "pebble-config.json")}:/test/acme-config.json:ro`)}
    networks:
      proof:
        ipv4_address: ${pebbleIp}
  app:
    image: ${nodeImage}
    environment:
      BODY: ${quote(body)}
    command: ["node", "-e", "require('node:http').createServer((q,s)=>s.end(process.env.BODY)).listen(8080,'0.0.0.0')"]
    networks: [proof]
  traefik:
    image: ${traefikImage}
    command:
      - --entrypoints.web.address=:80
      - --entrypoints.websecure.address=:443
      - --providers.file.filename=/etc/traefik/dynamic.yml
      - --providers.file.watch=true
      - --api.dashboard=false
      - --accesslog=true
      - --accesslog.format=json
      - --accesslog.addinternals=true
      - --certificatesresolvers.ipcert.acme.email=ip-proof@example.invalid
      - --certificatesresolvers.ipcert.acme.storage=/certificates/ipcert.json
      - --certificatesresolvers.ipcert.acme.caserver=https://pebble:14000/dir
      - --certificatesresolvers.ipcert.acme.cacertificates=/pebble-ca.pem
      - --certificatesresolvers.ipcert.acme.caservername=pebble
      - --certificatesresolvers.ipcert.acme.httpchallenge.entrypoint=web
      - --certificatesresolvers.ipcert.acme.profile=shortlived
      - --certificatesresolvers.ipcert.acme.certificatesduration=160
    volumes:
      - ${quote(`${dynamicPath}:/etc/traefik/dynamic.yml:ro`)}
      - ${quote(`${caPath}:/pebble-ca.pem:ro`)}
      - ${quote(`${certificateDirectory}:/certificates`)}
    networks:
      proof:
        ipv4_address: ${proofIp}
networks:
  proof:
    internal: true
    ipam:
      config:
        - subnet: 172.30.254.0/24
`;
}

function pebbleConfig() {
  return JSON.stringify({ pebble: {
    listenAddress: "0.0.0.0:14000", managementListenAddress: "0.0.0.0:15000",
    certificate: "test/certs/localhost/cert.pem", privateKey: "test/certs/localhost/key.pem",
    httpPort: 80, tlsPort: 443, ocspResponderURL: "", externalAccountBindingRequired: false,
    profiles: {
      default: { description: "default proof profile", validityPeriod: 7776000 },
      shortlived: { description: "IP certificate proof profile", validityPeriod: 576000 },
    },
  } }, null, 2);
}

function dynamicConfig() {
  return `tls:
  stores:
    default:
      defaultGeneratedCert:
        resolver: ipcert
        domain:
          main: ${proofIp}
http:
  routers:
    console:
      rule: "Host(\`${proofIp}\`)"
      entryPoints: [websecure]
      service: console
      tls: {}
  services:
    console:
      loadBalancer:
        servers:
          - url: "http://app:8080"
`;
}

async function requestWithoutSni(caPath) {
  const program = `
    const https = require("node:https");
    const fs = require("node:fs");
    const target = process.env.TARGET;
    const request = https.request({ host: target, port: 443, path: "/", ca: fs.readFileSync("/proof-ca.pem"), rejectUnauthorized: true, servername: "", headers: { host: target } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      const socket = response.socket;
      const certificate = socket?.getPeerCertificate?.(true);
      const authorized = socket?.authorized;
      response.on("end", () => process.stdout.write(JSON.stringify({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8"), authorized, subjectaltname: certificate?.subjectaltname ?? "" })));
    });
    request.once("error", (error) => { process.stderr.write(error.message); process.exit(1); });
    request.end();
  `;
  try {
    const result = await command("docker", [
      "run", "--rm", "--network", networkName,
      "-v", `${caPath}:/proof-ca.pem:ro`,
      "-e", `TARGET=${proofIp}`,
      nodeImage, "node", "-e", program,
    ]);
    return JSON.parse(result.stdout);
  } catch (error) {
    const details = error && typeof error === "object" && "stderr" in error ? String(error.stderr) : "";
    throw new Error(`SNI-free client failed: ${details || (error instanceof Error ? error.message : "unknown error")}`);
  }
}

async function issuedPebbleRoot() {
  const program = `
    require("node:https").get({ host: "pebble", port: 15000, path: "/roots/0", rejectUnauthorized: false, servername: "pebble" }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => { process.stdout.write(Buffer.concat(chunks)); });
    }).once("error", (error) => { process.stderr.write(error.message); process.exit(1); });
  `;
  const result = await command("docker", ["run", "--rm", "--network", networkName, nodeImage, "node", "-e", program]);
  return result.stdout;
}

async function waitFor(label, callback) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition not met";
  while (Date.now() < deadline) {
    try {
      const result = await callback();
      if (result) return result;
    } catch (error) { lastError = error instanceof Error ? error.message : "unknown error"; }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 700));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

async function main() {
  requireOptIn();
  const releaseCompose = await fs.readFile(join(coreDirectory, "compose.release.yaml"), "utf8");
  assert.ok(releaseCompose.includes(`image: ${traefikImage}`), "IP proof must use the pinned release Traefik manifest");
  temporaryDirectory = await fs.mkdtemp(join(os.tmpdir(), "knotplane-e2e-ip-acme-"));
  await fs.chmod(temporaryDirectory, 0o700);
  composeFile = join(temporaryDirectory, "compose.yaml");
  const caPath = join(temporaryDirectory, "pebble.minica.pem");
  const issuedRootPath = join(temporaryDirectory, "issued-root.pem");
  const dynamicPath = join(temporaryDirectory, "dynamic.yml");
  const certificateDirectory = join(temporaryDirectory, "certificates");
  await fs.mkdir(certificateDirectory, { mode: 0o700 });
  await fs.writeFile(join(temporaryDirectory, "pebble-config.json"), pebbleConfig(), { mode: 0o600 });
  await fs.writeFile(dynamicPath, dynamicConfig(), { mode: 0o600 });
  await fs.writeFile(composeFile, composeYaml({ caPath, dynamicPath, certificateDirectory }), { mode: 0o600 });
  stage = "starting isolated Pebble";
  await compose("up", "-d", "pebble");
  const pebbleId = (await compose("ps", "-q", "pebble")).stdout.trim();
  await waitFor("Pebble root certificate", async () => {
    try { await command("docker", ["cp", `${pebbleId}:/test/certs/pebble.minica.pem`, caPath]); return true; } catch { return false; }
  });
  await fs.chmod(caPath, 0o600);
  const issuedRoot = await waitFor("Pebble issued root", async () => {
    try {
      const certificate = await issuedPebbleRoot();
      return certificate.includes("BEGIN CERTIFICATE") ? certificate : null;
    } catch { return null; }
  });
  await fs.writeFile(issuedRootPath, issuedRoot, { mode: 0o600 });
  stage = "starting isolated IP ACME ingress";
  await compose("up", "-d", "app", "traefik");
  const verified = await waitFor("an IP certificate without SNI", async () => {
    const result = await requestWithoutSni(issuedRootPath);
    return result.status === 200 && result.body === body && result.authorized ? result : null;
  });
  assert.match(String(verified.subjectaltname), new RegExp(`IP Address:${proofIp.replaceAll(".", "\\.")}`));
  const stored = await fs.readFile(join(certificateDirectory, "ipcert.json"), "utf8");
  assert.ok(stored.includes(proofIp), "Traefik did not persist the IP certificate");
  const traefikId = (await compose("ps", "-q", "traefik")).stdout.trim();
  const logs = await command("docker", ["logs", traefikId]);
  const challengeLog = `${logs.stdout}\n${logs.stderr}`.split("\n").map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).find((entry) => entry?.RequestHost === proofIp
    && typeof entry.RequestPath === "string"
    && entry.RequestPath.startsWith("/.well-known/acme-challenge/")
    && entry.DownstreamStatus === 200);
  assert.ok(challengeLog, "Pebble did not complete one HTTP-01 request to Traefik");
  process.stdout.write(`Knotplane isolated IP ACME proof passed for ${proofIp} without SNI.\n`);
}

main().catch(async (error) => {
  process.stderr.write(`Knotplane IP ACME proof failed during ${stage}: ${error instanceof Error ? error.message : "unknown error"}\n`);
  if (composeFile) {
    const logs = await compose("logs", "--no-color", "traefik", "pebble").catch(() => null);
    if (logs?.stdout) process.stderr.write(logs.stdout.slice(-8_000));
    if (logs?.stderr) process.stderr.write(logs.stderr.slice(-8_000));
  }
  process.exitCode = 1;
}).finally(async () => {
  if (composeFile) await compose("down", "--volumes", "--remove-orphans").catch(() => undefined);
  if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive: true, force: true });
});
