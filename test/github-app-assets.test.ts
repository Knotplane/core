import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");

test("GitHub App UI exposes safe onboarding, callback completion, service connection, and repository import controls", () => {
  const component = readFileSync(join(root, "web", "Account.tsx"), "utf8");
  const css = readFileSync(join(root, "public", "github-app.css"), "utf8");
  assert.match(component, /github-app-open/);
  for (const endpoint of [
    "\/github-app\/manifest",
    "\/github-app\/configure",
    "\/github-app\/callback",
    "\/github-app\/repositories",
    "\/github-app\/import",
  ])
    assert.match(component, new RegExp(endpoint));
  assert.match(component, /history\.replaceState/);
  assert.match(component, /github-app-callback-retry/, "a failed callback must offer an explicit retry");
  assert.match(component, /github-app-callback-cancel/, "a failed callback must offer a credential-discarding exit");
  assert.match(component, /pendingGitHubCallbackState/, "callback retries must be bounded by explicit state");
  assert.doesNotMatch(
    component,
    /completeGitHubCallback\(\)[\s\S]{0,500}\[props\]/,
    "the Account shell must not re-submit a pending callback when dashboard props change",
  );
  assert.match(
    component,
    /validManifestAction/,
    "untrusted manifest actions must be checked before navigation",
  );
  assert.match(component, /url\.protocol === "https:"/, "manifest navigation must require HTTPS");
  assert.match(component, /url\.hostname === "github\.com"/, "manifest navigation must require GitHub");
  assert.match(
    component,
    /settings\\\/apps\\\/new\|\\\/organizations\\\//,
    "manifest navigation must remain restricted to GitHub's App creation endpoints",
  );
  for (const id of [
    "github-app-manifest-form",
    "github-app-manual-form",
    "github-app-import-search",
    "github-app-import-repository",
    "github-app-import-form",
    "github-app-import-submit",
    "github-app-disconnect",
    "github-app-disconnect-confirm",
  ])
    assert.match(component, new RegExp(`data-testid="${id}"`));
  assert.doesNotMatch(component, /localStorage|sessionStorage/);
  assert.match(component, /pushの自動デプロイとPR Previewは止まります/);
  assert.equal(
    existsSync(join(root, "public", "github-app.js")),
    false,
    "legacy GitHub App wrapper is retired",
  );
  assert.match(css, /\.github-app-dialog/);
  assert.match(css, /\.github-app-repo/);
  assert.match(css, /\.github-app-import-repository/);
  assert.match(css, /\.github-app-import-switches \.github-app-check input/);
});
