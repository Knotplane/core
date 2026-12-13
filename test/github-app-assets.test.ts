import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const publicDir = join(import.meta.dirname, "..", "public");

test("GitHub App UI exposes safe onboarding, callback completion, and service connection controls", () => {
  const html = readFileSync(join(publicDir, "index.html"), "utf8");
  const app = readFileSync(join(publicDir, "app.js"), "utf8");
  const script = readFileSync(join(publicDir, "github-app.js"), "utf8");
  const css = readFileSync(join(publicDir, "github-app.css"), "utf8");
  assert.match(html, /github-app\.css/);
  assert.match(html, /github-app\.js/);
  assert.match(html, /data-testid="github-app-open"/);
  assert.match(app, /KnotplaneGitHubApp\?\.openOnboarding/);
  assert.match(app, /KnotplaneGitHubApp\?\.openSettings/);
  assert.match(app, /KnotplaneGitHubApp\?\.openConnection/);
  assert.match(script, /\/manifest/);
  assert.match(script, /\/configure/);
  assert.match(script, /\/callback/);
  assert.match(script, /\/connections/);
  assert.match(script, /history\.replaceState/);
  assert.match(script, /validManifestAction/);
  assert.match(script, /hostname === "github\.com"/);
  assert.match(script, /data-testid="github-app-manifest-form"/);
  assert.match(script, /data-testid="github-app-manifest-submit"/);
  assert.match(script, /data-testid="github-app-manual-form"/);
  assert.match(script, /data-testid="github-app-manual-submit"/);
  assert.match(script, /data-testid="github-app-connection-form"/);
  assert.match(script, /data-testid="github-app-connection-submit"/);
  assert.match(script, /const matching = source \? repos\.filter/);
  assert.match(script, /data-testid="github-app-permissions"/);
  assert.doesNotMatch(script, /<button class="github-app-primary"/);
  assert.match(script, /data-testid="github-app-disconnect-confirm"/);
  assert.doesNotMatch(script, /localStorage|sessionStorage/);
  assert.match(css, /\.github-app-dialog/);
  assert.match(css, /\.github-app-repo/);
});
