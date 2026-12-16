#!/usr/bin/env node
/** Opt-in Control -> Agent -> Traefik route-policy proof; disposable loopback Compose only. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import https from "node:https";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
const command = promisify(execFile),
  core = resolve(dirname(fileURLToPath(import.meta.url)), "../.."),
  project = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT ?? "knotplane-check",
  control = new URL(
    process.env.KNOTPLANE_E2E_URL ?? "http://127.0.0.1:4310/api/v1/",
  ),
  timeout = Number(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? 300000),
  run = `${Date.now().toString(36)}${randomUUID().slice(0, 8)}`,
  image = `knotplane-route-policy:${run}`;
let cookie = "", stage = "preflight";
function optIn() {
  if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Set KNOTPLANE_E2E=1");
  if (
    !/^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(project) ||
    !/^(127\.0\.0\.1|localhost|::1)$/.test(control.hostname)
  ) throw new Error("E2E requires dedicated loopback Compose");
}
async function compose(...args) {
  return (await command("docker", ["compose", "-p", project, ...args], {
    cwd: core,
    timeout,
    maxBuffer: 1 << 20,
  })).stdout;
}
async function password() {
  const raw = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
  if (!raw) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is required");
  const file = isAbsolute(raw) ? raw : resolve(core, raw),
    details = await fs.lstat(file);
  if (
    relative(core, file) === "" || !relative(core, file).startsWith("..") ||
    !details.isFile() || details.isSymbolicLink() ||
    (details.mode & 0o077) !== 0
  ) throw new Error("password file must be mode-0600 outside repository");
  const value = await fs.readFile(file, "utf8");
  if (value.length < 12 || /[\r\n]/.test(value)) {
    throw new Error("password is invalid");
  }
  return value;
}
async function api(path, { method = "POST", body, expect = 200 } = {}) {
  const response = await fetch(new URL(path.replace(/^\//, ""), control), {
    method,
    headers: {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = (response.headers.get("content-type") ?? "").includes("json")
    ? await response.json()
    : await response.text();
  if (response.status !== expect) {
    throw new Error(
      `${method} ${path}: ${response.status} ${
        typeof value === "object" ? value.error ?? "" : value
      }`,
    );
  }
  const match = response.headers.get("set-cookie")?.match(/kp_session=([^;]+)/);
  if (match) cookie = `kp_session=${match[1]}`;
  return value;
}
async function wait(label, fn) {
  const until = Date.now() + timeout;
  let failure = "";
  while (Date.now() < until) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      failure = String(error);
    }
    await new Promise((done) => setTimeout(done, 750));
  }
  throw new Error(`${label} timed out: ${failure}`);
}
function site(host, path, token) {
  return new Promise((resolve, reject) => {
    const request = https.request({
      hostname: "127.0.0.1",
      port: Number(process.env.KNOTPLANE_E2E_HTTPS_PORT ?? 8443),
      path,
      method: "GET",
      servername: host,
      rejectUnauthorized: false,
      headers: { host, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    }, (response) => {
      const chunks = [];
      response.on("data", (part) => chunks.push(Buffer.from(part)));
      response.on(
        "end",
        () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString(),
          }),
      );
    });
    request.once("error", reject);
    request.end();
  });
}
async function auth() {
  const session = await wait(
    "control",
    () => api("session", { method: "GET" }),
  );
  const value = await password();
  if (!session.initialized) {
    const setup =
      (await compose("exec", "-T", "control", "cat", "/data/setup-token"))
        .trim();
    await api("setup", {
      body: { token: setup, password: value },
      expect: 201,
    });
  } else await api("login", { body: { password: value } });
}
async function operation(id) {
  return wait("deployment", async () => {
    const value = await api(`operations/${id}`, { method: "GET" });
    if (value.state === "failed") throw new Error(value.error);
    return value.state === "succeeded";
  });
}
const platform = (domain, action, body) =>
  api(`platform/${domain}/${action}`, { body });
async function main() {
  optIn();
  stage = "authenticating";
  await auth();
  stage = "building route-policy fixture";
  await command("docker", [
    "build",
    "--pull=false",
    "-t",
    image,
    resolve(core, "test/e2e/route-policy-fixture"),
  ], { timeout, cwd: core });
  const createdProject = await api("projects", {
      body: { name: `route-${run}` },
      expect: 201,
    }),
    environment = await api("environments", {
      body: { projectId: createdProject.id, name: `development-${run}` },
      expect: 201,
    }),
    scope = { environmentId: environment.id },
    host = `route-${run}.localhost`;
  stage = "deploying service";
  const service = await api("services", {
    body: {
      ...scope,
      name: "web",
      image,
      kind: "web",
      port: 3000,
      domains: [host],
      variables: {},
      bindings: {},
      limits: { memoryMB: 64 },
    },
    expect: 202,
  });
  await operation(service.operationId);
  await wait(
    "ordinary ingress",
    async () => (await site(host, "/health")).status === 200,
  );
  stage = "installing policies";
  const group = await platform("groups", "create", {
      ...scope,
      name: "routes",
      maxResources: 8,
    }),
    cache = await platform("http-cache", "create", {
      ...scope,
      groupId: group.id,
      serviceId: service.serviceId,
      name: "public",
      ttlSeconds: 60,
    }),
    rate = await platform("rate-limits", "create", {
      ...scope,
      groupId: group.id,
      serviceId: service.serviceId,
      name: "member",
      limit: 1,
      windowSeconds: 60,
      key: "token",
    });
  await platform("access", "create", {
    ...scope,
    groupId: group.id,
    serviceId: service.serviceId,
    pathPrefix: "/",
    mode: "public",
    cachePolicyId: cache.id,
  });
  const member = await platform("access", "create", {
    ...scope,
    groupId: group.id,
    serviceId: service.serviceId,
    pathPrefix: "/members",
    mode: "member",
    rateLimitId: rate.id,
  });
  stage = "waiting for policy proxy";
  await wait(
    "unauthenticated member rejection",
    async () => (await site(host, "/members")).status === 401,
  );
  const issued = await api("route-access/token", {
    body: { policyId: member.id, ttlSeconds: 60 },
  });
  assert.match(issued.token, /^kp_route_/);
  stage = "checking member limit";
  await wait(
    "authenticated member route",
    async () => (await site(host, "/members", issued.token)).status === 200,
  );
  assert.equal((await site(host, "/members", issued.token)).status, 429);
  stage = "checking public cache";
  const first = await site(host, "/health");
  await wait("cache hit", async () => {
    const next = await site(host, "/health");
    return next.headers["x-knotplane-cache"] === "HIT" ? next : null;
  });
  assert.equal(first.headers["x-knotplane-cache"], "MISS");
  stage = "purging cache";
  await platform("http-cache", "purge", {
    ...scope,
    groupId: group.id,
    serviceId: service.serviceId,
    id: cache.id,
  });
  await wait(
    "cache purge",
    async () =>
      (await site(host, "/health")).headers["x-knotplane-cache"] === "MISS",
  );
  stage = "redeploy protection";
  const deploy = await api(`services/${service.serviceId}/deploy`, {
    body: {
      image,
      kind: "web",
      port: 3000,
      domains: [host],
      variables: {},
      bindings: {},
      limits: { memoryMB: 64 },
    },
    expect: 202,
  });
  await operation(deploy.operationId);
  await wait(
    "member protection after redeploy",
    async () => (await site(host, "/members")).status === 401,
  );
  const replacement = await api("route-access/token", {
    body: { policyId: member.id, ttlSeconds: 60 },
  });
  await wait(
    "member access after redeploy",
    async () =>
      (await site(host, "/members", replacement.token)).status === 200,
  );
  stage = "stopping protected service";
  const stopped = await api(`services/${service.serviceId}/desired`, {
    body: { desired: "stopped" },
    expect: 202,
  });
  await operation(stopped.operationId);
  await wait("route unpublished while stopped", async () => {
    const response = await site(host, "/members");
    return response.status !== 200 && response.status !== 401;
  });
  stage = "restarting protected service";
  const restarted = await api(`services/${service.serviceId}/desired`, {
    body: { desired: "running" },
    expect: 202,
  });
  await operation(restarted.operationId);
  await wait(
    "member protection after restart",
    async () => (await site(host, "/members")).status === 401,
  );
  const resumed = await api("route-access/token", {
    body: { policyId: member.id, ttlSeconds: 60 },
  });
  await wait(
    "member access after restart",
    async () => (await site(host, "/members", resumed.token)).status === 200,
  );
  process.stdout.write("Route policy E2E passed.\n");
}
main().catch((error) => {
  process.stderr.write(
    `Route policy E2E failed during ${stage}: ${
      error instanceof Error ? error.message : String(error)
    }\n`,
  );
  process.exitCode = 1;
});
