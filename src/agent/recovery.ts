import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { DockerTransport } from "./docker.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const checksum = /^[a-f0-9]{64}$/;
const maxBytes = 512 * 1024 * 1024 + 4096;

function input(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Recovery request is invalid");
  return value as Record<string, unknown>;
}
function archivePath(directory: string, backupId: string): string {
  if (!uuid.test(backupId)) throw new Error("Backup ID is invalid");
  return path.join(directory, `${backupId}.kpgb`);
}
async function boundedFile(filename: string): Promise<Buffer> {
  const details = await fs.lstat(filename);
  if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0 || details.size < 1 || details.size > maxBytes)
    throw new Error("Encrypted backup is unavailable");
  return fs.readFile(filename);
}
function offsiteDirectory(): string {
  const directory = process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY;
  if (!directory || !path.isAbsolute(directory)) throw new Error("An offsite recovery directory is not configured");
  return path.resolve(directory);
}

/**
 * Recovery agent actions only handle already encrypted archive bytes. They do
 * not receive database credentials, plaintext, or arbitrary paths.
 */
export async function execute(_docker: DockerTransport, action: string, value: unknown): Promise<unknown> {
  const body = input(value);
  if (action.startsWith("pitr-")) return (await import("./pitr.ts")).executePitr(_docker, action, body);
  const backupId = typeof body.backupId === "string" ? body.backupId : "";
  const sourceDirectory = process.env.KNOTPLANE_BACKUP_DIRECTORY ?? "/backups";
  if (action === "offsite-copy") {
    const expected = typeof body.checksum === "string" ? body.checksum : "";
    if (!checksum.test(expected)) throw new Error("Checksum is invalid");
    const bytes = await boundedFile(archivePath(sourceDirectory, backupId));
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expected) throw new Error("Encrypted backup checksum does not match");
    const destinationDirectory = offsiteDirectory();
    await fs.mkdir(destinationDirectory, { recursive: true, mode: 0o700 });
    await fs.chmod(destinationDirectory, 0o700);
    const destination = archivePath(destinationDirectory, backupId);
    try {
      const output = await fs.open(destination, "wx", 0o600);
      try { await output.writeFile(bytes); await output.sync(); } finally { await output.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await boundedFile(destination);
      if (createHash("sha256").update(existing).digest("hex") !== expected) throw new Error("Offsite archive name conflicts with a different backup");
    }
    return { copied: true, bytes: bytes.length, checksum: actual };
  }
  if (action === "offsite-verify") {
    const bytes = await boundedFile(archivePath(offsiteDirectory(), backupId));
    return { present: true, bytes: bytes.length, checksum: createHash("sha256").update(bytes).digest("hex") };
  }
  if (action === "delete-policy-archive") {
    const expected = typeof body.checksum === "string" ? body.checksum : "";
    if (!checksum.test(expected)) throw new Error("Checksum is invalid");
    const filename = archivePath(sourceDirectory, backupId);
    const bytes = await boundedFile(filename);
    if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error("Encrypted backup checksum does not match");
    if (body.offsiteCopy === true) {
      const remote = archivePath(offsiteDirectory(), backupId);
      const remoteBytes = await boundedFile(remote);
      if (createHash("sha256").update(remoteBytes).digest("hex") !== expected) throw new Error("Offsite archive checksum does not match");
      await fs.rm(remote);
    }
    await fs.rm(filename);
    return { deleted: true };
  }
  throw new Error("Recovery agent action is unsupported");
}
