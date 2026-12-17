#!/usr/bin/env node
/**
 * Encrypted cold-host backup and recovery for a stopped Knotplane Compose
 * installation. It intentionally uses the Docker CLI only for named volumes
 * that are part of one Compose project or carry the exact instance label.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pipeline } from "node:stream/promises";

const execFileAsync = promisify(execFile);
const magic = Buffer.from("KNOTPLANE_HOST_RECOVERY_V1\n", "utf8");
const archiveMagic = Buffer.from("KPHR-PLAIN-1\n", "utf8");
const systemRoles = ["knotplane-data", "knotplane-agent", "knotplane-routes", "knotplane-certificates", "knotplane-backups"];
const volumeName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const projectName = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const defaultMaxArchiveBytes = 4 * 1024 * 1024 * 1024;
const hardMaxArchiveBytes = 8 * 1024 * 1024 * 1024;
const minimumArchiveBytes = 8 * 1024 * 1024;
const envelopeReserveBytes = 2 * 1024 * 1024;
const maximumManifestBytes = 1024 * 1024;
const managedLabelKeys = new Set([
  "io.knotplane.managed", "io.knotplane.kind", "io.knotplane.instance-id", "io.knotplane.project-id",
  "io.knotplane.environment-id", "io.knotplane.service-id", "io.knotplane.volume-name", "io.knotplane.revision-id",
  "io.knotplane.resource-type", "io.knotplane.resource-id", "io.knotplane.resource-role", "io.knotplane.source-resource-id",
  "io.knotplane.pitr-kind", "io.knotplane.pitr-operation-id",
]);

function fail(message) { throw new Error(message); }
function stableJson(value) { return Buffer.from(JSON.stringify(value), "utf8"); }
function sha256(value) { return createHash("sha256").update(value).digest("hex"); }
function requireSafeName(value, label = "volume name") {
  if (typeof value !== "string" || !volumeName.test(value)) fail(`${label} is invalid`);
  return value;
}
function requireProject(value, label = "project") {
  if (typeof value !== "string" || !projectName.test(value)) fail(`${label} is invalid`);
  return value;
}
function requireUuid(value, label = "instance ID") {
  if (typeof value !== "string" || !uuid.test(value)) fail(`${label} is invalid`);
  return value;
}
function parseArgs(values) {
  const [command, ...rest] = values;
  const options = new Map();
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index]; const value = rest[index + 1];
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--")) fail("Arguments must be --name value pairs");
    if (options.has(key)) fail(`Duplicate argument ${key}`);
    options.set(key, value);
  }
  return { command, options };
}
function needed(options, name) {
  const value = options.get(name);
  if (!value) fail(`${name} is required`);
  return value;
}
function archiveLimit(options) {
  const value = options.get("--max-archive-bytes");
  if (value === undefined) return defaultMaxArchiveBytes;
  if (!/^[1-9][0-9]*$/.test(value)) fail("--max-archive-bytes must be a positive integer");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimumArchiveBytes || parsed > hardMaxArchiveBytes) fail(`--max-archive-bytes must be between ${minimumArchiveBytes} and ${hardMaxArchiveBytes}`);
  return parsed;
}
/** Bounds raw records so packing/encryption never exceeds the envelope limit in memory. */
export function archivePayloadLimit(maximum) {
  if (!Number.isSafeInteger(maximum) || maximum < minimumArchiveBytes || maximum > hardMaxArchiveBytes) fail("Recovery archive limit is invalid");
  return maximum - envelopeReserveBytes;
}
export function assertEnvelopeLimit(value, maximum) {
  if (!Buffer.isBuffer(value) || value.length > maximum) fail("Recovery archive exceeds the configured envelope limit");
  return value;
}
async function regularPrivateFile(path, exactLength) {
  const info = await fs.lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) fail(`${path} must be a regular mode-0600 file`);
  const data = await fs.readFile(path);
  if (exactLength !== undefined && data.length !== exactLength) fail(`${path} must contain exactly ${exactLength} bytes`);
  return data;
}
async function privateOutput(path) {
  const parent = dirname(path); const info = await fs.lstat(parent);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) fail("Recovery output directory must be a real mode-0700 directory");
  try { await fs.lstat(path); fail("Recovery output already exists"); } catch (error) { if (error.code !== "ENOENT") throw error; }
}
async function docker(args, { input, timeout = 120_000 } = {}) {
  try { return (await execFileAsync("docker", args, { input, timeout, maxBuffer: 32 * 1024 * 1024 })).stdout; }
  catch { fail("Docker operation failed"); }
}
async function volumeIsMissing(name) {
  try {
    await execFileAsync("docker", ["volume", "inspect", name], { timeout: 30_000, maxBuffer: 1024 * 1024 });
    return false;
  } catch (error) {
    const output = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}`;
    if (error?.code === 1 && /no such volume/i.test(output)) return true;
    fail("Docker could not verify whether a recovery target volume exists");
  }
}
async function readWithinLimit(path, limit, description) {
  const info = await fs.stat(path);
  if (!info.isFile() || info.size > limit) fail(`${description} exceeds the configured in-memory safety limit`);
  return fs.readFile(path);
}
async function writeAll(handle, value, position) {
  let written = 0;
  while (written < value.length) { const result = await handle.write(value, written, value.length - written, position + written); written += result.bytesWritten; }
}
async function readAll(handle, value, position) {
  let received = 0;
  while (received < value.length) { const result = await handle.read(value, received, value.length - received, position + received); if (result.bytesRead === 0) fail("Recovery archive is truncated"); received += result.bytesRead; }
}
async function appendFile(source, destination) { await pipeline(createReadStream(source), createWriteStream(destination, { flags: "a", mode: 0o600 })); }
async function hashFile(path, maximum, description) {
  const info = await fs.stat(path); if (!info.isFile() || info.size > maximum) fail(`${description} exceeds the configured archive limit`);
  const hash = createHash("sha256"); for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { bytes: info.size, sha256: hash.digest("hex") };
}
async function inspectVolume(name) {
  const output = await docker(["volume", "inspect", name]);
  const parsed = JSON.parse(output);
  if (!Array.isArray(parsed) || parsed.length !== 1 || parsed[0]?.Name !== name) fail("Docker returned an unexpected volume");
  return parsed[0];
}
async function allVolumesWithInstance(instanceId) {
  const output = await docker(["volume", "ls", "--filter", `label=io.knotplane.instance-id=${instanceId}`, "--format", "{{.Name}}"]);
  return output.split("\n").filter(Boolean).map((value) => requireSafeName(value)).sort();
}
function recoveryLabels(volume, instanceId) {
  const labels = volume?.Labels;
  if (!labels || labels["io.knotplane.managed"] !== "true" || labels["io.knotplane.instance-id"] !== instanceId) fail("A labelled volume is not an owned Knotplane managed volume");
  const recovered = {};
  for (const [key, value] of Object.entries(labels)) {
    if (managedLabelKeys.has(key) && typeof value === "string" && value.length <= 512 && /^[\x20-\x7e]*$/.test(value)) recovered[key] = value;
  }
  return recovered;
}
function assertComposeVolume(volume, project, role) {
  const labels = volume?.Labels;
  if (!labels || labels["com.docker.compose.project"] !== project || labels["com.docker.compose.volume"] !== role) fail("A required system volume does not belong to the requested Compose project");
}
async function assertStopped(project, instanceId) {
  const compose = await docker(["ps", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "status=running", "--format", "{{.ID}}"]);
  const app = await docker(["ps", "--filter", `label=io.knotplane.instance-id=${instanceId}`, "--filter", "status=running", "--format", "{{.ID}}"]);
  if (compose.trim() || app.trim()) fail("Stop the exact Knotplane project and its managed services before host recovery export");
}
function systemVolume(project, role) { return `${project}_${role}`; }
export function restoreName(entry, targetProject) {
  if (entry.kind === "system") return systemVolume(targetProject, entry.role);
  return requireSafeName(entry.name);
}
function safeTarPath(value) {
  if (value === "." || value === "./") return true;
  if (!value || value.startsWith("/") || value.includes("\\")) return false;
  const clean = value.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  return Boolean(clean) && clean.split("/").every((piece) => piece && piece !== "." && piece !== "..");
}
function tarString(buffer, offset, length) {
  const value = buffer.subarray(offset, offset + length); const end = value.indexOf(0);
  return value.subarray(0, end === -1 ? value.length : end).toString("utf8");
}
/** Only regular files and directories are accepted before a helper extracts a volume archive. */
export function validateTar(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 1024 || buffer.length % 512 !== 0) fail("Volume archive is invalid");
  let offset = 0; let zeroes = 0;
  while (offset < buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) { zeroes += 1; offset += 512; continue; }
    if (zeroes) fail("Volume archive is invalid");
    const name = [tarString(header, 345, 155), tarString(header, 0, 100)].filter(Boolean).join("/");
    const type = String.fromCharCode(header[156] || 0);
    const rawSize = tarString(header, 124, 12).trim();
    if (!safeTarPath(name) || !/^[0-7]*$/.test(rawSize) || !["\0", "0", "5"].includes(type)) fail("Volume archive contains an unsafe entry");
    const size = Number.parseInt(rawSize || "0", 8); const stored = Math.ceil(size / 512) * 512;
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + stored > buffer.length) fail("Volume archive is invalid");
    offset += 512 + stored;
  }
  if (zeroes < 2) fail("Volume archive is invalid");
}
async function validateTarFile(handle, start, length) {
  if (!Number.isSafeInteger(length) || length < 1024 || length % 512 !== 0) fail("Volume archive is invalid");
  const hash = createHash("sha256"); const header = Buffer.alloc(512); const chunk = Buffer.alloc(64 * 1024);
  let offset = 0; let zeroes = 0;
  while (offset < length) {
    await readAll(handle, header, start + offset); hash.update(header); offset += 512;
    if (header.every((byte) => byte === 0)) { zeroes += 1; continue; }
    if (zeroes) fail("Volume archive is invalid");
    const name = [tarString(header, 345, 155), tarString(header, 0, 100)].filter(Boolean).join("/"); const type = String.fromCharCode(header[156] || 0); const rawSize = tarString(header, 124, 12).trim();
    if (!safeTarPath(name) || !/^[0-7]*$/.test(rawSize) || !["\0", "0", "5"].includes(type)) fail("Volume archive contains an unsafe entry");
    const size = Number.parseInt(rawSize || "0", 8); const stored = Math.ceil(size / 512) * 512;
    if (!Number.isSafeInteger(size) || size < 0 || offset + stored > length) fail("Volume archive is invalid");
    let remaining = stored;
    while (remaining) { const take = Math.min(remaining, chunk.length); await readAll(handle, chunk.subarray(0, take), start + offset); hash.update(chunk.subarray(0, take)); offset += take; remaining -= take; }
  }
  if (zeroes < 2) fail("Volume archive is invalid");
  return hash.digest("hex");
}
export function packArchive(manifest, records) {
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.volumes) || manifest.volumes.length !== records.length) fail("Recovery manifest is invalid");
  const encoded = stableJson(manifest); if (encoded.length > maximumManifestBytes) fail("Recovery manifest is too large"); const size = Buffer.alloc(4); size.writeUInt32BE(encoded.length);
  return Buffer.concat([archiveMagic, size, encoded, ...records]);
}
export function unpackArchive(value) {
  if (!Buffer.isBuffer(value) || !value.subarray(0, archiveMagic.length).equals(archiveMagic)) fail("Recovery archive is invalid");
  const at = archiveMagic.length; if (value.length < at + 4) fail("Recovery archive is invalid");
  const length = value.readUInt32BE(at); const start = at + 4; const end = start + length;
  if (length < 2 || length > maximumManifestBytes || end > value.length) fail("Recovery archive is invalid");
  let manifest; try { manifest = JSON.parse(value.subarray(start, end).toString("utf8")); } catch { fail("Recovery manifest is invalid"); }
  if (manifest?.version !== 1 || !Array.isArray(manifest.volumes) || manifest.volumes.length < systemRoles.length || manifest.volumes.length > 10_000) fail("Recovery manifest is invalid");
  requireProject(manifest.sourceProject, "Recovery source project"); requireUuid(manifest.instanceId, "Recovery instance ID");
  const roles = new Set(); const names = new Set();
  let offset = end; const records = [];
  for (const entry of manifest.volumes) {
    requireSafeName(entry.name); if (names.has(entry.name)) fail("Recovery manifest is invalid"); names.add(entry.name);
    if (entry.kind === "system") { if (!systemRoles.includes(entry.role) || roles.has(entry.role) || entry.labels !== undefined) fail("Recovery manifest is invalid"); roles.add(entry.role); }
    else if (entry.kind !== "managed" || entry.role !== undefined || !entry.labels || typeof entry.labels !== "object" || Array.isArray(entry.labels) || entry.labels["io.knotplane.managed"] !== "true" || entry.labels["io.knotplane.instance-id"] !== manifest.instanceId || Object.entries(entry.labels).some(([key, label]) => !managedLabelKeys.has(key) || typeof label !== "string" || label.length > 512 || !/^[\x20-\x7e]*$/.test(label))) fail("Recovery manifest is invalid");
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 1024 || entry.bytes > hardMaxArchiveBytes || !/^[a-f0-9]{64}$/.test(entry.sha256)) fail("Recovery manifest is invalid");
    const record = value.subarray(offset, offset + entry.bytes); if (record.length !== entry.bytes || sha256(record) !== entry.sha256) fail("Recovery archive checksum failed");
    validateTar(record); records.push(record); offset += entry.bytes;
  }
  if (roles.size !== systemRoles.length) fail("Recovery manifest is missing a required system volume");
  if (offset !== value.length) fail("Recovery archive has trailing data");
  return { manifest, records };
}
export function sealArchive(plain, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) fail("Recovery key is invalid");
  const salt = randomBytes(16); const iv = randomBytes(12); const header = { version: 1, algorithm: "aes-256-gcm", salt: salt.toString("base64"), iv: iv.toString("base64") };
  const aad = stableJson(header); const cipher = createCipheriv("aes-256-gcm", key, iv); cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([magic, stableJson({ ...header, tag: cipher.getAuthTag().toString("base64") }), Buffer.from("\n"), ciphertext]);
}
export function openArchive(value, key) {
  const end = value.indexOf(10, magic.length); if (!value.subarray(0, magic.length).equals(magic) || end < magic.length + 4) fail("Recovery archive header is invalid");
  let header; try { header = JSON.parse(value.subarray(magic.length, end).toString("utf8")); } catch { fail("Recovery archive header is invalid"); }
  if (header?.version !== 1 || header.algorithm !== "aes-256-gcm" || typeof header.salt !== "string" || typeof header.iv !== "string" || typeof header.tag !== "string") fail("Recovery archive header is invalid");
  const iv = Buffer.from(header.iv, "base64"); const tag = Buffer.from(header.tag, "base64"); if (iv.length !== 12 || tag.length !== 16) fail("Recovery archive header is invalid");
  const aad = stableJson({ version: header.version, algorithm: header.algorithm, salt: header.salt, iv: header.iv });
  try { const decipher = createDecipheriv("aes-256-gcm", key, iv); decipher.setAAD(aad); decipher.setAuthTag(tag); return Buffer.concat([decipher.update(value.subarray(end + 1)), decipher.final()]); }
  catch { fail("Recovery archive authentication failed"); }
}
async function buildPlainArchive(temporary, manifest, records) {
  const encoded = stableJson(manifest); if (encoded.length > maximumManifestBytes) fail("Recovery manifest is too large");
  const size = Buffer.alloc(4); size.writeUInt32BE(encoded.length); const plain = join(temporary, "plain.kphr");
  await fs.writeFile(plain, Buffer.concat([archiveMagic, size, encoded]), { mode: 0o600, flag: "wx" });
  for (const record of records) { await appendFile(record.file, plain); await fs.unlink(record.file); }
  return plain;
}
async function encryptPlainArchive(plain, cipherPath, key) {
  const salt = randomBytes(16); const iv = randomBytes(12); const header = { version: 1, algorithm: "aes-256-gcm", salt: salt.toString("base64"), iv: iv.toString("base64") };
  const cipher = createCipheriv("aes-256-gcm", key, iv); cipher.setAAD(stableJson(header));
  await pipeline(createReadStream(plain), cipher, createWriteStream(cipherPath, { flags: "wx", mode: 0o600 }));
  return stableJson({ ...header, tag: cipher.getAuthTag().toString("base64") });
}
async function publishEncryptedArchive(temporary, output, header, cipherPath, maximum) {
  const candidate = join(temporary, "encrypted.kphr"); await fs.writeFile(candidate, Buffer.concat([magic, header, Buffer.from("\n")]), { mode: 0o600, flag: "wx" }); await appendFile(cipherPath, candidate);
  const info = await fs.stat(candidate); if (info.size > maximum) fail("Recovery archive exceeds the configured envelope limit");
  try { await fs.link(candidate, output); } catch (error) { if (error?.code === "EEXIST") fail("Recovery output already exists"); throw error; }
}
function decodeEnvelopeHeader(prefix) {
  const end = prefix.indexOf(10, magic.length); if (!prefix.subarray(0, magic.length).equals(magic) || end < magic.length + 4) fail("Recovery archive header is invalid");
  let header; try { header = JSON.parse(prefix.subarray(magic.length, end).toString("utf8")); } catch { fail("Recovery archive header is invalid"); }
  if (header?.version !== 1 || header.algorithm !== "aes-256-gcm" || typeof header.salt !== "string" || typeof header.iv !== "string" || typeof header.tag !== "string") fail("Recovery archive header is invalid");
  const iv = Buffer.from(header.iv, "base64"); const tag = Buffer.from(header.tag, "base64"); if (iv.length !== 12 || tag.length !== 16) fail("Recovery archive header is invalid");
  return { start: end + 1, header, iv, tag };
}
async function decryptEncryptedArchive(input, plain, key) {
  const source = await fs.open(input, "r"); let prefix;
  try { const size = Math.min((await source.stat()).size, 8192); prefix = Buffer.alloc(size); await readAll(source, prefix, 0); } finally { await source.close(); }
  const parsed = decodeEnvelopeHeader(prefix); const decipher = createDecipheriv("aes-256-gcm", key, parsed.iv); decipher.setAAD(stableJson({ version: parsed.header.version, algorithm: parsed.header.algorithm, salt: parsed.header.salt, iv: parsed.header.iv })); decipher.setAuthTag(parsed.tag);
  try { await pipeline(createReadStream(input, { start: parsed.start }), decipher, createWriteStream(plain, { flags: "wx", mode: 0o600 })); } catch { fail("Recovery archive authentication failed"); }
}
async function inspectPlainArchive(plain) {
  const handle = await fs.open(plain, "r");
  try {
    const prefix = Buffer.alloc(archiveMagic.length + 4); await readAll(handle, prefix, 0); if (!prefix.subarray(0, archiveMagic.length).equals(archiveMagic)) fail("Recovery archive is invalid");
    const metadataLength = prefix.readUInt32BE(archiveMagic.length); if (metadataLength < 2 || metadataLength > maximumManifestBytes) fail("Recovery manifest is invalid");
    const encoded = Buffer.alloc(metadataLength); await readAll(handle, encoded, prefix.length); let manifest; try { manifest = JSON.parse(encoded.toString("utf8")); } catch { fail("Recovery manifest is invalid"); }
    if (manifest?.version !== 1 || !Array.isArray(manifest.volumes) || manifest.volumes.length < systemRoles.length || manifest.volumes.length > 10_000) fail("Recovery manifest is invalid"); requireProject(manifest.sourceProject, "Recovery source project"); requireUuid(manifest.instanceId, "Recovery instance ID");
    const roles = new Set(); const names = new Set(); let offset = prefix.length + metadataLength; const records = [];
    for (const entry of manifest.volumes) {
      requireSafeName(entry.name); if (names.has(entry.name)) fail("Recovery manifest is invalid"); names.add(entry.name);
      if (entry.kind === "system") { if (!systemRoles.includes(entry.role) || roles.has(entry.role) || entry.labels !== undefined) fail("Recovery manifest is invalid"); roles.add(entry.role); }
      else if (entry.kind !== "managed" || entry.role !== undefined || !entry.labels || typeof entry.labels !== "object" || Array.isArray(entry.labels) || entry.labels["io.knotplane.managed"] !== "true" || entry.labels["io.knotplane.instance-id"] !== manifest.instanceId || Object.entries(entry.labels).some(([key, label]) => !managedLabelKeys.has(key) || typeof label !== "string" || label.length > 512 || !/^[\x20-\x7e]*$/.test(label))) fail("Recovery manifest is invalid");
      if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 1024 || entry.bytes > hardMaxArchiveBytes || !/^[a-f0-9]{64}$/.test(entry.sha256)) fail("Recovery manifest is invalid");
      if (offset + entry.bytes > (await handle.stat()).size) fail("Recovery archive is truncated"); if (await validateTarFile(handle, offset, entry.bytes) !== entry.sha256) fail("Recovery archive checksum failed"); records.push({ offset, bytes: entry.bytes }); offset += entry.bytes;
    }
    if (roles.size !== systemRoles.length || offset !== (await handle.stat()).size) fail("Recovery archive is invalid"); return { manifest, records };
  } finally { await handle.close(); }
}
async function helperPresent(image) { await docker(["image", "inspect", image]); }
async function controlVolumeInstance(image, volume, temporary) {
  const program = "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/data/control.sqlite',{readOnly:true});const row=db.prepare(\"SELECT value FROM settings WHERE key = 'instance_id'\").get();if(!row||typeof row.value!=='string')process.exit(2);process.stdout.write(row.value);";
  await docker(["run", ...helperIsolation(volume, "/source", temporary, true, false), image, "sh", "-ec", "for f in /source/control.sqlite /source/control.sqlite-wal /source/control.sqlite-shm /source/control.sqlite-journal; do [ -f \"$f\" ] && cp \"$f\" /transfer/; done; test -f /transfer/control.sqlite"]);
  const output = await docker(["run", "--rm", "--network", "none", "--read-only", "--security-opt", "no-new-privileges:true", "--pids-limit", "64", "--user", "0:0", "--mount", `type=bind,src=${temporary},dst=/data`, image, "node", "-e", program]);
  return requireUuid(output.trim(), "Control volume instance ID");
}
function helperIsolation(volume, destination, bind, volumeReadOnly, transferReadOnly) {
  return ["--rm", "--network", "none", "--read-only", "--security-opt", "no-new-privileges:true", "--pids-limit", "64", "--user", "0:0", "--mount", `type=volume,src=${volume},dst=${destination}${volumeReadOnly ? ",readonly" : ""}`, "--mount", `type=bind,src=${bind},dst=/transfer${transferReadOnly ? ",readonly" : ""}`];
}
async function archiveVolume(image, volume, temporary, remainingBytes) {
  const file = join(temporary, `${volume}.tar`);
  if (!Number.isSafeInteger(remainingBytes) || remainingBytes < 1024) fail("Recovery archive payload limit was reached");
  try { await docker(["run", "--ulimit", `fsize=${remainingBytes}:${remainingBytes}`, ...helperIsolation(volume, "/source", temporary, true, false), image, "tar", "--numeric-owner", "-C", "/source", "-cf", `/transfer/${volume}.tar`, "."]); } catch { fail("Docker could not archive a stopped recovery volume"); }
  const metadata = await hashFile(file, remainingBytes, "A volume archive"); const handle = await fs.open(file, "r");
  try { if (await validateTarFile(handle, 0, metadata.bytes) !== metadata.sha256) fail("Volume archive checksum failed"); }
  finally { await handle.close(); }
  return { file, ...metadata };
}
async function restoreVolume(image, volume, record, temporary) {
  await docker(["run", ...helperIsolation(volume, "/target", temporary, false, true), image, "sh", "-ec", `dd if=/transfer/plain.kphr iflag=skip_bytes,count_bytes skip=${record.offset} count=${record.bytes} status=none | tar --numeric-owner -xpf - -C /target`]);
}
async function createEmptyVolume(name, labels) {
  await docker(["volume", "create", ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]), name]);
}
async function exportCold(options) {
  const project = requireProject(needed(options, "--project")); const instanceId = requireUuid(needed(options, "--instance-id")); const output = resolve(needed(options, "--output")); const key = await regularPrivateFile(resolve(needed(options, "--key-file")), 32); const image = needed(options, "--helper-image"); const maximum = archiveLimit(options); const payloadMaximum = archivePayloadLimit(maximum);
  await privateOutput(output); await assertStopped(project, instanceId); try { await helperPresent(image); } catch { fail("The configured recovery helper image is unavailable"); }
  const system = systemRoles.map((role) => ({ kind: "system", role, name: systemVolume(project, role) }));
  try { for (const entry of system) assertComposeVolume(await inspectVolume(entry.name), project, entry.role); } catch { fail("Could not verify the required Compose system volumes"); }
  const known = new Set(system.map((entry) => entry.name));
  const applications = [];
  for (const name of (await allVolumesWithInstance(instanceId)).filter((candidate) => !known.has(candidate))) applications.push({ kind: "managed", name, labels: recoveryLabels(await inspectVolume(name), instanceId) });
  const entries = [...system, ...applications].sort((left, right) => left.name.localeCompare(right.name));
  const temporary = await fs.mkdtemp(join(dirname(output), ".knotplane-host-recovery-")); await fs.chmod(temporary, 0o700);
  try {
    try { if (await controlVolumeInstance(image, systemVolume(project, "knotplane-data"), temporary) !== instanceId) fail("The Control SQLite instance ID does not match --instance-id"); } catch (error) { if (error?.message?.includes("does not match")) throw error; fail("Could not read the Control SQLite instance identity"); }
    const data = []; let total = 0;
    for (const entry of entries) { const record = await archiveVolume(image, entry.name, temporary, payloadMaximum - total); data.push(record); total += record.bytes; }
    const manifest = { version: 1, sourceProject: project, instanceId, createdAt: new Date().toISOString(), volumes: entries.map((entry, index) => ({ ...entry, bytes: data[index].bytes, sha256: data[index].sha256 })) };
    const plain = await buildPlainArchive(temporary, manifest, data); const cipher = join(temporary, "ciphertext"); const header = await encryptPlainArchive(plain, cipher, key); await publishEncryptedArchive(temporary, output, header, cipher, maximum);
    process.stdout.write(`Created encrypted host recovery archive with ${entries.length} volumes.\n`);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
async function importCold(options) {
  const targetProject = requireProject(needed(options, "--target-project")); const input = resolve(needed(options, "--input")); const key = await regularPrivateFile(resolve(needed(options, "--key-file")), 32); const image = needed(options, "--helper-image"); const maximum = archiveLimit(options);
  const info = await fs.lstat(input); if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) fail("Recovery input must be a regular mode-0600 file");
  if (info.size > maximum) fail("The encrypted recovery archive exceeds the configured envelope limit"); await helperPresent(image);
  const temporary = await fs.mkdtemp(join(dirname(input), ".knotplane-host-restore-")); await fs.chmod(temporary, 0o700); const plain = join(temporary, "plain.kphr");
  let manifest; let records;
  try { await decryptEncryptedArchive(input, plain, key); ({ manifest, records } = await inspectPlainArchive(plain)); }
  catch (error) { await fs.rm(temporary, { recursive: true, force: true }); throw error; }
  const names = manifest.volumes.map((entry) => restoreName(entry, targetProject)); if (new Set(names).size !== names.length) fail("Recovery target volume names collide");
  for (const name of names) if (!await volumeIsMissing(name)) fail(`Refusing to overwrite existing volume ${name}`);
  const created = []; const token = randomBytes(16).toString("hex");
  try {
    for (let index = 0; index < manifest.volumes.length; index += 1) {
      const entry = manifest.volumes[index]; const target = names[index];
      const ownership = entry.kind === "managed" ? entry.labels : { "com.docker.compose.project": targetProject, "com.docker.compose.volume": entry.role };
      await createEmptyVolume(target, { ...ownership, "io.knotplane.host-recovery": "v1", "io.knotplane.host-recovery-token": token, "io.knotplane.source-instance-id": manifest.instanceId, "io.knotplane.source-volume": entry.name }); const inspected = await inspectVolume(target); if (inspected?.Labels?.["io.knotplane.host-recovery-token"] !== token) fail(`Refusing to use an existing volume ${target}`); created.push(target);
      await restoreVolume(image, target, records[index], temporary);
    }
    process.stdout.write(`Restored ${created.length} volumes into empty project ${targetProject}. Start Compose only after reviewing its release configuration.\n`);
  } catch (error) { for (const name of created.reverse()) await docker(["volume", "rm", "-f", name]).catch(() => undefined); throw error; }
  finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
function usage() { process.stderr.write("Usage: host-recovery.mjs export --project name --instance-id UUID --output /secure/archive.kphr --key-file /secure/key --helper-image node:24.15.0-bookworm-slim [--max-archive-bytes 4294967296]\n       host-recovery.mjs import --target-project name --input /secure/archive.kphr --key-file /secure/key --helper-image node:24.15.0-bookworm-slim [--max-archive-bytes 4294967296]\n"); }
async function main() { const { command, options } = parseArgs(process.argv.slice(2)); if (command === "export") await exportCold(options); else if (command === "import") await importCold(options); else { usage(); process.exitCode = 2; } }
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((error) => { process.stderr.write(`Host recovery failed: ${error instanceof Error ? error.message : "unknown error"}\n`); process.exitCode = 1; });
