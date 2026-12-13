import assert from "node:assert/strict";
import test from "node:test";
import { canSkipPush, parseWatchPaths } from "../src/control/github-watch.ts";

const before = "a".repeat(40);
const after = "b".repeat(40);
const middle = "c".repeat(40);

function commit(id: string, paths: Partial<{ added: string[]; modified: string[]; removed: string[] }> = {}) {
  return { id, added: paths.added ?? [], modified: paths.modified ?? [], removed: paths.removed ?? [] };
}
function push(overrides: Record<string, unknown> = {}) {
  return {
    before, after, created: false, deleted: false, forced: false,
    commits: [commit(after, { modified: ["docs/readme.md"] })], head_commit: { id: after },
    ...overrides,
  };
}

test("watch paths accept bounded UTF-8 names and reject ambiguous globs or traversal", () => {
  assert.deepEqual(parseWatchPaths([]), []);
  assert.deepEqual(parseWatchPaths(["apps/api", "packages/日本語"]), ["apps/api", "packages/日本語"]);
  for (const value of [
    "apps/", "/apps", "apps//api", "apps/../api", "apps/./api", " apps", "apps ", "apps\\api", "apps,*", "apps/*", "apps/[api]", "apps/{api}", "apps\u0000api", "apps\u0080api",
  ]) assert.equal(parseWatchPaths([value]), null, value);
  assert.equal(parseWatchPaths(["apps", "apps"]), null);
  assert.equal(parseWatchPaths(Array.from({ length: 33 }, (_, index) => `app-${index}`)), null);
  assert.equal(parseWatchPaths(["a".repeat(257)]), null);
  assert.deepEqual(parseWatchPaths(["😀".repeat(256)]), ["😀".repeat(256)]);
  assert.equal(parseWatchPaths("apps"), null);
});

test("push is skipped only when every complete commit change is outside watched directories", () => {
  const paths = parseWatchPaths(["apps/api", "packages/日本語"])!;
  assert.equal(canSkipPush(paths, push(), before), true);
  assert.equal(canSkipPush(paths, push({ commits: [commit(middle, { modified: ["docs/a.md"] }), commit(after, { added: ["docs/b.md"] })] }), before), true);
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { removed: ["apps/api/old.ts"] })] }), before), false);
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["apps/apiary/file.ts"] })] }), before), true, "directory matching must respect separators");
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { added: ["packages/日本語/file.ts"] })] }), before), false);
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["apps"] })] }), before), false, "a file replacing a watched directory is relevant");
});

test("incomplete, reordered, forced, or inconsistent GitHub push data never skips", () => {
  const paths = ["apps/api"];
  assert.equal(canSkipPush([], push(), before), false);
  assert.equal(canSkipPush(paths, push(), null), false);
  assert.equal(canSkipPush(paths, push({ before: middle }), before), false);
  assert.equal(canSkipPush(paths, push({ after: "not-a-sha" }), before), false);
  assert.equal(canSkipPush(paths, push({ after: "0".repeat(40) }), before), false);
  assert.equal(canSkipPush(paths, push({ forced: true }), before), false);
  assert.equal(canSkipPush(paths, push({ created: true }), before), false);
  assert.equal(canSkipPush(paths, push({ deleted: true }), before), false);
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["docs/a"] })], size: 2 }), before), false);
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["docs/a"] })], size: 1 }), before), false, "a partial count pair is not completeness proof");
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["docs/a"] })], distinct_size: 1 }), before), false, "a partial count pair is not completeness proof");
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["docs/a"] })], truncated: true }), before), false);
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["docs/a"] })], commits_truncated: true }), before), false);
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["docs/a"] })], distinct_size: 2 }), before), false);
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["docs/a"] }), commit(middle, { modified: ["docs/b"] })] }), before), false, "the tail commit must be after");
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["docs/a"] }), { id: middle, added: [], modified: [] }] }), before), false);
  assert.equal(canSkipPush(paths, push({ commits: [commit(after, { modified: ["docs/../secret"] })] }), before), false);
  assert.equal(canSkipPush(paths, push({ commits: [commit(after)] }), before), false, "empty diff arrays are not sufficient evidence to skip");
  assert.equal(canSkipPush(paths, push({ head_commit: undefined }), before), false, "without counters a raw payload must prove its head matches after");
  assert.equal(canSkipPush(paths, push({ head_commit: { id: middle } }), before), false, "head proof must match after");
  assert.equal(canSkipPush(paths, push({ commits: Array.from({ length: 2048 }, (_, index) => commit(index === 2047 ? after : `${index.toString(16).padStart(40, "0")}`, { modified: ["docs/a"] })) }), before), false);
});

test("GitHub size is optional below the commit truncation boundary", () => {
  assert.equal(canSkipPush(["apps/api"], push(), before), true);
  assert.equal(canSkipPush(["apps/api"], push({ size: 1, distinct_size: 1 }), before), true);
});
