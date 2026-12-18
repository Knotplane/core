#!/usr/bin/env node
/**
 * Opt-in browser proof using a virtual WebAuthn authenticator. This process
 * creates only a fresh temporary Control Plane and never accesses a real
 * OS/browser passkey.
 *
 * Install Playwright in a disposable helper directory, then set
 * KNOTPLANE_PASSKEY_E2E_HELPER_DIR to that absolute directory.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_PASSKEY_E2E_HELPER_DIR;
const enabled = process.env.KNOTPLANE_E2E === "1" && process.env.KNOTPLANE_E2E_PASSKEY === "1";
if (!enabled) throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_PASSKEY=1.");
if (!helperDirectory || !isAbsolute(helperDirectory) || !relative(coreDirectory, helperDirectory).startsWith(".."))
  throw new Error("KNOTPLANE_PASSKEY_E2E_HELPER_DIR must be an absolute disposable directory outside this repository.");

let chromium;
try {
  ({ chromium } = createRequire(resolve(helperDirectory, "package.json"))("playwright"));
} catch {
  throw new Error("playwright must be installed in KNOTPLANE_PASSKEY_E2E_HELPER_DIR only.");
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("Could not reserve a loopback port"));
      server.close((error) => error ? reject(error) : resolvePort(address.port));
    });
  });
}

async function waitFor(label, task, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await task()) return; } catch {}
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`${label} timed out`);
}

function stop(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.once("exit", () => { clearTimeout(timer); done(); });
    child.kill("SIGTERM");
  });
}

async function runUiFlow(page, token, switchAuthenticator) {
  const visible = async (selector) => page.locator(selector).waitFor({ state: "visible", timeout: 15_000 });
  const panel = page.getByRole("dialog", { name: "パスキーの管理" });
  const launch = page.locator("#passkey-open");
  const revoke = page.getByTestId("passkey-revoke");

  await visible("#setup-form");
  await page.locator('#setup-form [name="token"]').fill(token);
  await page.getByRole("button", { name: "パスキーで設定", exact: true }).click();
  const recoveryKey = await page.getByTestId("setup-recovery-key").textContent();
  assert.match(recoveryKey, /^kp-recovery-/);
  await page.getByRole("checkbox", { name: "復旧キーを保存した" }).check();
  await page.getByRole("button", { name: "パスキーを登録", exact: true }).click();
  await visible(".projects-home");
  // The platform excludes already-registered keys on the same authenticator.
  await switchAuthenticator();

  await launch.click();
  await panel.waitFor();
  assert.equal(await panel.evaluate((dialog) => dialog.matches(":modal")), true, "native dialog must be modal");
  await page.setViewportSize({ width: 375, height: 748 });
  assert.equal(await panel.evaluate((dialog) => {
    const bounds = dialog.getBoundingClientRect();
    return bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight;
  }), true, "the management dialog must fit on a phone viewport");
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  assert.equal(await launch.evaluate((button) => button === document.activeElement), true, "closing restores the launch focus");
  await launch.click();
  await panel.waitFor();

  await page.getByTestId("passkey-register").click();
  const register = page.getByTestId("passkey-register-form");
  await register.waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 1);
  assert.equal(await register.locator('[name="name"]').count(), 0);
  await page.keyboard.press("Escape");
  await panel.waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "passkey-register");
  await page.getByTestId("passkey-register").click();
  await register.getByLabel("パスワードまたは復旧キー").fill(recoveryKey);
  await page.getByTestId("passkey-register-submit").click();
  await register.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="passkey-revoke"]').length === 2);
  await page.getByRole("button", { name: "パスキー管理を閉じる" }).click();

  await page.getByRole("button", { name: "ログアウト" }).click();
  await visible("#login-view");
  await page.getByTestId("passkey-login").click();
  await visible(".projects-home");
  await launch.click();
  await panel.waitFor();

  for (const remaining of [1, 0]) {
    await revoke.first().click();
    const form = page.getByTestId("passkey-revoke-form");
    await form.getByLabel("パスワードまたは復旧キー").fill(recoveryKey);
    await page.getByTestId("passkey-revoke-submit").click();
    await form.waitFor({ state: "detached" });
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="passkey-revoke"]').length === n, remaining);
  }
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "ログアウト" }).click();
  await visible("#login-view");
  await page.getByTestId("passkey-login").click();
  await page.getByTestId("passkey-login-status").waitFor({ state: "visible", timeout: 15_000 });
  await page.waitForFunction(async () => (await (await fetch("/api/v1/session")).json()).authenticated === false, undefined, { timeout: 15_000 });

  await page.locator("#login-password").fill(recoveryKey);
  await page.locator("#login-form button.button.primary").click();
  await visible(".projects-home");
  const exposed = await page.locator("body").innerText().then((text) => text.includes(recoveryKey));
  assert.equal(exposed, false, "The page must not display the recovery key after setup");
}

let directory;
let control;
let browser;
let cdp;
let authenticatorId;
try {
  const [port, sitesPort] = await Promise.all([freePort(), freePort()]);
  directory = await mkdtemp(resolve(tmpdir(), "knotplane-passkey-e2e-"));
  const origin = `http://localhost:${port}`;
  const dataDirectory = resolve(directory, "data");
  control = spawn(process.execPath, ["src/control/main.ts"], { cwd: coreDirectory, stdio: "ignore", env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), DATA_DIR: dataDirectory, AGENT_SOCKET: resolve(directory, "agent.sock"), KNOTPLANE_SITES_PORT: String(sitesPort), KNOTPLANE_SITES_URL: `http://sites.localhost:${sitesPort}`, KNOTPLANE_WEBAUTHN_RP_ID: "localhost", KNOTPLANE_WEBAUTHN_ORIGIN: origin } });
  await waitFor("isolated Control plane", async () => (await fetch(`${origin}/api/v1/session`)).status === 200);
  const token = (await readFile(resolve(dataDirectory, "setup-token"), "utf8")).trim();
  const executablePath = process.env.KNOTPLANE_PASSKEY_E2E_EXECUTABLE;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext();
  const page = await context.newPage();
  cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const switchAuthenticator = async () => {
    if (authenticatorId) await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
    ({ authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } }));
  };
  await switchAuthenticator();
  await page.goto(origin, { waitUntil: "networkidle" });
  await runUiFlow(page, token, switchAuthenticator);
  process.stdout.write("Knotplane virtual passkey browser E2E passed.\n");
} catch (error) {
  process.stderr.write(`Knotplane passkey E2E failed: ${error instanceof Error ? (error.stack ?? error.message).slice(0, 900) : "unknown error"}\n`);
  process.exitCode = 1;
} finally {
  if (cdp && authenticatorId) await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }).catch(() => undefined);
  if (browser) await browser.close().catch(() => undefined);
  await stop(control);
  if (directory) await rm(directory, { recursive: true, force: true });
}
