#!/usr/bin/env node
/**
 * Browser proof for first-owner passkey setup, passkey sign-in, and recovery. It starts a disposable loopback
 * Control with its own data directory and the built UI. No Docker socket,
 * production Control, or remote address is used.
 *
 * KNOTPLANE_E2E=1 KNOTPLANE_E2E_SETUP_PASSKEY=1 \
 * KNOTPLANE_E2E_HELPER_DIR=/absolute/path/to/playwright-parent \
 * node test/e2e/setup-passkey.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_E2E_HELPER_DIR;
if (process.env.KNOTPLANE_E2E !== "1" || process.env.KNOTPLANE_E2E_SETUP_PASSKEY !== "1") {
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_SETUP_PASSKEY=1.");
}
if (!helperDirectory || !isAbsolute(helperDirectory) || !relative(coreDirectory, helperDirectory).startsWith("..")) {
  throw new Error("KNOTPLANE_E2E_HELPER_DIR must be an absolute Playwright helper directory outside this repository.");
}

let chromium;
try {
  ({ chromium } = createRequire(resolve(helperDirectory, "package.json"))("playwright"));
} catch {
  throw new Error("playwright must be installed in KNOTPLANE_E2E_HELPER_DIR only.");
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : resolvePort(address.port));
    });
  });
}

async function waitFor(label, task, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await task()) return;
    } catch {}
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`${label} timed out`);
}

function stop(process) {
  if (!process || process.exitCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(() => process.kill("SIGKILL"), 5_000);
    process.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    process.kill("SIGTERM");
  });
}

async function noHorizontalOverflow(page) {
  const size = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth }));
  assert.ok(size.width <= size.viewport + 1, `unexpected horizontal overflow: ${size.width}/${size.viewport}`);
}

const temporaryDirectory = await mkdtemp(resolve(tmpdir(), "knotplane-setup-passkey-"));
const controlPort = await freePort();
const sitesPort = await freePort();
const controlOrigin = `http://localhost:${controlPort}`;
const origin = controlOrigin;
const dataDirectory = resolve(temporaryDirectory, "data");
let control;
let browser;

try {
  control = spawn(process.execPath, ["--experimental-transform-types", "src/control/main.ts"], {
    cwd: coreDirectory,
    env: {
      ...process.env,
      DATA_DIR: dataDirectory,
      HOST: "127.0.0.1",
      PORT: String(controlPort),
      KNOTPLANE_WEBAUTHN_ORIGIN: origin,
      KNOTPLANE_WEBAUTHN_RP_ID: "localhost",
      KNOTPLANE_SITES_PORT: String(sitesPort),
      KNOTPLANE_SITES_URL: `http://127.0.0.1:${sitesPort}`,
      AGENT_SOCKET: resolve(temporaryDirectory, "agent.sock"),
    },
    stdio: "ignore",
  });
  await waitFor("Control session endpoint", async () => (await fetch(`${controlOrigin}/api/v1/session`)).ok);
  const token = (await readFile(resolve(dataDirectory, "setup-token"), "utf8")).trim();
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);

  await access(resolve(coreDirectory, "dist/web/index.html"));

  browser = await chromium.launch({
    headless: true,
    ...(process.env.KNOTPLANE_E2E_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.KNOTPLANE_E2E_CHROMIUM_EXECUTABLE }
      : {}),
  });
  const context = await browser.newContext({ viewport: { width: 375, height: 760 } });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  await page.goto(`${origin}/setup#token=${token}`);
  await page.getByRole("heading", { name: "Knotplane の初期設定" }).waitFor();
  assert.equal(page.url(), `${origin}/setup`);
  assert.equal(await page.locator('[name="token"], [name="password"]').count(), 0);
  await page.getByRole("button", { name: "パスキーで設定", exact: true }).click();
  const key = page.getByTestId("setup-recovery-key");
  await key.waitFor();
  const recoveryKey = await key.textContent();
  assert.match(recoveryKey, /^kp-recovery-[A-Za-z0-9_-]{32}$/);
  await noHorizontalOverflow(page);
  const submit = page.getByRole("button", { name: "パスキーを登録", exact: true });
  await submit.click();
  assert.equal((await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials.length, 0,
    "a recovery acknowledgement is required before opening the credential prompt");
  await page.getByRole("checkbox", { name: "復旧キーを保存した" }).check();
  const setup = page.waitForResponse((response) => response.url() === `${origin}/api/v1/setup/passkey/verify`);
  await submit.click();
  assert.equal((await setup).status(), 201);
  await page.waitForURL((url) => url.pathname === "/canvas" || url.pathname === "/");
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  assert.equal(credentials.length, 1);
  assert.equal(credentials[0].isResidentCredential, true);
  assert.equal(await page.getByTestId("setup-recovery-key").count(), 0);
  assert.equal(await page.evaluate(async () => (await fetch("/api/v1/passkeys")).ok), true);

  await page.evaluate(() => fetch("/api/v1/logout", { method: "POST" }));
  await page.goto(`${origin}/login`);
  await page.getByTestId("passkey-login").click();
  await page.waitForURL((url) => url.pathname === "/canvas" || url.pathname === "/");

  const recovery = await context.newPage();
  await recovery.goto(`${origin}/login`);
  await recovery.evaluate(() => fetch("/api/v1/logout", { method: "POST" }));
  await recovery.goto(`${origin}/login`);
  await recovery.getByLabel("パスワードまたは復旧キー").fill(recoveryKey);
  await recovery.locator("#login-form").getByRole("button", { name: "パスワードでログイン", exact: true }).click();
  await recovery.waitForURL((url) => url.pathname === "/canvas" || url.pathname === "/");
  await context.close();
  process.stdout.write("setup passkey browser test passed\n");
} finally {
  await browser?.close();
  await stop(control);
  await rm(temporaryDirectory, { recursive: true, force: true });
}
