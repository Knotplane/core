#!/usr/bin/env node
/**
 * Explicit TLS certificate observer for one operator-owned hostname.
 *
 * It does not discover hosts or make HTTP requests.  It opens one TLS
 * connection, verifies the public trust chain and hostname, then can compare
 * the certificate with an operator-owned state file from an earlier run.
 */
import { createHash } from "node:crypto";
import { lstat, open, readFile, rename } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { checkServerIdentity, connect } from "node:tls";

const stateVersion = 1;

function usage() {
  return [
    "Usage: node scripts/tls-check.mjs <hostname> [--port 443] [--state /absolute/path] [--record] [--require-renewal] [--min-valid-days 14] [--timeout-ms 10000]",
    "The hostname must be an explicitly supplied DNS name that you operate.",
  ].join("\n");
}

function hostname(value) {
  const normalized = value.trim().replace(/\.$/, "").toLowerCase();
  if (normalized.length < 1 || normalized.length > 253 || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(normalized)) {
    throw new Error("hostname must be one explicit DNS name, not an IP address or URL");
  }
  return normalized;
}

function positiveInteger(value, label, minimum, maximum) {
  if (!/^[0-9]+$/.test(value ?? "")) throw new Error(`${label} must be an integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) throw new Error(`${label} must be between ${minimum} and ${maximum}`);
  return parsed;
}

export function parseArguments(argumentsList) {
  const values = { port: 443, minValidDays: 14, timeoutMs: 10_000, record: false, requireRenewal: false, statePath: null, hostname: null };
  for (let index = 0; index < argumentsList.length; index += 1) {
    const value = argumentsList[index];
    if (value === "--help" || value === "-h") return { help: true };
    if (value === "--record") { values.record = true; continue; }
    if (value === "--require-renewal") { values.requireRenewal = true; continue; }
    if (["--port", "--state", "--min-valid-days", "--timeout-ms"].includes(value)) {
      const next = argumentsList[index + 1];
      if (!next) throw new Error(`${value} requires a value`);
      index += 1;
      if (value === "--port") values.port = positiveInteger(next, "port", 1, 65535);
      if (value === "--min-valid-days") values.minValidDays = positiveInteger(next, "min-valid-days", 0, 3650);
      if (value === "--timeout-ms") values.timeoutMs = positiveInteger(next, "timeout-ms", 1_000, 30_000);
      if (value === "--state") {
        if (!isAbsolute(next)) throw new Error("state must be an absolute path");
        values.statePath = resolve(next);
      }
      continue;
    }
    if (value.startsWith("-")) throw new Error(`unknown option ${value}`);
    if (values.hostname) throw new Error("only one hostname is accepted");
    values.hostname = hostname(value);
  }
  if (!values.hostname) throw new Error(usage());
  if ((values.record || values.requireRenewal) && !values.statePath) throw new Error("--record and --require-renewal require --state");
  return values;
}

export function certificateFingerprint(certificate) {
  if (typeof certificate.fingerprint256 === "string") {
    if (/^[A-Fa-f0-9]{64}$/.test(certificate.fingerprint256)) return certificate.fingerprint256.toLowerCase();
    if (/^(?:[A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}$/.test(certificate.fingerprint256)) {
      return certificate.fingerprint256.replaceAll(":", "").toLowerCase();
    }
  }
  if (!certificate.raw) throw new Error("peer did not provide a certificate");
  return createHash("sha256").update(certificate.raw).digest("hex");
}

export function observeCertificate({ hostname: host, port, timeoutMs, now = Date.now(), connectTls = connect }) {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error); else resolvePromise(value);
    };
    const socket = connectTls({ host, port, servername: host, rejectUnauthorized: true });
    socket.setTimeout(timeoutMs);
    socket.once("timeout", () => socket.destroy(new Error("TLS connection timed out")));
    socket.once("error", (error) => finish(error));
    socket.once("secureConnect", () => {
      try {
        if (!socket.authorized) throw new Error(`TLS certificate was not authorized: ${socket.authorizationError ?? "unknown error"}`);
        const certificate = socket.getPeerCertificate(true);
        if (!certificate || !certificate.raw) throw new Error("peer did not provide a certificate");
        const identityError = checkServerIdentity(host, certificate);
        if (identityError) throw identityError;
        const notBefore = Date.parse(certificate.valid_from);
        const notAfter = Date.parse(certificate.valid_to);
        if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter) || notAfter <= notBefore) throw new Error("peer certificate has invalid validity dates");
        const observed = {
          hostname: host,
          port,
          fingerprintSha256: certificateFingerprint(certificate),
          notBefore: new Date(notBefore).toISOString(),
          notAfter: new Date(notAfter).toISOString(),
          observedAt: new Date(now).toISOString(),
        };
        socket.end();
        finish(null, observed);
      } catch (error) {
        socket.destroy();
        finish(error instanceof Error ? error : new Error("TLS certificate check failed"));
      }
    });
  });
}

async function safeStateDirectory(statePath) {
  const directory = dirname(statePath);
  const details = await lstat(directory);
  if (!details.isDirectory() || details.isSymbolicLink() || (details.mode & 0o022) !== 0) {
    throw new Error("state directory must be a non-symlink directory that is not group/world writable");
  }
}

export async function readState(statePath) {
  if (!statePath) return { version: stateVersion, certificates: {} };
  await safeStateDirectory(statePath);
  try {
    const details = await lstat(statePath);
    if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0) throw new Error("state file must be a regular owner-only file");
    const parsed = JSON.parse(await readFile(statePath, "utf8"));
    if (parsed?.version !== stateVersion || !parsed.certificates || typeof parsed.certificates !== "object" || Array.isArray(parsed.certificates)) throw new Error("state file has an unsupported format");
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return { version: stateVersion, certificates: {} };
    throw error;
  }
}

export async function writeState(statePath, state) {
  await safeStateDirectory(statePath);
  const details = await lstat(statePath).catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
  if (details && (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0)) throw new Error("state file must be a regular owner-only file");
  const temporary = `${statePath}.next-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const handle = await open(temporary, "wx", 0o600);
  try { await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temporary, statePath);
}

export function compareObservation(previous, current, minimumValidDays, now = Date.now()) {
  const validForMs = Date.parse(current.notAfter) - now;
  if (validForMs < minimumValidDays * 86_400_000) throw new Error(`certificate expires before the required ${minimumValidDays} days`);
  if (!previous) return { status: "first-observation", renewed: false, changed: false, validForMs };
  const changed = previous.fingerprintSha256 !== current.fingerprintSha256;
  const renewed = changed && Date.parse(current.notAfter) > Date.parse(previous.notAfter);
  return { status: renewed ? "renewed" : changed ? "changed" : "unchanged", renewed, changed, validForMs };
}

export async function main(argumentsList = process.argv.slice(2), dependencies = {}) {
  const options = parseArguments(argumentsList);
  if (options.help) return { help: usage() };
  const observed = await (dependencies.observeCertificate ?? observeCertificate)({ hostname: options.hostname, port: options.port, timeoutMs: options.timeoutMs, now: dependencies.now ?? Date.now(), connectTls: dependencies.connectTls });
  const state = await (dependencies.readState ?? readState)(options.statePath);
  const key = `${options.hostname}:${options.port}`;
  const comparison = compareObservation(state.certificates[key], observed, options.minValidDays, dependencies.now ?? Date.now());
  if (options.requireRenewal && !comparison.renewed) throw new Error("certificate was not renewed since the recorded observation");
  if (options.record) {
    state.certificates[key] = observed;
    await (dependencies.writeState ?? writeState)(options.statePath, state);
  }
  return { ...observed, status: comparison.status, renewed: comparison.renewed, validDays: Math.floor(comparison.validForMs / 86_400_000) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((result) => {
    if (result.help) process.stdout.write(`${result.help}\n`);
    else process.stdout.write(`${JSON.stringify(result)}\n`);
  }).catch((error) => {
    process.stderr.write(`Knotplane TLS check failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
