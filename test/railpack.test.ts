import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  buildWithRailpack,
  setRailpackCommandRunnerForTests,
  type RailpackTestCommand,
} from "../src/agent/railpack.ts";

function source(path = "server.mjs", body = "export default 1", mode = 0o644) {
  return { path, body: Buffer.from(body), mode };
}

test("builds only sanitized rootless files with fixed commands and an empty Docker configuration", async () => {
  const commands: RailpackTestCommand[] = [];
  let temporaryRoot = "";
  const restore = setRailpackCommandRunnerForTests(async (command) => {
    commands.push(command);
    temporaryRoot = command.cwd;
    assert.deepEqual(Object.keys(command.env).sort(), ["DOCKER_CONFIG", "PATH"]);
    assert.equal(command.env.PATH, "/usr/local/bin:/usr/bin:/bin");
    if (command.file === "/usr/local/bin/railpack") {
      assert.equal(command.args[0], "prepare");
      const sourceDirectory = command.args[1]!;
      assert.equal(await readFile(join(sourceDirectory, "server.mjs"), "utf8"), "export default 1");
      await assert.rejects(() => readFile(join(sourceDirectory, ".env")), /ENOENT/);
      await assert.rejects(() => readFile(join(sourceDirectory, ".git", "config")), /ENOENT/);
      assert.equal(command.args[2]!.startsWith(sourceDirectory), false);
      assert.equal(command.env.DOCKER_CONFIG.startsWith(sourceDirectory), false);
      await writeFile(command.args[3]!, "{}", { mode: 0o600 });
    }
  });
  try {
    await buildWithRailpack([
      source(),
      source(".env", "DATABASE_URL=must-not-leak"),
      source(".git/config", "[remote]"),
      source("nested/.env.production", "must-not-leak"),
      source(".npmrc", "//registry.example/:_authToken=must-not-leak"),
    ], "knotplane/demo:railpack");
  } finally {
    restore();
  }
  assert.equal(commands.length, 2);
  assert.equal(commands[0]?.file, "/usr/local/bin/railpack");
  assert.deepEqual(commands[0]?.args, ["prepare", join(temporaryRoot, "source"), "--plan-out", join(temporaryRoot, "railpack-plan.json"), "--hide-pretty-plan"]);
  assert.equal(commands[1]?.file, "/usr/local/bin/docker");
  assert.match(commands[1]?.args.join(" ") ?? "", /buildx build --load --progress=plain/);
  assert.match(commands[1]?.args.join(" ") ?? "", /BUILDKIT_SYNTAX=ghcr\.io\/railwayapp\/railpack-frontend@sha256:b496b103f716c43992c61bb525411f505942136811c336b30329421a038a59ef/);
  assert.doesNotMatch(commands[1]?.args.join(" ") ?? "", /--(?:secret|ssh)\b/);
  assert.equal(existsSync(temporaryRoot), false);
});

test("rejects unsafe, duplicate, colliding, Dockerfile, and invalid image inputs before commands run", async () => {
  let called = false;
  const restore = setRailpackCommandRunnerForTests(async () => { called = true; });
  try {
    for (const files of [
      [],
      [source("../escape")],
      [source("same"), source("same")],
      [source("file"), source("file/nested")],
      [source("Dockerfile", "FROM scratch")],
    ]) {
      await assert.rejects(() => buildWithRailpack(files, "knotplane/demo:test"), /Railpack build source/);
    }
    await assert.rejects(() => buildWithRailpack([source()], "Bad:image"), /Railpack image reference is invalid/);
  } finally {
    restore();
  }
  assert.equal(called, false);
});

test("passes build secrets through BuildKit files, never arguments or environment values", async () => {
  let secretPath = "";
  let temporaryRoot = "";
  const restore = setRailpackCommandRunnerForTests(async (command) => {
    temporaryRoot = command.cwd;
    if (command.file === "/usr/local/bin/railpack") {
      await writeFile(command.args[3]!, "{}", { mode: 0o600 });
      return;
    }
    const index = command.args.indexOf("--secret");
    assert.ok(index >= 0);
    const argument = command.args[index + 1]!;
    assert.match(argument, /^id=NPM_TOKEN,src=/);
    secretPath = argument.slice("id=NPM_TOKEN,src=".length);
    assert.equal(await readFile(secretPath, "utf8"), "build-secret-value");
    assert.equal(command.args.join(" ").includes("build-secret-value"), false);
    assert.equal(Object.values(command.env).join(" ").includes("build-secret-value"), false);
  });
  try {
    await buildWithRailpack([source()], "knotplane/demo:secrets", [{ id: "NPM_TOKEN", value: "build-secret-value" }]);
  } finally {
    restore();
  }
  assert.ok(secretPath);
  assert.equal(existsSync(secretPath), false);
  assert.equal(existsSync(temporaryRoot), false);
});

test("hides command failures and removes staged source plus Docker configuration", async () => {
  let temporaryRoot = "";
  const restore = setRailpackCommandRunnerForTests(async (command) => {
    temporaryRoot = command.cwd;
    if (command.file === "/usr/local/bin/railpack") {
      await writeFile(command.args[3]!, "{}", { mode: 0o600 });
      return;
    }
    throw new Error("source output must not be exposed");
  });
  try {
    await assert.rejects(() => buildWithRailpack([source()], "knotplane/demo:failure"), /Railpack build failed/);
  } finally {
    restore();
  }
  assert.equal(existsSync(temporaryRoot), false);
});
