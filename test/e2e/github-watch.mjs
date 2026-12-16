#!/usr/bin/env node
/**
 * Opt-in browser proof for the per-service Git watch-path editor. It serves
 * the real dashboard assets with loopback-only metadata and never calls GitHub.
 *
 * KNOTPLANE_E2E=1 KNOTPLANE_E2E_GITHUB_WATCH=1 \
 * KNOTPLANE_E2E_HELPER_DIR=/absolute/path/to/playwright-parent \
 * node test/e2e/github-watch.mjs
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { access, mkdir, mkdtemp, readFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_E2E_HELPER_DIR;
const enabled = process.env.KNOTPLANE_E2E === "1" && process.env.KNOTPLANE_E2E_GITHUB_WATCH === "1";
if (!enabled) throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_GITHUB_WATCH=1.");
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

const publicDirectory = resolve(coreDirectory, "dist", "web");
const requestedOutputDirectory = process.env.KNOTPLANE_GITHUB_WATCH_E2E_OUTPUT;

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

function contentType(pathname) {
  return (
    {
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".svg": "image/svg+xml",
      ".html": "text/html; charset=utf-8",
    }[extname(pathname)] || "application/octet-stream"
  );
}

function fixture() {
  const environmentId = "environment-production";
  return {
    agentOnline: true,
    projects: [{ id: "project-watch", name: "Monorepo" }],
    environments: [{ id: environmentId, projectId: "project-watch", name: "production", protected: false }],
    services: [
      {
        id: "service-git",
        environmentId,
        projectId: "project-watch",
        name: "web",
        kind: "web",
        state: "running",
        desired: "running",
        port: 3000,
        domains: [],
        bindings: {},
        links: {},
        rpcBindings: {},
        git: { url: "https://github.com/example/monorepo.git", ref: "main" },
        variableNames: [],
      },
      {
        id: "service-unconnected",
        environmentId,
        projectId: "project-watch",
        name: "worker",
        kind: "bot",
        state: "running",
        desired: "running",
        domains: [],
        bindings: {},
        links: {},
        rpcBindings: {},
        git: { url: "https://github.com/example/monorepo.git", ref: "main" },
        variableNames: [],
      },
    ],
    resources: [],
    changes: [],
    activityEvents: [],
    backups: [],
    audit: [],
    groups: [],
    variables: [],
    mailDomains: [],
    extensions: [],
    platform: {},
    gitConnections: [
      {
        id: "connection-git",
        serviceId: "service-git",
        repository: "example/monorepo",
        repositoryId: 42,
        branch: "main",
        autoDeploy: true,
        previews: true,
        watchPaths: ["apps/web", "packages/shared"],
        lastStatus: "applied",
      },
    ],
  };
}

function json(response, body, status = 200) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function readRequest(request) {
  return new Promise((resolveBody, reject) => {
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
}

async function createFixtureServer() {
  await access(resolve(publicDirectory, "index.html"));
  const state = fixture();
  const requests = [];
  let rejectNextWatchSave = false;
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url || "/", "http://127.0.0.1").pathname;
    if (pathname === "/api/v1/session") return json(response, { initialized: true, authenticated: true });
    if (pathname === "/api/v1/state") return json(response, state);
    if (pathname === "/_fixture/reject-next-watch-save" && request.method === "POST") {
      rejectNextWatchSave = true;
      return json(response, { ok: true });
    }
    if (pathname === "/api/v1/git/connections/connection-git/watch-paths" && request.method === "POST") {
      let body;
      try {
        body = await readRequest(request);
      } catch {
        return json(response, { error: "invalid JSON" }, 400);
      }
      requests.push(body);
      if (rejectNextWatchSave) {
        rejectNextWatchSave = false;
        return json(response, { error: "一時的に保存できません" }, 503);
      }
      state.gitConnections[0] = { ...state.gitConnections[0], watchPaths: body.watchPaths };
      return json(response, state.gitConnections[0]);
    }
    const assetName = pathname === "/" || pathname === "/canvas" ? "index.html" : pathname.slice(1);
    const target = resolve(publicDirectory, assetName);
    if (!target.startsWith(`${publicDirectory}${sep}`) && target !== resolve(publicDirectory, "index.html")) {
      response.writeHead(404);
      return response.end();
    }
    try {
      const asset = await readFile(target);
      response.writeHead(200, { "content-type": contentType(target), "cache-control": "no-store" });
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
  return { server, origin: `http://127.0.0.1:${port}`, requests };
}

function close(server) {
  return new Promise((done) => server.close(() => done()));
}

async function openGitInspector(page, serviceId) {
  await page.locator(`.kp-node[data-id="${serviceId}"]`).click();
  await page.locator("#inspector").waitFor({ state: "visible", timeout: 10_000 });
  await page.locator('[data-inspector-tab="git"]').click();
}

async function run() {
  const { server, origin, requests } = await createFixtureServer();
  const outputDirectory =
    requestedOutputDirectory || (await mkdtemp(resolve(tmpdir(), "knotplane-github-watch-e2e-")));
  let browser;
  try {
    await mkdir(outputDirectory, { recursive: true });
    const executablePath = process.env.KNOTPLANE_GITHUB_APP_E2E_EXECUTABLE;
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.goto(`${origin}/canvas`, { waitUntil: "networkidle" });
    assert.match(page.url(), /\/canvas$/, "the fixture serves the routed Canvas entrypoint");
    await page.locator("#dashboard-view").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('.kp-node[data-id="service-git"]').waitFor({ state: "visible", timeout: 10_000 });

    await openGitInspector(page, "service-git");
    const settings = page.getByTestId("git-watch-settings");
    const input = page.getByTestId("git-watch-input");
    await settings.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await input.inputValue(), "apps/web\npackages/shared");
    assert.match(await settings.innerText(), /2個のパスの変更でpushデプロイします/);

    await input.fill("apps/web\npackages/ui\npackage-lock.json");
    await page.waitForTimeout(4_200);
    assert.equal(
      await input.inputValue(),
      "apps/web\npackages/ui\npackage-lock.json",
      "a poll must retain an in-progress watch-path draft",
    );
    await page.getByTestId("git-watch-save").click();
    await page.waitForFunction(() =>
      document
        .querySelector('[data-testid="git-watch-settings"]')
        ?.textContent?.includes("3個のパスの変更でpushデプロイします"),
    );
    assert.deepEqual(requests.at(-1), { watchPaths: ["apps/web", "packages/ui", "package-lock.json"] });
    assert.match(await settings.innerText(), /3個のパスの変更でpushデプロイします/);
    await page.screenshot({ path: resolve(outputDirectory, "github-watch-paths.png"), fullPage: true });

    await input.fill("../private");
    await page.getByTestId("git-watch-save").click();
    await page.getByTestId("git-watch-error").waitFor({ state: "visible", timeout: 10_000 });
    assert.match(await page.getByTestId("git-watch-error").innerText(), /相対パス/);
    assert.equal(
      await input.inputValue(),
      "../private",
      "client validation must not discard the entered path",
    );
    assert.equal(requests.length, 1, "invalid input must not reach the save endpoint");

    await input.fill("apps/temporary");
    await page.evaluate(() => fetch("/_fixture/reject-next-watch-save", { method: "POST" }));
    await page.getByTestId("git-watch-save").click();
    await page.waitForFunction(() =>
      document
        .querySelector('[data-testid="git-watch-error"]')
        ?.textContent?.includes("一時的に保存できません"),
    );
    assert.equal(await input.inputValue(), "apps/temporary", "an API error must retain the entered path");
    assert.equal(requests.length, 2);

    await page.getByTestId("git-watch-all").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="git-watch-input"]')?.value === "");
    assert.deepEqual(requests.at(-1), { watchPaths: [] }, "reset must intentionally save an empty path list");
    assert.match(await settings.innerText(), /すべての変更でpushデプロイします/);

    await openGitInspector(page, "service-unconnected");
    await page.getByTestId("git-watch-settings").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.getByTestId("git-watch-input").count(),
      0,
      "unconnected Git services must keep a non-mutating onboarding path",
    );
    assert.match(await page.getByTestId("git-watch-settings").innerText(), /GitHub連携を保存すると/);
    process.stdout.write(`Knotplane Git watch-path browser E2E passed. Screenshot: ${outputDirectory}\n`);
  } finally {
    await browser?.close().catch(() => undefined);
    await close(server);
  }
}

run().catch((error) => {
  process.stderr.write(
    `Knotplane Git watch-path E2E failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
