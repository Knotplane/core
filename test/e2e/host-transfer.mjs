#!/usr/bin/env node
/**
 * Opt-in cross-host cold recovery drill. Source and destination modes run on
 * different Docker daemons; their only hand-off is the encrypted .kphr file.
 * All values are derived from the transient drill key and are never printed.
 */
import { createHmac } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const mode = process.env.KNOTPLANE_HOST_DRILL_MODE;
const runId = process.env.KNOTPLANE_HOST_DRILL_RUN_ID ?? "";
const archive = process.env.KNOTPLANE_HOST_DRILL_ARCHIVE ?? "";
const helperImage = process.env.KNOTPLANE_HOST_RECOVERY_HELPER_IMAGE ?? "node:24.15.0-bookworm-slim";
const maximumArchiveBytes = Number.parseInt(process.env.KNOTPLANE_HOST_DRILL_MAX_ARCHIVE_BYTES ?? "268435456", 10);
const controlUrl = new URL(process.env.KNOTPLANE_HOST_DRILL_CONTROL_URL ?? "http://127.0.0.1:4310/api/v1/");
const timeoutMs = Number.parseInt(process.env.KNOTPLANE_HOST_DRILL_TIMEOUT_MS ?? "360000", 10);
const sourceProject = `knotplane-host-source-${runId}`;
const targetProject = `knotplane-host-target-${runId}`;
const projectName = `host-recovery-${runId}`;
const environmentName = "recovery";
const groupName = "recovery";
const serviceName = "volume-writer";
const volumeName = "state";
const secretName = "RECOVERY_VALUE";
const localControlPort = controlUrl.port || "80";
const localSitesPort = String(Number(localControlPort) + 1);
const localHttpPort = String(Number(localControlPort) + 2);
const localHttpsPort = String(Number(localControlPort) + 3);
let cookie = "";
let stage = "preflight";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function safeError(error) {
  return error instanceof Error ? error.message.replace(/[\r\n]+/g, " ").slice(0, 300) : "unknown error";
}

function requireConfiguration() {
  check(mode === "source" || mode === "destination", "KNOTPLANE_HOST_DRILL_MODE must be source or destination");
  check(/^[a-z0-9][a-z0-9-]{5,48}$/.test(runId), "KNOTPLANE_HOST_DRILL_RUN_ID must be a dedicated lowercase identifier");
  check(isAbsolute(archive) && archive.endsWith(".kphr"), "KNOTPLANE_HOST_DRILL_ARCHIVE must be an absolute .kphr path");
  check(controlUrl.protocol === "http:" && /^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname), "KNOTPLANE_HOST_DRILL_CONTROL_URL must be loopback HTTP");
  if (process.env.GITHUB_ACTIONS !== "true") check(process.env.KNOTPLANE_HOST_DRILL_CONTROL_URL, "A local drill must set a dedicated KNOTPLANE_HOST_DRILL_CONTROL_URL");
  check(Number.isInteger(Number(localControlPort)) && Number(localControlPort) >= 1024 && Number(localControlPort) <= 65531, "KNOTPLANE_HOST_DRILL_CONTROL_URL must use a non-privileged port below 65532");
  check(Number.isSafeInteger(timeoutMs) && timeoutMs >= 60_000 && timeoutMs <= 600_000, "KNOTPLANE_HOST_DRILL_TIMEOUT_MS must be between 60000 and 600000");
  check(Number.isSafeInteger(maximumArchiveBytes) && maximumArchiveBytes >= 8 * 1024 * 1024 && maximumArchiveBytes <= 268435456, "KNOTPLANE_HOST_DRILL_MAX_ARCHIVE_BYTES is outside the supported recovery limit");
  check(/^[a-z0-9][a-z0-9:._/-]{0,200}$/i.test(helperImage), "KNOTPLANE_HOST_RECOVERY_HELPER_IMAGE is invalid");
}

function recoveryKey() {
  const value = process.env.KNOTPLANE_HOST_DRILL_KEY ?? "";
  check(/^[a-f0-9]{64}$/i.test(value), "KNOTPLANE_HOST_DRILL_KEY must be exactly 32 bytes encoded as hexadecimal");
  return Buffer.from(value, "hex");
}

function derived(key, purpose) {
  return createHmac("sha256", key).update(`knotplane-host-drill:${runId}:${purpose}`).digest("hex");
}

function fixture(key) {
  return {
    password: `Kp!${derived(key, "owner-password")}`,
    secret: derived(key, "encrypted-secret"),
    databaseValue: derived(key, "database-row"),
    volumeValue: derived(key, "managed-volume"),
  };
}

async function command(file, args, options = {}) {
  try {
    return await execFileAsync(file, args, { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...options });
  } catch (error) {
    const lines = typeof error?.stderr === "string" ? error.stderr.split(/\r?\n/) : [];
    const recoveryFailure = lines.find((line) => /^Host recovery failed: [^\r\n]{1,260}$/.test(line));
    if (recoveryFailure) throw new Error(recoveryFailure);
    throw new Error("A required local Docker operation failed");
  }
}

async function docker(args, options) {
  return (await command("docker", args, options)).stdout;
}

async function compose(project, ...args) {
  return docker(["compose", "--project-name", project, ...args], {
    env: {
      ...process.env,
      KNOTPLANE_ADMIN_PORT: localControlPort,
      KNOTPLANE_SITES_PORT: localSitesPort,
      KNOTPLANE_HTTP_PORT: localHttpPort,
      KNOTPLANE_HTTPS_PORT: localHttpsPort,
    },
  });
}

/** A bounded, no-redirect JSON request used by the loopback drill only. */
export async function controlRequest(url, path, { method = "GET", body, headers = {}, timeout = timeoutMs, fetchImpl = fetch } = {}) {
  const signal = AbortSignal.timeout(timeout);
  const response = await fetchImpl(new URL(path.replace(/^\//, ""), url), {
    method, headers, redirect: "error", signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const contentType = response.headers.get("content-type") ?? "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  return { response, payload };
}

async function api(path, { method = "GET", body, expect = 200, token } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  else if (cookie) headers.cookie = cookie;
  try {
    const result = await controlRequest(controlUrl, path, { method, headers, body, timeout: timeoutMs });
    if (result.response.status !== expect) throw new Error(`Control API ${method} /api/v1/${path.replace(/^\//, "")} returned HTTP ${result.response.status} (expected ${expect})`);
    const session = result.response.headers.get("set-cookie")?.match(/(?:^|,\s*)kp_session=([^;]+)/);
    if (session) cookie = `kp_session=${session[1]}`;
    return result.payload;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Control API ")) throw error;
    if (error?.name === "TimeoutError" || error?.name === "AbortError") throw new Error(`Control API ${method} /api/v1/${path.replace(/^\//, "")} timed out`);
    throw new Error(`Control API ${method} /api/v1/${path.replace(/^\//, "")} transport failed`);
  }
}

async function waitFor(label, task) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "condition was not met";
  while (Date.now() < deadline) {
    try {
      const result = await task();
      if (result) return result;
    } catch (error) {
      lastError = safeError(error);
    }
    await new Promise((done) => setTimeout(done, 750));
  }
  throw new Error(`${label} timed out: ${lastError}`);
}

async function waitForControl() {
  return waitFor("Control listener", async () => api("session", { method: "GET" }));
}

async function authenticate(password, setupProject) {
  const session = await waitForControl();
  if (!session || typeof session !== "object") throw new Error("Control session response is invalid");
  if (!session.initialized) {
    const token = (await compose(setupProject, "exec", "-T", "control", "cat", "/data/setup-token")).trim();
    check(token.length >= 24, "Control setup token is unavailable");
    await api("setup", { method: "POST", body: { token, password }, expect: 201 });
  } else {
    await api("login", { method: "POST", body: { password } });
  }
  check(cookie.length > 20, "Owner login did not create a session");
}

async function platform(domain, action, body, options = {}) {
  return api(`platform/${domain}/${action}`, { method: "POST", body, ...options });
}

async function waitForOperation(operationId) {
  return waitFor("fixture service operation", async () => {
    const operation = await api(`operations/${operationId}`);
    if (operation?.state === "failed" || operation?.state === "cancelled") throw new Error("fixture service operation failed");
    return operation?.state === "succeeded" ? operation : null;
  });
}

async function waitForService(serviceId, expected) {
  return waitFor("fixture service state", async () => {
    const service = (await api("state")).services?.find((item) => item?.id === serviceId);
    if (service?.state === "failed") throw new Error("fixture service failed");
    return service?.state === expected ? service : null;
  });
}

async function findFixtureState() {
  const state = await api("state");
  const project = state.projects?.find((item) => item?.name === projectName);
  check(project && typeof project.id === "string", "Recovered project is missing");
  const environment = state.environments?.find((item) => item?.projectId === project.id && item?.name === environmentName);
  check(environment && typeof environment.id === "string", "Recovered environment is missing");
  const service = state.services?.find((item) => item?.environmentId === environment.id && item?.name === serviceName);
  check(service && typeof service.id === "string", "Recovered fixture service is missing");
  return { project, environment, service };
}

function managedVolume(serviceId) {
  return `knotplane-volume-${serviceId.replaceAll("-", "")}-${volumeName}`;
}

async function inspectVolume(name) {
  const output = await docker(["volume", "inspect", name]);
  let records;
  try { records = JSON.parse(output); } catch { throw new Error("Docker returned an invalid volume inspection"); }
  check(Array.isArray(records) && records.length === 1 && records[0]?.Name === name, "Docker returned an unexpected volume");
  return records[0];
}

async function readVolume(name) {
  return (await docker([
    "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--pids-limit", "64",
    "--mount", `type=volume,src=${name},dst=/fixture,readonly`, helperImage, "cat", "/fixture/value",
  ])).trim();
}

async function writeVolume(name, value) {
  await docker([
    "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--pids-limit", "64",
    "--mount", `type=volume,src=${name},dst=/fixture`, "--env", "FIXTURE_VALUE", helperImage, "sh", "-ec", "umask 077; printf '%s' \"$FIXTURE_VALUE\" > /fixture/value",
  ], { env: { ...process.env, FIXTURE_VALUE: value } });
}

async function stopManagedContainers(instanceId) {
  const output = await docker(["ps", "-aq", "--filter", `label=io.knotplane.instance-id=${instanceId}`]);
  const containers = output.split("\n").map((value) => value.trim()).filter(Boolean);
  if (containers.length) await docker(["rm", "-f", ...containers]);
}

async function privateWorkingDirectory() {
  const location = await fs.mkdtemp(join(tmpdir(), "knotplane-host-transfer-"));
  await fs.chmod(location, 0o700);
  return location;
}

async function writeKey(directory, key) {
  const path = join(directory, "recovery.key");
  await fs.writeFile(path, key, { mode: 0o600, flag: "wx" });
  await fs.chmod(path, 0o600);
  return path;
}

async function prepareArchiveOutput() {
  const parent = dirname(archive);
  const details = await fs.lstat(parent);
  check(details.isDirectory() && !details.isSymbolicLink() && (details.mode & 0o077) === 0, "Recovery archive directory must be a real mode-0700 directory");
  await fs.lstat(archive).then(() => { throw new Error("Recovery archive must not already exist"); }).catch((error) => {
    if (error instanceof Error && error.message === "Recovery archive must not already exist") throw error;
    if (error?.code !== "ENOENT") throw error;
  });
}

async function verifyArchiveInput() {
  const parent = await fs.lstat(dirname(archive));
  check(parent.isDirectory() && !parent.isSymbolicLink() && (parent.mode & 0o077) === 0, "Recovery archive directory must be a real mode-0700 directory");
  const details = await fs.lstat(archive);
  check(details.isFile() && !details.isSymbolicLink(), "Recovery archive must be a regular file");
  await fs.chmod(archive, 0o600);
}

async function volumeExists(name) {
  try {
    await execFileAsync("docker", ["volume", "inspect", name], { cwd: coreDirectory, timeout: timeoutMs, maxBuffer: 1024 * 1024 });
    return true;
  } catch (error) {
    if (error?.code === 1) return false;
    throw new Error("Could not inspect the disposable recovery target");
  }
}

async function assertEmptyProject(project) {
  const containers = (await docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`])).trim();
  check(!containers, "Refusing to use an existing Compose project");
  for (const role of ["knotplane-data", "knotplane-agent", "knotplane-routes", "knotplane-certificates", "knotplane-backups"]) {
    check(!(await volumeExists(`${project}_${role}`)), "Refusing to use an existing recovery volume");
  }
}

async function cleanupProject(project, appVolume, serviceId) {
  if (serviceId) {
    const output = await docker(["ps", "-aq", "--filter", `label=io.knotplane.service-id=${serviceId}`]).catch(() => "");
    const containers = output.split("\n").map((value) => value.trim()).filter(Boolean);
    if (containers.length) await docker(["rm", "-f", ...containers]).catch(() => undefined);
  }
  await compose(project, "down", "--volumes", "--remove-orphans").catch(() => undefined);
  if (appVolume) await docker(["volume", "rm", "-f", appVolume]).catch(() => undefined);
}

async function source() {
  const key = recoveryKey(); const values = fixture(key); const work = await privateWorkingDirectory(); const keyFile = await writeKey(work, key);
  let appVolume = "";
  let fixtureServiceId = "";
  let ownsSourceProject = false;
  try {
    stage = "starting disposable source Compose";
    await assertEmptyProject(sourceProject);
    ownsSourceProject = true;
    await compose(sourceProject, "up", "--detach", "--no-build");
    await authenticate(values.password, sourceProject);

    stage = "creating encrypted Control and managed-volume fixture state";
    const project = await api("projects", { method: "POST", body: { name: projectName }, expect: 201 });
    check(typeof project?.id === "string", "Fixture project was not created");
    const environment = await api("environments", { method: "POST", body: { projectId: project.id, name: environmentName }, expect: 201 });
    check(typeof environment?.id === "string", "Fixture environment was not created");
    const created = await api("services", {
      method: "POST",
      body: {
        environmentId: environment.id,
        name: serviceName, kind: "bot", image: "traefik:v3.8", variables: {}, bindings: {}, volumes: [{ name: volumeName, mountPath: "/fixture" }], limits: { memoryMB: 64 },
      },
      expect: 202,
    });
    check(typeof created?.serviceId === "string" && typeof created?.operationId === "string", "Fixture service was not created");
    stage = "waiting for disposable fixture service";
    await waitForOperation(created.operationId);
    await waitForService(created.serviceId, "running");
    stage = "checking fixture service ownership";
    const state = await findFixtureState();
    check(state.service.state === "running", "Fixture service did not become active");
    fixtureServiceId = state.service.id;
    appVolume = managedVolume(state.service.id);
    const sourceVolume = await inspectVolume(appVolume);
    const instanceId = sourceVolume?.Labels?.["io.knotplane.instance-id"];
    check(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(instanceId ?? ""), "Fixture managed volume has no valid Knotplane instance ownership");
    stage = "writing disposable managed-volume verification value";
    await writeVolume(appVolume, values.volumeValue);
    stage = "reading disposable managed-volume verification value";
    check((await readVolume(appVolume)) === values.volumeValue, "Source managed volume verification failed");

    stage = "writing disposable encrypted Control fixture state";
    const group = await platform("groups", "create", { environmentId: state.environment.id, name: groupName, maxResources: 10 });
    check(typeof group?.id === "string", "Fixture configuration group was not created");
    await platform("secrets", "create", { environmentId: state.environment.id, groupId: group.id, name: secretName, value: values.secret, serviceId: state.service.id, expiresInSeconds: 3600 });
    const database = await platform("databases", "create", { environmentId: state.environment.id, groupId: group.id, name: "recovery" });
    check(typeof database?.id === "string", "Fixture database was not created");
    await platform("databases", "insert", { environmentId: state.environment.id, groupId: group.id, resourceId: database.id, id: "fixture", kind: "recovery", value: { marker: values.databaseValue }, expectedRevision: 0 });

    stage = "cold-stopping the exact disposable source";
    await stopManagedContainers(instanceId);
    await compose(sourceProject, "down", "--remove-orphans");
    await prepareArchiveOutput();
    stage = "exporting the encrypted host-recovery archive";
    await command("node", ["scripts/host-recovery.mjs", "export", "--project", sourceProject, "--instance-id", instanceId, "--output", archive, "--key-file", keyFile, "--helper-image", helperImage, "--max-archive-bytes", String(maximumArchiveBytes)]);
    const exported = await fs.lstat(archive);
    check(exported.isFile() && (exported.mode & 0o077) === 0 && exported.size > 128, "Encrypted recovery archive was not created securely");
    process.stdout.write("Knotplane source host fixture exported.\n");
  } finally {
    if (ownsSourceProject) await cleanupProject(sourceProject, appVolume, fixtureServiceId);
    await fs.rm(work, { recursive: true, force: true });
  }
}

async function destination() {
  const key = recoveryKey(); const values = fixture(key); const work = await privateWorkingDirectory(); const keyFile = await writeKey(work, key);
  let appVolume = "";
  let fixtureServiceId = "";
  let ownsTargetProject = false;
  try {
    stage = "checking encrypted source hand-off";
    await verifyArchiveInput();
    stage = "importing into an empty target Docker host";
    await assertEmptyProject(targetProject);
    ownsTargetProject = true;
    await command("node", ["scripts/host-recovery.mjs", "import", "--target-project", targetProject, "--input", archive, "--key-file", keyFile, "--helper-image", helperImage, "--max-archive-bytes", String(maximumArchiveBytes)]);
    stage = "starting restored Control and Agent";
    await compose(targetProject, "up", "--detach", "--no-build");
    await authenticate(values.password, targetProject);

    stage = "checking restored owner, project, encrypted secret, and database";
    const state = await waitFor("restored fixture service", async () => {
      const current = await findFixtureState();
      return current.service.state === "running" && typeof current.service.containerId === "string" ? current : null;
    });
    fixtureServiceId = state.service.id;
    const groupResult = await platform("groups", "list", { environmentId: state.environment.id });
    const group = groupResult?.groups?.find((item) => item?.name === groupName);
    check(group && typeof group.id === "string", "Recovered configuration group is missing");
    const grant = await platform("grants", "issue", { environmentId: state.environment.id, groupId: group.id, audience: `service:${state.service.id}`, operations: ["secrets.read"], expiresAt: Date.now() + 60_000 });
    check(typeof grant?.token === "string", "Recovery verification capability was not issued");
    const restoredSecret = await platform("secrets", "read", { environmentId: state.environment.id, groupId: group.id, audience: `service:${state.service.id}`, name: secretName }, { token: grant.token });
    check(restoredSecret?.value === values.secret, "Encrypted secret did not survive host recovery");
    const databases = await platform("databases", "list", { environmentId: state.environment.id, groupId: group.id });
    const database = databases?.find((item) => item?.name === "recovery");
    check(database && typeof database.id === "string", "Recovered fixture database is missing");
    const row = await platform("databases", "getRow", { environmentId: state.environment.id, groupId: group.id, resourceId: database.id, id: "fixture" });
    check(row?.value?.marker === values.databaseValue, "Recovered fixture database value does not match");

    stage = "checking restored managed volume data and ownership";
    appVolume = managedVolume(state.service.id);
    const recoveredVolume = await inspectVolume(appVolume);
    check(recoveredVolume?.Labels?.["io.knotplane.managed"] === "true", "Recovered managed volume lost Knotplane ownership labels");
    check((await readVolume(appVolume)) === values.volumeValue, "Recovered managed volume data does not match");
    process.stdout.write("Knotplane destination host recovery verified.\n");
  } finally {
    if (ownsTargetProject) await cleanupProject(targetProject, appVolume, fixtureServiceId);
    await fs.rm(work, { recursive: true, force: true });
  }
}

async function main() {
  requireConfiguration();
  if (mode === "source") await source(); else await destination();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`Knotplane host transfer drill failed during ${stage}: ${safeError(error)}\n`);
    process.exitCode = 1;
  });
}
