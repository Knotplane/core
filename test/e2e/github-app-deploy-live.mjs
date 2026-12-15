#!/usr/bin/env node
/**
 * Opt-in, destructive-in-its-own-namespace proof for a GitHub App already
 * connected by github-app-live.mjs. It creates only codex/kp-app-drill-* refs,
 * one Draft PR, and data in the disposable Control plane. It never writes main.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, lstat, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertRefsAbsent, createOwnedRef, removeOwnedRef } from "./github-live.mjs";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const controlUrl = new URL(process.env.KNOTPLANE_GITHUB_APP_DEPLOY_URL ?? "http://127.0.0.1:14310/api/v1/");
const portalOrigin = process.env.KNOTPLANE_GITHUB_APP_DEPLOY_ORIGIN ?? "http://127.0.0.1:4319";
const passwordFile = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
const composeProject = process.env.KNOTPLANE_GITHUB_APP_DEPLOY_COMPOSE_PROJECT;
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_E2E_TIMEOUT_MS ?? "300000", 10);
const repository = "Knotplane/core";
const repositoryUrl = "https://github.com/Knotplane/core.git";
const runId = `${Date.now().toString(36)}${randomUUID().replaceAll("-", "").slice(0, 10)}`;
const branch = `codex/kp-app-drill-${runId}`;
const prBranch = `codex/kp-app-drill-pr-${runId}`;
const domain = `app-drill-${runId}.localhost`;
let cookie = "";
let ownedBranch = null;
let ownedPrBranch = null;
let pullNumber = null;
let connectionId = null;
let stage = "preflight";
let previewEnvironmentId = null;
let productionEnvironmentId = null;
let temporaryCommitDirectory = null;

function required(value, label) { if (!value) throw new Error(`${label} is required`); return value; }
function loopback(url, label) {
  if (!/^(127[.]0[.]0[.]1|localhost|::1)$/.test(url.hostname) || url.protocol !== "http:") throw new Error(`${label} must use a loopback HTTP origin`);
}
async function password() {
  const configured = required(passwordFile, "KNOTPLANE_E2E_PASSWORD_FILE");
  const location = isAbsolute(configured) ? configured : resolve(coreDirectory, configured);
  if (relative(coreDirectory, location) === "" || !relative(coreDirectory, location).startsWith("..")) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be outside this repository");
  const details = await lstat(location);
  if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be a regular mode-0600 file");
  const value = await readFile(location, "utf8");
  if (value.length < 12 || value.length > 1024 || /[\r\n]/.test(value)) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is invalid");
  return value;
}
async function command(file, args, options = {}) {
  const result = await execFileAsync(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options });
  return result.stdout;
}
async function gh(path, method = "GET", body) {
  const args = ["api", path, "--method", method];
  if (body !== undefined) args.push("--input", "-");
  const task = execFileAsync("gh", args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  task.child.stdin.end(body === undefined ? "" : JSON.stringify(body));
  const { stdout } = await task;
  return stdout.trim() ? JSON.parse(stdout) : null;
}
async function api(path, { method = "GET", body, app = false, expect = 200, idempotencyKey } = {}) {
  const headers = { accept: "application/json", ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}), origin: app ? portalOrigin : controlUrl.origin };
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const found = response.headers.get("set-cookie")?.match(/kp_session=([^;]+)/);
  if (found) cookie = `kp_session=${found[1]}`;
  const contentType = response.headers.get("content-type") ?? "";
  const result = contentType.includes("application/json") ? await response.json().catch(() => null) : await response.text();
  if (response.status !== expect) {
    const message = result && typeof result === "object" && "error" in result ? String(result.error) : `HTTP ${response.status}`;
    throw new Error(`${method} /${path} returned ${response.status}: ${message.slice(0, 240)}`);
  }
  return result;
}
async function waitFor(label, check) {
  const deadline = Date.now() + timeoutMs;
  let last = "condition was not met";
  while (Date.now() < deadline) {
    try { const value = await check(); if (value) return value; }
    catch (error) { last = error instanceof Error ? error.message : "unknown error"; }
    await new Promise((done) => setTimeout(done, 1_000));
  }
  throw new Error(`${label} timed out: ${last.slice(0, 240)}`);
}
async function apply(change) {
  if (change.status === "awaiting_approval") {
    await api(`changes/${change.id}/approve`, { method: "POST", body: { specHash: change.specHash } });
    await api(`changes/${change.id}/apply`, { method: "POST", body: { specHash: change.specHash } });
  }
  return waitFor(`change ${change.id}`, async () => {
    const state = await api("state"); const current = state.changes.find((item) => item.id === change.id);
    if (current?.status === "partially_failed") throw new Error("deployment failed");
    return current?.status === "applied" ? current : null;
  });
}
function originList(value) {
  const values = Array.isArray(value) ? value : String(value ?? "").split(/\r?\n/);
  return values.map((item) => String(item).trim()).filter(Boolean);
}
function expectedOrigins(fetchOrigins, pushOrigins) {
  const fetch = originList(fetchOrigins);
  const push = originList(pushOrigins);
  return fetch.length === 1 && push.length === 1 && fetch[0] === repositoryUrl && push[0] === repositoryUrl;
}
function installedCore(repositories) {
  if (!Array.isArray(repositories) || repositories.length !== 1) return null;
  const [candidate] = repositories;
  return candidate?.repository === repository && candidate?.private === true ? candidate : null;
}
function controlMappingMatches(mapping, target) {
  const value = String(mapping ?? "").trim();
  const match = value.match(/^(127[.]0[.]0[.]1|localhost|\[::1\]):(\d+)$/);
  const expectedPort = target.port ? Number(target.port) : 80;
  return Boolean(match && match[1].replace(/^\[|\]$/g, "") === target.hostname && Number(match[2]) === expectedPort);
}
function expectedCheck(run, sha, appId) {
  return run?.name === "Knotplane Preview / app-drill" && run?.head_sha === sha && run?.app?.id === appId && run?.status === "completed" && run?.conclusion === "success";
}
async function advanceOwnedRef({ get, push, ref, sha }) {
  await push(["push", "--porcelain", "origin", `--force-with-lease=refs/heads/${ref.name}:${ref.sha}`, `${sha}:refs/heads/${ref.name}`]);
  ref.sha = sha;
  const current = await get(ref.name);
  if (current?.object?.sha !== sha) throw new Error("Temporary ref did not advance to its expected SHA");
  return ref;
}
async function gitCommit(parent, subject, file) {
  let tree = (await command("git", ["rev-parse", `${parent}^{tree}`])).trim();
  if (file) {
    temporaryCommitDirectory ??= await mkdtemp(resolve(tmpdir(), "knotplane-app-drill-"));
    const source = resolve(temporaryCommitDirectory, "proof.txt");
    await writeFile(source, `Knotplane GitHub App drill ${runId}\n`, { mode: 0o600 });
    const blob = (await command("git", ["hash-object", "-w", source])).trim();
    const index = resolve(temporaryCommitDirectory, "index");
    const environment = { ...process.env, GIT_INDEX_FILE: index };
    await command("git", ["read-tree", parent], { env: environment });
    await command("git", ["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`], { env: environment });
    tree = (await command("git", ["write-tree"], { env: environment })).trim();
  }
  const sha = (await command("git", ["commit-tree", tree, "-p", parent, "-m", subject])).trim();
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Could not create test commit");
  return sha;
}
function isClosedPull(pull) {
  return pull?.state === "closed" && typeof pull?.closed_at === "string";
}
async function waitForPreviewDiscovery({ pullNumber, productionEnvironmentId, findPreview, wait = waitFor }) {
  return wait("temporary App PR preview discovery during cleanup", async () => findPreview(pullNumber, productionEnvironmentId));
}
async function closePreviewBeforeDisconnect({ pullNumber: temporaryPullNumber, previewEnvironmentId: previewId, productionEnvironmentId: productionId, closePull, findPreview, waitPreviewClosed, disconnect }) {
  let closedPreviewId = previewId;
  if (temporaryPullNumber) {
    const pull = await closePull(temporaryPullNumber);
    if (!isClosedPull(pull)) throw new Error("GitHub did not confirm that the temporary PR is closed");
    if (!closedPreviewId) {
      if (!productionId) throw new Error("Cannot safely discover the temporary Preview without its production environment");
      closedPreviewId = await findPreview(temporaryPullNumber, productionId);
    }
    if (!closedPreviewId) throw new Error("Temporary Preview was not found; refusing to disconnect while a delayed GitHub delivery may still create it");
    await waitPreviewClosed(closedPreviewId);
  }
  if (disconnect) await disconnect();
  return closedPreviewId;
}
async function cleanup() {
  const get = (name) => gh(`repos/${repository}/git/ref/heads/${name}`);
  const push = (args) => command("git", args);
  const failures = [];
  let retainOwnedRefs = false;
  try {
    previewEnvironmentId = await closePreviewBeforeDisconnect({
      pullNumber,
      previewEnvironmentId,
      productionEnvironmentId,
      closePull: (number) => gh(`repos/${repository}/pulls/${number}`, "PATCH", { state: "closed" }),
      findPreview: async (number, productionId) => {
        return waitForPreviewDiscovery({ pullNumber: number, productionEnvironmentId: productionId, findPreview: async () => {
          const state = await api("state");
          return state.environments.find((item) => item.sourceEnvironmentId === productionId && item.name.includes(String(number)))?.id ?? null;
        } });
      },
      waitPreviewClosed: (id) => waitFor("closed App PR preview during cleanup", async () => (await api("state")).environments.find((item) => item.id === id)?.closedAt ? true : null),
      disconnect: connectionId && cookie ? () => api(`git/connections/${connectionId}/disconnect`, { method: "POST", body: {}, expect: 204 }) : null,
    });
  } catch (error) {
    retainOwnedRefs = Boolean(pullNumber);
    failures.push(`could not close the temporary PR and Preview before disconnecting: ${error}`);
  }
  if (retainOwnedRefs) {
    failures.push("owned temporary refs were retained for manual cleanup after the Preview is confirmed closed");
  } else for (const ref of [ownedPrBranch, ownedBranch]) if (ref) {
    try { if (!await removeOwnedRef({ get, push, ref })) failures.push(`temporary ref changed and was intentionally retained: ${ref.name}`); }
    catch (error) { failures.push(`could not remove temporary ref ${ref.name}: ${error}`); }
  }
  if (temporaryCommitDirectory) await rm(temporaryCommitDirectory, { recursive: true, force: true }).catch((error) => failures.push(`could not remove temporary commit data: ${error}`));
  if (failures.length) throw new Error(failures.join("; "));
}
async function main() {
  if (process.env.KNOTPLANE_E2E !== "1" || process.env.KNOTPLANE_GITHUB_APP_DEPLOY_DRILL !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_GITHUB_APP_DEPLOY_DRILL=1.");
  if (!composeProject || !/^knotplane-e2e-[a-z0-9_-]+$/.test(composeProject)) throw new Error("KNOTPLANE_GITHUB_APP_DEPLOY_COMPOSE_PROJECT must be a dedicated knotplane-e2e project");
  loopback(controlUrl, "KNOTPLANE_GITHUB_APP_DEPLOY_URL"); loopback(new URL(portalOrigin), "KNOTPLANE_GITHUB_APP_DEPLOY_ORIGIN");
  if (!/^http:\/\/127[.]0[.]0[.]1:\d+$/.test(portalOrigin)) throw new Error("KNOTPLANE_GITHUB_APP_DEPLOY_ORIGIN must be the local drill portal origin");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 60_000 || timeoutMs > 600_000) throw new Error("KNOTPLANE_E2E_TIMEOUT_MS must be 60000 through 600000");
  stage = "checking disposable Control and GitHub prerequisites";
  await command("gh", ["auth", "status"]);
  if (!(await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"])).trim()) throw new Error("The dedicated Compose project is not running");
  const mapping = (await command("docker", ["compose", "-p", composeProject, "port", "control", "4310"])).trim();
  if (!controlMappingMatches(mapping, controlUrl)) throw new Error("The dedicated Compose control port does not match KNOTPLANE_GITHUB_APP_DEPLOY_URL");
  const session = await api("session"); if (!session?.initialized) throw new Error("The disposable Control plane must already have an owner");
  await api("login", { method: "POST", body: { password: await password() } });
  const app = await api("github-app"); if (!app?.configured || !Number.isSafeInteger(app.appId) || app.appId < 1) throw new Error("A temporary GitHub App must be connected first");
  const installed = await api("github-app/repositories", { app: true });
  const target = installedCore(installed?.repositories);
  if (!target) throw new Error("The temporary GitHub App must expose exactly one private Knotplane/core repository before this drill");
  const info = await gh(`repos/${repository}`); assert.equal(info?.full_name, repository); assert.equal(info?.permissions?.push, true, "GitHub CLI needs push access for temporary refs");
  assert.equal(info?.private, true, "the target repository must remain private");
  const fetchOrigins = await command("git", ["remote", "get-url", "--all", "origin"]);
  const pushOrigins = await command("git", ["remote", "get-url", "--all", "--push", "origin"]);
  if (!expectedOrigins(fetchOrigins, pushOrigins)) throw new Error("Git fetch and push origin URL lists must each contain only https://github.com/Knotplane/core.git");
  await command("git", ["fetch", "origin", "main"]);
  const base = (await command("git", ["rev-parse", "origin/main"])).trim();
  const githubMain = String((await gh(`repos/${repository}/git/ref/heads/main`))?.object?.sha ?? "");
  if (!/^[a-f0-9]{40}$/.test(base) || base !== githubMain) throw new Error("Fetched origin/main does not match GitHub's current main SHA");
  const get = (name) => gh(`repos/${repository}/git/ref/heads/${name}`); const push = (args) => command("git", args);
  await assertRefsAbsent(get, [branch, prBranch]);
  stage = "creating a disposable source branch";
  const firstSha = await gitCommit(base, `Knotplane App drill ${runId}`);
  ownedBranch = await createOwnedRef({ get, push, name: branch, sha: firstSha });
  stage = "importing through the real GitHub App";
  const project = await api("projects", { method: "POST", body: { name: `app-drill-${runId}` }, expect: 201 });
  const environment = await api("environments", { method: "POST", body: { projectId: project.id, name: "production" }, expect: 201 });
  productionEnvironmentId = environment.id;
  const imported = await api("github-app/import", { method: "POST", app: true, expect: 201, idempotencyKey: randomUUID(), body: { environmentId: environment.id, installationId: target.installationId, repositoryId: target.repositoryId, name: "app-drill", kind: "web", branch, subdirectory: "demo", port: 3000, domains: [domain], autoDeploy: true, previews: true } });
  await apply(imported.change);
  const initial = await waitFor("App archive build", async () => {
    const state = await api("state"); const service = state.services.find((item) => item.environmentId === environment.id && item.name === "app-drill");
    if (service?.state === "failed") throw new Error(service.lastError ?? "App archive service failed");
    return service?.state === "running" && service.git?.ref === imported.sha ? { state, service } : null;
  });
  const connection = initial.state.gitConnections.find((item) => item.serviceId === initial.service.id && item.installationId === target.installationId);
  if (!connection?.id) throw new Error("GitHub App connection was not created by the import"); connectionId = connection.id;
  stage = "checking real App push deployment";
  const secondSha = await gitCommit(firstSha, `Knotplane App push drill ${runId}`);
  await advanceOwnedRef({ get, push, ref: ownedBranch, sha: secondSha });
  await waitFor("App push deployment", async () => {
    const state = await api("state"); const current = state.gitConnections.find((item) => item.id === connectionId); const change = state.changes.find((item) => item.id === current?.lastChangeId);
    if (change?.status === "partially_failed") throw new Error("GitHub App push deployment failed");
    return current?.lastSha === secondSha && change?.status === "applied" ? true : null;
  });
  stage = "checking same-repository draft PR preview and Check";
  const thirdSha = await gitCommit(secondSha, `Knotplane App preview drill ${runId}`, `demo/.knotplane-app-drill-${runId}.txt`);
  ownedPrBranch = await createOwnedRef({ get, push, name: prBranch, sha: thirdSha });
  const pull = await gh(`repos/${repository}/pulls`, "POST", { title: `Knotplane App drill ${runId}`, head: prBranch, base: branch, draft: true, body: "Temporary Knotplane GitHub App verification" });
  pullNumber = pull?.number; if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) throw new Error("GitHub did not create the temporary draft PR");
  const preview = await waitFor("App PR preview", async () => {
    const state = await api("state"); const environment = state.environments.find((item) => item.sourceEnvironmentId === initial.service.environmentId && !item.closedAt && item.name.includes(String(pullNumber)));
    const service = environment && state.services.find((item) => item.environmentId === environment.id && item.name === "app-drill");
    if (service?.state === "failed") throw new Error(service.lastError ?? "PR preview failed");
    return environment && service?.state === "running" && service.git?.ref === thirdSha ? { state, environment } : null;
  });
  previewEnvironmentId = preview.environment.id;
  await waitFor("successful GitHub Check", async () => {
    const runs = await gh(`repos/${repository}/commits/${thirdSha}/check-runs`);
    return runs?.check_runs?.some((run) => expectedCheck(run, thirdSha, app.appId)) ? true : null;
  });
  stage = "cleaning up the preview";
}
async function run() {
  let failure = null;
  try { await main(); }
  catch (error) { failure = error; process.exitCode = 1; }
  try { await cleanup(); }
  catch (error) { failure ??= error; process.exitCode = 1; }
  if (failure) process.stderr.write(`Knotplane real GitHub App deployment drill failed during ${stage}: ${failure instanceof Error ? failure.message : "unknown error"}\n`);
  else process.stdout.write("Knotplane real GitHub App deployment drill passed.\n");
}
export { advanceOwnedRef, closePreviewBeforeDisconnect, controlMappingMatches, expectedCheck, expectedOrigins, installedCore, isClosedPull, waitForPreviewDiscovery };
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) {
    assert.match(branch, /^codex\/kp-app-drill-/);
    assert.match(prBranch, /^codex\/kp-app-drill-pr-/);
    process.stdout.write("Knotplane GitHub App deployment drill self-test passed.\n");
  } else void run();
}
