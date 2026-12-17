import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DockerApiError, dockerRequest, type DockerTransport } from "./docker.ts";

type Scope = {
  instanceId: string;
  projectId: string;
  environmentId: string;
  serviceId: string;
  volumeName: string;
  mountPath: string;
  containerId: string;
};
type BackupRequest = { backupId: string; source: Scope };
type RestoreRequest = { backupId: string; checksum: string; source: Omit<Scope, "containerId" | "mountPath">; target: Scope };

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const volumeNamePattern = /^[a-z][a-z0-9-]{0,62}$/;
const mountPathPattern = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
const containerIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const checksumPattern = /^[a-f0-9]{64}$/;
const archiveMagic = "KNOTPLANE_SERVICE_VOLUME_BACKUP_V1";
const defaultBackupLimit = 64 * 1024 * 1024;
const active = new Set<string>();

type Inspection = {
  Id?: string;
  State?: { Running?: boolean };
  Config?: { Labels?: Record<string, string> };
  Mounts?: Array<{ Type?: string; Name?: string; Source?: string; Destination?: string }>;
};
type VolumeInspection = { Labels?: Record<string, string> };
type TarEntry = { name: string; type: string; size: number };

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function segment(value: string): string { return encodeURIComponent(value).replace(/%2F/g, "%2F"); }
function backupPath(directory: string, backupId: string): string { return path.join(directory, `${backupId}.kpvb`); }
function offsiteDirectory(): string {
  const configured = process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY;
  if (!configured || !path.isAbsolute(configured)) throw new Error("An offsite recovery directory is not configured");
  return path.resolve(configured);
}
function checksum(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function serviceVolumeName(serviceId: string, volumeName: string): string { return `knotplane-volume-${serviceId.replaceAll("-", "")}-${volumeName}`; }
function backupContext(source: Pick<Scope, "instanceId" | "projectId" | "environmentId" | "serviceId" | "volumeName">, backupId: string): Buffer {
  // Never spread Scope here: backup receives containerId/mountPath while the
  // restore source deliberately does not, and AAD must remain byte-identical.
  return Buffer.from(JSON.stringify({
    version: 1, kind: "service-volume", backupId,
    instanceId: source.instanceId, projectId: source.projectId,
    environmentId: source.environmentId, serviceId: source.serviceId,
    volumeName: source.volumeName,
  }), "utf8");
}
function parseBackupLimit(value: string | undefined): number {
  if (value === undefined || value === "") return defaultBackupLimit;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1024 * 1024 || parsed > 512 * 1024 * 1024)
    throw new Error("KNOTPLANE_BACKUP_MAX_BYTES must be between 1 MiB and 512 MiB");
  return parsed;
}
function serviceLabels(scope: Pick<Scope, "instanceId" | "projectId" | "environmentId" | "serviceId">): Record<string, string> {
  return {
    "io.knotplane.managed": "true",
    "io.knotplane.instance-id": scope.instanceId,
    "io.knotplane.project-id": scope.projectId,
    "io.knotplane.environment-id": scope.environmentId,
    "io.knotplane.service-id": scope.serviceId,
  };
}
function volumeLabels(scope: Pick<Scope, "instanceId" | "projectId" | "environmentId" | "serviceId" | "volumeName">): Record<string, string> {
  return {
    ...serviceLabels(scope),
    "io.knotplane.volume-name": scope.volumeName,
  };
}
function labelsMatch(actual: Record<string, string> | undefined, expected: Record<string, string>): boolean {
  return Object.entries(expected).every(([key, value]) => actual?.[key] === value);
}
function safeTarPath(value: string): boolean {
  // Docker's Archive API uses ./ as the harmless root marker when asked for
  // <mount>/.; it never becomes a nested directory on PUT.
  if (value === "." || value === "./") return true;
  if (value.startsWith("/") || value.startsWith("\\") || value.includes("\\")) return false;
  const normalized = value.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  return normalized !== "" && normalized.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}
function tarText(buffer: Buffer, start: number, length: number): string {
  const value = buffer.subarray(start, start + length);
  const end = value.indexOf(0);
  return value.subarray(0, end === -1 ? value.length : end).toString("utf8");
}
function tarSize(buffer: Buffer, start: number): number {
  const text = tarText(buffer, start, 12).trim();
  if (!/^[0-7]*$/.test(text)) throw new Error("Volume archive is invalid");
  const size = Number.parseInt(text || "0", 8);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("Volume archive is invalid");
  return size;
}
/** Rejects path traversal, special devices and malformed tar before Docker extracts it. */
export function validateVolumeTar(archive: Buffer, maximumBytes: number): TarEntry[] {
  if (archive.length < 1024 || archive.length > maximumBytes || archive.length % 512 !== 0) throw new Error("Volume archive is invalid");
  const entries: TarEntry[] = [];
  let offset = 0;
  let zeroBlocks = 0;
  while (offset < archive.length) {
    const header = archive.subarray(offset, offset + 512);
    const allZero = header.every((byte) => byte === 0);
    if (allZero) {
      zeroBlocks += 1;
      offset += 512;
      continue;
    }
    if (zeroBlocks > 0) throw new Error("Volume archive is invalid");
    const name = tarText(header, 0, 100);
    const prefix = tarText(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const type = String.fromCharCode(header[156] || 0);
    const size = tarSize(header, 124);
    const stored = Math.ceil(size / 512) * 512;
    if (!safeTarPath(fullName) || offset + 512 + stored > archive.length) throw new Error("Volume archive is invalid");
    if (!["\0", "0", "1", "2", "5"].includes(type)) throw new Error("Volume archive contains an unsupported entry");
    if ((type === "1" || type === "2") && !safeTarPath(tarText(header, 157, 100))) throw new Error("Volume archive contains an unsafe link");
    entries.push({ name: fullName, type, size });
    offset += 512 + stored;
  }
  if (zeroBlocks < 2) throw new Error("Volume archive is invalid");
  return entries;
}
function emptyVolumeArchive(entries: TarEntry[]): boolean {
  // Docker may include a single top-level directory entry for an empty volume.
  return entries.length === 0 || (entries.length === 1 && entries[0]!.type === "5" && entries[0]!.size === 0);
}
function scope(value: unknown, needsContainer: boolean): Scope {
  const input = record(value);
  if (!input) throw new Error("Service volume request is invalid");
  for (const key of ["instanceId", "projectId", "environmentId", "serviceId"] as const) {
    if (typeof input[key] !== "string" || !uuidPattern.test(input[key])) throw new Error(`${key} must be a UUID`);
  }
  if (typeof input.volumeName !== "string" || !volumeNamePattern.test(input.volumeName)) throw new Error("volumeName is invalid");
  if (typeof input.mountPath !== "string" || !mountPathPattern.test(input.mountPath) || input.mountPath === "/" || input.mountPath.includes("//")) throw new Error("mountPath is invalid");
  if (typeof input.containerId !== "string" || !containerIdPattern.test(input.containerId)) {
    if (needsContainer) throw new Error("containerId is invalid");
    return { ...input, containerId: "" } as Scope;
  }
  return input as unknown as Scope;
}
function sourceScope(value: unknown): Omit<Scope, "containerId" | "mountPath"> {
  const input = record(value);
  if (!input) throw new Error("Service volume source is invalid");
  for (const key of ["instanceId", "projectId", "environmentId", "serviceId"] as const) {
    if (typeof input[key] !== "string" || !uuidPattern.test(input[key])) throw new Error(`${key} must be a UUID`);
  }
  if (typeof input.volumeName !== "string" || !volumeNamePattern.test(input.volumeName)) throw new Error("volumeName is invalid");
  return input as Omit<Scope, "containerId" | "mountPath">;
}
function backupRequest(value: unknown): BackupRequest {
  const input = record(value);
  if (!input || typeof input.backupId !== "string" || !uuidPattern.test(input.backupId)) throw new Error("backupId is invalid");
  return { backupId: input.backupId, source: scope(input.source, true) };
}
function restoreRequest(value: unknown): RestoreRequest {
  const input = record(value);
  if (!input || typeof input.backupId !== "string" || !uuidPattern.test(input.backupId)) throw new Error("backupId is invalid");
  if (typeof input.checksum !== "string" || !checksumPattern.test(input.checksum)) throw new Error("checksum is invalid");
  const source = sourceScope(input.source);
  const target = scope(input.target, true);
  if (source.environmentId === target.environmentId || source.serviceId === target.serviceId) throw new Error("Service volume restore target must be in another environment");
  if (source.projectId !== target.projectId || source.instanceId !== target.instanceId) throw new Error("Service volume restore scope is invalid");
  return { backupId: input.backupId, checksum: input.checksum, source, target };
}

export class ServiceVolumeBackups {
  private readonly docker: DockerTransport;
  private readonly backupDirectory: string;
  private readonly keyPath: string;
  private readonly maximumBytes: number;
  constructor(docker: DockerTransport, options: { backupDirectory?: string; dataDirectory?: string; backupLimit?: number } = {}) {
    this.docker = docker;
    this.backupDirectory = options.backupDirectory ?? process.env.KNOTPLANE_BACKUP_DIRECTORY ?? ".backups";
    this.keyPath = path.join(options.dataDirectory ?? process.env.DATA_DIR ?? ".data", "service-volume-backup.key");
    this.maximumBytes = options.backupLimit ?? parseBackupLimit(process.env.KNOTPLANE_BACKUP_MAX_BYTES);
  }

  async backup(value: unknown): Promise<{ bytes: number; checksum: string; offsiteConfigured: boolean; offsiteCopied: boolean; offsiteError?: string }> {
    const request = backupRequest(value);
    return this.lock([`backup:${request.backupId}`, `volume:${request.source.serviceId}:${request.source.volumeName}`], async () => {
      await this.verifyStoppedScope(request.source);
      const archive = await this.getArchive(request.source);
      validateVolumeTar(archive, this.maximumBytes);
      const encrypted = await this.encrypt(archive, backupContext(request.source, request.backupId));
      if (encrypted.length > this.maximumBytes + 4096) throw new Error("Service volume backup exceeds the configured size limit");
      await this.writeArchive(request.backupId, encrypted);
      const actual = checksum(encrypted);
      try {
        const copied = await this.copyToOffsite(request.backupId, encrypted, actual);
        return { bytes: encrypted.length, checksum: actual, offsiteConfigured: copied.configured, offsiteCopied: copied.copied };
      } catch {
        return { bytes: encrypted.length, checksum: actual, offsiteConfigured: true, offsiteCopied: false, offsiteError: "Offsite copy failed" };
      }
    });
  }

  async restore(value: unknown): Promise<{ bytes: number; checksum: string }> {
    const request = restoreRequest(value);
    return this.lock([`backup:${request.backupId}`, `volume:${request.target.serviceId}:${request.target.volumeName}`], async () => {
      await this.verifyStoppedScope(request.target);
      const encrypted = await this.readArchive(request.backupId);
      const actual = checksum(encrypted);
      if (!timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(request.checksum, "hex"))) throw new Error("Service volume backup checksum does not match");
      const archive = await this.decrypt(encrypted, backupContext(request.source, request.backupId));
      const sourceEntries = validateVolumeTar(archive, this.maximumBytes);
      if (sourceEntries.length === 0 && archive.length < 1024) throw new Error("Service volume backup is invalid");
      const targetArchive = await this.getArchive(request.target);
      if (!emptyVolumeArchive(validateVolumeTar(targetArchive, this.maximumBytes))) throw new Error("The restore target volume is not empty");
      // The container can change state while the emptiness check is in flight;
      // recheck ownership, mount and stopped state immediately before the write.
      await this.verifyStoppedScope(request.target);
      if (!this.docker.requestBuffer) throw new Error("Docker transport does not support service volume restore archives");
      const result = await this.docker.requestBuffer("PUT", `/containers/${segment(request.target.containerId)}/archive?path=${segment(request.target.mountPath)}`, archive, "application/x-tar", 4096);
      if (result.status < 200 || result.status >= 300) throw new Error("Service volume restore archive could not be applied");
      return { bytes: encrypted.length, checksum: actual };
    });
  }

  async delete(value: unknown): Promise<{ deleted: true }> {
    const input = record(value);
    const backupId = typeof input?.backupId === "string" ? input.backupId : "";
    const expected = typeof input?.checksum === "string" ? input.checksum : "";
    if (!uuidPattern.test(backupId) || !checksumPattern.test(expected)) throw new Error("Service volume backup delete request is invalid");
    return this.lock([`backup:${backupId}`], async () => {
      const archive = await this.readArchive(backupId);
      if (checksum(archive) !== expected) throw new Error("Service volume backup checksum does not match");
      if (input?.offsiteCopied === true) {
        const remote = await this.readArchiveFrom(offsiteDirectory(), backupId);
        if (checksum(remote) !== expected) throw new Error("Offsite service volume backup checksum does not match");
        await fs.rm(backupPath(offsiteDirectory(), backupId));
      }
      await fs.rm(backupPath(this.backupDirectory, backupId), { force: true });
      return { deleted: true };
    });
  }

  /** Reads and authenticates an archive without inspecting or modifying Docker. */
  async verify(value: unknown): Promise<{ verified: true; bytes: number; checksum: string }> {
    const input = record(value);
    const backupId = typeof input?.backupId === "string" ? input.backupId : "";
    const expected = typeof input?.checksum === "string" ? input.checksum : "";
    if (!uuidPattern.test(backupId) || !checksumPattern.test(expected)) throw new Error("Service volume backup verify request is invalid");
    const source = sourceScope(input?.source);
    return this.lock([`backup:${backupId}`], async () => {
      const encrypted = await this.readArchive(backupId);
      const actual = checksum(encrypted);
      if (!timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"))) throw new Error("Service volume backup checksum does not match");
      validateVolumeTar(await this.decrypt(encrypted, backupContext(source, backupId)), this.maximumBytes);
      return { verified: true, bytes: encrypted.length, checksum: actual };
    });
  }

  async offsiteCopy(value: unknown): Promise<{ copied: true; bytes: number; checksum: string }> {
    const input = record(value); const backupId = typeof input?.backupId === "string" ? input.backupId : ""; const expected = typeof input?.checksum === "string" ? input.checksum : "";
    if (!uuidPattern.test(backupId) || !checksumPattern.test(expected)) throw new Error("Service volume offsite copy request is invalid");
    return this.lock([`backup:${backupId}`], async () => {
      const archive = await this.readArchive(backupId); const actual = checksum(archive);
      if (actual !== expected) throw new Error("Service volume backup checksum does not match");
      await this.copyToOffsite(backupId, archive, expected);
      return { copied: true, bytes: archive.length, checksum: actual };
    });
  }
  async offsiteVerify(value: unknown): Promise<{ present: true; bytes: number; checksum: string }> {
    const input = record(value); const backupId = typeof input?.backupId === "string" ? input.backupId : ""; const expected = typeof input?.checksum === "string" ? input.checksum : "";
    if (!uuidPattern.test(backupId) || !checksumPattern.test(expected)) throw new Error("Service volume offsite verify request is invalid");
    const archive = await this.readArchiveFrom(offsiteDirectory(), backupId); const actual = checksum(archive);
    if (actual !== expected) throw new Error("Offsite service volume backup checksum does not match");
    return { present: true, bytes: archive.length, checksum: actual };
  }

  private async verifyStoppedScope(scopeValue: Scope): Promise<void> {
    const inspected = await dockerRequest(this.docker, "GET", `/containers/${segment(scopeValue.containerId)}/json`) as Inspection;
    if (inspected.Id !== scopeValue.containerId || inspected.State?.Running) throw new Error("Service container must be stopped for volume backup or restore");
    if (!labelsMatch(inspected.Config?.Labels, serviceLabels(scopeValue))) throw new Error("Service container ownership does not match the requested volume");
    const volumeName = serviceVolumeName(scopeValue.serviceId, scopeValue.volumeName);
    if (!inspected.Mounts?.some((mount) => mount.Type === "volume" && (mount.Name === volumeName || mount.Source === volumeName) && mount.Destination === scopeValue.mountPath))
      throw new Error("Service container does not mount the requested managed volume");
    const volume = await dockerRequest(this.docker, "GET", `/volumes/${segment(volumeName)}`) as VolumeInspection;
    if (!labelsMatch(volume.Labels, volumeLabels(scopeValue))) throw new Error("Service volume ownership does not match the requested service");
  }

  private async getArchive(scopeValue: Scope): Promise<Buffer> {
    if (!this.docker.requestBuffer) throw new Error("Docker transport does not support service volume archives");
    // Archive the contents, not the mount directory itself, so a restore to
    // the target mount cannot accidentally create a second nested root.
    const response = await this.docker.requestBuffer("GET", `/containers/${segment(scopeValue.containerId)}/archive?path=${segment(`${scopeValue.mountPath}/.`)}`, undefined, undefined, this.maximumBytes);
    if (response.status < 200 || response.status >= 300) throw new Error("Service volume archive is unavailable");
    return response.body;
  }

  private async lock<T>(keys: string[], work: () => Promise<T>): Promise<T> {
    if (keys.some((key) => active.has(key))) throw new Error("A service volume backup operation is already in progress");
    keys.forEach((key) => active.add(key));
    try { return await work(); } finally { keys.forEach((key) => active.delete(key)); }
  }

  private async encryptionKey(create: boolean): Promise<Buffer> {
    await fs.mkdir(path.dirname(this.keyPath), { recursive: true, mode: 0o700 });
    if (!create) return this.readKey();
    try { return await this.readKey(); }
    catch (error) { if (!(error instanceof Error) || error.message !== "Service volume backup key is unavailable") throw error; }
    try {
      const key = randomBytes(32);
      const handle = await fs.open(this.keyPath, "wx", 0o600);
      try { await handle.writeFile(key); await handle.sync(); } finally { await handle.close(); }
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return this.readKey();
    }
  }
  private async readKey(): Promise<Buffer> {
    try {
      const info = await fs.lstat(this.keyPath);
      if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw new Error("Service volume backup key permissions are unsafe");
      const key = await fs.readFile(this.keyPath);
      if (key.length !== 32) throw new Error("Service volume backup key is invalid");
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Service volume backup key is unavailable");
      throw error;
    }
  }
  private async encrypt(value: Buffer, context: Buffer): Promise<Buffer> {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", await this.encryptionKey(true), iv);
    cipher.setAAD(context);
    const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
    const header = Buffer.from(JSON.stringify({ magic: archiveMagic, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") }) + "\n", "utf8");
    return Buffer.concat([header, ciphertext]);
  }
  private async decrypt(value: Buffer, context: Buffer): Promise<Buffer> {
    const newline = value.indexOf(0x0a);
    if (newline < 1 || newline > 512) throw new Error("Service volume backup is invalid");
    let header: { magic?: unknown; iv?: unknown; tag?: unknown };
    try { header = JSON.parse(value.subarray(0, newline).toString("utf8")) as typeof header; }
    catch { throw new Error("Service volume backup is invalid"); }
    if (header.magic !== archiveMagic || typeof header.iv !== "string" || typeof header.tag !== "string") throw new Error("Service volume backup is invalid");
    try {
      const decipher = createDecipheriv("aes-256-gcm", await this.encryptionKey(false), Buffer.from(header.iv, "base64"));
      decipher.setAAD(context);
      decipher.setAuthTag(Buffer.from(header.tag, "base64"));
      return Buffer.concat([decipher.update(value.subarray(newline + 1)), decipher.final()]);
    } catch { throw new Error("Service volume backup authentication failed"); }
  }
  private async writeArchive(backupId: string, archive: Buffer): Promise<void> {
    await fs.mkdir(this.backupDirectory, { recursive: true, mode: 0o700 });
    await fs.chmod(this.backupDirectory, 0o700);
    const destination = backupPath(this.backupDirectory, backupId);
    const temporary = `${destination}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      const handle = await fs.open(temporary, "wx", 0o600);
      try { await handle.writeFile(archive); await handle.sync(); } finally { await handle.close(); }
      await fs.link(temporary, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("A service volume backup with this ID already exists");
      throw error;
    } finally { await fs.rm(temporary, { force: true }).catch(() => undefined); }
  }
  private async copyToOffsite(backupId: string, archive: Buffer, expected: string): Promise<{ configured: boolean; copied: boolean }> {
    if (!process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY) return { configured: false, copied: false };
    const directory = offsiteDirectory();
    if (path.resolve(directory) === path.resolve(this.backupDirectory)) throw new Error("Offsite service volume backup directory must differ from local storage");
    const details = await fs.lstat(directory);
    if (!details.isDirectory() || details.isSymbolicLink() || (details.mode & 0o077) !== 0) throw new Error("Offsite recovery directory is unsafe");
    const destination = backupPath(directory, backupId);
    try {
      const handle = await fs.open(destination, "wx", 0o600);
      try { await handle.writeFile(archive); await handle.sync(); } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (checksum(await this.readArchiveFrom(directory, backupId)) !== expected) throw new Error("Offsite service volume backup name conflicts with a different archive");
    }
    return { configured: true, copied: true };
  }
  private async readArchive(backupId: string): Promise<Buffer> {
    try { return await this.readArchiveFrom(this.backupDirectory, backupId); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return this.readArchiveFrom(offsiteDirectory(), backupId);
    }
  }
  private async readArchiveFrom(directory: string, backupId: string): Promise<Buffer> {
    const filename = backupPath(directory, backupId);
    try {
      const info = await fs.lstat(filename);
      if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.size < 1 || info.size > this.maximumBytes + 4096)
        throw new Error("Service volume backup is unavailable");
      return await fs.readFile(filename);
    } catch (error) {
      // Keep ENOENT intact so readArchive can safely fall back to its own
      // configured offsite copy. Other errors fail closed.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
      throw error;
    }
  }
}

/** Agent platform entry point. Only Control-generated IDs and scope reach it. */
export async function execute(docker: DockerTransport, action: string, value: unknown, options: { backupDirectory?: string; dataDirectory?: string; backupLimit?: number } = {}): Promise<unknown> {
  const backups = new ServiceVolumeBackups(docker, options);
  if (action === "create") return backups.backup(value);
  if (action === "restore") return backups.restore(value);
  if (action === "delete") return backups.delete(value);
  if (action === "verify") return backups.verify(value);
  if (action === "offsite-copy") return backups.offsiteCopy(value);
  if (action === "offsite-verify") return backups.offsiteVerify(value);
  throw new Error("Service volume backup action is unsupported");
}
