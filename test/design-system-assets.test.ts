import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const read = (...path: string[]) => readFileSync(join(root, ...path), "utf8");

test("the operations UI has one documented dark token contract", () => {
  const styles = read("public", "styles.css");
  const contract = read("DESIGN.md");

  assert.equal((styles.match(/^:root \{/gm) ?? []).length, 1);
  for (const token of [
    "--kp-base", "--kp-panel", "--kp-control", "--kp-fg", "--kp-secondary",
    "--kp-line", "--kp-control-border", "--kp-control-border-hover", "--kp-info", "--kp-good", "--kp-bad", "--kp-warning",
  ]) assert.match(styles, new RegExp(`${token}:`));
  assert.match(styles, /button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible/);
  assert.match(contract, /operations console currently supports the dark theme only/i);
  assert.match(contract, /setup and\s+sign-in journey follows the operating system light or dark preference/i);
  assert.match(contract, /3:1/);
  assert.match(contract, /KNOTPLANE_E2E=1/);
});

test("the current dashboard contract has no component-level palette literals", () => {
  const styles = read("public", "styles.css");
  const marker = "/* Calm workspace refresh";
  const markerIndex = styles.indexOf(marker);

  assert.notEqual(markerIndex, -1, "current dashboard contract marker must exist");
  const currentRules = styles.slice(markerIndex);
  const paletteLiterals = currentRules.match(/#[0-9a-fA-F]{3,8}|rgba?\(/g) ?? [];

  // The two opaque mask stops describe compositing geometry, not a UI colour.
  assert.deepEqual(paletteLiterals, ["#000", "#000"]);
});

test("account surfaces consume semantic roles rather than fallback palette values", () => {
  const auth = read("web", "auth.css");
  assert.doesNotMatch(auth, /var\(--kp-[^)]*,/);
  assert.match(auth, /background: var\(--kp-control\)/);
  assert.match(auth, /border: 1px solid var\(--kp-control-border\)/);
  assert.match(auth, /color: var\(--kp-bad-text\)/);
});

test("passkey and GitHub forms share semantic form, action, and error roles", () => {
  for (const file of ["passkey.css", "github-app.css"]) {
    const css = read("public", file);
    assert.match(css, /var\(--kp-control-border\)/);
    assert.match(css, /var\(--kp-control-border-hover\)/);
    assert.match(css, /var\(--kp-bad-text\)/);
  }
  assert.doesNotMatch(read("public", "passkey.css"), /var\(--kp-[^)]*,/);
  assert.doesNotMatch(read("public", "github-app.css"), /var\(--kp-[^)]*,/);
  assert.doesNotMatch(read("public", "passkey.css"), /rgba\(239,133,135/);
  assert.doesNotMatch(read("public", "github-app.css"), /rgba\((?:239,133,135|225,178,118)/);
});

test("the native passkey dialog keeps its bounded, scrollable modal structure", () => {
  const css = read("public", "passkey.css");

  assert.match(css, /dialog\.passkey-dialog\s*\{[\s\S]*max-height:calc\(100dvh - 32px\)[\s\S]*overflow:auto[\s\S]*width:min\(460px,calc\(100% - 32px\)\)/);
  assert.match(css, /dialog\.passkey-dialog::backdrop\s*\{\s*background:var\(--kp-backdrop\);\s*\}/);
  assert.match(css, /\.passkey-dialog > header\s*\{\s*margin-bottom:var\(--kp-space-4\);\s*\}/);
  assert.match(css, /\.passkey-dialog \.passkey-settings\s*\{\s*background:transparent;\s*border:0;\s*margin:0;\s*padding:0;\s*\}/);
  assert.match(css, /\.passkey-dialog-actions\s*\{\s*display:flex;\s*flex-wrap:wrap;\s*gap:var\(--kp-space-2\);\s*justify-content:end;\s*\}/);
});

test("platform and canvas surfaces cannot restore token fallbacks", () => {
  const platform = read("public", "platform.css");
  const canvas = read("public", "canvas.css");

  assert.doesNotMatch(platform, /var\(--kp-[^)]*,/);
  assert.doesNotMatch(canvas, /var\(--kp-[^)]*,/);
  assert.doesNotMatch(platform, /#[0-9a-fA-F]{3,8}|rgba?\(/);
  assert.match(platform, /background:var\(--kp-backdrop\)/);
  assert.match(platform, /border:1px solid var\(--kp-bad-border\)/);
  assert.match(canvas, /overflow:clip/);

  // These literals encode node and edge types, not general canvas surfaces.
  const canvasLiterals = canvas.match(/#[0-9a-fA-F]{3,8}|rgba?\(/g) ?? [];
  assert.equal(canvasLiterals.length, 15);
});
