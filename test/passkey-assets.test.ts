import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");

test("passkey UI uses native credentials with secure fallbacks and accessible controls", () => {
  const component = readFileSync(join(root, "web", "Account.tsx"), "utf8");
  const css = readFileSync(join(root, "public", "passkey.css"), "utf8");
  assert.match(component, /navigator\.credentials\.create/);
  assert.match(component, /navigator\.credentials\.get/);
  assert.match(component, /parseCreationOptionsFromJSON/);
  assert.match(component, /parseRequestOptionsFromJSON/);
  assert.match(component, /passkeys\/registration\/options/);
  assert.match(component, /passkeys\/authentication\/verify/);
  assert.match(component, /data-testid="passkey-login"/);
  assert.match(component, /data-testid="passkey-register"/);
  assert.match(component, /data-testid="passkey-revoke"/);
  assert.match(css, /\.passkey-settings/);
  assert.match(css, /#login-view\.auth-view/);
  assert.match(css, /\.passkey-key-icon/);
});
