#!/usr/bin/env node
/**
 * Opt-in browser proof for the first-run GitHub App connection choice.
 *
 * GitHub requests are intercepted before navigation. The disposable Control
 * store and browser data are removed in finally.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_GITHUB_APP_E2E_HELPER_DIR ||
  process.env.KNOTPLANE_PASSKEY_E2E_HELPER_DIR;
const enabled = process.env.KNOTPLANE_E2E === "1" && process.env.KNOTPLANE_E2E_GITHUB_APP === "1";
if (!enabled) throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_GITHUB_APP=1.");
if (!helperDirectory || !isAbsolute(helperDirectory) || !relative(coreDirectory, helperDirectory).startsWith(".."))
  throw new Error("KNOTPLANE_GITHUB_APP_E2E_HELPER_DIR must be an absolute disposable directory outside this repository.");

let chromium;
try {
  ({ chromium } = createRequire(resolve(helperDirectory, "package.json"))("playwright"));
} catch {
  throw new Error("playwright must be installed in KNOTPLANE_GITHUB_APP_E2E_HELPER_DIR only.");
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
  throw new Error(label + " timed out");
}

function stop(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.once("exit", () => { clearTimeout(timer); done(); });
    child.kill("SIGTERM");
  });
}

async function submitSetup(page, token, password) {
  await page.locator("#setup-form").waitFor({ state: "visible", timeout: 15_000 });
  await page.locator('#setup-form [name="token"]').fill(token);
  await page.locator('#setup-form [name="password"]').fill(password);
  await page.locator("#setup-form button").click();
}

async function verifyCallbackApi(page) {
  const invalidCallback = await page.evaluate(async () => {
    const response = await fetch("/api/v1/github-app/callback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: "", code: "" }),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  });
  assert.ok(invalidCallback.status >= 400 && invalidCallback.status < 500, "invalid GitHub App callback input must be rejected");
}

async function openOnboarding(page) {
  await page.evaluate(() => window.KnotplaneGitHubApp?.openOnboarding?.());
  await page.locator('[data-testid="github-app-later"]').waitFor({ state: "visible", timeout: 10_000 });
}

async function verifyManualValidation(page, outputDirectory) {
  await page.locator('[data-testid="github-app-existing"]').click();
  const form = page.locator('[data-testid="github-app-manual-form"]');
  await form.waitFor({ state: "visible", timeout: 10_000 });
  await page.screenshot({ path: resolve(outputDirectory, "github-setup-manual.png"), fullPage: true });
  await form.locator('[name="appId"]').fill("0");
  await form.locator('[name="privateKey"]').fill("not-a-key");
  await form.locator('[name="webhookSecret"]').fill("invalid-secret");
  await form.locator('[data-testid="github-app-manual-submit"]').click();
  const output = form.locator("output");
  await waitFor("manual GitHub App validation", () => output.evaluate((node) => node.classList.contains("is-error") && Boolean(node.textContent?.trim())));
  const message = (await output.innerText()).trim();
  assert.notEqual(message, "", "manual GitHub App validation must be visible");
  await page.locator("#github-app-dialog .github-app-close").click();
  await openOnboarding(page);
  await page.locator('[data-testid="github-app-existing"]').click();
  const reopened = page.locator('[data-testid="github-app-manual-form"]');
  await reopened.waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(await reopened.locator('[name="privateKey"]').inputValue(), "", "private key must be cleared when the manual dialog closes");
  assert.equal(await reopened.locator('[name="webhookSecret"]').inputValue(), "", "webhook secret must be cleared when the manual dialog closes");
  await page.locator("#github-app-dialog .github-app-close").click();
}

async function verifyCallbackRoute(page, origin) {
  await page.goto(origin + "/github-app/callback", { waitUntil: "networkidle" });
  const notice = page.locator("#github-app-callback-notice");
  await notice.waitFor({ state: "visible", timeout: 10_000 });
  assert.match(await notice.innerText(), /必要な情報|もう一度|GitHub/i, "callback validation notice must be visible");
  await page.goto(origin, { waitUntil: "networkidle" });
}

async function verifySuccessfulReturn(page, outputDirectory, origin) {
  const callbackBodies = [];
  let statusReads = 0;
  let repositoryReads = 0;
  const status = {
    configured: true,
    appId: 7913,
    slug: "knotplane-qa",
    publicUrl: origin,
    installUrl: "https://github.com/apps/knotplane-qa/installations/new",
    webhookUrl: `${origin}/api/v1/webhooks/github-app`,
  };
  const repositories = {
    repositories: [{
      repository: "knotplane/example-app",
      repositoryId: 4312,
      installationId: 8123,
      defaultBranch: "main",
      private: true,
    }],
  };
  await page.route(origin + "/api/v1/github-app/callback", async (route) => {
    callbackBodies.push(JSON.parse(route.request().postData() || "{}"));
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(status) });
  });
  await page.route(origin + "/api/v1/github-app", async (route) => {
    statusReads += 1;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(status) });
  });
  await page.route(origin + "/api/v1/github-app/repositories", async (route) => {
    repositoryReads += 1;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(repositories) });
  });

  await page.goto(`${origin}/github-app/callback?state=qa-state&code=qa-code`, { waitUntil: "networkidle" });
  await page.locator('[data-testid="github-app-install"]').waitFor({ state: "visible", timeout: 10_000 });
  await page.getByText("knotplane/example-app").waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(page.url(), origin + "/", "callback query parameters must be removed after return");
  assert.equal(callbackBodies.length, 1, "callback must be posted exactly once");
  assert.deepEqual(callbackBodies[0], { state: "qa-state", code: "qa-code" });
  assert.match(await page.locator('[data-testid="github-app-install"]').getAttribute("href"), /^https:\/\/github\.com\/apps\/knotplane-qa\/installations\/new$/);
  await page.screenshot({ path: resolve(outputDirectory, "github-setup-connected.png"), fullPage: true });

  await page.goto(origin + "/github-app/installed", { waitUntil: "networkidle" });
  await page.locator('[data-testid="github-app-install"]').waitFor({ state: "visible", timeout: 10_000 });
  await page.getByText("knotplane/example-app").waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(page.url(), origin + "/", "installed return must remove its route and query parameters");
  assert.ok(statusReads >= 2, "callback and installed returns must reopen GitHub App settings");
  assert.ok(repositoryReads >= 2, "callback and installed returns must refresh repositories");
}

async function verifyManifestApi(page, origin) {
  const invalid = await page.evaluate(async () => {
    const response = await fetch("/api/v1/github-app/manifest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "", publicUrl: location.origin }),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  });
  assert.ok(invalid.status >= 400 && invalid.status < 500, "invalid GitHub App manifest input must be rejected");
  await verifyCallbackApi(page);
  assert.equal((await page.evaluate(() => location.origin)), origin);
}

async function firstRunGitHubChoice(page, outputDirectory, password, origin, getManifestPost, getBrowserErrors) {
  await page.locator("#dashboard-view").waitFor({ state: "visible", timeout: 15_000 });
  const laterChoice = page.locator('[data-testid="github-app-later"]');
  await laterChoice.waitFor({ state: "visible", timeout: 15_000 });
  await mkdir(outputDirectory, { recursive: true });
  await page.screenshot({ path: resolve(outputDirectory, "github-setup.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: resolve(outputDirectory, "github-setup-mobile.png"), fullPage: true });

  await page.locator('[data-testid="github-app-create"]').click();
  const manifestForm = page.locator('[data-testid="github-app-manifest-form"]');
  await manifestForm.waitFor({ state: "visible", timeout: 10_000 });
  await manifestForm.locator('[name="name"]').fill("Knotplane QA");
  await manifestForm.locator('[data-testid="github-app-manifest-submit"]').click();
  try {
    await waitFor("GitHub App manifest form POST", () => Boolean(getManifestPost()), 10_000);
  } catch (error) {
    const output = await manifestForm.locator("output").innerText().catch(() => "");
    const browserErrors = getBrowserErrors?.() || [];
    throw new Error(`${error.message}; manifest form output: ${output || "(none)"}${browserErrors.length ? `; browser errors: ${browserErrors.join(" | ")}` : ""}`);
  }
  const manifestPost = getManifestPost();
  assert.equal(manifestPost.method, "POST");
  assert.match(manifestPost.url, /^https:\/\/github\.com\/(?:settings\/apps\/new|organizations\/[^/]+\/settings\/apps\/new)/);
  const formData = new URLSearchParams(manifestPost.postData || "");
  const manifest = JSON.parse(formData.get("manifest") || "null");
  assert.ok(manifest && typeof manifest === "object", "GitHub App form POST must include a JSON manifest");
  assert.equal(manifest.name, "Knotplane QA");
  assert.match(String(manifest.url || ""), /^http:\/\/localhost:\d+$/);
  assert.match(String(manifest.redirect_url || ""), /^http:\/\/localhost:\d+\/github-app\/callback$/);
  assert.match(String(manifest.hook_attributes?.url || ""), /^http:\/\/localhost:\d+\/api\/v1\/webhooks\/github-app$/);
  assert.equal(manifest.hook_attributes?.active, true);
  assert.ok(manifest.default_events?.includes("push"));
  assert.ok(manifest.default_events?.includes("pull_request"));
  assert.ok(manifest.default_permissions?.contents);
  assert.ok(manifest.default_permissions?.metadata);

  await page.goto(origin, { waitUntil: "networkidle" });
  await openOnboarding(page);
  await laterChoice.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#mobile-menu").click();
  await page.locator('[data-mobile-action="github"]').click();
  await page.locator('[data-testid="github-app-later"]').waitFor({ state: "visible", timeout: 10_000 });
  await page.locator('[data-testid="github-app-later"]').click();

  await openOnboarding(page);
  await verifyManualValidation(page, outputDirectory);
  await verifyManifestApi(page, origin);
  await verifyCallbackRoute(page, origin);
  await verifySuccessfulReturn(page, outputDirectory, origin);
  assert.equal((await page.locator("body").innerText()).includes(password), false);

}

let directory;
let control;
let browser;
try {
  const [port, sitesPort] = await Promise.all([freePort(), freePort()]);
  directory = await mkdtemp(resolve(tmpdir(), "knotplane-github-app-e2e-"));
  const origin = "http://localhost:" + port;
  const dataDirectory = resolve(directory, "data");
  control = spawn(process.execPath, ["src/control/main.ts"], {
    cwd: coreDirectory,
    stdio: "ignore",
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      DATA_DIR: dataDirectory,
      AGENT_SOCKET: resolve(directory, "agent.sock"),
      KNOTPLANE_SITES_PORT: String(sitesPort),
      KNOTPLANE_SITES_URL: "http://sites.localhost:" + sitesPort,
      KNOTPLANE_GITHUB_APP_PUBLIC_URL: origin,
    },
  });
  await waitFor("isolated Control plane", async () => (await fetch(origin + "/api/v1/session")).status === 200);
  const token = (await readFile(resolve(dataDirectory, "setup-token"), "utf8")).trim();
  const password = "github-app-e2e-" + Math.random().toString(36).slice(2) + "-long";
  const executablePath = process.env.KNOTPLANE_GITHUB_APP_E2E_EXECUTABLE ||
    process.env.KNOTPLANE_PASSKEY_E2E_EXECUTABLE;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const browserErrors = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  page.on("requestfailed", (request) => browserErrors.push(`${request.method()} ${request.url()} failed`));
  await page.route("https://api.github.com/**", (route) => route.abort());
  let manifestPost;
  await page.route("https://github.com/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && /^\/(?:settings\/apps\/new|organizations\/[^/]+\/settings\/apps\/new)$/.test(path)) {
      manifestPost = { url: request.url(), method: request.method(), postData: request.postData() };
      await route.fulfill({ status: 200, contentType: "text/html", body: "<h1>GitHub App request intercepted by local E2E</h1>" });
    } else {
      await route.abort();
    }
  });
  await page.goto(origin, { waitUntil: "networkidle" });
  await submitSetup(page, token, password);
  const outputDirectory = process.env.KNOTPLANE_GITHUB_APP_E2E_OUTPUT ||
    resolve(directory, "screenshots");
  await firstRunGitHubChoice(page, outputDirectory, password, origin, () => manifestPost, () => browserErrors);
  process.stdout.write("Knotplane GitHub App first-run browser E2E passed.\n");
} catch (error) {
  process.stderr.write("Knotplane GitHub App E2E failed: " +
    (error instanceof Error ? error.message.slice(0, 400) : "unknown error") + "\n");
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => undefined);
  await stop(control);
  if (directory) await rm(directory, { recursive: true, force: true });
}
