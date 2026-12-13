import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const publicDir = join(import.meta.dirname, "..", "public");

test("passkey UI uses native credentials with secure fallbacks and accessible controls", () => {
  const script = readFileSync(join(publicDir, "passkey.js"), "utf8");
  const css = readFileSync(join(publicDir, "passkey.css"), "utf8");
  assert.match(script, /navigator\.credentials\.create/);
  assert.match(script, /navigator\.credentials\.get/);
  assert.match(script, /parseCreationOptionsFromJSON/);
  assert.match(script, /parseRequestOptionsFromJSON/);
  assert.match(script, /value\?\.options \?\? value\?\.publicKey/);
  assert.match(script, /\/registration\/options/);
  assert.match(script, /\/authentication\/verify/);
  assert.match(script, /data-testid="passkey-login"/);
  assert.match(script, /data-testid="passkey-register"/);
  assert.match(script, /data-testid="passkey-revoke"/);
  assert.match(script, /knotplane:auth/);
  assert.match(css, /\.passkey-settings/);
  assert.match(css, /#login-view\.auth-view/);
  assert.match(css, /\.passkey-key-icon/);
});
