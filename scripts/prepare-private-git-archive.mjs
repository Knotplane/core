#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const maximumDefaultBytes = 64 * 1024 * 1024;
const commit = /^[a-f0-9]{40}$/;
const repository = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const subdirectory = /^[A-Za-z0-9._/-]{1,160}$/;

function usage() {
  throw new Error("Usage: prepare-private-git-archive.mjs --source /absolute/repository --mirror-root /absolute/mirror --repository owner/repository --commit 40-hex-sha [--subdirectory path] [--maximum-bytes 67108864]");
}

function argumentsFrom(argv) {
  const values = new Map();
  for (let index = 2; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined || values.has(key)) usage();
    values.set(key, value);
  }
  return values;
}

function localGithubRepository(source) {
  const remote = execFileSync("git", ["-C", source, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
  const https = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\.git$/i.exec(remote);
  const ssh = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+)\.git$/i.exec(remote);
  const match = https ?? ssh;
  if (!match) throw new Error("origin must be an exact GitHub owner/repository remote");
  return `${match[1]}/${match[2]}`.toLowerCase();
}

const values = argumentsFrom(process.argv);
const source = values.get("--source");
const mirrorRoot = values.get("--mirror-root");
const requestedRepository = values.get("--repository")?.toLowerCase();
const sha = values.get("--commit")?.toLowerCase();
const requestedSubdirectory = values.get("--subdirectory");
const maximumBytes = Number.parseInt(values.get("--maximum-bytes") ?? String(maximumDefaultBytes), 10);
if (!source || !mirrorRoot || !requestedRepository || !sha || !repository.test(requestedRepository) || !commit.test(sha)) usage();
if (!isAbsolute(source) || !isAbsolute(mirrorRoot)) usage();
if (requestedSubdirectory && (requestedSubdirectory.startsWith("/") || requestedSubdirectory.includes("..") || !subdirectory.test(requestedSubdirectory))) usage();
if (requestedSubdirectory === "__root__") usage();
if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 1024 * 1024 * 1024) usage();
if (localGithubRepository(source) !== requestedRepository) throw new Error("repository does not match the local origin");
const resolved = execFileSync("git", ["-C", source, "rev-parse", `${sha}^{commit}`], { encoding: "utf8" }).trim().toLowerCase();
if (resolved !== sha) throw new Error("commit is unavailable or did not resolve to the requested immutable SHA");
const archiveTarget = requestedSubdirectory ? `${sha}:${requestedSubdirectory}` : sha;
const archive = execFileSync("git", ["-C", source, "archive", "--format=tar", archiveTarget], {
  encoding: "buffer",
  maxBuffer: maximumBytes,
});
if (archive.length < 1 || archive.length > maximumBytes) throw new Error("archive exceeds the configured size limit");
const resolvedMirrorRoot = resolve(mirrorRoot);
mkdirSync(resolvedMirrorRoot, { recursive: true, mode: 0o750 });
const mirrorMetadata = lstatSync(resolvedMirrorRoot);
if (!mirrorMetadata.isDirectory() || mirrorMetadata.isSymbolicLink())
  throw new Error("mirror root must be a non-symlink directory");
const target = join(realpathSync(resolvedMirrorRoot), requestedRepository, sha, `${requestedSubdirectory ?? "__root__"}.tar`);
const temporary = `${target}.${process.pid}.tmp`;
mkdirSync(dirname(target), { recursive: true, mode: 0o750 });
writeFileSync(temporary, archive, { mode: 0o640, flag: "wx" });
if (statSync(temporary).size !== archive.length) throw new Error("archive write was incomplete");
renameSync(temporary, target);
process.stdout.write(`${target}\n`);
