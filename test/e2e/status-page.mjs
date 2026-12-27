#!/usr/bin/env node
/**
 * Opt-in browser regression proof for project-scoped status page settings.
 * It serves compiled local assets and a deliberately small, in-memory Control
 * fixture. The fixture delays one project update to prove a previous project's
 * response cannot overwrite the newly selected project's settings.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { contrastRatio, opaqueTextPair } from "./ui-contrast.mjs";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_E2E_HELPER_DIR;
if (process.env.KNOTPLANE_E2E !== "1" || process.env.KNOTPLANE_E2E_STATUS_PAGE !== "1") {
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_STATUS_PAGE=1.");
}
if (helperDirectory && (!isAbsolute(helperDirectory) || !relative(coreDirectory, helperDirectory).startsWith(".."))) {
  throw new Error("KNOTPLANE_E2E_HELPER_DIR must be an absolute Playwright helper directory outside this repository.");
}
const outputDirectory = process.env.KNOTPLANE_STATUS_PAGE_E2E_OUTPUT;
if (outputDirectory && (!isAbsolute(outputDirectory) || !relative(coreDirectory, outputDirectory).startsWith(".."))) {
  throw new Error("KNOTPLANE_STATUS_PAGE_E2E_OUTPUT must be an absolute directory outside this repository.");
}

let chromium;
let executablePath = process.env.KNOTPLANE_E2E_CHROMIUM_EXECUTABLE;
if (helperDirectory) {
  try {
    ({ chromium } = createRequire(resolve(helperDirectory, "package.json"))("playwright"));
  } catch {
    throw new Error("playwright must be installed in KNOTPLANE_E2E_HELPER_DIR.");
  }
} else {
  ({ chromium } = createRequire(resolve(coreDirectory, "package.json"))("playwright-core"));
  executablePath ||= process.env.KNOTPLANE_E2E_EXECUTABLE;
  if (!executablePath || !isAbsolute(executablePath)) {
    throw new Error("Set KNOTPLANE_E2E_EXECUTABLE to an absolute Chromium or Chrome binary when no Playwright helper is configured.");
  }
}

const { statusHtml } = await import(resolve(coreDirectory, "src/status/public.ts"));
const assets = resolve(coreDirectory, "dist", "web");
const contentType = (path) => ({
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
})[extname(path)] || "application/octet-stream";
const json = (response, value, status = 200) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
};
const requestBody = (request) => new Promise((done, reject) => {
  let raw = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => { raw += chunk; });
  request.on("end", () => {
    try { done(JSON.parse(raw || "{}")); } catch (error) { reject(error); }
  });
  request.on("error", reject);
});
const freePort = () => new Promise((done, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    server.close((error) => error ? reject(error) : done(address.port));
  });
});

const projects = [
  { id: "project-a", name: "Project A" },
  { id: "project-b", name: "Project B" },
];
const environments = [
  { id: "environment-a", projectId: "project-a", name: "production", preview: false, closedAt: null },
  { id: "environment-b", projectId: "project-b", name: "production", preview: false, closedAt: null },
];
const services = [
  { id: "service-a-api", environmentId: "environment-a", name: "Public API", state: "running" },
  { id: "service-a-worker", environmentId: "environment-a", name: "Worker", state: "pending" },
  { id: "service-b-api", environmentId: "environment-b", name: "Project B API", state: "running" },
];
const pages = new Map(projects.map((project) => [project.id, {
  title: project.name,
  environmentId: null,
  serviceIds: [],
  displayNames: {},
  published: false,
  publicPath: null,
}]));
let updateCount = 0;
let rejectRetryTitleOnce = true;

function pageConfig(projectId) {
  const page = pages.get(projectId);
  return {
    ...page,
    environments: environments
      .filter((environment) => environment.projectId === projectId && !environment.preview && !environment.closedAt)
      .map((environment) => ({
        id: environment.id,
        name: environment.name,
        services: services.filter((service) => service.environmentId === environment.id),
      })),
  };
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", "http://127.0.0.1");
  if (url.pathname === "/api/v1/session") return json(response, { initialized: true, authenticated: true });
  if (url.pathname === "/api/v1/state") {
    return json(response, { agentOnline: true, projects, environments, services, resources: [], changes: [], activityEvents: [] });
  }
  if (url.pathname === "/api/v1/observability/metrics") return response.end("");
  if (url.pathname === "/api/v1/observability/audit?limit=30") return json(response, { events: [] });
  if (url.pathname === "/api/v1/platform/groups/list") return json(response, { groups: [] });
  const api = /^\/api\/v1\/projects\/(project-[ab])\/status-page$/.exec(url.pathname);
  if (api && request.method === "GET") return json(response, pageConfig(api[1]));
  if (api && request.method === "PUT") {
    updateCount += 1;
    const input = await requestBody(request);
    if (api[1] === "project-a" && input.title === "保存を再試行する" && rejectRetryTitleOnce) {
      rejectRetryTitleOnce = false;
      return setTimeout(() => json(response, { error: "一時的な保存エラー" }, 500), 250);
    }
    const publicId = api[1] === "project-a" ? "a".repeat(32) : "b".repeat(32);
    const next = {
      title: String(input.title || "").trim(),
      environmentId: input.environmentId ?? null,
      serviceIds: Array.isArray(input.serviceIds) ? input.serviceIds : [],
      displayNames: Object.fromEntries(
        Object.entries(input.displayNames && typeof input.displayNames === "object" ? input.displayNames : {})
          .filter(([serviceId, name]) => Array.isArray(input.serviceIds) && input.serviceIds.includes(serviceId) && typeof name === "string" && name.trim().length > 0)
          .map(([serviceId, name]) => [serviceId, name.trim()]),
      ),
      published: input.published === true,
      publicPath: input.published === true ? `/status/${publicId}` : null,
    };
    pages.set(api[1], next);
    const send = () => json(response, pageConfig(api[1]));
    // A user can switch projects while an earlier update remains in flight.
    return api[1] === "project-a" ? setTimeout(send, 250) : send();
  }
  const publicMatch = /^\/status\/([ab]{32})$/.exec(url.pathname);
  if (publicMatch) {
    const projectId = publicMatch[1][0] === "a" ? "project-a" : "project-b";
    const page = pages.get(projectId);
    if (!page.published) {
      response.writeHead(404); return response.end();
    }
    const selected = services.filter((service) => page.serviceIds.includes(service.id));
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return response.end(statusHtml({ version: 1, title: page.title, generatedAt: Date.UTC(2026, 11, 17, 12, 30), services: selected.map(({ id, name, state }) => ({ name: page.displayNames[id] || name, state })) }));
  }
  const file = url.pathname === "/" || url.pathname.startsWith("/platform/") ? "index.html" : url.pathname.slice(1);
  const target = resolve(assets, file);
  if (!target.startsWith(`${assets}${sep}`) && target !== resolve(assets, "index.html")) {
    response.writeHead(404); return response.end();
  }
  try {
    const asset = await (await import("node:fs/promises")).readFile(target);
    response.writeHead(200, { "content-type": contentType(target) });
    response.end(asset);
  } catch {
    response.writeHead(404); response.end();
  }
});

const port = await freePort();
await new Promise((done, reject) => server.listen(port, "127.0.0.1", (error) => error ? reject(error) : done()));
const origin = `http://127.0.0.1:${port}`;
let browser;
try {
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 1500 } });
  await desktop.goto(`${origin}/platform/observability`, { waitUntil: "networkidle" });
  await desktop.getByRole("heading", { name: "公開ステータスページ" }).waitFor();
  await desktop.getByText("履歴の公開範囲").waitFor();
  const title = desktop.getByLabel("ページ名");
  await title.fill("   ");
  await desktop.getByText("ページ名は1〜100文字にしてください。").waitFor();
  assert.equal(await desktop.getByRole("button", { name: "非公開で保存" }).isDisabled(), true, "a whitespace-only title must not be saved");
  assert.equal(updateCount, 0, "client validation must prevent the whitespace-only request");
  await title.fill("Project A");
  await desktop.getByLabel("公開する環境").selectOption("environment-a");
  await desktop.getByRole("checkbox", { name: /Public API/ }).check();
  await desktop.getByLabel("Public API の公開表示名").fill("決済");
  await desktop.getByRole("checkbox", { name: /Public API/ }).uncheck();
  await desktop.getByRole("checkbox", { name: /Public API/ }).check();
  assert.equal(await desktop.getByLabel("Public API の公開表示名").inputValue(), "決済", "display names must survive deselecting and reselecting a service");
  for (const [label, locator] of [
    ["settings heading", desktop.locator(".status-page-card h3")],
    ["publish action", desktop.getByRole("button", { name: "この内容で公開" })],
  ]) {
    const pair = await opaqueTextPair(locator);
    assert.ok(contrastRatio(pair.foreground, pair.background) >= 4.5, `${label} must meet normal-text contrast`);
  }
  await desktop.getByRole("button", { name: "この内容で公開" }).click();
  const link = desktop.locator('a[href^="/status/"]');
  await link.waitFor();
  const publicPath = await link.getAttribute("href");
  assert.equal(publicPath, `/status/${"a".repeat(32)}`);
  if (outputDirectory) {
    await mkdir(outputDirectory, { recursive: true });
    await desktop.locator(".status-page-card").screenshot({ path: resolve(outputDirectory, "status-settings-desktop.png") });
  }
  await desktop.goto(`${origin}${publicPath}`, { waitUntil: "networkidle" });
  await desktop.getByRole("heading", { name: "Project A" }).waitFor();
  assert.equal(await desktop.getByText("決済").count(), 1);
  assert.equal(await desktop.getByText("Public API").count(), 0, "the public alias must replace the internal service name");
  assert.equal(await desktop.getByText("Worker").count(), 0, "unselected services must not be shown publicly");
  if (outputDirectory) {
    await mkdir(outputDirectory, { recursive: true });
    await desktop.screenshot({ path: resolve(outputDirectory, "status-page-desktop.png"), fullPage: true });
  }

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mobile.goto(`${origin}${publicPath}`, { waitUntil: "networkidle" });
  await mobile.getByRole("heading", { name: "Project A" }).waitFor();
  if (outputDirectory) await mobile.screenshot({ path: resolve(outputDirectory, "status-page-mobile.png"), fullPage: true });
  await mobile.goto(`${origin}/platform/observability`, { waitUntil: "networkidle" });
  await mobile.getByRole("heading", { name: "公開ステータスページ" }).waitFor();
  await mobile.getByLabel("Public API の公開表示名").waitFor();
  await mobile.getByRole("checkbox", { name: /Worker/ }).check();
  await mobile.getByRole("checkbox", { name: /Public API/ }).uncheck();
  await mobile.getByRole("button", { name: "公開内容を更新" }).click();
  const mobileScopeConfirmation = mobile.getByRole("dialog", { name: "公開範囲を変更しますか" });
  await mobileScopeConfirmation.getByText("公開対象から外したサービスの障害・復旧履歴が削除されます。").waitFor();
  const mobileDialogBox = await mobileScopeConfirmation.boundingBox();
  assert.ok(mobileDialogBox && mobileDialogBox.x >= 0 && mobileDialogBox.x + mobileDialogBox.width <= 390, "mobile confirmation must stay within the viewport");
  const mobileSize = await mobile.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: innerWidth }));
  assert.ok(mobileSize.document <= mobileSize.viewport + 1, `mobile confirmation must not overflow horizontally: ${mobileSize.document}/${mobileSize.viewport}`);
  if (outputDirectory) {
    await mkdir(outputDirectory, { recursive: true });
    await mobileScopeConfirmation.screenshot({ path: resolve(outputDirectory, "status-scope-confirmation-mobile.png") });
  }
  await mobileScopeConfirmation.getByRole("button", { name: "キャンセル" }).click();
  assert.equal(await mobile.getByRole("checkbox", { name: /Worker/ }).isChecked(), true, "cancelling on mobile keeps the local selection for review");
  if (outputDirectory) {
    await mobile.locator(".status-page-card").screenshot({ path: resolve(outputDirectory, "status-settings-mobile.png") });
  }

  await desktop.goto(`${origin}/platform/observability`, { waitUntil: "networkidle" });
  await desktop.getByRole("heading", { name: "公開ステータスページ" }).waitFor();
  await desktop.getByLabel("Public API の公開表示名").waitFor();
  assert.equal(await desktop.getByLabel("Public API の公開表示名").inputValue(), "決済", "saved display name must survive a reload");
  await desktop.getByLabel("ページ名").fill("保存を再試行する");
  const savesBeforeFailure = updateCount;
  await desktop.getByRole("button", { name: "公開内容を更新" }).click();
  assert.equal(await desktop.getByLabel("ページ名").isDisabled(), true, "controls must lock while the failing save is pending");
  await desktop.getByRole("alert").getByText("一時的な保存エラー").waitFor();
  assert.equal(await desktop.getByLabel("ページ名").isDisabled(), false, "controls must unlock after a failed save");
  assert.equal(await desktop.getByLabel("ページ名").inputValue(), "保存を再試行する", "a failed save must retain the editable draft");
  assert.equal(updateCount, savesBeforeFailure + 1, "the fixture must receive the failed save exactly once");
  await desktop.getByRole("button", { name: "公開内容を更新" }).click();
  await desktop.waitForTimeout(300);
  assert.equal(updateCount, savesBeforeFailure + 2, "the retained draft must be retryable");
  await desktop.getByRole("checkbox", { name: /Worker/ }).check();
  await desktop.getByRole("button", { name: "公開内容を更新" }).click();
  assert.equal(await desktop.getByLabel("ページ名").isDisabled(), true, "form controls must be locked while a save is pending");
  await desktop.getByLabel("プロジェクト", { exact: true }).selectOption("project-b");
  await desktop.getByRole("heading", { name: "公開ステータスページ" }).waitFor();
  await desktop.locator('input[value="Project B"]').waitFor();
  await desktop.waitForTimeout(350);
  assert.equal(await desktop.locator('input[value="Project B"]').count(), 1, "a late Project A update must not replace Project B settings");
  assert.equal(await desktop.getByText("公開中: Project A").count(), 0, "Project A links must not cross the project boundary");
  await desktop.getByLabel("プロジェクト", { exact: true }).selectOption("project-a");
  await desktop.getByLabel("Public API の公開表示名").waitFor();

  await desktop.getByRole("checkbox", { name: /Worker/ }).uncheck();
  const savesBeforeScopeConfirmation = updateCount;
  await desktop.getByRole("button", { name: "公開内容を更新" }).click();
  const scopeConfirmation = desktop.getByRole("dialog", { name: "公開範囲を変更しますか" });
  await scopeConfirmation.getByText("公開対象から外したサービスの障害・復旧履歴が削除されます。").waitFor();
  if (outputDirectory) {
    await mkdir(outputDirectory, { recursive: true });
    await scopeConfirmation.screenshot({ path: resolve(outputDirectory, "status-scope-confirmation.png") });
  }
  assert.equal(await scopeConfirmation.getByRole("button", { name: "キャンセル" }).evaluate((element) => document.activeElement === element), true, "confirmation must start on the safe action");
  await scopeConfirmation.getByRole("button", { name: "キャンセル" }).click();
  assert.equal(updateCount, savesBeforeScopeConfirmation, "cancelling a scope change must not save it");
  assert.equal(await desktop.getByRole("checkbox", { name: /Worker/ }).isChecked(), false, "cancelling keeps the local edit available for review");

  await desktop.getByRole("button", { name: "公開内容を更新" }).click();
  await desktop.getByRole("dialog", { name: "公開範囲を変更しますか" }).getByRole("button", { name: "更新する" }).click();
  await desktop.waitForTimeout(300);
  assert.equal(updateCount, savesBeforeScopeConfirmation + 1, "confirming a scope change must save it once");

  await desktop.getByLabel("ページ名").fill("停止前の未保存編集");
  const savesBeforeStopConfirmation = updateCount;
  await desktop.getByRole("button", { name: "公開を停止" }).click();
  const stopConfirmation = desktop.getByRole("dialog", { name: "公開を停止しますか" });
  await stopConfirmation.getByText("現在の公開URLは失効し、公開中の障害・復旧履歴はすべて削除されます。再公開時には新しいURLが発行されます。").waitFor();
  await stopConfirmation.getByText("未保存の変更は破棄され、現在の公開内容だけを停止します。").waitFor();
  if (outputDirectory) {
    await mkdir(outputDirectory, { recursive: true });
    await stopConfirmation.screenshot({ path: resolve(outputDirectory, "status-stop-confirmation.png") });
  }
  assert.equal(await stopConfirmation.getByRole("button", { name: "キャンセル" }).evaluate((element) => document.activeElement === element), true, "stop confirmation must start on the safe action");
  await stopConfirmation.getByRole("button", { name: "キャンセル" }).click();
  assert.equal(updateCount, savesBeforeStopConfirmation, "cancelling the stop must preserve the public page");
  assert.equal(await desktop.getByLabel("ページ名").inputValue(), "停止前の未保存編集", "cancelling the stop must retain the draft for review");
  assert.equal((await desktop.request.get(`${origin}${publicPath}`)).status(), 200, "a cancelled stop must keep the public page available");
  await desktop.getByRole("button", { name: "公開を停止" }).click();
  await desktop.getByRole("dialog", { name: "公開を停止しますか" }).getByRole("button", { name: "公開を停止", exact: true }).click();
  await desktop.getByText("現在は非公開です。").waitFor();
  const stopped = await desktop.request.get(`${origin}${publicPath}`);
  assert.equal(stopped.status(), 404, "stopped status page must no longer resolve");
  console.log("Knotplane status page UI E2E passed.");
} finally {
  await browser?.close();
  await new Promise((done) => server.close(done));
}
