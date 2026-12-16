import assert from "node:assert/strict";
import test from "node:test";
import { resourceBindingNames, validateGitWatchPaths } from "../web/inspector/logic.ts";

test("Git watch paths preserve canonical repository-relative paths", () => {
  assert.deepEqual(validateGitWatchPaths("apps/web\npackages/shared\npackage-lock.json"), {
    paths: ["apps/web", "packages/shared", "package-lock.json"],
  });
  assert.deepEqual(validateGitWatchPaths(""), { paths: [] });
});

test("Git watch paths reject ambiguous or duplicate filters", () => {
  const ambiguous = validateGitWatchPaths("apps//web");
  const duplicate = validateGitWatchPaths("apps/web\napps/web");
  assert.match("error" in ambiguous ? ambiguous.error : "", /相対パス/);
  assert.match("error" in duplicate ? duplicate.error : "", /重複/);
});

test("protected service changes serialize resource bindings by resource name", () => {
  assert.deepEqual(
    resourceBindingNames({ DATABASE: "res-db", CACHE: "res-cache", MISSING: "gone" }, [
      { id: "res-db", name: "postgres" },
      { id: "res-cache", name: "redis" },
    ]),
    { DATABASE: "postgres", CACHE: "redis" },
  );
});
