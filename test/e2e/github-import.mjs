#!/usr/bin/env node
/**
 * Opt-in browser proof for importing an installed GitHub App repository as a
 * new service. GitHub and the import mutation are intercepted locally. The
 * test never registers an App or talks to a real repository.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory =
  process.env.KNOTPLANE_GITHUB_APP_E2E_HELPER_DIR || process.env.KNOTPLANE_PASSKEY_E2E_HELPER_DIR;
const enabled = process.env.KNOTPLANE_E2E === "1" && process.env.KNOTPLANE_E2E_GITHUB_IMPORT === "1";
if (!enabled) throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_GITHUB_IMPORT=1.");
if (
  !helperDirectory ||
  !isAbsolute(helperDirectory) ||
  !relative(coreDirectory, helperDirectory).startsWith("..")
)
  throw new Error(
    "KNOTPLANE_GITHUB_APP_E2E_HELPER_DIR must be an absolute disposable directory outside this repository.",
  );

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
      if (!address || typeof address === "string")
        return reject(new Error("Could not reserve a loopback port"));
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

async function main() {
  const [port, sitesPort] = await Promise.all([freePort(), freePort()]);
  const origin = `http://localhost:${port}`;
  const directory = await mkdtemp(resolve("/tmp", "knotplane-github-import-e2e-"));
  const outputDirectory =
    process.env.KNOTPLANE_GITHUB_IMPORT_E2E_OUTPUT ||
    "/Users/tah/.codex/visualizations/2026/12/12/01a26908-6ccb-7431-a805-3f4a458f7a5d";
  await mkdir(outputDirectory, { recursive: true });
  let control;
  let browser;
  try {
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
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${origin}/api/v1/session`)).status === 200) break;
      } catch {}
      await new Promise((done) => setTimeout(done, 100));
    }
    const token = (await readFile(resolve(dataDirectory, "setup-token"), "utf8")).trim();
    const password = `github-import-${Math.random().toString(36).slice(2)}-long`;
    const context = await chromium.launchPersistentContext(resolve(directory, "browser"), {
      headless: true,
      executablePath: process.env.KNOTPLANE_GITHUB_APP_E2E_EXECUTABLE,
      viewport: { width: 1280, height: 800 },
    });
    browser = context;
    const page = await context.newPage();
    const appStatus = {
      configured: true,
      appId: 7913,
      slug: "knotplane-qa",
      publicUrl: origin,
      installUrl: "https://github.com/apps/knotplane-qa/installations/new",
      webhookUrl: `${origin}/api/v1/webhooks/github-app`,
    };
    const repositories = {
      repositories: [
        {
          repository: "knotplane/import-demo",
          repositoryId: 4312,
          installationId: 8123,
          defaultBranch: "develop",
          private: true,
        },
        {
          repository: "knotplane/other",
          repositoryId: 4313,
          installationId: 8123,
          defaultBranch: "main",
          private: false,
        },
      ],
    };
    const importRequests = [];
    let repositoryFailure = false;
    let importFailuresRemaining = 2;
    await page.route(`${origin}/api/v1/github-app`, async (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(appStatus) }),
    );
    await page.route(`${origin}/api/v1/github-app/repositories`, async (route) => {
      if (repositoryFailure) {
        repositoryFailure = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "repository list unavailable" }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(repositories),
      });
    });
    await page.route(`${origin}/api/v1/github-app/import`, async (route) => {
      const body = JSON.parse(route.request().postData() || "{}");
      importRequests.push({ body, headers: route.request().headers() });
      if (importFailuresRemaining > 0) {
        importFailuresRemaining -= 1;
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ error: "temporary import failure" }),
        });
        return;
      }
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          change: { id: "change-import-e2e", status: "validated", specHash: "sha-import-e2e" },
          repository: "knotplane/import-demo",
          branch: body.branch || "develop",
          sha: "a".repeat(40),
          serviceId: "service-import-e2e",
        }),
      });
    });
    await page.route("https://github.com/**", (route) => route.abort());
    await page.goto(origin, { waitUntil: "networkidle" });
    await page.locator("#setup-form").waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('#setup-form [name="token"]').fill(token);
    await page.locator('#setup-form [name="password"]').fill(password);
    await page.locator("#setup-form button").click();
    await page.locator("#dashboard-view").waitFor({ state: "visible", timeout: 15_000 });
    const later = page.locator('[data-testid="github-app-later"]');
    await later.waitFor({ state: "visible", timeout: 10_000 });
    await later.click();
    const project = await page.evaluate(async () =>
      (
        await fetch("/api/v1/projects", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Import E2E" }),
        })
      ).json(),
    );
    const environment = await page.evaluate(
      async (projectId) =>
        (
          await fetch("/api/v1/environments", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ projectId, name: "development" }),
          })
        ).json(),
      project.id,
    );
    await page.reload({ waitUntil: "networkidle" });
    await page.locator("#dashboard-view").waitFor({ state: "visible", timeout: 15_000 });
    // Account loads the configured App during first-run onboarding. Exercise the
    // import retry specifically by failing the request that opens this dialog.
    repositoryFailure = true;
    await page.locator("#new-service-button").click();
    await page.getByRole("button", { name: /GitHub repository/i }).click();
    const importDialog = page.locator("#github-app-import");
    await importDialog.waitFor({ state: "visible", timeout: 10_000 });
    const retry = importDialog.locator('[data-testid="github-app-import-retry"]');
    await retry.waitFor({ state: "visible", timeout: 10_000 });
    await retry.click();
    await importDialog.waitFor({ state: "visible", timeout: 10_000 });
    const search = page.locator('[data-testid="github-app-import-search"]');
    if (await search.count()) await search.fill("import-demo");
    const repo = page.locator('[data-testid="github-app-import-repository"]').first();
    await repo.waitFor({ state: "visible", timeout: 10_000 });
    await page.screenshot({ path: resolve(outputDirectory, "github-import.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: resolve(outputDirectory, "github-import-mobile.png"), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await repo.click();
    const form = importDialog.locator('[data-testid="github-app-import-form"]');
    await form.waitFor({ state: "visible", timeout: 10_000 });
    const name = form.locator('[name="name"]');
    if (await name.count()) assert.equal(await name.inputValue(), "import-demo");
    const branch = form.locator('[name="branch"]');
    if (await branch.count()) assert.equal(await branch.inputValue(), "develop");
    await page.screenshot({ path: resolve(outputDirectory, "github-import-config.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: resolve(outputDirectory, "github-import-config-mobile.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    const submit = form.locator('[data-testid="github-app-import-submit"]').last();
    const initialBox = await submit.boundingBox();
    assert.ok(
      initialBox && initialBox.y < 800,
      "import submit button must be visible in the initial desktop viewport",
    );
    await submit.click();
    const output = form.locator('[data-testid="github-app-import-output"]');
    await waitFor("GitHub App import error", () =>
      output.evaluate((node) => node.classList.contains("is-error")),
    );
    assert.match(await output.innerText(), /temporary import failure/);
    assert.equal(importRequests.length, 1);
    const importKey = importRequests[0].headers["idempotency-key"];
    assert.match(importKey || "", /^.+$/);
    await submit.click();
    await waitFor("GitHub App import request", () => importRequests.length === 2);
    assert.equal(
      importRequests[1].headers["idempotency-key"],
      importKey,
      "retry must retain the form idempotency key",
    );
    await waitFor("GitHub App import retry error", () =>
      output.evaluate((node) => node.classList.contains("is-error")),
    );
    await branch.fill("release");
    await submit.click();
    await waitFor("GitHub App import changed request", () => importRequests.length === 3);
    assert.notEqual(
      importRequests[2].headers["idempotency-key"],
      importKey,
      "a changed import declaration must use a distinct idempotency key",
    );
    assert.equal(importRequests[2].body.environmentId, environment.id);
    assert.equal(importRequests[2].body.repositoryId, 4312);
    assert.equal(importRequests[2].body.installationId, 8123);
    assert.equal(importRequests[2].body.branch, "release");
    assert.equal(importRequests[2].body.kind, "web");
    assert.equal(importRequests[2].body.autoDeploy, true);
    assert.equal(importRequests[2].body.previews, true);
    await page.locator("body").waitFor({ state: "visible" });
    process.stdout.write("Knotplane GitHub App import browser E2E passed.\n");
  } finally {
    await browser?.close().catch(() => {});
    await stop(control);
    await rm(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(
    `Knotplane GitHub App import E2E failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
