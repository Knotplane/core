#!/usr/bin/env node
/** Opt-in browser proof for selecting a subset during Environment sync. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const publicDirectory = resolve(coreDirectory, "dist", "web");
const helperDirectory = process.env.KNOTPLANE_E2E_HELPER_DIR;
const enabled = process.env.KNOTPLANE_E2E === "1" && process.env.KNOTPLANE_E2E_SELECTIVE_SYNC === "1";
if (!enabled) throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_SELECTIVE_SYNC=1.");
if (
  !helperDirectory ||
  !isAbsolute(helperDirectory) ||
  !relative(coreDirectory, helperDirectory).startsWith("..")
)
  throw new Error(
    "KNOTPLANE_E2E_HELPER_DIR must be an absolute Playwright helper directory outside this repository.",
  );
let chromium;
try {
  ({ chromium } = createRequire(resolve(helperDirectory, "package.json"))("playwright"));
} catch {
  throw new Error("playwright must be installed in KNOTPLANE_E2E_HELPER_DIR only.");
}
const outputDirectory = process.env.KNOTPLANE_SELECTIVE_SYNC_E2E_OUTPUT;
const contentType = (path) =>
  ({
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".html": "text/html; charset=utf-8",
  })[extname(path)] || "application/octet-stream";
const json = (response, body, status = 200) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
};
const readRequest = (request) =>
  new Promise((resolveBody, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      try {
        resolveBody(JSON.parse(body || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });

function state() {
  const projectId = "project-sync",
    production = "environment-production",
    staging = "environment-staging",
    development = "environment-development";
  return {
    agentOnline: true,
    projects: [{ id: projectId, name: "Sync sample" }],
    environments: [
      { id: production, projectId, name: "production", protected: true },
      { id: staging, projectId, name: "staging" },
      { id: development, projectId, name: "development" },
    ],
    services: [
      {
        id: "production-web",
        environmentId: production,
        projectId,
        name: "web",
        kind: "web",
        state: "running",
        desired: "running",
        port: 3000,
        domains: [],
        bindings: {},
        links: {},
        rpcBindings: {},
        variableNames: [],
      },
      {
        id: "staging-api",
        environmentId: staging,
        projectId,
        name: "api",
        kind: "web",
        state: "running",
        desired: "running",
        port: 3000,
        domains: [],
        bindings: {},
        links: {},
        rpcBindings: {},
        variableNames: ["TOKEN"],
      },
      {
        id: "staging-worker",
        environmentId: staging,
        projectId,
        name: "worker",
        kind: "bot",
        state: "running",
        desired: "running",
        domains: [],
        bindings: {},
        links: {},
        rpcBindings: {},
        variableNames: [],
      },
      {
        id: "development-web",
        environmentId: development,
        projectId,
        name: "web",
        kind: "web",
        state: "running",
        desired: "running",
        port: 3000,
        domains: [],
        bindings: {},
        links: {},
        rpcBindings: {},
        variableNames: [],
      },
    ],
    resources: [
      {
        id: "staging-db",
        environmentId: staging,
        projectId,
        name: "db",
        type: "postgresql",
        state: "ready",
        lastError: null,
      },
      {
        id: "development-cache",
        environmentId: development,
        projectId,
        name: "cache",
        type: "valkey",
        state: "ready",
        lastError: null,
      },
    ],
    changes: [],
    activityEvents: [],
    backups: [],
    audit: [],
    groups: [],
    variables: [],
    mailDomains: [],
    extensions: [],
    platform: {},
    gitConnections: [],
  };
}

async function run() {
  const requests = [],
    fixture = state();
  const server = createServer(async (request, response) => {
    const path = new URL(request.url || "/", "http://127.0.0.1").pathname;
    if (path === "/api/v1/session") return json(response, { initialized: true, authenticated: true });
    if (path === "/api/v1/state") return json(response, fixture);
    if ((path === "/api/v1/changes/sync" || path === "/api/v1/changes") && request.method === "POST") {
      requests.push({ path, body: await readRequest(request) });
      return json(response, {
        id: "change",
        environmentId: "environment-production",
        status: "awaiting_approval",
        baseRevision: "base",
        specHash: "hash",
        expiresAt: 1,
        items: [],
      });
    }
    const name = path === "/" || path === "/canvas" ? "index.html" : path.slice(1),
      target = resolve(publicDirectory, name);
    if (!target.startsWith(`${publicDirectory}${sep}`) && target !== resolve(publicDirectory, "index.html")) {
      response.writeHead(404);
      return response.end();
    }
    try {
      const asset = await readFile(target);
      response.writeHead(200, { "content-type": contentType(target) });
      response.end(asset);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  const port = await new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string")
        return reject(new Error("Fixture server could not bind loopback"));
      resolvePort(address.port);
    });
  });
  const destination = outputDirectory || (await mkdtemp(resolve(tmpdir(), "knotplane-selective-sync-e2e-")));
  let browser;
  try {
    await mkdir(destination, { recursive: true });
    const executablePath = process.env.KNOTPLANE_GITHUB_APP_E2E_EXECUTABLE;
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.goto(`http://127.0.0.1:${port}/canvas`, { waitUntil: "networkidle" });
    assert.match(page.url(), /\/canvas$/, "the fixture serves the routed Canvas entrypoint");
    await page.locator("#dashboard-view").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('.kp-node[data-id="production-web"]').waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("sync-environment-button").click();
    const form = page.locator("#sync-form");
    await form.locator('input[name="scope"][value="selected"]').check();
    await form.getByRole("button", { name: "変更を作成" }).click();
    await page.locator("#sync-error").waitFor({ state: "visible" });
    assert.match(await page.locator("#sync-error").innerText(), /少なくとも1つ/);
    assert.equal(requests.length, 0, "blank selection must never become a full sync");
    await form.locator('input[name="services"][value="api"]').check();
    await form.getByRole("button", { name: "選択をクリア" }).first().click();
    assert.equal(await form.locator('input[name="services"][value="api"]').isChecked(), false);
    await form.locator('input[name="services"][value="api"]').check();
    await form.locator('input[name="resources"][value="db"]').check();
    await form.locator('select[name="sourceEnvironmentId"]').selectOption("environment-development");
    assert.equal(
      await form.locator('input[name="services"][value="web"]').isChecked(),
      false,
      "source changes reset selections",
    );
    await form.locator('select[name="sourceEnvironmentId"]').selectOption("environment-staging");
    await form.locator('input[name="services"][value="api"]').check();
    await form.locator('input[name="resources"][value="db"]').check();
    await page.screenshot({ path: resolve(destination, "selective-sync.png"), fullPage: true });
    await form.getByRole("button", { name: "変更を作成" }).click();
    assert.deepEqual(requests.at(-1), {
      path: "/api/v1/changes/sync",
      body: {
        environmentId: "environment-production",
        sourceEnvironmentId: "environment-staging",
        selection: { services: ["api"], resources: ["db"] },
      },
    });
    assert.equal(
      requests.some((request) => request.path === "/api/v1/changes"),
      false,
      "selected sync must use the dedicated endpoint",
    );
    const mobile = await (
      await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true })
    ).newPage();
    await mobile.goto(`http://127.0.0.1:${port}/canvas`, { waitUntil: "networkidle" });
    await mobile.getByRole("button", { name: "メニュー" }).click();
    await mobile.locator('[data-mobile-action="sync"]').click();
    await mobile.locator("#sync-form").waitFor({ state: "visible", timeout: 10_000 });
    await mobile.screenshot({ path: resolve(destination, "selective-sync-mobile.png"), fullPage: true });
    process.stdout.write(`Knotplane selected sync browser E2E passed. Screenshot: ${destination}\n`);
  } finally {
    await browser?.close().catch(() => undefined);
    await new Promise((done) => server.close(() => done()));
  }
}
run().catch((error) => {
  process.stderr.write(
    `Knotplane selected sync E2E failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
