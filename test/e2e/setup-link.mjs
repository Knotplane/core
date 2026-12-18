#!/usr/bin/env node
/**
 * Browser proof for a first-run setup link. It starts a disposable loopback
 * Control with its own data directory and the built UI. No Docker socket,
 * production Control, or remote address is used.
 *
 * KNOTPLANE_E2E=1 KNOTPLANE_E2E_SETUP_LINK=1 \
 * KNOTPLANE_E2E_HELPER_DIR=/absolute/path/to/playwright-parent \
 * node test/e2e/setup-link.mjs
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
if (process.env.KNOTPLANE_E2E !== "1" || process.env.KNOTPLANE_E2E_SETUP_LINK !== "1") {
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_SETUP_LINK=1.");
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

const temporaryDirectory = await mkdtemp(resolve(tmpdir(), "knotplane-setup-link-"));
const controlPort = await freePort();
const sitesPort = await freePort();
const controlOrigin = `http://127.0.0.1:${controlPort}`;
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
  const context = await browser.newContext({ colorScheme: "light", viewport: { width: 1280, height: 900 } });
  // This suite exercises password setup; the passkey ceremony has a separate browser test.
  await context.addInitScript(() => Object.defineProperty(window, "PublicKeyCredential", { value: undefined }));
  const page = await context.newPage();
  const pageErrors = [];
  const failedRequests = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("requestfailed", (request) => failedRequests.push(`${request.url()}: ${request.failure()?.errorText ?? "failed"}`));
  const setupResponse = await page.goto(`${origin}/setup#token=${token}`);
  try {
    await page.locator("#setup-form").waitFor({ state: "visible" });
  } catch (error) {
    throw new Error(`Setup form did not render: status=${setupResponse?.status()} url=${page.url()} body=${(await page.locator("body").innerText()).slice(0, 500)} errors=${pageErrors.join(" | ")} failed=${failedRequests.join(" | ")} cause=${error instanceof Error ? error.message : String(error)}`);
  }
  assert.equal(page.url(), `${origin}/setup`, "the token fragment must be removed before the setup form is used");
  assert.equal(await page.locator('[name="token"]').count(), 0, "a linked token must not render a token input");
  assert.equal((await page.locator("body").textContent()).includes(token), false, "a linked token must not be rendered into the page");
  assert.equal(await page.evaluate((oneTimeToken) => {
    const values = [...Object.values({ ...localStorage }), ...Object.values({ ...sessionStorage })];
    return values.some((value) => String(value).includes(oneTimeToken));
  }, token), false, "the token must not enter browser storage");
  await noHorizontalOverflow(page);
  const cardColors = () => page.locator("#setup-form").evaluate((card) => {
    const style = getComputedStyle(card);
    return [style.backgroundColor, style.color];
  });
  assert.deepEqual(await cardColors(), ["rgb(255, 255, 255)", "rgb(23, 23, 23)"]);
  await page.emulateMedia({ colorScheme: "dark" });
  assert.deepEqual(await cardColors(), ["rgb(25, 25, 25)", "rgb(250, 250, 250)"]);

  const missing = await context.newPage();
  await missing.goto(`${origin}/setup`);
  await missing.locator("#setup-form").waitFor({ state: "visible" });
  const manualInput = missing.getByLabel("セットアップトークン");
  assert.ok(await manualInput.isVisible(), "setup without a link must allow manual entry");
  assert.equal(await manualInput.getAttribute("required"), "");
  await missing.locator('[name="password"]').fill("a safely long local password");
  await missing.locator("#setup-form").evaluate((form) => { form.noValidate = true; });
  await missing.locator("#setup-form button").click();
  assert.equal(await missing.locator("#setup-form output").textContent(), "セットアップトークンを入力してください。");

  const rejected = await context.newPage();
  const invalidToken = (token[0] === "A" ? "B" : "A") + token.slice(1);
  await rejected.goto(`${origin}/setup#token=${invalidToken}`);
  await rejected.locator("#setup-form").waitFor({ state: "visible" });
  assert.equal(await rejected.locator('[name="token"]').count(), 0);
  await rejected.locator('[name="password"]').fill("a safely long local password");
  await rejected.locator("#setup-form button").click();
  await rejected.locator("#setup-form output").getByText("インストールURLのトークンは無効です。セットアップトークンを入力してください。").waitFor({ state: "visible" });
  await rejected.getByLabel("セットアップトークン").waitFor({ state: "visible" });
  assert.equal(await rejected.getByLabel("セットアップトークン").inputValue(), "");
  await rejected.close();

  await page.locator('[name="password"]').fill("short");
  await page.locator("#setup-form").evaluate((form) => { form.noValidate = true; });
  await page.locator("#setup-form button").click();
  await page.locator("#setup-form output").getByText("Password must be between 12 and 1024 characters").waitFor({ state: "visible" });
  assert.equal(await page.locator('[name="token"]').count(), 0, "a password error must not reveal a token input");
  await page.locator('[name="password"]').fill("a safely long local password");
  await page.locator("#setup-form button").click();
  await page.waitForURL(`${origin}/canvas`);
  const reused = await page.evaluate(async (oneTimeToken) => {
    const response = await fetch("/api/v1/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: oneTimeToken, password: "another safely long password" }),
    });
    return response.status;
  }, token);
  assert.equal(reused, 409, "a successful setup must consume the one-time token");

  const domainContext = await browser.newContext({ viewport: { width: 375, height: 760 } });
  const domainPage = await domainContext.newPage();
  const fixtureToken = "A".repeat(32);
  let initialized = false;
  let receivedSetup = null;
  await domainPage.route(`${origin}/api/v1/session`, async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ initialized, authenticated: initialized, passkeysAvailable: false, adminDomainEnabled: true }) });
  });
  await domainPage.route(`${origin}/api/v1/setup`, async (route) => {
    receivedSetup = route.request().postDataJSON();
    initialized = true;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ initialized: true }) });
  });
  await domainPage.goto(`${origin}/setup#token=${fixtureToken}`);
  await domainPage.locator('[name="adminDomain"]').waitFor({ state: "visible" });
  await domainPage.locator('[name="adminDomain"]').fill("not a hostname");
  await domainPage.locator('[name="password"]').fill("a safely long local password");
  await domainPage.locator("#setup-form button").click();
  await domainPage.locator("#setup-form output").getByText("独自ドメインは control.example.com の形式で入力してください。").waitFor({ state: "visible" });
  assert.equal(receivedSetup, null, "invalid domains must stay client-side and recoverable");
  await domainPage.locator('[name="adminDomain"]').fill("control.example.test");
  await domainPage.locator("#setup-form button").click();
  await page.waitForTimeout(50);
  assert.deepEqual(receivedSetup, { token: fixtureToken, password: "a safely long local password", adminDomain: "control.example.test" });
  await domainPage.waitForURL(`${origin}/canvas`);
  await domainPage.getByText("証明書の発行状況を確認してください。").waitFor({ state: "visible" });
  await noHorizontalOverflow(domainPage);
  await domainContext.close();
  await context.close();
  process.stdout.write("setup link browser test passed\n");
} finally {
  await browser?.close();
  await stop(control);
  await rm(temporaryDirectory, { recursive: true, force: true });
}
