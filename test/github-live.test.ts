import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error The executable E2E harness is JavaScript by design.
import { assertRefsAbsent, createOwnedRef, removeOwnedRef } from "../test/e2e/github-live.mjs";

const sha = "a".repeat(40);
const otherSha = "b".repeat(40);

test("live GitHub fixture refuses existing temporary refs before any push", async () => {
  const pushed: string[][] = [];
  await assert.rejects(
    () => createOwnedRef({
      get: async () => ({ object: { sha } }),
      push: async (args: string[]) => { pushed.push(args); },
      name: "codex/kp-e2e-existing", sha,
    }),
    /existing temporary ref/,
  );
  assert.deepEqual(pushed, []);
});

test("live GitHub fixture creates only an absent ref and verifies its exact lease SHA", async () => {
  let current: string | null = null;
  const commands: string[][] = [];
  const ref = await createOwnedRef({
    get: async () => current ? { object: { sha: current } } : null,
    push: async (args: string[]) => { commands.push(args); current = sha; return `*\t${sha}:refs/heads/codex/kp-e2e-created\t[new branch]\n`; },
    name: "codex/kp-e2e-created", sha,
  });
  assert.deepEqual(ref, { name: "codex/kp-e2e-created", sha });
  assert.deepEqual(commands, [["push", "--porcelain", "origin", "--force-with-lease=refs/heads/codex/kp-e2e-created:", `${sha}:refs/heads/codex/kp-e2e-created`]]);
});

test("live GitHub fixture does not claim ownership from a successful up-to-date push", async () => {
  let current: string | null = null;
  const commands: string[][] = [];
  await assert.rejects(
    () => createOwnedRef({
      get: async () => current ? { object: { sha: current } } : null,
      push: async (args: string[]) => { commands.push(args); current = sha; return `=\t${sha}:refs/heads/codex/kp-e2e-noop\t[up to date]\n`; },
      name: "codex/kp-e2e-noop", sha,
    }),
    /not newly created/,
  );
  assert.equal(commands.length, 1);
});

test("live GitHub fixture leaves a ref changed by another writer untouched during cleanup", async () => {
  const commands: string[][] = [];
  const removed = await removeOwnedRef({
    get: async () => ({ object: { sha: otherSha } }),
    push: async (args: string[]) => { commands.push(args); },
    ref: { name: "codex/kp-e2e-raced", sha },
  });
  assert.equal(removed, false);
  assert.deepEqual(commands, []);
});

test("live GitHub fixture deletes its exact created ref with a compare-and-delete lease", async () => {
  const commands: string[][] = [];
  const removed = await removeOwnedRef({
    get: async () => ({ object: { sha } }),
    push: async (args: string[]) => { commands.push(args); },
    ref: { name: "codex/kp-e2e-owned", sha },
  });
  assert.equal(removed, true);
  assert.deepEqual(commands, [["push", "origin", `--force-with-lease=refs/heads/codex/kp-e2e-owned:${sha}`, ":refs/heads/codex/kp-e2e-owned"]]);
});
