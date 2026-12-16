#!/usr/bin/env node
/**
 * Opt-in browser proof for the first local Control journey. It runs a real
 * Control with fresh temporary state only. No Agent, GitHub App, Docker host,
 * or external service is contacted.
 *
 * Run after `npm run build:web`:
 *   KNOTPLANE_E2E=1 KNOTPLANE_E2E_CONSOLE_JOURNEY=1 \
 *   KNOTPLANE_E2E_HELPER_DIR=/absolute/disposable/playwright-helper \
 *   node test/e2e/console-journey.mjs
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
const enabled = process.env.KNOTPLANE_E2E === "1" && process.env.KNOTPLANE_E2E_CONSOLE_JOURNEY === "1";

if (!enabled)
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_CONSOLE_JOURNEY=1.");
if (!helperDirectory || !isAbsolute(helperDirectory) || !relative(coreDirectory, helperDirectory).startsWith(".."))
  throw new Error("KNOTPLANE_E2E_HELPER_DIR must be an absolute disposable Playwright directory outside this repository.");
await access(resolve(coreDirectory, "dist", "web", "index.html"));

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
      if (!address || typeof address === "string") return reject(new Error("Could not reserve a loopback port"));
      server.close((error) => (error ? reject(error) : resolvePort(address.port)));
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

function stop(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.kill("SIGTERM");
  });
}

async function visible(page, selector, label = selector) {
  await page.locator(selector).waitFor({ state: "visible", timeout: 15_000 });
  return page.locator(selector);
}

async function submitModal(page, { title, fill, submit }) {
  const modal = await visible(page, "#modal");
  await modal.getByRole("heading", { name: title }).waitFor({ state: "visible", timeout: 10_000 });
  await fill(modal);
  await submit(modal);
  await modal.waitFor({ state: "hidden", timeout: 15_000 });
}

async function runJourney(page, token, password) {
  await visible(page, "#setup-form", "initial setup form");
  await page.locator('#setup-form [name="token"]').fill(token);
  await page.locator('#setup-form [name="password"]').fill(password);
  await page.locator("#setup-form button").click();
  await visible(page, "#dashboard-view", "dashboard after setup");

  const later = page.getByTestId("github-app-later");
  await later.waitFor({ state: "visible", timeout: 10_000 });
  await later.click();
  await later.waitFor({ state: "hidden", timeout: 10_000 });

  // The empty canvas opens project creation first.
  await page.locator("#new-service-button").click();
  await submitModal(page, {
    title: "プロジェクトを作成",
    fill: (modal) => modal.locator('input[name="name"]').fill("Journey E2E"),
    submit: (modal) => modal.getByRole("button", { name: "プロジェクトを作成" }).click(),
  });
  await page.getByRole("button", { name: "＋ 作成" }).first().waitFor({ state: "visible", timeout: 10_000 });

  // A project without environments opens the environment form.
  await page.locator("#new-service-button").click();
  await submitModal(page, {
    title: "環境を作成",
    fill: async (modal) => {
      await modal.locator('input[name="name"]').fill("production");
      await modal.locator('input[name="protected"]').check();
    },
    submit: (modal) => modal.getByRole("button", { name: "環境を作成" }).click(),
  });
  await page.getByRole("button", { name: "production" }).waitFor({ state: "visible", timeout: 10_000 });
  await expectEnvironment(page, "production", "保護された環境");

  // A repository choice remains useful before GitHub App setup. It can open
  // setup, or move into the manual Git-source service form without a network
  // account and without leaving a hidden dialog behind.
  await page.locator("#new-service-button").click();
  await page.locator('[data-create="git"]').click();
  const importDialog = await visible(page, "#github-app-import", "unconfigured GitHub repository dialog");
  await importDialog.getByTestId("github-app-import-connect").click();
  const settings = await visible(page, "#github-app-dialog", "GitHub App settings");
  await settings.getByRole("button", { name: "GitHub Appを作成" }).waitFor({ state: "visible", timeout: 10_000 });
  await settings.getByRole("button", { name: "閉じる" }).click();
  await settings.waitFor({ state: "hidden", timeout: 10_000 });

  await page.locator("#new-service-button").click();
  await page.locator('[data-create="git"]').click();
  const retryImportDialog = await visible(page, "#github-app-import", "unconfigured GitHub repository dialog after close");
  await retryImportDialog.getByTestId("github-app-import-manual").click();
  const manualGit = await visible(page, "#modal", "manual Git service form");
  await manualGit.locator("#service-form select[name=source]").waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(await manualGit.locator("#service-form select[name=source]").inputValue(), "git");
  await manualGit.locator('#service-form input[name="gitUrl"]').waitFor({ state: "visible", timeout: 10_000 });
  await manualGit.getByRole("button", { name: "閉じる" }).click();
  await manualGit.waitFor({ state: "hidden", timeout: 10_000 });
  await visible(page, "#dashboard-view", "Canvas after closing manual Git form");

  // Protected environments stage the resource change rather than creating it.
  await page.locator("#new-service-button").click();
  await page.locator('[data-create="valkey"]').click();
  await submitModal(page, {
    title: "リソースを追加",
    fill: (modal) => modal.locator('input[name="name"]').fill("cache"),
    submit: (modal) => modal.getByRole("button", { name: "リソースを追加" }).click(),
  });
  const changes = await visible(page, '[aria-label="未適用の変更"]', "protected change drawer");
  assert.match(await changes.innerText(), /create cache/, "the staged change must identify the Valkey resource");
  await changes.getByRole("button", { name: "承認" }).waitFor({ state: "visible", timeout: 10_000 });
  await changes.getByRole("button", { name: "却下" }).click();
  await changes.waitFor({ state: "hidden", timeout: 15_000 });
  assert.equal(await page.getByText("cache", { exact: true }).count(), 0, "rejecting a protected change must not create its resource");

  // Create a second non-protected environment from the real UI and switch both ways.
  await page.getByTitle("環境を追加").click();
  await submitModal(page, {
    title: "環境を作成",
    fill: (modal) => modal.locator('input[name="name"]').fill("staging"),
    submit: (modal) => modal.getByRole("button", { name: "環境を作成" }).click(),
  });
  await page.getByRole("button", { name: "staging" }).waitFor({ state: "visible", timeout: 10_000 });
  await expectEnvironment(page, "staging", "プライベートネットワーク");
  await page.getByRole("button", { name: "production" }).click();
  await expectEnvironment(page, "production", "保護された環境");
  await page.getByRole("button", { name: "staging" }).click();
  await expectEnvironment(page, "staging", "プライベートネットワーク");

  // The global shortcut and Escape maintain the create palette's expected lifecycle.
  await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
  await visible(page, "#modal", "create palette opened by keyboard");
  await page.keyboard.press("Escape");
  await page.locator("#modal").waitFor({ state: "hidden", timeout: 10_000 });

  // Route-backed operations return to Canvas through the drawer's close action.
  await page.locator("[data-p-open]").click();
  await visible(page, "#platform-drawer", "operations drawer");
  assert.match(new URL(page.url()).pathname, /^\/platform\/overview$/);
  await page.locator("#platform-drawer").getByRole("button", { name: "閉じる" }).click();
  await page.locator("#platform-drawer").waitFor({ state: "hidden", timeout: 10_000 });
  assert.equal(new URL(page.url()).pathname, "/canvas");

  const pageText = await page.locator("body").innerText();
  assert.equal(pageText.includes(password), false, "the test password must never appear in the Control UI");
}

async function expectEnvironment(page, name, note) {
  await page.getByRole("button", { name }).waitFor({ state: "visible", timeout: 10_000 });
  await waitFor(`${name} environment selection`, async () => {
    const title = await page.locator("#environment-title").innerText();
    const detail = await page.locator("#environment-note").innerText();
    return title.trim() === name && detail.includes(note);
  });
}

let directory;
let control;
let browser;
try {
  const [port, sitesPort] = await Promise.all([freePort(), freePort()]);
  const origin = `http://localhost:${port}`;
  directory = await mkdtemp(resolve(tmpdir(), "knotplane-console-journey-e2e-"));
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
      KNOTPLANE_SITES_URL: `http://sites.localhost:${sitesPort}`,
    },
  });
  await waitFor("isolated Control plane", async () => (await fetch(`${origin}/api/v1/session`)).status === 200);
  const token = (await readFile(resolve(dataDirectory, "setup-token"), "utf8")).trim();
  const password = `console-journey-${Math.random().toString(36).slice(2)}-long`;
  browser = await chromium.launch({ headless: true, ...(process.env.KNOTPLANE_E2E_EXECUTABLE ? { executablePath: process.env.KNOTPLANE_E2E_EXECUTABLE } : {}) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(origin, { waitUntil: "networkidle" });
  await runJourney(page, token, password);
  process.stdout.write("Knotplane first-console browser E2E passed.\n");
} catch (error) {
  process.stderr.write(`Knotplane first-console E2E failed: ${error instanceof Error ? error.message.slice(0, 300) : "unknown error"}\n`);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => undefined);
  await stop(control);
  if (directory) await rm(directory, { recursive: true, force: true });
}
