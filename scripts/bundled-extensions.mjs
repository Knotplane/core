import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";

export const BUNDLE_ROOT = resolve(import.meta.dirname, "../src/bundled");
export const LOCK_PATH = join(BUNDLE_ROOT, "extensions.lock.json");
export const API_VERSION = "knotplane.extensions/v1";
const names = new Set(["templates", "runtime", "providers"]);
const sourceRoot = new Set(["manifest.json", "src", "catalog", "starters"]);
const blockedNames = new Set([".env", ".env.local", ".npmrc", ".pypirc", "id_rsa"]);

function fail(message) { throw new Error(`Bundled extension: ${message}`); }

export function assertName(name) {
  if (typeof name !== "string" || !names.has(name)) fail("name must be templates, runtime, or providers");
  return name;
}

export function safePath(value) {
  if (typeof value !== "string" || !value || value.includes("\0") || value.includes("\\")) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment && segment !== "." && segment !== "..");
}

export function allowedPath(name, value) {
  if (!safePath(value)) return false;
  const [root, ...rest] = value.split("/");
  if (!sourceRoot.has(root)) return false;
  if (root === "manifest.json" && rest.length) return false;
  if (root !== "manifest.json" && !rest.length) return false;
  if (name !== "templates" && (root === "catalog" || root === "starters")) return false;
  return !value.split("/").some((segment) => blockedNames.has(segment) || /(?:^|\.)(?:pem|key|p12|pfx)$/i.test(segment));
}

export function fileDigest(files) {
  const hash = createHash("sha256");
  for (const file of [...files].sort(comparePaths)) {
    hash.update(file.path, "utf8"); hash.update("\0"); hash.update(file.content); hash.update("\0");
  }
  return hash.digest("hex");
}

export function validateManifest(raw, expectedName) {
  let manifest;
  try { manifest = JSON.parse(raw); } catch { fail("manifest.json must be valid JSON"); }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) fail("manifest must be an object");
  if (manifest.name !== expectedName) fail("manifest name does not match its destination");
  if (manifest.apiVersion !== API_VERSION) fail(`manifest apiVersion must be ${API_VERSION}`);
  if (typeof manifest.version !== "string" || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(manifest.version)) fail("manifest version must be semantic versioning");
  if (!Array.isArray(manifest.capabilities) || !manifest.capabilities.length || manifest.capabilities.some((item) => typeof item !== "string" || !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/.test(item))) fail("manifest capabilities must be non-empty dotted identifiers");
  if (new Set(manifest.capabilities).size !== manifest.capabilities.length) fail("manifest capabilities must be unique");
  return manifest;
}

export function runGit(cwd, args, encoding = "utf8") {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding, maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) fail(`git ${args[0]} failed: ${(result.stderr || result.stdout || "unknown error").toString().trim()}`);
  return result.stdout;
}

export function collectCommittedFiles(repositoryPath, name, commit) {
  assertName(name);
  if (typeof repositoryPath !== "string" || !repositoryPath) fail("repository path is required");
  if (typeof commit !== "string" || !/^[0-9a-f]{40,64}$/.test(commit)) fail("commit must be a full lowercase object ID");
  const resolved = runGit(repositoryPath, ["rev-parse", "--verify", `${commit}^{commit}`]).trim();
  if (resolved !== commit) fail("commit must be the exact full object ID, not an abbreviation or tag");
  const entries = runGit(repositoryPath, ["ls-tree", "-r", "-z", commit], "buffer").toString("utf8").split("\0").filter(Boolean);
  const files = [];
  for (const entry of entries) {
    const tab = entry.indexOf("\t"); const header = entry.slice(0, tab); const path = entry.slice(tab + 1);
    const [mode, type, objectId] = header.split(" ");
    const root = path.split("/", 1)[0];
    if (!sourceRoot.has(root)) continue;
    if (!allowedPath(name, path)) fail(`${path} is not an allowed extension file`);
    if (mode !== "100644" && mode !== "100755") fail(`${path} has an unsupported file mode`);
    if (type !== "blob" || !/^[0-9a-f]{40,64}$/.test(objectId)) fail(`${path} must be a regular Git blob`);
    files.push({ path, content: runGit(repositoryPath, ["show", `${commit}:${path}`], "buffer") });
  }
  if (!files.some((file) => file.path === "manifest.json")) fail("committed extension has no manifest.json");
  validateManifest(files.find((file) => file.path === "manifest.json").content.toString("utf8"), name);
  if (!files.some((file) => file.path.startsWith("src/"))) fail("committed extension has no src/ files");
  return { commit, files: files.sort(comparePaths) };
}

export async function readLock() {
  let lock;
  try { lock = JSON.parse(await readFile(LOCK_PATH, "utf8")); } catch (error) {
    if (error && error.code === "ENOENT") return { schemaVersion: 1, extensions: {} };
    fail("extensions lock is not valid JSON");
  }
  if (!lock || lock.schemaVersion !== 1 || !lock.extensions || typeof lock.extensions !== "object" || Array.isArray(lock.extensions)) fail("extensions lock has an unsupported schema");
  return lock;
}

async function filesBelow(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await filesBelow(join(directory, entry.name), path));
    else if (entry.isFile()) files.push(path);
    else fail(`${path} is not a regular file`);
  }
  return files;
}

function comparePaths(left, right) { return left.path < right.path ? -1 : left.path > right.path ? 1 : 0; }
function expectedRepository(name) { return `https://github.com/Knotplane/${name}`; }

export async function verifyBundles({ allowIncomplete = false } = {}) {
  const lock = await readLock();
  const lockedNames = Object.keys(lock.extensions).sort();
  const rootEntries = await readdir(BUNDLE_ROOT, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (entry.name === "extensions.lock.json" && entry.isFile()) continue;
    if (names.has(entry.name) && entry.isDirectory() && (allowIncomplete || Object.hasOwn(lock.extensions, entry.name))) continue;
    fail(`bundle root contains unsupported entry ${entry.name}`);
  }
  if (!allowIncomplete && (lockedNames.length !== names.size || [...names].some((name) => !Object.hasOwn(lock.extensions, name)))) fail("production verification requires templates, runtime, and providers");
  for (const [name, pinned] of Object.entries(lock.extensions)) {
    assertName(name);
    if (!pinned || typeof pinned !== "object" || Array.isArray(pinned)) fail(`${name} lock entry is invalid`);
    if (pinned.repository !== expectedRepository(name) && pinned.repository !== `${expectedRepository(name)}.git`) fail(`${name} repository must be the official Knotplane repository`);
    if (typeof pinned.commit !== "string" || !/^[0-9a-f]{40,64}$/.test(pinned.commit)) fail(`${name} commit is invalid`);
    if (typeof pinned.version !== "string" || typeof pinned.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(pinned.sha256) || !Array.isArray(pinned.files)) fail(`${name} lock entry is incomplete`);
    const destination = join(BUNDLE_ROOT, name);
    const base = relative(BUNDLE_ROOT, destination);
    if (base === "" || base.startsWith("..") || base.split(sep).includes("..")) fail(`${name} destination is outside the bundle root`);
    let paths;
    try { paths = await filesBelow(destination); } catch (error) { if (error && error.code === "ENOENT") fail(`${name} is pinned but missing`); throw error; }
    if (!paths.length || paths.some((path) => !allowedPath(name, path))) fail(`${name} contains an unsupported file`);
    if (pinned.files.some((path) => typeof path !== "string" || !allowedPath(name, path)) || new Set(pinned.files).size !== pinned.files.length) fail(`${name} lock file list is invalid`);
    const expected = [...pinned.files].sort(); const actual = [...paths].sort();
    if (expected.length !== actual.length || expected.some((path, index) => path !== actual[index])) fail(`${name} file set differs from its lock`);
    const files = [];
    for (const path of actual) files.push({ path, content: await readFile(join(destination, path)) });
    const manifest = validateManifest(files.find((file) => file.path === "manifest.json").content.toString("utf8"), name);
    if (manifest.version !== pinned.version) fail(`${name} manifest version differs from its lock`);
    if (fileDigest(files) !== pinned.sha256) fail(`${name} content digest differs from its lock`);
  }
  return lock;
}

async function writeAtomic(path, data) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, data, { mode: 0o600 });
  await rename(temporary, path);
}

export async function replaceBundle(name, files) {
  assertName(name);
  const destination = join(BUNDLE_ROOT, name);
  const temporary = join(BUNDLE_ROOT, `.incoming-${name}-${process.pid}`);
  const backup = join(BUNDLE_ROOT, `.previous-${name}-${process.pid}`);
  await rm(temporary, { recursive: true, force: true });
  await rm(backup, { recursive: true, force: true });
  await mkdir(temporary, { recursive: true });
  let backupCreated = false;
  let installed = false;
  try {
    for (const file of files) {
      if (!allowedPath(name, file.path)) fail(`refusing to write unsupported path ${file.path}`);
      const output = resolve(temporary, file.path);
      if (relative(temporary, output).startsWith("..")) fail(`refusing to write outside bundle root`);
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, file.content, { mode: 0o600 });
    }
    try { await rename(destination, backup); backupCreated = true; } catch (error) { if (!error || error.code !== "ENOENT") throw error; }
    try {
      await rename(temporary, destination);
      installed = true;
    } catch (error) {
      if (backupCreated) await rename(backup, destination);
      throw error;
    }
    await rm(backup, { recursive: true, force: true });
  } finally {
    await rm(temporary, { recursive: true, force: true });
    if (installed) await rm(backup, { recursive: true, force: true });
  }
}

/** A snapshot is used only to restore a failed local synchronization. */
export async function snapshotBundle(name) {
  assertName(name);
  const destination = join(BUNDLE_ROOT, name);
  let paths;
  try { paths = await filesBelow(destination); } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
  if (paths.some((path) => !allowedPath(name, path))) fail(`${name} cannot be restored because it contains an unsupported file`);
  return Promise.all(paths.map(async (path) => ({ path, content: await readFile(join(destination, path)) })));
}

export async function removeBundle(name) {
  assertName(name);
  const destination = join(BUNDLE_ROOT, name);
  if (relative(BUNDLE_ROOT, destination) !== name) fail(`${name} destination is outside the bundle root`);
  await rm(destination, { recursive: true, force: true });
}

export async function writeLock(lock) {
  await writeAtomic(LOCK_PATH, `${JSON.stringify(lock, null, 2)}\n`);
}
