#!/usr/bin/env node
/**
 * Opt-in ACME HTTP-01 proof for Knotplane's Traefik ingress contract.
 *
 * This starts a disposable Compose project on loopback ports only.  Pebble and
 * pebble-challtestsrv are test CAs from Let's Encrypt and are never a public
 * certificate authority.  The production ACME resolver remains configured by
 * compose.acme.yaml and is deliberately not started or changed here.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import dns from "node:dns";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const runId = `${Date.now().toString(36)}${randomUUID().replaceAll("-", "").slice(0, 10)}`;
const composeProject = `knotplane-e2e-acme-${runId}`;
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "180000", 10);
const domain = `acme-${runId}.test`;
const body = `knotplane-acme-proof-${randomBytes(16).toString("hex")}`;
// Official Let's Encrypt images, pinned after an anonymous pull on 2026-12-13.
const pebbleImage = "ghcr.io/letsencrypt/pebble@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef";
const challengeImage = "ghcr.io/letsencrypt/pebble-challtestsrv@sha256:0152c8cb506e2ecba2900ed47d23932e27e3e6575a7d2c8ef93c7719ee3dea4c";
// traefik:v3.8 and node:24.15.0-bookworm-slim, pinned to the local images
// used for the verified proof so a moving tag cannot change this test silently.
const traefikImage = "traefik@sha256:dfa0119fead67882b18e8395ddd0087434c2a7a4bd09352c5bc363072d4075ba";
const nodeImage = "node@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d";
let temporaryDirectory;
let composeFile;
let stage = "preflight";
let cleanupPromise;
let interrupted = false;

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (process.env.KNOTPLANE_E2E_COMPOSE_PROJECT) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT is not accepted by the ACME proof");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 30_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be 30000 through 600000");
}

function ensureActive() {
  if (interrupted) throw new Error("interrupted");
}

async function command(file, args, { allowInterrupted = false, ...options } = {}) {
  if (!allowInterrupted) ensureActive();
  const result = await execFileAsync(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options });
  if (!allowInterrupted) ensureActive();
  return result.stdout;
}

function composeArgs(...args) { return ["compose", "-p", composeProject, "-f", composeFile, ...args]; }
function compose(...args) { return command("docker", composeArgs(...args)); }

async function freePort() {
  const server = net.createServer();
  await new Promise((resolvePromise, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolvePromise); });
  const address = server.address();
  await new Promise((resolvePromise) => server.close(resolvePromise));
  assert.ok(address && typeof address === "object");
  return address.port;
}

function httpRequest({ port, path, method = "GET", body: requestBody, rejectUnauthorized = true, servername, headers = {}, ca }) {
  return new Promise((resolvePromise, reject) => {
    const transport = ca || rejectUnauthorized === false || servername ? https : http;
    // A fresh socket is required when comparing certificates: Node's global
    // HTTPS agent may otherwise reuse a TLS session that was established
    // before Traefik replaced the certificate in its store.
    const request = transport.request({ hostname: "127.0.0.1", port, path, method, rejectUnauthorized, servername, ca, timeout: 8_000, agent: false, headers: { "user-agent": "knotplane-e2e-acme", ...headers } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      const peerCertificate = typeof response.socket?.getPeerCertificate === "function" ? response.socket.getPeerCertificate(true) : undefined;
      const authorized = typeof response.socket?.authorized === "boolean" ? response.socket.authorized : undefined;
      response.on("end", () => resolvePromise({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8"), peerCertificate, authorized }));
    });
    request.once("timeout", () => request.destroy(new Error("request timed out")));
    request.once("error", reject);
    if (requestBody !== undefined) request.write(requestBody);
    request.end();
  });
}

async function waitFor(label, callback, maximumWaitMs = timeoutMs) {
  const deadline = Date.now() + maximumWaitMs;
  let lastError = "condition not met";
  while (Date.now() < deadline) {
    ensureActive();
    try {
      const result = await callback();
      if (result) return result;
    } catch (error) { lastError = error instanceof Error ? error.message : "unknown error"; }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 700));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

class InitialCertificateStillServedError extends Error {}
class FatalRenewedCertificateError extends Error {}

async function containerIp(service) {
  const id = (await compose("ps", "-q", service)).trim();
  if (!id) throw new Error(`${service} did not start`);
  const output = await command("docker", ["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", id]);
  const address = output.trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) throw new Error(`${service} has no IPv4 address`);
  return address;
}

function quote(value) { return JSON.stringify(value); }

function composeYaml({ acmePort, challengePort, httpsPort, pebblePort, pebbleManagementPort, caPath, dynamicPath, certificateDirectory }) {
  return `services:
  pebble-challtestsrv:
    image: ${challengeImage}
    command: ["-defaultIPv6", "", "-http01", "", "-https01", "", "-tlsalpn01", ""]
    ports:
      - "127.0.0.1:${challengePort}:8055"
  pebble:
    image: ${pebbleImage}
    command: ["-strict=false", "-dnsserver", "pebble-challtestsrv:8053", "-config", "/test/acme-config.json"]
    environment:
      PEBBLE_VA_NOSLEEP: "1"
      PEBBLE_WFE_NONCEREJECT: "0"
    volumes:
      - ${quote(`${join(temporaryDirectory, "pebble-config.json")}:/test/acme-config.json:ro`)}
    ports:
      - "127.0.0.1:${pebblePort}:14000"
      - "127.0.0.1:${pebbleManagementPort}:15000"
  app:
    image: ${nodeImage}
    environment:
      BODY: ${quote(body)}
    command: ["node", "-e", "require('node:http').createServer((request,response)=>{response.writeHead(200,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'});response.end(process.env.BODY)}).listen(8080,'0.0.0.0')"]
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
      - --certificatesresolvers.pebble.acme.email=acme-proof@example.invalid
      - --certificatesresolvers.pebble.acme.storage=/certificates/acme.json
      - --certificatesresolvers.pebble.acme.caserver=https://pebble:14000/dir
      - --certificatesresolvers.pebble.acme.cacertificates=/pebble-ca.pem
      - --certificatesresolvers.pebble.acme.caservername=pebble
      - --certificatesresolvers.pebble.acme.httpchallenge.entrypoint=web
      # Pebble returns a 9.6-minute test certificate.  A one-hour declared
      # duration makes Traefik treat it as already inside its renewal window;
      # the provider checks that window every minute without a restart.
      - --certificatesresolvers.pebble.acme.profile=shortlived
      - --certificatesresolvers.pebble.acme.certificatesduration=1
    volumes:
      - ${quote(`${dynamicPath}:/etc/traefik/dynamic.yml:ro`)}
      - ${quote(`${caPath}:/pebble-ca.pem:ro`)}
      - ${quote(`${certificateDirectory}:/certificates`)}
    ports:
      - "127.0.0.1:${acmePort}:80"
      - "127.0.0.1:${httpsPort}:443"
`;
}

function pebbleConfig() {
  return JSON.stringify({ pebble: {
    listenAddress: "0.0.0.0:14000", managementListenAddress: "0.0.0.0:15000", certificate: "test/certs/localhost/cert.pem", privateKey: "test/certs/localhost/key.pem",
    httpPort: 80, tlsPort: 443, ocspResponderURL: "", externalAccountBindingRequired: false,
    profiles: {
      // This is deliberately only used by the local Pebble proof.  Its short
      // lifetime lets the test exercise Traefik's renewal loop promptly.
      shortlived: { description: "short-lived renewal proof", validityPeriod: 576 },
    },
  } }, null, 2);
}

function dynamicConfig() {
  return `http:
  routers:
    proof:
      rule: "Host(\`${domain}\`)"
      entryPoints: [websecure]
      service: proof
      tls:
        certResolver: pebble
  services:
    proof:
      loadBalancer:
        servers:
          - url: "http://app:8080"
`;
}

async function assertProductionAcmeContract() {
  const source = await fs.readFile(join(coreDirectory, "compose.acme.yaml"), "utf8");
  for (const text of ["certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web", "certificatesresolvers.letsencrypt.acme.storage=/certificates/acme.json", "KNOTPLANE_ACME_RESOLVER: letsencrypt"]) {
    assert.ok(source.includes(text), `compose.acme.yaml no longer contains ${text}`);
  }
}

function storedCertificate(serialized, hostname) {
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = visit(entry);
        if (found) return found;
      }
      return null;
    }
    if (!value || typeof value !== "object") return null;
    const domain = value.Domain?.Main ?? value.domain?.main;
    const certificate = value.Certificate ?? value.certificate;
    if (domain === hostname && typeof certificate === "string") return certificate;
    for (const nested of Object.values(value)) {
      const found = visit(nested);
      if (found) return found;
    }
    return null;
  };
  const encoded = visit(JSON.parse(serialized));
  assert.ok(encoded, `Traefik storage did not contain a certificate for ${hostname}`);
  const certificate = new X509Certificate(Buffer.from(encoded, "base64"));
  return { fingerprint: certificate.fingerprint256, expiresAt: Date.parse(certificate.validTo) };
}

async function waitForRenewedCertificate({ initial, persisted, maximumWaitMs, httpsPort, issuedRoot }) {
  const deadline = Date.now() + maximumWaitMs;
  let lastError = "condition not met";
  let sawInitialCertificate = false;
  let onlyInitialCertificate = true;
  while (Date.now() < deadline) {
    ensureActive();
    try {
      const response = await httpRequest({ port: httpsPort, path: "/", servername: domain, ca: issuedRoot, headers: { host: domain } });
      const served = response.peerCertificate;
      if (response.status !== 200 || response.body !== body || !response.authorized) {
        onlyInitialCertificate = false;
        lastError = "renewed certificate did not reach the application";
      } else if (!served?.fingerprint256) {
        throw new FatalRenewedCertificateError("renewed TLS connection did not expose a SHA-256 fingerprint");
      } else if (served.fingerprint256 === persisted.fingerprint) {
        const servedExpiry = Date.parse(String(served.valid_to));
        if (servedExpiry !== persisted.expiresAt) throw new FatalRenewedCertificateError("renewed served certificate expiry differs from persisted storage");
        return { response, certificate: served };
      } else if (served.fingerprint256 === initial.fingerprint) {
        sawInitialCertificate = true;
        lastError = "Traefik still served the initial certificate";
      } else {
        throw new FatalRenewedCertificateError("Traefik served a certificate that matches neither the initial nor renewed persisted certificate");
      }
    } catch (error) {
      if (error instanceof InitialCertificateStillServedError || error instanceof FatalRenewedCertificateError) throw error;
      onlyInitialCertificate = false;
      lastError = error instanceof Error ? error.message : "unknown error";
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 700));
  }
  if (sawInitialCertificate && onlyInitialCertificate) throw new InitialCertificateStillServedError(lastError);
  throw new Error(`renewed served certificate timed out: ${lastError.slice(0, 300)}`);
}

async function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    if (composeFile) {
      try {
        await fs.access(composeFile);
        await command("docker", composeArgs("down", "--volumes", "--remove-orphans"), { allowInterrupted: true });
      }
      catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
          process.stderr.write(`Could not clean the isolated ACME project: ${error instanceof Error ? error.message : "unknown error"}\n`);
          process.exitCode = 1;
        }
      }
    }
    if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive: true, force: true });
  })();
  return cleanupPromise;
}

function interceptSignal(signal) {
  process.once(signal, () => {
    if (interrupted) return;
    interrupted = true;
    stage = `${signal} requested`;
    process.exitCode = 128 + (signal === "SIGINT" ? 2 : 15);
  });
}

interceptSignal("SIGINT");
interceptSignal("SIGTERM");

async function main() {
  requireOptIn();
  await assertProductionAcmeContract();
  temporaryDirectory = await fs.mkdtemp(join(os.tmpdir(), "knotplane-e2e-acme-"));
  await fs.chmod(temporaryDirectory, 0o700);
  composeFile = join(temporaryDirectory, "compose.yaml");
  const acmePort = await freePort();
  const challengePort = await freePort();
  const httpsPort = await freePort();
  const pebblePort = await freePort();
  const pebbleManagementPort = await freePort();
  const caPath = join(temporaryDirectory, "pebble.minica.pem");
  const dynamicPath = join(temporaryDirectory, "dynamic.yml");
  const certificateDirectory = join(temporaryDirectory, "certificates");
  await fs.mkdir(certificateDirectory, { mode: 0o700 });
  await fs.writeFile(join(temporaryDirectory, "pebble-config.json"), pebbleConfig(), { mode: 0o600 });
  await fs.writeFile(dynamicPath, dynamicConfig(), { mode: 0o600 });
  // Pebble needs to be running before its non-production test CA can be copied.
  await fs.writeFile(composeFile, composeYaml({ acmePort, challengePort, httpsPort, pebblePort, pebbleManagementPort, caPath, dynamicPath, certificateDirectory }), { mode: 0o600 });
  stage = "starting isolated Pebble DNS and ACME services";
  ensureActive();
  await compose("up", "-d", "pebble-challtestsrv", "pebble");
  await waitFor("Pebble directory", async () => (await httpRequest({ port: pebblePort, path: "/dir", rejectUnauthorized: false, servername: "localhost" })).status === 200);
  const pebbleId = (await compose("ps", "-q", "pebble")).trim();
  await command("docker", ["cp", `${pebbleId}:/test/certs/pebble.minica.pem`, caPath]);
  await fs.chmod(caPath, 0o600);
  stage = "starting isolated Traefik HTTP-01 ingress";
  ensureActive();
  await compose("up", "-d", "app", "traefik");
  const traefikAddress = await waitFor("Traefik network address", async () => containerIp("traefik"));
  await waitFor("Pebble DNS configuration", async () => {
    const response = await httpRequest({ port: challengePort, path: "/set-default-ipv4", method: "POST", body: JSON.stringify({ ip: traefikAddress }), headers: { "content-type": "application/json" } });
    return response.status === 200;
  });
  stage = "requesting a Pebble HTTP-01 certificate through Traefik";
  // The first handshake asks Traefik to obtain the certificate. It may serve a
  // temporary default certificate while the ACME order is pending.
  await httpRequest({ port: httpsPort, path: "/", rejectUnauthorized: false, servername: domain, headers: { host: domain } }).catch(() => undefined);
  const issuedRoot = await waitFor("Pebble issued root", async () => {
    const response = await httpRequest({ port: pebbleManagementPort, path: "/roots/0", rejectUnauthorized: false, servername: "localhost" });
    return response.status === 200 && response.body.includes("BEGIN CERTIFICATE") ? response.body : null;
  });
  const verified = await waitFor("trusted certificate and application route", async () => {
    const response = await httpRequest({ port: httpsPort, path: "/", servername: domain, ca: issuedRoot, headers: { host: domain } });
    return response.status === 200 && response.body === body && response.authorized ? response : null;
  });
  const certificate = verified.peerCertificate;
  assert.match(String(certificate?.subjectaltname), new RegExp(`DNS:${domain.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}`));
  assert.ok(certificate?.issuerCertificate?.raw?.length, "certificate did not expose an issuer");
  assert.ok(certificate?.fingerprint256, "issued certificate did not expose a SHA-256 fingerprint");
  const initialExpiry = Date.parse(String(certificate?.valid_to));
  assert.ok(Number.isFinite(initialExpiry), "issued certificate did not expose a usable expiry");
  assert.ok(initialExpiry > Date.now() && initialExpiry < Date.now() + 15 * 60_000, "Pebble did not issue the short-lived renewal-proof certificate");
  stage = "confirming the CA made an HTTP-01 request to Traefik";
  const traefikId = (await compose("ps", "-q", "traefik")).trim();
  const accessLog = await command("docker", ["logs", traefikId]);
  const challengeLog = accessLog.split("\n").map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).find((entry) => entry?.RequestHost === domain
    && typeof entry.RequestPath === "string"
    && entry.RequestPath.startsWith("/.well-known/acme-challenge/")
    && entry.DownstreamStatus === 200);
  assert.ok(challengeLog, "Traefik did not record one successful HTTP-01 request for this hostname");
  const stored = await fs.readFile(join(certificateDirectory, "acme.json"), "utf8");
  assert.ok(stored.includes(domain), "Traefik did not persist this ACME certificate");
  const initiallyStored = storedCertificate(stored, domain);
  assert.equal(initiallyStored.fingerprint, certificate.fingerprint256, "stored ACME certificate differs from the initially served certificate");
  assert.equal(initiallyStored.expiresAt, initialExpiry, "stored ACME certificate expiry differs from the initially served certificate");
  stage = "waiting for Traefik to persist an automatic short-lived certificate renewal";
  const renewedStored = await waitFor("automatic ACME renewal in storage", async () => {
    const serialized = await fs.readFile(join(certificateDirectory, "acme.json"), "utf8");
    const next = storedCertificate(serialized, domain);
    return next.fingerprint !== initiallyStored.fingerprint && next.expiresAt > initiallyStored.expiresAt ? { serialized, certificate: next } : null;
  });
  stage = "confirming Traefik serves its automatically renewed certificate";
  let renewed;
  let reloadedPersistedCertificate = false;
  try {
    renewed = await waitForRenewedCertificate({
      initial: initiallyStored,
      persisted: renewedStored.certificate,
      maximumWaitMs: Math.min(30_000, timeoutMs),
      httpsPort,
      issuedRoot,
    });
  } catch (error) {
    if (!(error instanceof InitialCertificateStillServedError)) throw error;
    stage = "reloading the persisted renewal in isolated Traefik after live replacement grace period";
    await compose("restart", "traefik");
    renewed = await waitForRenewedCertificate({
      initial: initiallyStored,
      persisted: renewedStored.certificate,
      maximumWaitMs: Math.min(60_000, timeoutMs),
      httpsPort,
      issuedRoot,
    });
    reloadedPersistedCertificate = true;
  }
  const renewedExpiry = Date.parse(String(renewed.certificate.valid_to));
  assert.ok(renewedExpiry > initialExpiry, "renewed certificate expiry did not advance");
  assert.equal(renewedExpiry, renewedStored.certificate.expiresAt, "renewed stored certificate expiry differs from the renewed served certificate");
  const proof = reloadedPersistedCertificate
    ? "automatic renewal persistence and isolated Traefik restart reload proof"
    : "automatic renewal and live certificate replacement proof";
  process.stdout.write(`Knotplane isolated ACME HTTP-01 issuance and ${proof} passed for ${domain}.\n`);
}

main().catch((error) => {
  if (interrupted) return;
  const message = error instanceof Error ? error.message : "unknown error";
  process.stderr.write(`Knotplane ACME proof failed during ${stage}: ${message}\n`);
  process.exitCode = 1;
}).finally(async () => {
  await cleanup();
});
