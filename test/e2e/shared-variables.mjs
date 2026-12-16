#!/usr/bin/env node
/** Opt-in browser proof for names-only shared Project/Environment variables. */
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
if (process.env.KNOTPLANE_E2E !== "1" || process.env.KNOTPLANE_E2E_SHARED_VARIABLES !== "1")
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_SHARED_VARIABLES=1.");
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
const outputDirectory = process.env.KNOTPLANE_SHARED_VARIABLES_E2E_OUTPUT;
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

function fixtureState() {
  return {
    agentOnline: true,
    projects: [{ id: "project-shared", name: "Variables sample" }],
    environments: [
      { id: "environment-production", projectId: "project-shared", name: "production", protected: true },
      { id: "environment-preview", projectId: "project-shared", name: "preview-pr-42", preview: true },
    ],
    services: [
      {
        id: "api",
        environmentId: "environment-production",
        projectId: "project-shared",
        name: "api",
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
    gitConnections: [],
  };
}

async function run() {
  const requests = [],
    names = new Map([
      ["projects/project-shared", ["PROJECT_FLAG"]],
      ["environments/environment-production", ["API_TOKEN"]],
      ["environments/environment-preview", []],
    ]);
  const versions = new Map([...names.keys()].map((key) => [key, "v1"]));
  let conflictOnce = true,
    delayNextGet = false,
    failNextGet = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1"),
      path = url.pathname;
    if (path === "/api/v1/session") return json(response, { initialized: true, authenticated: true });
    if (path === "/api/v1/state") return json(response, fixtureState());
    const match = path.match(/^\/api\/v1\/(projects|environments)\/([^/]+)\/variables$/);
    if (match) {
      const key = `${match[1]}/${decodeURIComponent(match[2])}`;
      if (request.method === "GET") {
        const send = () => {
          if (failNextGet) {
            failNextGet = false;
            return json(response, { error: "Shared variables are temporarily unavailable." }, 503);
          }
          return json(response, {
            names: [...(names.get(key) || [])].sort(),
            version: versions.get(key) || "v1",
          });
        };
        if (delayNextGet) {
          delayNextGet = false;
          return setTimeout(send, 180);
        }
        return send();
      }
      if (request.method === "POST") {
        const body = await readRequest(request);
        requests.push({ key, body });
        if (body.set?.CONFLICT_ONCE && conflictOnce) {
          conflictOnce = false;
          versions.set(key, "v2");
          return json(response, { error: "Shared variables have changed. Refresh and try again." }, 409);
        }
        if (body.set?.SLOW_CONFLICT_CLOSE)
          return setTimeout(
            () => json(response, { error: "Shared variables have changed. Refresh and try again." }, 409),
            180,
          );
        const apply = () => {
          const next = new Set(names.get(key) || []);
          Object.keys(body.set || {}).forEach((name) => next.add(name));
          (body.unset || []).forEach((name) => next.delete(name));
          names.set(key, [...next]);
          const version = `v${Number((versions.get(key) || "v1").slice(1)) + 1}`;
          versions.set(key, version);
          json(response, { names: [...next].sort(), version });
        };
        if (body.set?.SLOW_SCOPE || body.set?.SLOW_CLOSE) return setTimeout(apply, 180);
        return apply();
      }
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
  const destination =
    outputDirectory || (await mkdtemp(resolve(tmpdir(), "knotplane-shared-variables-e2e-")));
  let browser;
  try {
    await mkdir(destination, { recursive: true });
    const executablePath = process.env.KNOTPLANE_GITHUB_APP_E2E_EXECUTABLE;
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const desktop = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await desktop.goto(`http://127.0.0.1:${port}/canvas`, { waitUntil: "networkidle" });
    assert.match(desktop.url(), /\/canvas$/, "the fixture serves the routed Canvas entrypoint");
    await desktop.locator("#dashboard-view").waitFor({ state: "visible", timeout: 10_000 });
    await desktop.getByTestId("sync-environment-button").waitFor({ state: "visible" });
    await desktop.getByTestId("shared-variables-button").click();
    const form = desktop.locator("#shared-variable-form");
    await form.waitFor({ state: "visible" });
    await form.getByText("API_TOKEN", { exact: true }).waitFor();
    await form.locator('[name="name"]').fill("SERVICE_KEY");
    await form.locator('[name="value"]').fill("test-value-not-recorded");
    await form.getByRole("button", { name: "変更を保存" }).click();
    await form.getByText("SERVICE_KEY", { exact: true }).waitFor();
    assert.equal(
      await desktop
        .locator("body")
        .innerText()
        .then((text) => text.includes("test-value-not-recorded")),
      false,
      "a value must never be rendered after save",
    );
    await form.locator('[data-testid="shared-variable-scope"]').selectOption("project");
    await form.getByText("PROJECT_FLAG", { exact: true }).waitFor();
    await desktop.screenshot({ path: resolve(destination, "shared-variables-desktop.png"), fullPage: true });
    const mobile = await (
      await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true })
    ).newPage();
    await mobile.goto(`http://127.0.0.1:${port}/canvas`, { waitUntil: "networkidle" });
    await mobile.getByRole("button", { name: "メニュー" }).click();
    await mobile.locator('[data-mobile-action="variables"]').click();
    await mobile.locator("#shared-variable-form").waitFor({ state: "visible", timeout: 10_000 });
    await mobile.screenshot({ path: resolve(destination, "shared-variables-mobile.png"), fullPage: true });
    delayNextGet = true;
    await form.locator('[data-testid="shared-variable-scope"]').selectOption("environment");
    await form.locator('[data-testid="shared-variable-scope"]').selectOption("project");
    await form.getByText("PROJECT_FLAG", { exact: true }).waitFor();
    await desktop.waitForTimeout(240);
    assert.equal(
      await form.locator('[data-testid="shared-variable-scope"]').inputValue(),
      "project",
      "a late GET must not restore the old scope",
    );
    delayNextGet = true;
    await form.locator('[data-testid="shared-variable-scope"]').selectOption("environment");
    await desktop.locator("#modal-close").click();
    await desktop.waitForTimeout(240);
    assert.equal(
      await desktop.locator("#modal-backdrop").isHidden(),
      true,
      "a late GET must not reopen a closed editor",
    );
    failNextGet = true;
    await desktop.getByTestId("shared-variables-button").click();
    await form.waitFor({ state: "visible" });
    await form.getByText("Shared variables are temporarily unavailable.", { exact: true }).waitFor();
    assert.equal(
      await form.getByRole("button", { name: "変更を保存" }).isDisabled(),
      true,
      "a failed GET must keep shared-variable writes disabled",
    );
    await desktop.locator("#modal-close").click();
    await desktop.getByTestId("shared-variables-button").click();
    await form.waitFor({ state: "visible" });
    await form.getByText("SERVICE_KEY", { exact: true }).waitFor();
    await form.locator('[data-testid="shared-variable-scope"]').selectOption("environment");
    await form.locator('[name="name"]').fill("CONFLICT_ONCE");
    await form.locator('[name="value"]').fill("retry-value-not-recorded");
    await form.getByRole("button", { name: "変更を保存" }).click();
    await form.getByText(/ほかの変更がありました/).waitFor();
    await form.getByText("SERVICE_KEY", { exact: true }).waitFor();
    await form.locator('[name="name"]').fill("SLOW_SCOPE");
    await form.locator('[name="value"]').fill("scope-value-not-recorded");
    await form.getByRole("button", { name: "変更を保存" }).click();
    await form.locator('[data-testid="shared-variable-scope"]').selectOption("project");
    await form.getByText("PROJECT_FLAG", { exact: true }).waitFor();
    await desktop.waitForTimeout(240);
    assert.equal(
      await form.locator('[data-testid="shared-variable-scope"]').inputValue(),
      "project",
      "a late response must not restore the old scope",
    );
    await form.locator('[data-testid="shared-variable-scope"]').selectOption("environment");
    await form.locator('[name="name"]').fill("SLOW_CLOSE");
    await form.locator('[name="value"]').fill("close-value-not-recorded");
    await form.getByRole("button", { name: "変更を保存" }).click();
    await desktop.locator("#modal-close").click();
    await desktop.waitForTimeout(240);
    assert.equal(
      await desktop.locator("#modal-backdrop").isHidden(),
      true,
      "a late response must not reopen a closed editor",
    );
    await desktop.getByTestId("shared-variables-button").click();
    await form.waitFor({ state: "visible" });
    await form.locator('[name="name"]').fill("SLOW_CONFLICT_CLOSE");
    await form.locator('[name="value"]').fill("error-value-not-recorded");
    await form.getByRole("button", { name: "変更を保存" }).click();
    await desktop.locator("#modal-close").click();
    await desktop.waitForTimeout(240);
    assert.equal(
      await desktop.locator("#modal-backdrop").isHidden(),
      true,
      "a late failed POST must not reopen a closed editor",
    );
    assert.ok(
      requests.some((request) => request.key === "environments/environment-production"),
      "environment updates use their explicit environment scope",
    );
    assert.deepEqual(
      requests.map((request) => request.key).filter((key) => key === "projects/project-shared"),
      [],
      "scope switch never writes the project without an explicit save",
    );
    process.stdout.write(`Knotplane shared-variable browser E2E passed. Screenshot: ${destination}\n`);
  } finally {
    await browser?.close().catch(() => undefined);
    await new Promise((done) => server.close(() => done()));
  }
}
run().catch((error) => {
  process.stderr.write(
    `Knotplane shared-variable E2E failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
