#!/usr/bin/env node
/**
 * Opt-in P2L acceptance test. It exercises Control's media API through a
 * disposable loopback Compose project, one temporary Group, and its local
 * S3 store. `https://example.com/` is the only external, public document it
 * asks Control to retrieve; the media worker itself remains network-isolated.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const command = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check";
const controlUrl = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "300000", 10);
const allowedUrl = new URL(process.env.KNOTPLANE_MEDIA_E2E_URL ?? "https://example.com/");
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8).replaceAll("-", "")}`;
let cookie = "";
let stage = "preflight";

function requireOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!/^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname)) throw new Error("KNOTPLANE_E2E_URL must use loopback");
  if (!/^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(composeProject)) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must be dedicated");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be between 10000 and 600000");
  if (allowedUrl.href !== "https://example.com/") throw new Error("KNOTPLANE_MEDIA_E2E_URL must be the public static fixture https://example.com/");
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
  return (await command("docker", ["compose", "-p", composeProject, ...args], {
    cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024,
  })).stdout;
}

async function api(path, { method = "POST", body, expect = 200 } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = (response.headers.get("content-type") ?? "").includes("application/json") ? await response.json() : await response.text();
  if (response.status !== expect) {
    const detail = payload && typeof payload === "object" && "error" in payload ? String(payload.error).slice(0, 300) : `HTTP ${response.status}`;
    throw new Error(`${method} /${path.replace(/^\//, "")} returned ${response.status}: ${detail}`);
  }
  const match = response.headers.get("set-cookie")?.match(/(?:^|,\s*)kp_session=([^;]+)/);
  if (match) cookie = `kp_session=${match[1]}`;
  return payload;
}

async function failure(path, body) {
  const response = await fetch(new URL(path, controlUrl), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  assert.equal(response.status, 409, `${path} should reject the request`);
  assert.equal(typeof payload.error, "string", `${path} should return a structured error`);
}

function platform(domain, action, body) {
  return api(`platform/${domain}/${action}`, { body });
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try {
      const value = await task();
      if (value) return value;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "unknown error";
    }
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

async function putObject(scope, storeId, key, body, contentType) {
  const signed = await platform("s3", "presign", { ...scope, storeId, operation: "put", key });
  const response = await fetch(new URL(signed.urlPath, controlUrl), {
    method: signed.method,
    headers: { "content-type": contentType },
    body,
  });
  assert.ok(response.ok, `upload of ${key} should succeed: HTTP ${response.status}`);
}

async function readObject(scope, storeId, key) {
  const signed = await platform("s3", "presign", { ...scope, storeId, operation: "get", key });
  const response = await fetch(new URL(signed.urlPath, controlUrl), { method: signed.method });
  assert.ok(response.ok, `download of ${key} should succeed: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function assertNoWorker(groupId) {
  const ids = (await compose(
    "exec", "-T", "agent", "docker", "ps", "-aq",
    "--filter", `label=io.knotplane.media-group-id=${groupId}`,
  )).trim();
  assert.equal(ids, "", "the completed or timed-out media worker must be removed");
}

async function main() {
  requireOptIn();
  stage = "checking dedicated Compose project";
  assert.ok((await compose("ps", "--format", "json")).trim(), `Compose project ${composeProject} is not running`);
  await authenticate();

  stage = "creating temporary project, group, and S3 store";
  const project = await api("projects", { body: { name: `media-${runId}` }, expect: 201 });
  const environment = await api("environments", { body: { projectId: project.id, name: `development-${runId}` }, expect: 201 });
  const scope = { environmentId: environment.id };
  const group = await platform("groups", "create", { ...scope, name: `media-${runId}`, maxResources: 10 });
  const store = await platform("s3", "create", {
    ...scope, groupId: group.id, name: "assets", quotaBytes: 16 * 1024 * 1024,
  });
  const mediaScope = { ...scope, groupId: group.id };

  stage = "transforming an uploaded image through Control and S3";
  const source = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII", "base64");
  await putObject(mediaScope, store.id, "source.png", source, "image/png");
  const transformInput = {
    ...mediaScope, storeId: store.id, sourceKey: "source.png",
    format: "webp", width: 1, height: 1,
  };
  const first = await platform("images", "transform", transformInput);
  const second = await platform("images", "transform", transformInput);
  assert.equal(first.cached, false, "the first transform must render");
  assert.equal(second.cached, true, "the same immutable source and options must use cache");
  assert.match(first.key, /^media\/results\//);
  assert.ok((await readObject(mediaScope, store.id, first.key)).length > 10, "the transformed result should be stored");
  assert.deepEqual(await readObject(mediaScope, store.id, "source.png"), source, "a transform must retain the uploaded source");
  await assertNoWorker(group.id);

  stage = "rejecting a URL outside the Control browser allowlist";
  await failure("platform/browser/capture", {
    ...mediaScope, storeId: store.id, url: "https://example.org/", width: 320, height: 200,
  });
  await assertNoWorker(group.id);

  stage = "capturing public allowlisted static HTML as PNG and PDF";
  const captureInput = {
    ...mediaScope, storeId: store.id, url: allowedUrl.href,
    width: 320, height: 200,
  };
  const png = await platform("browser", "capture", captureInput);
  const pdf = await platform("browser", "pdf", captureInput);
  assert.equal(png.contentType, "image/png");
  assert.ok((await readObject(mediaScope, store.id, png.key)).subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")), "capture should be a PNG");
  assert.equal(pdf.contentType, "application/pdf");
  assert.ok((await readObject(mediaScope, store.id, pdf.key)).subarray(0, 4).equals(Buffer.from("%PDF")), "PDF action should be a PDF");
  const stored = await platform("s3", "listObjects", { ...mediaScope, storeId: store.id, prefix: "media/" });
  assert.ok(stored.objects.some((item) => item.key.startsWith("media/sources/")), "Control must retain fetched HTML in the Group store");
  assert.ok(stored.objects.some((item) => item.key === png.key));
  assert.ok(stored.objects.some((item) => item.key === pdf.key));
  await assertNoWorker(group.id);

  stage = "reclaiming the temporary Group";
  await platform("groups", "delete", { ...scope, id: group.id });
  process.stdout.write(`Knotplane P2L media platform test passed for ${composeProject}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Knotplane media platform E2E failed during ${stage}: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
