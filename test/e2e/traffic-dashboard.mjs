#!/usr/bin/env node
/**
 * Opt-in browser proof for the owner-only ingress traffic dashboard. The
 * fixture returns anonymous aggregates only and exercises state changes that
 * must never mix one service's response into another service's view.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
if (process.env.KNOTPLANE_E2E !== "1" || process.env.KNOTPLANE_E2E_TRAFFIC_DASHBOARD !== "1") {
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_TRAFFIC_DASHBOARD=1.");
}
const outputDirectory = process.env.KNOTPLANE_TRAFFIC_DASHBOARD_E2E_OUTPUT;
if (outputDirectory && (!isAbsolute(outputDirectory) || !relative(coreDirectory, outputDirectory).startsWith(".."))) {
  throw new Error("KNOTPLANE_TRAFFIC_DASHBOARD_E2E_OUTPUT must be an absolute directory outside this repository.");
}
const executablePath = process.env.KNOTPLANE_E2E_EXECUTABLE;
if (!executablePath || !isAbsolute(executablePath)) {
  throw new Error("Set KNOTPLANE_E2E_EXECUTABLE to an absolute Chromium or Chrome binary.");
}
const { chromium } = createRequire(resolve(coreDirectory, "package.json"))("playwright-core");
const assets = resolve(coreDirectory, "dist", "web");
const json = (response, value, status = 200) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
};
const freePort = () => new Promise((done, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    server.close((error) => error ? reject(error) : done(address.port));
  });
});
const contentType = (path) => ({
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".html": "text/html; charset=utf-8",
})[extname(path)] || "application/octet-stream";

const project = { id: "project-a", name: "Project A" };
const environment = { id: "environment-a", projectId: project.id, name: "production", preview: false, closedAt: null };
const publicApi = { id: "11111111-1111-4111-8111-111111111111", projectId: project.id, environmentId: environment.id, name: "Public API", kind: "web", domains: ["api.example.test"], state: "running" };
const publicSite = { id: "22222222-2222-4222-8222-222222222222", projectId: project.id, environmentId: environment.id, name: "Public site", kind: "web", domains: ["www.example.test"], state: "running" };
const worker = { id: "33333333-3333-4333-8333-333333333333", projectId: project.id, environmentId: environment.id, name: "Worker", kind: "job", domains: [], state: "running" };
const now = Date.UTC(2026, 11, 17, 12, 0);
const buckets = [
  { minute: now - 59 * 60_000, requests: 8, status2xx: 7, status3xx: 0, status4xx: 1, status5xx: 0, responses403: 1, responses429: 0, bytes: 1_024, durationMs: 400 },
  { minute: now - 35 * 60_000, requests: 100, status2xx: 80, status3xx: 0, status4xx: 20, status5xx: 0, responses403: 20, responses429: 0, bytes: 8_192, durationMs: 5_000 },
  { minute: now - 2 * 60_000, requests: 12, status2xx: 10, status3xx: 0, status4xx: 0, status5xx: 2, responses403: 0, responses429: 0, bytes: 2_048, durationMs: 1_200 },
];
const events = Array.from({ length: 21 }, (_, index) => ({
  minute: now - (index + 1) * 60_000,
  kind: index % 2 ? "many_403" : "request_spike",
  count: index % 2 ? 20 : 100,
}));
function traffic(serviceId, minutes) {
  const until = now + 60_000;
  const from = until - minutes * 60_000;
  if (serviceId === publicSite.id) {
    return { serviceId, from, until, lastCollectedAt: now - 90_000, state: "unavailable", buckets: [buckets[0]], events: [] };
  }
  if (minutes === 1440) {
    return { serviceId, from, until, lastCollectedAt: null, state: "waiting", buckets: [], events: [] };
  }
  return { serviceId, from, until, lastCollectedAt: now, state: "ok", buckets, events };
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", "http://127.0.0.1");
  if (url.pathname === "/api/v1/session") return json(response, { initialized: true, authenticated: true });
  if (url.pathname === "/api/v1/state") return json(response, { agentOnline: true, projects: [project], environments: [environment], services: [publicApi, publicSite, worker], resources: [], changes: [], activityEvents: [] });
  if (url.pathname === "/api/v1/platform/groups/list") return json(response, { groups: [] });
  if (url.pathname === "/api/v1/observability/metrics") return response.end("");
  if (url.pathname === "/api/v1/observability/audit") return json(response, { events: [] });
  if (url.pathname === `/api/v1/projects/${project.id}/status-page`) return json(response, { title: project.name, environmentId: null, serviceIds: [], published: false, publicPath: null, environments: [] });
  if (url.pathname === "/api/v1/observability/traffic") {
    const serviceId = url.searchParams.get("serviceId") || "";
    const minutes = Number(url.searchParams.get("minutes"));
    return json(response, traffic(serviceId, minutes === 1440 ? 1440 : 60));
  }
  const file = url.pathname === "/" || url.pathname.startsWith("/platform/") ? "index.html" : url.pathname.slice(1);
  const target = resolve(assets, file);
  if (!target.startsWith(`${assets}${sep}`) && target !== resolve(assets, "index.html")) {
    response.writeHead(404); return response.end();
  }
  try {
    const asset = await readFile(target);
    response.writeHead(200, { "content-type": contentType(target) });
    response.end(asset);
  } catch {
    response.writeHead(404); response.end();
  }
});

const port = await freePort();
await new Promise((done, reject) => server.listen(port, "127.0.0.1", (error) => error ? reject(error) : done()));
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1500 } });
  await page.goto(`http://127.0.0.1:${port}/platform/observability`, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "アクセス解析" }).waitFor();
  const trafficCard = page.locator(".platform-traffic-card").first();
  assert.deepEqual(
    await trafficCard.getByLabel("サービス").locator("option").allTextContents(),
    ["Public API", "Public site"],
    "only public web services are selectable",
  );
  assert.equal(await trafficCard.locator(".platform-traffic-chart span").count(), 48, "chart keeps equal-width intervals across the selected period");
  assert.equal(await trafficCard.locator(".extension-bars.platform-traffic-chart").count(), 1, "traffic graph uses the shared bar chart component");
  assert.ok(await trafficCard.locator(".platform-traffic-chart span.empty").count() > 0, "zero-traffic intervals remain visible");
  assert.equal(await page.locator(".platform-traffic-events li").count(), 20, "events are bounded in the DOM");
  assert.deepEqual(await trafficCard.locator(".platform-traffic-values dd").allTextContents(), ["120", "11.0 KB", "55 ms", "21件"]);
  assert.equal(await trafficCard.locator(".platform-traffic-values").evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length), 4, "desktop traffic values use four equal columns");
  assert.equal(await trafficCard.locator(".platform-traffic-statuses").evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length), 4, "desktop status values use four equal columns");
  const selectedButtonStyle = await trafficCard.locator(".platform-traffic-period button.active").evaluate((element) => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, color: style.color, fontSize: style.fontSize };
  });
  const activeNavStyle = await page.locator(".platform-drawer nav button.active").evaluate((element) => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, color: style.color, fontSize: style.fontSize };
  });
  assert.deepEqual(selectedButtonStyle, activeNavStyle, "period selection shares the active navigation appearance");
  await trafficCard.scrollIntoViewIfNeeded();
  if (outputDirectory) {
    await mkdir(outputDirectory, { recursive: true });
    await trafficCard.screenshot({ path: resolve(outputDirectory, "traffic-dashboard-desktop.png") });
  }
  await trafficCard.getByText("24時間", { exact: true }).click();
  await trafficCard.getByText("収集を開始しました。最初の集計が利用できるまで待機中です。").waitFor();
  await trafficCard.getByText("1時間", { exact: true }).click();
  await trafficCard.locator(".platform-traffic-values dd").filter({ hasText: "120" }).first().waitFor();
  await trafficCard.getByLabel("サービス").selectOption(publicSite.id);
  await trafficCard.getByText("収集は停止しています。最終取得").waitFor();
  assert.deepEqual(await trafficCard.locator(".platform-traffic-values dd").allTextContents(), ["8", "1.0 KB", "50 ms", "0件"]);
  assert.equal(await page.locator(".platform-traffic-events li").count(), 0, "a service switch clears the previous service's events");
  await trafficCard.getByLabel("サービス").selectOption(publicApi.id);
  await trafficCard.locator(".platform-traffic-values dd").filter({ hasText: "120" }).first().waitFor();
  assert.equal(await page.locator(".platform-traffic-events li").count(), 20, "a service switch restores only the selected service's events");
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mobile.goto(`http://127.0.0.1:${port}/platform/observability`, { waitUntil: "networkidle" });
  await mobile.getByRole("heading", { name: "アクセス解析" }).waitFor();
  const mobileTrafficCard = mobile.locator(".platform-traffic-card").first();
  await mobileTrafficCard.scrollIntoViewIfNeeded();
  assert.equal(await mobileTrafficCard.evaluate((element) => element.scrollWidth <= element.clientWidth), true, "traffic card does not overflow horizontally on mobile");
  assert.equal(await mobileTrafficCard.locator(".platform-traffic-values").evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length), 2, "mobile traffic values use two columns");
  assert.equal(await mobileTrafficCard.locator(".platform-traffic-statuses").evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length), 2, "mobile status values use two columns");
  assert.equal(await mobileTrafficCard.locator(".platform-traffic-period button").evaluateAll((buttons) => buttons.every((button) => button.scrollHeight <= button.clientHeight)), true, "mobile period labels do not wrap");
  const mobileControlRows = await mobileTrafficCard.locator(".platform-traffic-controls").evaluate((element) => {
    const select = element.querySelector("select")?.getBoundingClientRect();
    const period = element.querySelector(".platform-traffic-period")?.getBoundingClientRect();
    const retry = element.querySelector(".quiet")?.getBoundingClientRect();
    return select && period && retry ? { selectBottom: select.bottom, periodTop: period.top, periodBottom: period.bottom, retryTop: retry.top, retryBottom: retry.bottom } : null;
  });
  assert.ok(mobileControlRows && mobileControlRows.periodTop > mobileControlRows.selectBottom, "mobile service selection occupies the first row");
  assert.ok(mobileControlRows && mobileControlRows.periodTop < mobileControlRows.retryBottom && mobileControlRows.retryTop < mobileControlRows.periodBottom, "mobile period controls and reload share the second row");
  assert.equal(await mobileTrafficCard.locator(".platform-traffic-chart span").count(), 48, "mobile retains the complete time series");
  if (outputDirectory) await mobileTrafficCard.screenshot({ path: resolve(outputDirectory, "traffic-dashboard-mobile.png") });
  console.log("Knotplane traffic dashboard UI E2E passed.");
} finally {
  await browser?.close();
  await new Promise((done) => server.close(done));
}
