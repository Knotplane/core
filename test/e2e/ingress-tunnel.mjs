#!/usr/bin/env node
/**
 * Deliberately separate public HTTPS reachability check.
 *
 * Quick Tunnel mode publishes only a random body for the lifetime of this
 * process. It has no arbitrary URL mode, so the tool cannot be used to probe
 * private or reserved network addresses.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import dns from "node:dns";
import http from "node:http";

const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TUNNEL_TIMEOUT_MS ?? "60000", 10);
let server;
let tunnel;
let interrupted = false;
let interruptRun;
const interruptedSignal = new Promise((resolvePromise) => { interruptRun = resolvePromise; });

function validateTimeout() {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 180_000) throw new Error("KNOTPLANE_E2E_TUNNEL_TIMEOUT_MS must be 10000 through 180000");
}

function sleep(milliseconds) { return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)); }

function ensureActive() {
  if (interrupted) throw new Error("interrupted");
}

function abortable(promise) {
  return Promise.race([promise, interruptedSignal.then(() => { throw new Error("interrupted"); })]);
}

function safeTunnelFailure(transcript, code, signal) {
  const status = transcript.match(/\b([45]\d\d)\b/)?.[1];
  let kind = "cloudflared_start_failed";
  if (/too many requests|rate.?limit|\b429\b/i.test(transcript)) kind = "rate_limited";
  else if (/authentication|unauthori[sz]ed|forbidden/i.test(transcript)) kind = "authentication_failed";
  else if (/connect|network|timeout|unreachable/i.test(transcript)) kind = "connection_failed";
  const exit = code === null || code === undefined ? `signal=${signal ?? "unknown"}` : `status=${code}`;
  return `cloudflared exited before publishing (${exit}, kind=${kind}${status ? `, http=${status}` : ""})`;
}

async function retry(label, callback) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition not met";
  let delay = 250;
  while (Date.now() < deadline) {
    ensureActive();
    try {
      const value = await callback();
      if (value) return value;
    } catch (error) { lastError = error instanceof Error ? error.message : "unknown error"; }
    await abortable(sleep(delay));
    delay = Math.min(delay * 2, 3_000);
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

function listen(body) {
  return new Promise((resolvePromise, reject) => {
    server = http.createServer((request, response) => {
      if (request.method !== "GET" || request.url !== "/") { response.writeHead(404).end(); return; }
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end(body);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") { reject(new Error("could not allocate loopback port")); return; }
      resolvePromise(address.port);
    });
  });
}

async function resolvesPublicHost(hostname) {
  const addresses = await Promise.all([
    new Promise((resolvePromise) => dns.resolve4(hostname, (error, result) => resolvePromise(error ? [] : result))),
    new Promise((resolvePromise) => dns.resolve6(hostname, (error, result) => resolvePromise(error ? [] : result))),
  ]);
  return addresses.flat();
}

async function verify(url, expectedBody) {
  const resolved = await retry("public DNS", async () => (await resolvesPublicHost(url.hostname)).length ? true : null);
  assert.equal(resolved, true);
  return retry("public HTTPS route", async () => {
    let response;
    try { response = await abortable(fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) })); }
    catch (error) { throw new Error(`HTTPS request failed: ${error instanceof Error ? error.message : "unknown error"}`); }
    if (response.status === 429) throw new Error("HTTPS route returned 429");
    if (response.status !== 200) throw new Error(`HTTPS route returned ${response.status}`);
    const received = await response.text();
    if (received !== expectedBody) throw new Error("HTTPS route returned an unexpected body");
    return true;
  });
}

async function quickTunnel() {
  if (process.env.KNOTPLANE_E2E_PUBLIC_TUNNEL !== "1") throw new Error("Refusing to publish. Set KNOTPLANE_E2E_PUBLIC_TUNNEL=1.");
  ensureActive();
  const body = `knotplane-public-ingress-${randomBytes(16).toString("hex")}`;
  const port = await listen(body);
  tunnel = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", `http://127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
  let transcript = "";
  const url = await abortable(new Promise((resolvePromise, reject) => {
    const deadline = setTimeout(() => reject(new Error("Quick Tunnel URL timed out")), timeoutMs);
    const receive = (chunk) => {
      transcript = `${transcript}${chunk}`.slice(-16_384);
      const match = transcript.match(/https:\/\/[-a-z0-9]+\.trycloudflare\.com/i);
      if (match) { clearTimeout(deadline); resolvePromise(match[0]); }
    };
    const failed = (error) => { clearTimeout(deadline); reject(error); };
    tunnel.stdout.on("data", receive); tunnel.stderr.on("data", receive);
    tunnel.once("error", failed);
    tunnel.once("exit", (code, signal) => failed(new Error(safeTunnelFailure(transcript, code, signal))));
  }));
  await verify(new URL(url), body);
  process.stdout.write("Knotplane public HTTPS Quick Tunnel proof passed. This is not custom DNS or public ACME.\n");
}

async function main() {
  validateTimeout();
  await quickTunnel();
}

function interceptSignal(signal) {
  process.once(signal, () => {
    if (interrupted) return;
    interrupted = true;
    process.exitCode = 128 + (signal === "SIGINT" ? 2 : 15);
    interruptRun();
  });
}

async function waitForTunnelExit() {
  if (!tunnel || tunnel.exitCode !== null || tunnel.signalCode !== null) return;
  await new Promise((resolvePromise) => tunnel.once("exit", resolvePromise));
}

async function cleanup() {
  if (tunnel && tunnel.exitCode === null && tunnel.signalCode === null) {
    tunnel.kill("SIGTERM");
    const exited = await Promise.race([waitForTunnelExit().then(() => true), sleep(5_000).then(() => false)]);
    if (!exited && tunnel.exitCode === null && tunnel.signalCode === null) {
      tunnel.kill("SIGKILL");
      await waitForTunnelExit();
    }
  }
  if (server) await new Promise((resolvePromise) => server.close(resolvePromise));
}

interceptSignal("SIGINT");
interceptSignal("SIGTERM");

main().catch((error) => {
  if (interrupted) return;
  process.stderr.write(`Knotplane public ingress proof failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}).finally(async () => {
  try { await cleanup(); }
  catch (error) {
    process.stderr.write(`Knotplane public ingress cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
});
