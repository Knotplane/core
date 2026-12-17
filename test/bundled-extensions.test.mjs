import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const core = dirname(dirname(fileURLToPath(import.meta.url)));

function command(file, args, options = {}) {
  return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

async function extensionRepository(root, name) {
  const repository = join(root, `${name}-source`);
  await mkdir(join(repository, "src"), { recursive: true });
  await writeFile(join(repository, "manifest.json"), JSON.stringify({
    name, version: "0.1.0", apiVersion: "knotplane.extensions/v1", capabilities: ["deploy.run"],
  }, null, 2));
  await writeFile(join(repository, "src", "entry.ts"), `export const name = ${JSON.stringify(name)};\n`);
  if (name === "templates") {
    await mkdir(join(repository, "catalog", "sample"), { recursive: true });
    await mkdir(join(repository, "starters", "sample"), { recursive: true });
    await writeFile(join(repository, "catalog", "sample", "template.json"), "{}\n");
    await writeFile(join(repository, "starters", "sample", "package.json"), "{}\n");
  }
  command("git", ["init", "-b", "main"], { cwd: repository });
  command("git", ["add", "."], { cwd: repository });
  command("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Knotplane Test", "-c", "user.email=test@example.invalid", "commit", "-m", "extension"], { cwd: repository });
  return { repository, commit: command("git", ["rev-parse", "HEAD"], { cwd: repository }).trim() };
}

function run(args, cwd) {
  return command(process.execPath, args, { cwd });
}

test("sync pins immutable official extension blobs and production verification detects tampering", async () => {
  const root = await mkdtemp(join(tmpdir(), "knotplane-bundled-"));
  try {
    const sandbox = join(root, "core");
    await mkdir(join(sandbox, "scripts"), { recursive: true });
    await mkdir(join(sandbox, "src", "bundled"), { recursive: true });
    await cp(join(core, "scripts", "bundled-extensions.mjs"), join(sandbox, "scripts", "bundled-extensions.mjs"));
    await cp(join(core, "scripts", "sync-bundled-extension.mjs"), join(sandbox, "scripts", "sync-bundled-extension.mjs"));
    await cp(join(core, "scripts", "verify-bundled-extensions.mjs"), join(sandbox, "scripts", "verify-bundled-extensions.mjs"));
    await writeFile(join(sandbox, "src", "bundled", "extensions.lock.json"), '{"schemaVersion":1,"extensions":{}}\n');

    for (const name of ["templates", "runtime", "providers"]) {
      const source = await extensionRepository(root, name);
      await writeFile(join(source.repository, "src", "entry.ts"), "this is deliberately uncommitted\n");
      const sync = [join(sandbox, "scripts", "sync-bundled-extension.mjs"), "--name", name, "--repo", source.repository, "--repository", `https://github.com/Knotplane/${name}`, "--commit", source.commit];
      assert.match(run(sync, sandbox), new RegExp(`${name} pinned`));
      assert.match(await readFile(join(sandbox, "src", "bundled", name, "src", "entry.ts"), "utf8"), new RegExp(`export const name = ${JSON.stringify(name)}`));
    }
    assert.match(run([join(sandbox, "scripts", "verify-bundled-extensions.mjs")], sandbox), /Verified 3 bundled extension/);

    await writeFile(join(sandbox, "src", "bundled", "runtime", "src", "unexpected.ts"), "export {};\n");
    assert.throws(() => run([join(sandbox, "scripts", "verify-bundled-extensions.mjs")], sandbox), /file set differs/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sync rejects abbreviated commits, non-official origins, and unsafe extension files", async () => {
  const root = await mkdtemp(join(tmpdir(), "knotplane-bundled-reject-"));
  try {
    const sandbox = join(root, "core");
    await mkdir(join(sandbox, "scripts"), { recursive: true });
    await mkdir(join(sandbox, "src", "bundled"), { recursive: true });
    await cp(join(core, "scripts", "bundled-extensions.mjs"), join(sandbox, "scripts", "bundled-extensions.mjs"));
    await cp(join(core, "scripts", "sync-bundled-extension.mjs"), join(sandbox, "scripts", "sync-bundled-extension.mjs"));
    await writeFile(join(sandbox, "src", "bundled", "extensions.lock.json"), '{"schemaVersion":1,"extensions":{}}\n');
    const source = await extensionRepository(root, "runtime");
    const script = join(sandbox, "scripts", "sync-bundled-extension.mjs");
    assert.throws(() => run([script, "--name", "runtime", "--repo", source.repository, "--repository", "https://github.com/example/runtime", "--commit", source.commit], sandbox), /official Knotplane/);
    assert.throws(() => run([script, "--name", "runtime", "--repo", source.repository, "--repository", "https://github.com/Knotplane/runtime", "--commit", source.commit.slice(0, 12)], sandbox), /full lowercase object ID/);
    await writeFile(join(source.repository, "src", ".env"), "secret\n");
    command("git", ["add", "src/.env"], { cwd: source.repository });
    command("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Knotplane Test", "-c", "user.email=test@example.invalid", "commit", "-m", "unsafe"], { cwd: source.repository });
    const unsafeCommit = command("git", ["rev-parse", "HEAD"], { cwd: source.repository }).trim();
    assert.throws(() => run([script, "--name", "runtime", "--repo", source.repository, "--repository", "https://github.com/Knotplane/runtime", "--commit", unsafeCommit], sandbox), /not an allowed extension file/);

    const clean = await extensionRepository(root, "providers");
    await writeFile(join(sandbox, "src", "bundled", "unexpected"), "reject me\n");
    assert.throws(() => run([script, "--name", "providers", "--repo", clean.repository, "--repository", "https://github.com/Knotplane/providers", "--commit", clean.commit], sandbox), /unsupported entry/);
    await assert.rejects(readFile(join(sandbox, "src", "bundled", "providers", "manifest.json")), { code: "ENOENT" });
    assert.deepEqual(JSON.parse(await readFile(join(sandbox, "src", "bundled", "extensions.lock.json"), "utf8")), { schemaVersion: 1, extensions: {} });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
