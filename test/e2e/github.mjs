#!/usr/bin/env node
/**
 * Opt-in Git webhook verification against a separately provisioned local
 * Compose instance. It never contacts GitHub and disconnects only the
 * connection that this run created.
 */
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";

const base = new URL(process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:14310/api/v1/");
const passwordFile = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
const serviceId = process.env.KNOTPLANE_E2E_GIT_SERVICE_ID;
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "240000", 10);
const currentSha = "68c1b9f87c41fb3fef2667e27149865c2f42d1eb";
const previousSha = "f974ab3da81ff1a9aac3c88f5d4848e5f8e486c8";
const repositoryId = 606041588;
const repository = "docker/welcome-to-docker";
const hostname = "p1a-git.localhost";
const pullNumber = 100_000 + Math.floor(Math.random() * 800_000);
let cookie = "";
let createdConnectionId = null;
let stage = "preflight";

function required(value, label) {
  if (!value) throw new Error(`${label} is required`);
  return value;
}

function checkOptIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
  if (!/^(127\.0\.0\.1|localhost|::1)$/.test(base.hostname)) throw new Error("KNOTPLANE_E2E_URL must use a loopback host");
  required(passwordFile, "KNOTPLANE_E2E_PASSWORD_FILE");
  if (!/^[0-9a-f-]{36}$/i.test(required(serviceId, "KNOTPLANE_E2E_GIT_SERVICE_ID"))) throw new Error("KNOTPLANE_E2E_GIT_SERVICE_ID must be a UUID");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 20_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be 20000 through 600000");
}

async function api(path, options = {}) {
  const headers = { accept: "application/json", ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}), ...(options.headers ?? {}) };
  const response = await fetch(new URL(path.replace(/^\//, ""), base), { method: options.method ?? "GET", headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const setCookie = response.headers.get("set-cookie");
  const match = setCookie?.match(/kp_session=([^;]+)/);
  if (match) cookie = `kp_session=${match[1]}`;
  const contentType = response.headers.get("content-type") ?? "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  if (response.status !== (options.expect ?? 200)) {
    const message = payload && typeof payload === "object" && "error" in payload ? String(payload.error) : String(payload);
    throw new Error(`${options.method ?? "GET"} /${path} returned ${response.status}: ${message.slice(0, 300)}`);
  }
  return payload;
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try {
      const result = await task();
      if (result) return result;
    } catch (error) { lastError = error instanceof Error ? error.message : "unknown error"; }
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  throw new Error(`${label} timed out: ${lastError.slice(0, 300)}`);
}

function githubPayload(event, delivery, payload, secret) {
  const body = JSON.stringify(payload);
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body,
  };
}

async function signedWebhook(path, event, delivery, payload, secret) {
  const response = await fetch(path.startsWith("/") ? new URL(path, base.origin) : new URL(path, base), githubPayload(event, delivery, payload, secret));
  const body = await response.json();
  if (response.status !== 202) throw new Error(`GitHub webhook returned ${response.status}: ${String(body.error ?? "unknown").slice(0, 300)}`);
  return body;
}

function push(sha) {
  return { ref: "refs/heads/main", after: sha, deleted: false, repository: { id: repositoryId, full_name: repository, pushed_at: Math.floor(Date.now() / 1000) } };
}

function pull(action, sha) {
  return {
    action, number: pullNumber, repository: { id: repositoryId, full_name: repository },
    pull_request: { base: { ref: "main", repo: { id: repositoryId } }, head: { sha, repo: { id: repositoryId } } },
  };
}

async function secureGet(host) {
  return new Promise((resolve, reject) => {
    const request = https.request({ hostname: "127.0.0.1", port: Number.parseInt(process.env.KNOTPLANE_E2E_HTTPS_PORT ?? "18443", 10), path: "/", method: "GET", headers: { host }, servername: host, rejectUnauthorized: false, timeout: 8000 }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.once("timeout", () => request.destroy(new Error("HTTPS request timed out")));
    request.once("error", reject);
    request.end();
  });
}

async function main() {
  checkOptIn();
  stage = "logging in";
  const password = (await fs.readFile(passwordFile, "utf8")).trim();
  assert.ok(password.length >= 12, "owner password file is invalid");
  await api("login", { method: "POST", body: { password } });

  stage = "checking dedicated Git service";
  const initial = await api("state");
  const service = initial.services.find((item) => item.id === serviceId);
  assert.ok(service, "configured Git service was not found");
  assert.equal(service.environmentId, initial.environments.find((environment) => environment.id === service.environmentId)?.id, "service environment is missing");
  const environment = initial.environments.find((item) => item.id === service.environmentId);
  const project = initial.projects.find((item) => item.id === environment?.projectId);
  assert.equal(project?.name, "Git demo", "Git E2E service must be in the dedicated Git demo project");
  assert.equal(environment?.name.toLowerCase(), "production", "Git E2E service must be in the production environment");
  assert.equal(service.name, "welcome", "Git E2E service must be the dedicated welcome service");
  assert.ok([previousSha, currentSha].includes(service.git?.ref), "Git E2E service must use the known before or headline commit");
  assert.equal(service.git?.url, "https://github.com/docker/welcome-to-docker.git");
  assert.equal(service.kind, "web");
  assert.equal(service.port, 3000);
  assert.deepEqual(service.domains, [hostname]);
  assert.equal(initial.gitConnections.some((item) => item.serviceId === serviceId), false, "Refusing to change a service that already has a Git connection");

  stage = "connecting an ephemeral signed webhook";
  const secret = randomBytes(32).toString("base64url");
  const connection = await api("git/connections", { method: "POST", expect: 201, body: { serviceId, repositoryId, branch: "main", secret, autoDeploy: true, previews: true } });
  createdConnectionId = connection.id;
  assert.equal(JSON.stringify(connection).includes(secret), false, "connection response leaked webhook secret");

  stage = "applying the signed branch push";
  const pushDelivery = randomUUID();
  const first = await signedWebhook(connection.webhookPath, "push", pushDelivery, push(currentSha), secret);
  assert.ok(first.changeId, "push did not create a deployment change");
  const duplicate = await signedWebhook(connection.webhookPath, "push", pushDelivery, push(currentSha), secret);
  assert.equal(duplicate.duplicate, true, "duplicate webhook was not marked as a duplicate");
  await waitFor("push deployment", async () => {
    const state = await api("state");
    const change = state.changes.find((item) => item.id === first.changeId);
    if (change?.status === "partially_failed") throw new Error(JSON.stringify(change));
    return change?.status === "applied" ? change : null;
  });
  await waitFor("production HTTPS route", async () => (await secureGet(hostname)).status === 200);

  stage = "creating and updating a PR preview";
  const opened = await signedWebhook(connection.webhookPath, "pull_request", randomUUID(), pull("opened", previousSha), secret);
  await waitFor("preview environment", async () => {
    const state = await api("state");
    const preview = state.environments.find((item) => item.id === opened.environmentId && item.sourceEnvironmentId === service.environmentId && !item.closedAt);
    if (!preview) return null;
    const change = state.changes.find((item) => item.id === opened.changeId);
    if (change?.status === "partially_failed") throw new Error(JSON.stringify(change));
    return change?.status === "applied" ? preview : null;
  });
  const previewState = await api("state");
  const preview = previewState.environments.find((item) => item.id === opened.environmentId && item.sourceEnvironmentId === service.environmentId && !item.closedAt);
  const previewServiceBefore = previewState.services.find((item) => item.environmentId === preview.id && item.name === "welcome");
  const previewHost = previewServiceBefore?.domains?.[0];
  assert.ok(typeof previewHost === "string" && previewHost.endsWith(".localhost") && previewHost !== hostname, "preview needs its own localhost URL");
  await waitFor("preview HTTPS route", async () => (await secureGet(previewHost)).status === 200);
  const synchronized = await signedWebhook(connection.webhookPath, "pull_request", randomUUID(), pull("synchronize", currentSha), secret);
  assert.equal(synchronized.environmentId, opened.environmentId, "synchronize must retain the preview environment");
  await waitFor("updated preview", async () => {
    const state = await api("state");
    const change = state.changes.find((item) => item.id === synchronized.changeId);
    const updated = state.services.find((item) => item.environmentId === preview.id && item.name === "welcome");
    return change?.status === "applied" && updated?.revisionId !== previewServiceBefore?.revisionId ? change : null;
  });
  assert.equal((await secureGet(previewHost)).status, 200, "preview URL changed after synchronize");

  stage = "closing the PR preview";
  await signedWebhook(connection.webhookPath, "pull_request", randomUUID(), pull("closed", currentSha), secret);
  await waitFor("closed preview", async () => (await api("state")).environments.find((item) => item.id === preview.id)?.closedAt ? true : null);
  await waitFor("withdrawn preview ingress", async () => (await secureGet(previewHost)).status !== 200);
  const reopened = await signedWebhook(connection.webhookPath, "pull_request", randomUUID(), pull("reopened", currentSha), secret);
  await waitFor("reopened preview", async () => {
    const state = await api("state");
    const change = state.changes.find((item) => item.id === reopened.changeId);
    return change?.status === "applied" ? change : null;
  });
  const reopenedPreview = (await api("state")).environments.find((item) => item.id === reopened.environmentId && item.sourceEnvironmentId === service.environmentId && !item.closedAt);
  await signedWebhook(connection.webhookPath, "pull_request", randomUUID(), pull("closed", currentSha), secret);
  await waitFor("reclosed preview", async () => (await api("state")).environments.find((item) => item.id === reopenedPreview.id)?.closedAt ? true : null);
  stage = "complete";
  process.stdout.write("Knotplane GitHub webhook E2E passed.\n");
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "unknown error";
  process.stderr.write(`Knotplane GitHub E2E failed during ${stage}: ${message}\n`);
  process.exitCode = 1;
}).finally(async () => {
  if (!createdConnectionId || !cookie) return;
  try { await api(`git/connections/${createdConnectionId}/disconnect`, { method: "POST", expect: 204, body: {} }); }
  catch (error) { process.stderr.write(`Could not disconnect this run's Git connection: ${error instanceof Error ? error.message : "unknown error"}\n`); process.exitCode = 1; }
});
