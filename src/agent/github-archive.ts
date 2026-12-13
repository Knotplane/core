import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { relative, resolve } from "node:path";

const blockSize = 512;
const maximumBytes = 64 * 1024 * 1024;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digestPattern = /^[a-f0-9]{64}$/;

export interface GitHubArchiveReference {
  id: string;
  sha256: string;
}

/** A regular, rootless file from a digest-verified GitHub App archive. */
export type GitHubArchiveFile = {
  path: string;
  mode: number;
  body: Buffer;
};

type TarEntry = {
  path: string;
  type: "file" | "directory";
  mode: number;
  body: Buffer;
};

/**
 * Reads an archive staged by the Control service and turns GitHub's tar.gz
 * envelope into the safe, rootless Docker build context. The returned context
 * contains no remote URL or credential material.
 */
export async function githubBuildContext(
  directory: string,
  reference: GitHubArchiveReference,
  subdirectory?: string,
): Promise<Buffer> {
  return githubBuildContextFromFiles(await githubArchiveFiles(directory, reference, subdirectory));
}

/** Reads a staged archive once and exposes only regular rootless files. */
export async function githubArchiveFiles(
  directory: string,
  reference: GitHubArchiveReference,
  subdirectory?: string,
): Promise<GitHubArchiveFile[]> {
  if (!uuidPattern.test(reference.id) || !digestPattern.test(reference.sha256))
    throw new Error("GitHub build archive reference is invalid");
  const root = await realpath(directory).catch(() => {
    throw new Error("GitHub build archive directory is unavailable");
  });
  const candidate = resolve(root, `${reference.id}.tar.gz`);
  const fromRoot = relative(root, candidate);
  if (!fromRoot || fromRoot.startsWith("..") || fromRoot.includes("/../"))
    throw new Error("GitHub build archive path is invalid");
  const metadata = await lstat(candidate).catch(() => {
    throw new Error("GitHub build archive is unavailable");
  });
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size < 1 || metadata.size > maximumBytes)
    throw new Error("GitHub build archive is invalid");
  const actual = await realpath(candidate);
  const actualRelative = relative(root, actual);
  if (!actualRelative || actualRelative.startsWith("..") || actualRelative.includes("/../"))
    throw new Error("GitHub build archive escapes its directory");
  const compressed = await readFile(actual);
  if (compressed.length !== metadata.size || compressed.length > maximumBytes)
    throw new Error("GitHub build archive changed or exceeds the configured size limit");
  const actualDigest = createHash("sha256").update(compressed).digest("hex");
  if (actualDigest !== reference.sha256) throw new Error("GitHub build archive digest did not match");
  return githubArchiveFilesFromGzip(compressed, subdirectory);
}

/** Parses a bounded GitHub tar.gz payload in memory. Primarily useful for
 * verification and does not perform shared-volume identity checks. */
export function githubArchiveContextFromGzip(compressed: Buffer, subdirectory?: string): Buffer {
  return githubBuildContextFromFiles(githubArchiveFilesFromGzip(compressed, subdirectory));
}

/** Parses a bounded GitHub archive into regular files without re-expanding it. */
export function githubArchiveFilesFromGzip(compressed: Buffer, subdirectory?: string): GitHubArchiveFile[] {
  if (compressed.length < 1 || compressed.length > maximumBytes)
    throw new Error("GitHub build archive exceeds the configured size limit");
  let archive: Buffer;
  try {
    archive = gunzipSync(compressed, { maxOutputLength: maximumBytes });
  } catch {
    throw new Error("GitHub build archive is not a bounded gzip tar stream");
  }
  if (archive.length < blockSize * 2 || archive.length > maximumBytes)
    throw new Error("GitHub build archive exceeds the configured size limit");
  const entries = rootlessEntries(archive, subdirectory);
  const files = entries.filter((entry) => entry.type === "file").map(({ path, mode, body }) => ({ path, mode, body }));
  if (files.length === 0) throw new Error("GitHub build archive has no files for the selected directory");
  return files;
}

/** Turns validated rootless files into Docker's tar build context without reparsing source data. */
export function githubBuildContextFromFiles(files: readonly GitHubArchiveFile[]): Buffer {
  if (!Array.isArray(files) || files.length === 0) throw new Error("GitHub build archive has no files for the selected directory");
  return writeTar(files.map((file) => ({ ...file, type: "file" as const })));
}

function rootlessEntries(archive: Buffer, subdirectory?: string): TarEntry[] {
  const entries = parseTar(archive);
  let root: string | null = null;
  const selected = subdirectory ? subdirectory.split("/") : [];
  const output: TarEntry[] = [];
  for (const entry of entries) {
    const parts = entry.path.split("/");
    const entryRoot = parts.shift();
    if (!entryRoot) throw new Error("GitHub build archive has an unsafe path");
    if (root === null) root = entryRoot;
    if (entryRoot !== root) throw new Error("GitHub build archive has multiple roots");
    if (parts.length === 0) continue;
    if (selected.length && !selected.every((part, index) => parts[index] === part)) continue;
    const relativePath = parts.slice(selected.length).join("/");
    if (!relativePath) continue;
    output.push({ ...entry, path: relativePath });
  }
  if (!root || output.length === 0) throw new Error("GitHub build archive has no files for the selected directory");
  return output;
}

function parseTar(archive: Buffer): TarEntry[] {
  if (archive.length % blockSize !== 0) throw new Error("GitHub build archive is not a complete tar stream");
  const entries: TarEntry[] = [];
  let offset = 0;
  let globalPax: Record<string, string> = {};
  let nextPax: Record<string, string> | null = null;
  let terminated = false;
  while (offset + blockSize <= archive.length) {
    const header = archive.subarray(offset, offset + blockSize);
    if (header.every((byte) => byte === 0)) {
      if (offset + blockSize * 2 > archive.length || !archive.subarray(offset + blockSize, offset + blockSize * 2).every((byte) => byte === 0))
        throw new Error("GitHub build archive is missing its tar terminator");
      if (!archive.subarray(offset + blockSize * 2).every((byte) => byte === 0))
        throw new Error("GitHub build archive has trailing data");
      terminated = true;
      break;
    }
    validateHeaderChecksum(header);
    const type = String.fromCharCode(header[156] || 0);
    const headerSize = tarNumber(header, 124, 12, "size");
    const bodyStart = offset + blockSize;
    const bodyEnd = bodyStart + headerSize;
    const next = bodyStart + Math.ceil(headerSize / blockSize) * blockSize;
    if (bodyEnd > archive.length || next > archive.length) throw new Error("GitHub build archive is truncated");
    const body = archive.subarray(bodyStart, bodyEnd);
    if (type === "g" || type === "x") {
      const pax = parsePax(body);
      if (type === "g") globalPax = { ...globalPax, ...pax };
      else nextPax = { ...globalPax, ...pax };
      offset = next;
      continue;
    }
    if (!["\0", "0", "5"].includes(type)) throw new Error("GitHub build archive contains an unsafe entry");
    const metadata = { ...globalPax, ...(nextPax ?? {}) };
    nextPax = null;
    // GitHub's generated directory entries conventionally end in `/`. That
    // suffix is not a path component and must be normalized before the same
    // traversal checks used for files.
    const rawPath = metadata.path ?? tarPath(header);
    const pathname = type === "5" ? rawPath.replace(/\/+$/, "") : rawPath;
    if (!safePath(pathname)) throw new Error("GitHub build archive has an unsafe path");
    const size = metadata.size === undefined ? headerSize : paxNumber(metadata.size, "size");
    if (size !== headerSize) throw new Error("GitHub build archive has an inconsistent entry size");
    const mode = tarNumber(header, 100, 8, "mode");
    entries.push({ path: pathname, type: type === "5" ? "directory" : "file", mode, body: Buffer.from(body) });
    offset = next;
  }
  if (!terminated || entries.length === 0) throw new Error("GitHub build archive is empty");
  return entries;
}

function parsePax(body: Buffer): Record<string, string> {
  const values: Record<string, string> = {};
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space < 0) throw new Error("GitHub build archive has invalid PAX metadata");
    const lengthText = body.subarray(offset, space).toString("ascii");
    if (!/^[1-9][0-9]*$/.test(lengthText)) throw new Error("GitHub build archive has invalid PAX metadata");
    const length = Number(lengthText);
    const end = offset + length;
    if (!Number.isSafeInteger(length) || end > body.length || end <= space + 1 || body[end - 1] !== 0x0a)
      throw new Error("GitHub build archive has invalid PAX metadata");
    const record = body.subarray(space + 1, end - 1).toString("utf8");
    const separator = record.indexOf("=");
    if (separator < 1 || record.includes("\0")) throw new Error("GitHub build archive has invalid PAX metadata");
    values[record.slice(0, separator)] = record.slice(separator + 1);
    offset = end;
  }
  return values;
}

function writeTar(entries: TarEntry[]): Buffer {
  const chunks: Buffer[] = [];
  let total = blockSize * 2;
  for (const entry of entries) {
    if (!safePath(entry.path) || entry.path.length > 255 || entry.body.length > maximumBytes || total + blockSize + Math.ceil(entry.body.length / blockSize) * blockSize > maximumBytes)
      throw new Error("GitHub build archive exceeds the configured size limit");
    const header = Buffer.alloc(blockSize);
    writePath(header, entry.path);
    writeOctal(header, entry.mode & 0o7777, 100, 8);
    writeOctal(header, 0, 108, 8);
    writeOctal(header, 0, 116, 8);
    writeOctal(header, entry.type === "file" ? entry.body.length : 0, 124, 12);
    writeOctal(header, 0, 136, 12);
    header.fill(0x20, 148, 156);
    header[156] = entry.type === "directory" ? "5".charCodeAt(0) : "0".charCodeAt(0);
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    writeOctal(header, checksum, 148, 8);
    chunks.push(header);
    if (entry.type === "file") {
      chunks.push(entry.body);
      const padding = (blockSize - (entry.body.length % blockSize)) % blockSize;
      if (padding) chunks.push(Buffer.alloc(padding));
      total += blockSize + entry.body.length + padding;
    } else total += blockSize;
  }
  chunks.push(Buffer.alloc(blockSize * 2));
  return Buffer.concat(chunks);
}

function writePath(header: Buffer, value: string): void {
  if (Buffer.byteLength(value, "utf8") <= 100) {
    header.write(value, 0, "utf8");
    return;
  }
  const parts = value.split("/");
  const name = parts.pop()!;
  const prefix = parts.join("/");
  if (Buffer.byteLength(name, "utf8") > 100 || Buffer.byteLength(prefix, "utf8") > 155)
    throw new Error("GitHub build archive path is too long");
  header.write(name, 0, "utf8");
  header.write(prefix, 345, "utf8");
}

function writeOctal(header: Buffer, value: number, offset: number, length: number): void {
  const text = value.toString(8);
  if (text.length > length - 1) throw new Error("GitHub build archive numeric field is too large");
  header.write(text.padStart(length - 1, "0") + "\0", offset, "ascii");
}

function tarPath(header: Buffer): string {
  const name = tarString(header, 0, 100);
  const prefix = tarString(header, 345, 155);
  return prefix ? `${prefix}/${name}` : name;
}

function tarString(header: Buffer, offset: number, length: number): string {
  return header.subarray(offset, offset + length).toString("utf8").replace(/\0.*$/, "");
}

function tarNumber(header: Buffer, offset: number, length: number, field: string): number {
  const raw = tarString(header, offset, length).trim();
  if (!/^[0-7]*$/.test(raw)) throw new Error(`GitHub build archive has an invalid tar ${field}`);
  const value = Number.parseInt(raw || "0", 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`GitHub build archive has an invalid tar ${field}`);
  return value;
}

function paxNumber(value: string, field: string): number {
  if (!/^[0-9]+$/.test(value)) throw new Error(`GitHub build archive has an invalid PAX ${field}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`GitHub build archive has an invalid PAX ${field}`);
  return parsed;
}

function safePath(value: string): boolean {
  return value.length > 0 && value.length <= 255 && !value.startsWith("/") && !value.includes("\\") && !value.includes("\0") &&
    !value.split("/").some((part) => part === "" || part === "." || part === "..");
}

function validateHeaderChecksum(header: Buffer): void {
  const raw = tarString(header, 148, 8).trim();
  if (!/^[0-7]+$/.test(raw)) throw new Error("GitHub build archive has an invalid tar checksum");
  const expected = Number.parseInt(raw, 8);
  const actual = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 0x20 : byte), 0);
  if (!Number.isSafeInteger(expected) || expected !== actual) throw new Error("GitHub build archive checksum did not match");
}
