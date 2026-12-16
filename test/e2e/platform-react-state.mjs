#!/usr/bin/env node
/**
 * Opt-in browser regression proof for Platform's concurrent lists and scoped
 * transient state. It serves only compiled local assets and fixture responses.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import net from "node:net";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_E2E_HELPER_DIR;
if (process.env.KNOTPLANE_E2E !== "1" || process.env.KNOTPLANE_E2E_PLATFORM_REACT_STATE !== "1")
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_PLATFORM_REACT_STATE=1.");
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

const assets = resolve(coreDirectory, "dist", "web");
const json = (response, value, status = 200) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
};
const contentType = (path) =>
  ({
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".svg": "image/svg+xml",
  })[extname(path)] || "application/octet-stream";
const body = (request) =>
  new Promise((done, reject) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      try {
        done(JSON.parse(raw || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
const freePort = () =>
  new Promise((done, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => (error ? reject(error) : done(address.port)));
    });
  });

const state = {
  agentOnline: true,
  projects: [{ id: "project-platform", name: "Platform fixture" }],
  environments: [{ id: "environment-platform", projectId: "project-platform", name: "production" }],
  services: [],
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

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", "http://127.0.0.1");
  if (url.pathname === "/api/v1/session") return json(response, { initialized: true, authenticated: true });
  if (url.pathname === "/api/v1/state") return json(response, state);
  if (url.pathname === "/api/v1/platform/groups/list")
    return json(response, {
      groups: [
        { id: "group-a", name: "Group A" },
        { id: "group-b", name: "Group B" },
      ],
    });
  if (url.pathname === "/api/v1/platform/queues/list" || url.pathname === "/api/v1/platform/cron/list") {
    const input = await body(request);
    const group = input.groupId || "environment";
    const domain = url.pathname.includes("queues") ? "queue" : "cron";
    const send = () =>
      json(response, {
        [domain === "queue" ? "queues" : "cron"]: [{ id: `${group}-${domain}`, name: `${group} ${domain}` }],
      });
    // The initial queue request resolves after Group A has loaded. A stale
    // response must not overwrite the current Group's list.
    if (group === "environment" && domain === "queue") return setTimeout(send, 220);
    return send();
  }
  const name =
    url.pathname === "/" || url.pathname.startsWith("/platform/") ? "index.html" : url.pathname.slice(1);
  const target = resolve(assets, name);
  if (!target.startsWith(`${assets}${sep}`) && target !== resolve(assets, "index.html")) {
    response.writeHead(404);
    return response.end();
  }
  try {
    const asset = await readFile(target);
    response.writeHead(200, { "content-type": contentType(target) });
    response.end(asset);
  } catch {
    if (!response.headersSent) {
      response.writeHead(404);
      response.end();
    }
  }
});

const port = await freePort();
await new Promise((done, reject) =>
  server.listen(port, "127.0.0.1", (error) => (error ? reject(error) : done())),
);
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  await page.goto(`http://127.0.0.1:${port}/platform/automation`, { waitUntil: "networkidle" });
  await page.locator("#platform-drawer").waitFor({ state: "visible" });
  const group = page.locator(".platform-group select");
  await group.selectOption("group-a");
  await page.locator(".platform-list strong").filter({ hasText: "group-a queue" }).waitFor();
  await page.locator(".platform-list strong").filter({ hasText: "group-a cron" }).waitFor();
  await page.getByRole("button", { name: "選択" }).click();
  await page.getByRole("button", { name: "送信" }).waitFor();

  await group.selectOption("group-b");
  await page.locator(".platform-list strong").filter({ hasText: "group-b queue" }).waitFor();
  await page.locator(".platform-list strong").filter({ hasText: "group-b cron" }).waitFor();
  await page.waitForTimeout(280);
  assert.equal(
    await page.locator(".platform-list strong").filter({ hasText: "environment queue" }).count(),
    0,
    "stale list must be ignored",
  );
  assert.equal(
    await page.locator(".platform-list strong").filter({ hasText: "group-a queue" }).count(),
    0,
    "old Group items must be cleared",
  );
  assert.equal(
    await page.getByRole("button", { name: "送信" }).count(),
    0,
    "selected Queue must not cross Group scope",
  );
  console.log("Knotplane Platform React state E2E passed.");
} finally {
  await browser?.close();
  await new Promise((done) => server.close(done));
}
