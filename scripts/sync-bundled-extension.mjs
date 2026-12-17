import { collectCommittedFiles, fileDigest, readLock, removeBundle, replaceBundle, snapshotBundle, validateManifest, verifyBundles, writeLock } from "./bundled-extensions.mjs";

function argument(name) { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; }

const name = argument("--name");
const repositoryPath = argument("--repo");
const repository = argument("--repository");
const commit = argument("--commit");
if (!name || !repositoryPath || !repository || !commit || process.argv.length !== 10) {
  throw new Error("Usage: node scripts/sync-bundled-extension.mjs --name <templates|runtime|providers> --repo <checkout> --repository <https://github.com/owner/repo> --commit <full-commit>");
}
if (repository !== `https://github.com/Knotplane/${name}` && repository !== `https://github.com/Knotplane/${name}.git`) throw new Error("repository must be the official Knotplane GitHub repository for this extension");
const collected = collectCommittedFiles(repositoryPath, name, commit);
const manifest = validateManifest(collected.files.find((file) => file.path === "manifest.json").content.toString("utf8"), name);
const lock = await readLock();
const previousLock = structuredClone(lock);
const previousBundle = await snapshotBundle(name);
try {
  await replaceBundle(name, collected.files);
  lock.extensions[name] = { repository, commit, version: manifest.version, sha256: fileDigest(collected.files), files: collected.files.map((file) => file.path) };
  await writeLock(lock);
  await verifyBundles({ allowIncomplete: true });
} catch (error) {
  if (previousBundle) await replaceBundle(name, previousBundle);
  else await removeBundle(name);
  await writeLock(previousLock);
  throw error;
}
process.stdout.write(`${name} pinned at ${commit}\n`);
