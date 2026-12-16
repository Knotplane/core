#!/usr/bin/env node
/**
 * Opt-in visual and interaction proof for the dashboard shell. It serves the
 * built React assets with a local metadata-only fixture. No Control store,
 * Docker socket, user data, or network account is used.
 *
 * Run the current UI:
 *   KNOTPLANE_E2E=1 KNOTPLANE_E2E_DASHBOARD_APPEARANCE=1 KNOTPLANE_E2E_HELPER_DIR=/absolute/path/to/playwright-parent node test/e2e/dashboard-appearance.mjs
 * Capture the preserved pre-redesign assets:
 *   KNOTPLANE_E2E=1 KNOTPLANE_E2E_DASHBOARD_APPEARANCE=1 KNOTPLANE_E2E_HELPER_DIR=/absolute/path/to/playwright-parent KNOTPLANE_DASHBOARD_APPEARANCE_BEFORE=1 KNOTPLANE_DASHBOARD_APPEARANCE_PUBLIC_DIR=/absolute/path/to/saved-public node test/e2e/dashboard-appearance.mjs
 * Inspect it manually on loopback until Ctrl-C:
 *   KNOTPLANE_E2E=1 KNOTPLANE_E2E_DASHBOARD_APPEARANCE=1 KNOTPLANE_E2E_HELPER_DIR=/absolute/path/to/playwright-parent KNOTPLANE_DASHBOARD_APPEARANCE_SERVE=1 node test/e2e/dashboard-appearance.mjs
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { access, mkdtemp, readFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_E2E_HELPER_DIR || process.env.KNOTPLANE_GITHUB_APP_E2E_HELPER_DIR || process.env.KNOTPLANE_PASSKEY_E2E_HELPER_DIR;
const enabled = process.env.KNOTPLANE_E2E === "1" && process.env.KNOTPLANE_E2E_DASHBOARD_APPEARANCE === "1";
if (!enabled) throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_DASHBOARD_APPEARANCE=1.");
if (!helperDirectory || !isAbsolute(helperDirectory) || !relative(coreDirectory, helperDirectory).startsWith(".."))
  throw new Error("KNOTPLANE_E2E_HELPER_DIR must be an absolute Playwright helper directory outside this repository.");

let chromium;
try { ({ chromium } = createRequire(resolve(helperDirectory, "package.json"))("playwright")); }
catch { throw new Error("playwright must be installed in KNOTPLANE_E2E_HELPER_DIR only."); }

const publicDirectory = resolve(process.env.KNOTPLANE_DASHBOARD_APPEARANCE_PUBLIC_DIR || resolve(coreDirectory, "dist/web"));
const requestedOutputDirectory = process.env.KNOTPLANE_DASHBOARD_APPEARANCE_OUTPUT;
const before = process.env.KNOTPLANE_DASHBOARD_APPEARANCE_BEFORE === "1";
const serveOnly = process.env.KNOTPLANE_DASHBOARD_APPEARANCE_SERVE === "1";
const expectNotice = process.env.KNOTPLANE_DASHBOARD_APPEARANCE_EXPECT_NOTICE !== "0" && !before;
const captureSlate = process.env.KNOTPLANE_DASHBOARD_APPEARANCE_SLATE !== "0" && !before;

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

function contentType(pathname) {
  return ({ ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".html": "text/html; charset=utf-8", ".woff2": "font/woff2" })[extname(pathname)] || "application/octet-stream";
}

function spaRoute(pathname) {
  return pathname === "/" || pathname === "/setup" || pathname === "/login" || pathname === "/canvas" ||
    /^\/platform\/[^/]+$/.test(pathname) || pathname === "/github-app/callback" || pathname === "/github-app/installed";
}

function fixture(withFailure = true) {
  const now = Date.now();
  const environmentId = "environment-production", stagingId = "environment-staging";
  const services = [
    { id: "service-web", environmentId, projectId: "project-northstar", name: "frontend", kind: "web", state: "running", desired: "running", domains: ["app.northstar.dev"], bindings: { API_URL: "service-api" }, links: { API: "api" }, rpcBindings: {}, image: "northstar/frontend:2026.12", variableNames: ["NEXT_PUBLIC_API_URL"] },
    { id: "service-api", environmentId, projectId: "project-northstar", name: "api", kind: "web", state: "running", desired: "running", port: 3000, domains: ["api.northstar.dev"], bindings: { DATABASE_URL: "resource-primary", CACHE_URL: "resource-cache" }, links: { WORKER: "worker" }, rpcBindings: {}, image: "northstar/api:2026.12", variableNames: ["LOG_LEVEL", "SENTRY_DSN"] },
    { id: "service-bot", environmentId, projectId: "project-northstar", name: "github-bot", kind: "bot", state: "running", desired: "running", domains: [], bindings: {}, links: { API: "api" }, rpcBindings: {}, git: { url: "https://github.com/northstar/automation", ref: "main" }, variableNames: ["GITHUB_APP_ID"] },
    { id: "service-worker", environmentId, projectId: "project-northstar", name: "worker", kind: "bot", state: "running", desired: "running", domains: [], bindings: { DATABASE_URL: "resource-primary" }, links: {}, rpcBindings: {}, image: "northstar/worker:2026.12", variableNames: [] },
    { id: "service-checkout", environmentId, projectId: "project-northstar", name: "checkout", kind: "web", state: withFailure ? "failed" : "running", desired: "running", port: 8080, domains: ["checkout.northstar.dev"], bindings: { DATABASE_URL: "resource-primary" }, links: {}, rpcBindings: {}, image: "northstar/checkout:2026.12", lastError: withFailure ? "Health check did not become ready" : null, variableNames: [] },
    { id: "service-docs", environmentId: stagingId, projectId: "project-northstar", name: "docs", kind: "web", state: "running", desired: "running", domains: ["staging.northstar.dev"], bindings: {}, links: {}, rpcBindings: {}, image: "northstar/docs:2026.12", variableNames: [] },
  ];
  return {
    agentOnline: true, localHttpsPort: 8443, sitesUrl: "https://sites.northstar.dev",
    projects: [{ id: "project-northstar", name: "Northstar" }],
    environments: [{ id: environmentId, projectId: "project-northstar", name: "production", protected: true }, { id: stagingId, projectId: "project-northstar", name: "staging", protected: false }],
    services,
    resources: [
      { id: "resource-primary", environmentId, name: "primary", type: "postgresql", state: "running", volumeName: "primary-volume", lastError: null },
      { id: "resource-cache", environmentId, name: "cache", type: "valkey", state: "running", volumeName: "cache-volume", lastError: null },
    ],
    activityEvents: [
      { id: "activity-api", environmentId, serviceId: "service-api", name: "api", kind: "reconcile", desired: "running", state: "succeeded", createdAt: now - 65_000, updatedAt: now - 42_000 },
      { id: "activity-web", environmentId, serviceId: "service-web", name: "frontend", kind: "reconcile", desired: "running", state: "succeeded", createdAt: now - 180_000, updatedAt: now - 160_000 },
      ...(withFailure ? [{ id: "activity-checkout", environmentId, serviceId: "service-checkout", name: "checkout", kind: "reconcile", desired: "running", state: "failed", createdAt: now - 320_000, updatedAt: now - 280_000 }] : []),
    ],
    changes: [], gitConnections: [], backups: [], audit: [], groups: [], variables: [], mailDomains: [], extensions: [], platform: {},
  };
}

async function createFixtureServer() {
  await access(resolve(publicDirectory, "index.html"));
  let withFailure = true;
  let stateFailure = false;
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url || "/", "http://127.0.0.1").pathname;
    if (pathname === "/api/v1/session") return json(response, { initialized: true, authenticated: true });
    if (pathname === "/api/v1/state") return stateFailure ? json(response, { error: "Control state fixture temporarily unavailable" }, 503) : json(response, fixture(withFailure));
    if (pathname === "/_fixture/clean") { withFailure = false; return json(response, { clean: true }); }
    if (pathname === "/_fixture/failure") { withFailure = true; return json(response, { failure: true }); }
    if (pathname === "/_fixture/state-error") { stateFailure = true; return json(response, { stateFailure: true }); }
    if (pathname === "/_fixture/state-ok") { stateFailure = false; return json(response, { stateFailure: false }); }
    const assetName = spaRoute(pathname) ? "index.html" : pathname.slice(1);
    const target = resolve(publicDirectory, assetName);
    if (!target.startsWith(`${publicDirectory}${sep}`) && target !== resolve(publicDirectory, "index.html")) return respond(response, 404);
    try { const asset = await readFile(target); response.writeHead(200, { "content-type": contentType(target), "cache-control": "no-store" }); response.end(asset); }
    catch { respond(response, 404); }
  });
  const port = await new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject); const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("Fixture server could not bind loopback"));
      resolvePort(address.port);
    });
  });
  return { server, origin: `http://127.0.0.1:${port}` };
}

function json(response, body, status = 200) { response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify(body)); }
function respond(response, status) { response.writeHead(status); response.end(); }
function close(server) { return new Promise((resolveClose) => server.close(() => resolveClose())); }

async function checkNoOverflow(page) {
  const dimensions = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight, viewport: window.innerWidth, viewportHeight: window.innerHeight }));
  assert.ok(dimensions.width <= dimensions.viewport + 1, `page has horizontal overflow (${dimensions.width}px over ${dimensions.viewport}px viewport)`);
  assert.ok(dimensions.height <= dimensions.viewportHeight + 1, `page has vertical overflow (${dimensions.height}px over ${dimensions.viewportHeight}px viewport)`);
}

async function expectVisible(page, selector, label) { await page.locator(selector).first().waitFor({ state: "visible", timeout: 10_000 }); }

async function expectOneVisible(page, selectors, label) {
  const count = await page.locator(selectors).evaluateAll((elements) => elements.filter((element) => {
    const style = getComputedStyle(element); const box = element.getBoundingClientRect();
    return style.visibility !== "hidden" && style.display !== "none" && box.width > 0 && box.height > 0;
  }).length);
  assert.equal(count, 1, `${label} must have exactly one visible control`);
}

async function expectReachable(page, selector, label) {
  const result = await page.locator(selector).evaluate((element) => {
    const box = element.getBoundingClientRect();
    if (box.width < 1 || box.height < 1 || box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight)
      return { reachable: false, box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom, viewportWidth: innerWidth, viewportHeight: innerHeight } };
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return { reachable: Boolean(top && (top === element || element.contains(top))), box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom, viewportWidth: innerWidth, viewportHeight: innerHeight } };
  });
  assert.ok(result.reachable, `${label} is clipped or covered: ${JSON.stringify(result.box)}`);
}

function quoteRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function verifyConnectionTrace(page, outputDirectory) {
  const groups = page.locator("#graph-lines g[data-source][data-target]");
  assert.equal(await groups.count(), 7, "fixture must render seven distinct connections");
  assert.equal(await page.locator(".kp-connection").count(), 7, "connections must be drawn without arrow overlays");
  assert.equal(await page.locator(".kp-connection-marker, .kp-connection-arrow").count(), 0, "canvas connections must not add directional arrows");

  const first = groups.first();
  const { source, target } = await first.evaluate((element) => ({ source: element.dataset.source, target: element.dataset.target }));
  assert.ok(source && target, "connection endpoints must be exposed for keyboard and screen-reader inspection");
  const sourceNode = page.locator(`.kp-node[data-id="${source}"]`);
  const targetNode = page.locator(`.kp-node[data-id="${target}"]`);
  const sourceName = (await sourceNode.locator("strong").innerText()).trim();
  const targetName = (await targetNode.locator("strong").innerText()).trim();

  await sourceNode.hover();
  await expectVisible(page, `.kp-node[data-id="${source}"].is-traced`, "traced source node after hover");
  await expectVisible(page, `.kp-node[data-id="${target}"].is-connected`, "connected target node after hover");
  assert.ok(
    await first.locator(".is-highlighted").count() || await first.getAttribute("class").then((value) => value?.includes("is-highlighted")),
    "hovering a node must highlight its connection",
  );
  assert.ok(
    await page.locator("#graph-lines g.is-dimmed").count() > 0,
    "hovering a node must dim unrelated connections",
  );
  if (outputDirectory) {
    await page.screenshot({ path: resolve(outputDirectory, "appearance-trace.png"), animations: "disabled" });
  }

  const primaryNode = page.locator('.kp-node[data-id="resource-primary"]');
  await primaryNode.hover();
  await expectVisible(page, '.kp-node[data-id="resource-primary"].is-traced', "traced primary resource after hover");
  assert.equal(await page.locator(".kp-node.is-connected").count(), 3, "primary resource must highlight its three connected services");
  assert.equal(await page.locator("#graph-lines g.is-highlighted").count(), 3, "primary resource must highlight its three connections");
  if (outputDirectory) {
    await page.screenshot({ path: resolve(outputDirectory, "appearance-primary-trace.png"), animations: "disabled" });
  }

  const hit = first.locator(".kp-connection-hit");
  const hitPoint = await hit.evaluate((element) => {
    const path = element;
    const length = path.getTotalLength();
    const point = path.getPointAtLength(length / 2);
    const matrix = path.getScreenCTM();
    if (!matrix) throw new Error("connection hit path has no screen transform");
    const screenPoint = new DOMPoint(point.x, point.y).matrixTransform(matrix);
    return { x: screenPoint.x, y: screenPoint.y };
  });
  await page.mouse.move(hitPoint.x, hitPoint.y);
  await expectVisible(page, ".kp-edge-details", "connection details on hover");
  const details = await page.locator(".kp-edge-details").innerText();
  assert.match(details, new RegExp(quoteRegExp(sourceName)), "connection details must name the source node");
  assert.match(details, new RegExp(quoteRegExp(targetName)), "connection details must name the target node");
  assert.match(details, /binding|link|rpc|接続/i, "connection details must identify the connection");
  if (outputDirectory) {
    await page.screenshot({ path: resolve(outputDirectory, "appearance-edge.png"), animations: "disabled" });
  }

  await page.mouse.move(4, 4);
  await page.locator(".kp-edge-details").waitFor({ state: "hidden", timeout: 2_000 });
  await hit.focus();
  await expectVisible(page, ".kp-edge-details", "connection details on keyboard focus");
  await page.locator(".knotplane-canvas").focus();
  await page.locator(".kp-edge-details").waitFor({ state: "hidden", timeout: 2_000 });

  await page.mouse.move(hitPoint.x, hitPoint.y);
  await page.mouse.click(hitPoint.x, hitPoint.y);
  await expectVisible(page, "#modal-content", "connection editor after edge click");
  assert.match(
    await page.locator("#modal-content").innerText(),
    new RegExp(quoteRegExp(sourceName)),
    "connection editor must identify the source service",
  );
  await page.locator("#modal-close").click();
  await page.locator("#modal-backdrop").waitFor({ state: "hidden", timeout: 2_000 });
  assert.equal(
    await page.locator(".kp-node.connection-target").count(),
    0,
    "closing an edge editor must clear its pending binding targets",
  );
  await targetNode.click();
  await expectVisible(page, "#inspector", "inspector after closing an edge editor");
  await page.locator("#close-inspector").click();

  await hit.focus();
  await page.keyboard.press("Enter");
  await expectVisible(page, "#modal-content", "connection editor before Escape");
  await page.keyboard.press("Escape");
  await page.locator("#modal-backdrop").waitFor({ state: "hidden", timeout: 2_000 });
  assert.equal(
    await page.locator(".kp-node.connection-target").count(),
    0,
    "Escape must clear a pending edge editor target",
  );
  await sourceNode.click();
  await expectVisible(page, "#inspector", "inspector after dismissing an edge editor with Escape");
  await page.locator("#close-inspector").click();
}

async function verifyConnectionEndpoints(page, label) {
  await page.mouse.move(4, 4);
  await page.locator(".knotplane-canvas").focus();
  const failures = await page.evaluate(() => {
    const canvasRect = document.querySelector(".knotplane-canvas")?.getBoundingClientRect();
    const cards = new Map([...document.querySelectorAll(".kp-node[data-id]")].map((node) => [node.dataset.id, node.getBoundingClientRect()]));
    const nearEdge = (point, rect) => {
      if (!rect) return false;
      const tolerance = 2;
      const insideX = point.x >= rect.left + 8 && point.x <= rect.right - 8;
      const insideY = point.y >= rect.top + 8 && point.y <= rect.bottom - 8;
      return (insideX && (Math.abs(point.y - rect.top) <= tolerance || Math.abs(point.y - rect.bottom) <= tolerance)) ||
        (insideY && (Math.abs(point.x - rect.left) <= tolerance || Math.abs(point.x - rect.right) <= tolerance));
    };
    return [...document.querySelectorAll("#graph-lines g[data-source][data-target]")].flatMap((group) => {
      const path = group.querySelector(".kp-connection");
      const matrix = path?.getScreenCTM();
      if (!path || !matrix) return [{ edge: `${group.dataset.source}->${group.dataset.target}`, side: "transform" }];
      const length = path.getTotalLength();
      const start = new DOMPoint(path.getPointAtLength(0).x, path.getPointAtLength(0).y).matrixTransform(matrix);
      const end = new DOMPoint(path.getPointAtLength(length).x, path.getPointAtLength(length).y).matrixTransform(matrix);
      const sampleCount = Math.max(2, Math.ceil(length / 12));
      const points = Array.from({ length: sampleCount }, (_, index) => {
        const point = path.getPointAtLength((length * index) / (sampleCount - 1));
        return new DOMPoint(point.x, point.y).matrixTransform(matrix);
      });
      const source = group.dataset.source;
      const target = group.dataset.target;
      const unrelatedCards = [...cards].filter(([id]) => id !== source && id !== target);
      const intersections = unrelatedCards
        .filter(([, rect]) => points.some((point) => point.x > rect.left + 2 && point.x < rect.right - 2 && point.y > rect.top + 2 && point.y < rect.bottom - 2))
        .map(([id]) => id);
      const outsideCanvas = canvasRect
        ? points.filter((point) => point.x < canvasRect.left || point.x > canvasRect.right || point.y < canvasRect.top || point.y > canvasRect.bottom)
        : points;
      return [
        nearEdge(start, cards.get(source)) ? null : { edge: `${source}->${target}`, side: "source", point: { x: start.x, y: start.y } },
        nearEdge(end, cards.get(target)) ? null : { edge: `${source}->${target}`, side: "target", point: { x: end.x, y: end.y } },
        ...intersections.map((id) => ({ edge: `${source}->${target}`, side: "card-intersection", card: id })),
        ...outsideCanvas.map((point) => ({ edge: `${source}->${target}`, side: "outside-canvas", point: { x: point.x, y: point.y } })),
      ].filter(Boolean);
    });
  });
  assert.deepEqual(failures, [], `${label} connection endpoints must meet the card edges: ${JSON.stringify(failures)}`);
}

async function verifyMobileOverview(page, { width, height, label, minimumNameSize, minimumStateSize, outputDirectory, fit = true }) {
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(260);
  if (fit) {
    await page.getByRole("button", { name: "全体を表示" }).click();
    await page.waitForTimeout(180);
  }
  await checkNoOverflow(page);
  await expectVisible(page, "#dashboard-view", `${label} dashboard`);
  assert.equal(await page.locator(".kp-node").count(), 7, `${label} must show every service and resource`);
  assert.equal(await page.locator(".kp-connection").count(), 7, `${label} must show every connection`);
  await verifyConnectionEndpoints(page, label);

  const geometry = await page.evaluate(() => {
    const canvas = document.querySelector(".knotplane-canvas")?.getBoundingClientRect();
    const cards = [...document.querySelectorAll(".kp-node")].map((node) => {
      const card = node.getBoundingClientRect();
      const widthScale = card.width / node.offsetWidth;
      const name = node.querySelector("strong");
      const state = node.querySelector(".kp-node-footer em");
      return {
        id: node.getAttribute("data-id"),
        contained: Boolean(canvas && card.left >= canvas.left && card.right <= canvas.right && card.top >= canvas.top && card.bottom <= canvas.bottom),
        nameSize: name ? Number.parseFloat(getComputedStyle(name).fontSize) * widthScale : 0,
        stateSize: state ? Number.parseFloat(getComputedStyle(state).fontSize) * widthScale : 0,
      };
    });
    const lines = [...document.querySelectorAll(".kp-connection")].map((line) => {
      const style = getComputedStyle(line);
      const matrix = line.getScreenCTM();
      const scale = Math.abs(matrix?.a || 1);
      return {
        dash: style.strokeDasharray,
        visible: style.display !== "none" && style.visibility !== "hidden" && Number.parseFloat(style.opacity) > 0,
        width: Number.parseFloat(style.strokeWidth) * (style.vectorEffect === "non-scaling-stroke" ? 1 : scale),
      };
    });
    return { cards, lines };
  });
  assert.ok(geometry.cards.every((card) => card.contained), `${label} must keep every card inside the Canvas: ${JSON.stringify(geometry.cards)}`);
  assert.ok(geometry.cards.every((card) => card.nameSize >= minimumNameSize), `${label} service names must be at least ${minimumNameSize}px after Canvas scaling: ${JSON.stringify(geometry.cards)}`);
  assert.ok(geometry.cards.every((card) => card.stateSize >= minimumStateSize), `${label} service states must be at least ${minimumStateSize}px after Canvas scaling: ${JSON.stringify(geometry.cards)}`);
  assert.equal(geometry.lines.length, 7, `${label} must expose every connection line`);
  assert.ok(geometry.lines.every((line) => line.visible), `${label} must keep every connection line visible: ${JSON.stringify(geometry.lines)}`);
  assert.ok(geometry.lines.every((line) => line.dash === "none"), `${label} connection lines must be solid: ${JSON.stringify(geometry.lines)}`);
  assert.ok(geometry.lines.every((line) => line.width >= 1.5), `${label} connection lines must remain at least 1.5px wide after Canvas scaling: ${JSON.stringify(geometry.lines)}`);
  await expectOneVisible(page, "#alerts-button, #mobile-alerts-button", `${label} notification`);
  for (const [selector, controlLabel] of [
    ["#mobile-alerts-button", `${label} notification`],
    ["#mobile-menu", `${label} menu`],
    ["#new-service-button", `${label} create`],
    [".kp-canvas-controls button[aria-label='全体を表示']", `${label} canvas fit`],
  ]) await expectReachable(page, selector, controlLabel);
  if (outputDirectory) await page.screenshot({ path: resolve(outputDirectory, `appearance-mobile-${width}.png`), animations: "disabled" });
}

async function verifyMobileTapTrace(page, outputDirectory) {
  const frontend = page.locator('.kp-node[data-id="service-web"]');
  const api = page.locator('.kp-node[data-id="service-api"]');
  const initial = await frontend.innerText();
  assert.doesNotMatch(initial, /app\.northstar\.dev/, "mobile cards must defer URLs until selected");

  await frontend.tap();
  await expectVisible(page, "#mobile-node-summary", "mobile selected-node summary");
  assert.match(await page.locator("#mobile-node-summary-title").innerText(), /frontend/);
  assert.match(await page.locator("#mobile-node-summary-meta").innerText(), /app\.northstar\.dev/);
  await expectVisible(page, '.kp-node[data-id="service-web"].is-traced', "tapped source node");
  await expectVisible(page, '.kp-node[data-id="service-api"].is-connected', "tapped source connection target");
  assert.equal(await page.locator("#graph-lines g.is-highlighted").count(), 1, "a tapped service must trace only its direct connection");
  const emphasis = await page.locator("#graph-lines g.is-highlighted .kp-connection").evaluate((line) => {
    const style = getComputedStyle(line);
    const matrix = line.getScreenCTM();
    const scale = Math.abs(matrix?.a || 1);
    return { dash: style.strokeDasharray, width: Number.parseFloat(style.strokeWidth) * (style.vectorEffect === "non-scaling-stroke" ? 1 : scale) };
  });
  assert.equal(emphasis.dash, "none", "a tapped service connection must remain solid");
  assert.ok(emphasis.width > 1.5, `a tapped service connection must be stronger than the normal map: ${JSON.stringify(emphasis)}`);
  if (outputDirectory) await page.screenshot({ path: resolve(outputDirectory, "appearance-mobile-selected.png"), animations: "disabled" });

  await api.tap();
  assert.match(await page.locator("#mobile-node-summary-title").innerText(), /^api$/);
  assert.ok(await page.locator("#graph-lines g.is-highlighted").count() >= 3, "tapping a different service must update its direct connections");

  await page.locator("#mobile-node-summary-dismiss").tap();
  await page.locator("#mobile-node-summary").waitFor({ state: "hidden", timeout: 2_000 });
  assert.equal(await page.locator("#graph-lines g.is-highlighted").count(), 0, "dismissing the summary must restore the full connection map");

  await frontend.tap();
  await page.locator("#mobile-node-details").tap();
  await expectVisible(page, "#inspector", "mobile selected-node inspector");
  await page.locator("#close-inspector").tap();

  await frontend.tap();
  const canvas = page.locator(".knotplane-canvas");
  const box = await canvas.boundingBox();
  assert.ok(box, "Canvas must have a tappable background");
  await page.touchscreen.tap(box.x + 12, box.y + 12);
  await page.locator("#mobile-node-summary").waitFor({ state: "hidden", timeout: 2_000 });
  assert.equal(await page.locator("#graph-lines g.is-highlighted").count(), 0, "tapping Canvas background must restore the full connection map");
  assert.equal(await page.locator(".kp-node.is-traced").count(), 0, "tapping Canvas background must clear the selected service");
}

async function run() {
  const { server, origin } = await createFixtureServer();
  let browser;
  let mobileContext;
  const outputDirectory = requestedOutputDirectory ? resolve(requestedOutputDirectory) : await mkdtemp(resolve(tmpdir(), "knotplane-dashboard-appearance-"));
  try {
    if (serveOnly) {
      process.stdout.write(`Knotplane dashboard appearance fixture: ${origin}\nPress Ctrl-C to stop.\n`);
      await new Promise((resolveStop) => process.once("SIGINT", resolveStop));
      return;
    }
    browser = await chromium.launch({ headless: true, executablePath: process.env.KNOTPLANE_GITHUB_APP_E2E_EXECUTABLE });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.goto(`${origin}/canvas`, { waitUntil: "networkidle" });
    await expectVisible(page, "#dashboard-view", "dashboard");
    await expectVisible(page, ".kp-node", "canvas nodes");
    if (!before) {
      await page.goto(`${origin}/platform/runtime`, { waitUntil: "networkidle" });
      await expectVisible(page, "#platform-drawer", "platform direct route drawer");
      assert.equal(new URL(page.url()).pathname, "/platform/runtime", "platform direct route URL");
      await page.goBack({ waitUntil: "networkidle" });
      await expectVisible(page, ".kp-node", "canvas after browser back");
      await page.locator("#platform-drawer").waitFor({ state: "hidden", timeout: 10_000 });
      assert.equal(await page.locator("#platform-drawer").isVisible(), false, "platform drawer must close after browser back");
      assert.equal(new URL(page.url()).pathname, "/canvas", "canvas browser-back URL");
      await page.goForward({ waitUntil: "networkidle" });
      await expectVisible(page, "#platform-drawer", "platform drawer after browser forward");
      assert.equal(new URL(page.url()).pathname, "/platform/runtime", "platform browser-forward URL");
    }
    await page.goto(`${origin}/canvas`, { waitUntil: "networkidle" });
    await expectVisible(page, ".kp-node", "canvas after direct-route return");
    if (before) {
      await page.screenshot({ path: resolve(outputDirectory, "appearance-before.png") });
      process.stdout.write(`Knotplane dashboard appearance before screenshot captured in ${outputDirectory}.\n`);
      return;
    }
    if (expectNotice) await expectVisible(page, "#dashboard-notice", "dashboard notice");
    await checkNoOverflow(page);
    await verifyConnectionTrace(page, outputDirectory);
    await verifyConnectionEndpoints(page, "desktop");
    await page.setViewportSize({ width: 930, height: 900 });
    await page.waitForTimeout(240);
    await page.getByRole("button", { name: "全体を表示" }).click();
    await page.waitForTimeout(180);
    await verifyConnectionEndpoints(page, "930px");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(240);
    await page.getByRole("button", { name: "全体を表示" }).click();
    await page.waitForTimeout(180);
    await expectOneVisible(page, "#alerts-button, #mobile-alerts-button", "desktop notification");
    for (const [selector, label] of [["#alerts-button", "desktop notification"], ["#new-service-button", "desktop create"], [".kp-canvas-controls button[aria-label='全体を表示']", "desktop canvas fit"]]) await expectReachable(page, selector, label);
    await page.screenshot({ path: resolve(outputDirectory, "appearance-desktop.png") });
    if (captureSlate) {
      const slate = await page.addStyleTag({ content: ":root{--kp-base:#101119!important;--kp-canvas:#11121b!important;--kp-panel:#161721!important;--kp-raised:#1c1d2a!important;--kp-line:#303242!important;--kp-border-hover:#494b61!important}" });
      await page.screenshot({ path: resolve(outputDirectory, "appearance-slate.png") });
      await slate.evaluate((node) => node.remove());
    }
    const zoom = page.locator(".kp-canvas-controls output"); const beforeZoom = await zoom.textContent();
    await page.getByRole("button", { name: "拡大" }).click();
    await page.waitForFunction((previous) => document.querySelector(".kp-canvas-zoom")?.textContent !== previous, beforeZoom, { timeout: 2_000 });
    await page.getByRole("button", { name: "全体を表示" }).click();
    await page.locator(".kp-node").first().click();
    await expectVisible(page, "#inspector", "selected node inspector");
    await page.locator("#close-inspector").click();
    if (expectNotice) {
      await page.getByTestId("dashboard-notice-open-alerts").click();
      await expectVisible(page, "#alerts-popover", "alert detail from the notice");
      await page.keyboard.press("Escape");
      await page.locator("#alerts-popover").waitFor({ state: "hidden", timeout: 10_000 });
      await page.getByTestId("dashboard-notice-dismiss").click();
      await page.waitForTimeout(4_200);
      assert.equal(await page.locator("#dashboard-notice").isVisible(), false, "dismissed notice must remain dismissed across the ordinary poll");
      await page.locator("#alerts-button").click();
      await expectVisible(page, "#alerts-popover", "alert detail after notice dismissal");
      assert.match(await page.locator("#alerts-popover").innerText(), /checkout|失敗/);
      await page.screenshot({ path: resolve(outputDirectory, "appearance-notices.png") });
      await page.keyboard.press("Escape");
      await page.locator("#alerts-popover").waitFor({ state: "hidden", timeout: 10_000 });
    }
    await page.locator("#activity-list button").first().click();
    await expectVisible(page, "#activity-detail", "activity detail");
    await page.getByRole("button", { name: "staging" }).click();
    await expectVisible(page, ".kp-node", "staging service after environment switch");
    assert.match(await page.locator("#environment-title").innerText(), /staging/);
    await page.getByRole("button", { name: "production" }).click();
    await page.evaluate(() => fetch("/_fixture/clean"));
    await page.waitForTimeout(4_200);
    assert.equal(await page.locator("#dashboard-notice").isVisible(), false, "healthy fixture must not display a notice");
    await page.screenshot({ path: resolve(outputDirectory, "appearance-clean.png") });
    await page.evaluate(() => fetch("/_fixture/failure"));
    await page.waitForTimeout(4_200);
    if (expectNotice) await expectVisible(page, "#dashboard-notice", "notice after a recovered issue recurs");
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.waitForTimeout(180);
    await page.getByRole("button", { name: "全体を表示" }).click();
    await page.waitForTimeout(180);
    await checkNoOverflow(page);
    await expectOneVisible(page, "#alerts-button, #mobile-alerts-button", "tablet notification");
    for (const [selector, label] of [["#alerts-button", "tablet notification"], ["#new-service-button", "tablet create"], [".kp-canvas-controls button[aria-label='全体を表示']", "tablet canvas fit"]]) await expectReachable(page, selector, label);
    assert.equal(await page.locator("#activity-panel").isVisible(), false, "tablet activity panel must be closed to preserve Canvas space");
    await page.screenshot({ path: resolve(outputDirectory, "appearance-tablet-notice.png") });
    mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      hasTouch: true,
    });
    const mobilePage = await mobileContext.newPage();
    await mobilePage.goto(`${origin}/canvas`, { waitUntil: "networkidle" });
    if (expectNotice) await expectVisible(mobilePage, "#dashboard-notice", "mobile dashboard notice");
    await verifyMobileOverview(mobilePage, {
      width: 390,
      height: 844,
      label: "390px",
      minimumNameSize: 13,
      minimumStateSize: 11,
      outputDirectory,
      fit: false,
    });
    await verifyMobileTapTrace(mobilePage, outputDirectory);
    await verifyMobileOverview(mobilePage, {
      width: 430,
      height: 932,
      label: "430px",
      minimumNameSize: 13,
      minimumStateSize: 11,
      outputDirectory,
    });
    await verifyMobileOverview(mobilePage, {
      width: 375,
      height: 667,
      label: "375px",
      minimumNameSize: 12,
      minimumStateSize: 10,
      outputDirectory,
    });
    await verifyMobileOverview(mobilePage, {
      width: 320,
      height: 720,
      label: "320px",
      minimumNameSize: 12,
      minimumStateSize: 10,
      outputDirectory,
    });
    if (expectNotice) {
      await mobilePage.getByTestId("dashboard-notice-dismiss").tap();
      await mobilePage.waitForTimeout(4_200);
    }
    await mobilePage.evaluate(() => fetch("/_fixture/clean"));
    await mobilePage.waitForTimeout(4_200);
    assert.equal(await mobilePage.locator("#mobile-alerts-count").isVisible(), false, "healthy state must clear the mobile notification badge");
    await mobilePage.evaluate(() => fetch("/_fixture/state-error"));
    await mobilePage.waitForTimeout(4_200);
    await expectVisible(mobilePage, "#dashboard-notice", "sync failure notice");
    await expectVisible(mobilePage, "#mobile-alerts-count", "sync failure mobile badge");
    assert.equal((await mobilePage.locator("#mobile-alerts-count").innerText()).trim(), "1", "sync failure must create exactly one alert");
    await mobilePage.screenshot({ path: resolve(outputDirectory, "appearance-sync-error-mobile.png") });
    await mobilePage.getByTestId("dashboard-notice-dismiss").tap();
    await mobilePage.waitForTimeout(4_200);
    assert.equal(await mobilePage.locator("#dashboard-notice").isVisible(), false, "dismissed sync failure notice must remain hidden across another failed poll");
    await mobilePage.locator("#mobile-alerts-button").tap();
    await expectVisible(mobilePage, "#alerts-popover", "sync failure details from the notification button");
    assert.match(await mobilePage.locator("#alerts-popover").innerText(), /Controlとの接続|temporarily unavailable/);
    await mobilePage.evaluate(() => fetch("/_fixture/state-ok"));
    await mobilePage.waitForTimeout(4_200);
    assert.equal(await mobilePage.locator("#dashboard-notice").isVisible(), false, "recovered sync state must not retain an error notice");
    assert.equal(await mobilePage.locator("#mobile-alerts-count").isVisible(), false, "recovered sync state must clear the mobile badge");
    assert.match(await mobilePage.locator("#alerts-popover").innerText(), /問題はありません/);
    process.stdout.write(`Knotplane dashboard appearance E2E passed. Screenshots: ${outputDirectory}\n`);
  } finally {
    await mobileContext?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await close(server);
  }
}

run().catch((error) => { process.stderr.write(`Knotplane dashboard appearance E2E failed: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
