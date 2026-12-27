#!/usr/bin/env node
/**
 * Browser proof for the Service Volume recovery card. This serves compiled
 * local assets and a local fixture only: it never opens a real archive or
 * contacts a Control Plane outside the test process.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import net from "node:net";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_E2E_HELPER_DIR;
const captureDirectory = process.env.KNOTPLANE_UI_CAPTURE_DIR;
if (process.env.KNOTPLANE_E2E !== "1" || process.env.KNOTPLANE_E2E_SERVICE_VOLUME_UI !== "1") {
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_SERVICE_VOLUME_UI=1.");
}
if (!helperDirectory || !isAbsolute(helperDirectory) || !relative(coreDirectory, helperDirectory).startsWith("..")) {
  throw new Error("KNOTPLANE_E2E_HELPER_DIR must be an absolute Playwright helper directory outside this repository.");
}

let chromium;
try {
  ({ chromium } = createRequire(resolve(helperDirectory, "package.json"))("playwright"));
} catch {
  throw new Error("playwright must be installed in KNOTPLANE_E2E_HELPER_DIR only.");
}

const assets = resolve(coreDirectory, "dist", "web");
const requests = [];
let manualAttempts = 0;
const fixtureNow = Date.now();
const sourceService = {
  id: "service-source", environmentId: "environment-source", name: "source-api",
  desired: "stopped", state: "stopped", volumes: [{ name: "uploads", mountPath: "/data" }, { name: "archive", mountPath: "/archive" }],
};
const targetService = {
  id: "service-target", environmentId: "environment-target", name: "restore-api",
  desired: "stopped", state: "stopped", volumes: [{ name: "restored", mountPath: "/data" }],
};
const runningTarget = {
  id: "service-running", environmentId: "environment-target", name: "running-api",
  desired: "running", state: "running", volumes: [{ name: "unsafe", mountPath: "/data" }],
};
const protectedTarget = {
  id: "service-protected-target", environmentId: "environment-protected-target", name: "protected-recovery-api",
  desired: "stopped", state: "stopped", volumes: [{ name: "forbidden", mountPath: "/data" }],
};
const legacyService = {
  id: "service-legacy", environmentId: "environment-source", name: "legacy-api",
  desired: "stopped", state: "stopped", volumes: [],
};
const configuredService = {
  id: "service-configured", environmentId: "environment-source", name: "configured-api",
  desired: "stopped", state: "stopped", volumes: [{ name: "only-volume", mountPath: "/data" }],
};
const state = {
  agentOnline: true,
  projects: [{ id: "project-volume", name: "Volume fixture" }],
  environments: [
    { id: "environment-source", projectId: "project-volume", name: "production", protected: true },
    { id: "environment-target", projectId: "project-volume", name: "restore" },
    { id: "environment-protected-target", projectId: "project-volume", name: "protected-recovery", protected: true },
  ],
  services: [sourceService, targetService, runningTarget, protectedTarget, legacyService, configuredService],
  resources: [], changes: [], activityEvents: [], backups: [], audit: [], groups: [], variables: [], mailDomains: [], extensions: [], platform: {}, gitConnections: [],
};
const completedBackup = {
  id: "backup-completed", kind: "backup", status: "succeeded", projectId: "project-volume",
  environmentId: "environment-source", serviceId: "service-source", volumeName: "uploads",
  backupId: null, targetServiceId: null, targetVolumeName: null, bytes: 2048, checksum: "checksum-metadata", error: null, createdAt: fixtureNow - 120_000, completedAt: fixtureNow - 60_000,
};
const legacyBackup = { ...completedBackup, id: "backup-legacy", serviceId: legacyService.id };
const policy = {
  id: "policy-volume", serviceId: "service-source", volumeName: "uploads", environmentId: "environment-source",
  intervalMinutes: 60, retainCount: 3, nextAttemptAt: fixtureNow + 3_600_000, lastSkipReason: "service_running", lastRunAt: fixtureNow - 60_000, createdAt: fixtureNow - 120_000, updatedAt: fixtureNow - 60_000,
};
const configuredPolicy = { ...policy, id: "policy-configured", serviceId: configuredService.id, volumeName: "only-volume" };
const pitrBaseline = {
  id: "baseline-fixture", projectId: "project-volume", environmentId: "environment-source",
  resourceId: "resource-postgres", status: "succeeded", createdAt: fixtureNow - 300_000,
  completedAt: fixtureNow - 240_000, error: null,
};
const pitrRestore = {
  id: "restore-fixture", baselineId: pitrBaseline.id, projectId: "project-volume",
  sourceEnvironmentId: "environment-source", sourceResourceId: "resource-postgres",
  targetEnvironmentId: "environment-target", targetResourceId: "resource-restored",
  targetEnvironmentName: "restore", targetTime: fixtureNow - 180_000,
  status: "completed", createdAt: fixtureNow - 170_000, completedAt: fixtureNow - 120_000,
  error: null,
};

const json = (response, value, status = 200) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
};
const contentType = (path) => ({
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml",
})[extname(path)] || "application/octet-stream";
const body = (request) => new Promise((done, reject) => {
  let raw = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => (raw += chunk));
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
    server.close((error) => (error ? reject(error) : done(address.port)));
  });
});
async function capture(page, name) {
  if (!captureDirectory) return;
  if (!isAbsolute(captureDirectory)) throw new Error("KNOTPLANE_UI_CAPTURE_DIR must be absolute when provided.");
  await mkdir(captureDirectory, { recursive: true });
  await page.screenshot({ path: resolve(captureDirectory, name), fullPage: true });
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", "http://127.0.0.1");
  if (url.pathname === "/api/v1/session") return json(response, { initialized: true, authenticated: true });
  if (url.pathname === "/api/v1/state") return json(response, state);
  if (url.pathname === "/api/v1/platform/groups/list") return json(response, { groups: [] });
  if (url.pathname === "/api/v1/platform/policies/list") return json(response, { policies: [] });
  if (url.pathname === "/api/v1/platform/pitr/list") {
    return json(response, { baselines: [pitrBaseline], restores: [pitrRestore] });
  }
  if (url.pathname === "/api/v1/service-volume-backups" && request.method === "GET") {
    const serviceId = url.searchParams.get("serviceId");
    if (serviceId === sourceService.id) return json(response, { items: [completedBackup], policies: [policy] });
    if (serviceId === legacyService.id) return json(response, { items: [legacyBackup], policies: [] });
    if (serviceId === configuredService.id) return json(response, { items: [], policies: [configuredPolicy] });
    return json(response, { items: [], policies: [] });
  }
  if (url.pathname === "/api/v1/service-volume-backups" && request.method === "POST") {
    const input = await body(request);
    requests.push({ kind: "backup", input });
    manualAttempts += 1;
    if (manualAttempts === 1) return json(response, { error: "一時的な失敗" }, 503);
    return json(response, { ...completedBackup, id: "backup-queued", status: "queued", completedAt: null }, 202);
  }
  if (url.pathname === "/api/v1/service-volume-backups/policies" && request.method === "POST") {
    const input = await body(request);
    requests.push({ kind: "policy", input });
    return json(response, policy);
  }
  if (url.pathname === "/api/v1/service-volume-backups/backup-completed/restore" && request.method === "POST") {
    const input = await body(request);
    requests.push({ kind: "restore", input });
    return json(response, { ...completedBackup, id: "restore-queued", kind: "restore", status: "queued", targetServiceId: input.targetServiceId, targetVolumeName: input.targetVolumeName }, 202);
  }
  if (url.pathname === "/api/v1/service-volume-backups/backup-legacy/restore" && request.method === "POST") {
    const input = await body(request);
    requests.push({ kind: "legacy-restore", input });
    return json(response, { ...legacyBackup, id: "restore-legacy", kind: "restore", status: "queued", targetServiceId: input.targetServiceId, targetVolumeName: input.targetVolumeName }, 202);
  }
  if (url.pathname === "/api/v1/service-volume-backups/backup-completed/verify" && request.method === "POST") {
    requests.push({ kind: "verify" });
    return json(response, { verified: true, bytes: 2048, checksum: "fixture-checksum-for-ui-proof" });
  }
  if (url.pathname === "/api/v1/service-volume-backups/backup-legacy/verify" && request.method === "POST") {
    requests.push({ kind: "legacy-verify" });
    return json(response, { verified: true, bytes: 2048, checksum: "legacy-checksum-for-ui-proof" });
  }
  if (url.pathname === "/api/v1/service-volume-backups/backup-completed" && request.method === "DELETE") {
    requests.push({ kind: "delete" });
    return json(response, { deleted: true });
  }
  const name = url.pathname === "/" || url.pathname.startsWith("/platform/") ? "index.html" : url.pathname.slice(1);
  const target = resolve(assets, name);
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
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/platform/recovery`, { waitUntil: "networkidle" });
  const pitrCard = page.locator(".platform-card", { hasText: "PITR" });
  await pitrCard.waitFor({ state: "visible" });
  await pitrCard.getByText(pitrBaseline.id, { exact: true }).waitFor({ state: "visible" });
  await pitrCard.getByText("succeeded", { exact: true }).waitFor({ state: "visible" });
  await pitrCard.getByText(pitrRestore.id, { exact: true }).waitFor({ state: "visible" });
  await pitrCard.getByText("completed", { exact: true }).waitFor({ state: "visible" });
  const card = page.locator(".platform-card", { hasText: "Service Volume" });
  await card.waitFor({ state: "visible" });
  await card.getByText("前回スキップ: サービスが稼働中のためスキップ").waitFor({ state: "visible" });
  await card.scrollIntoViewIfNeeded();
  await capture(page, "service-volume-backups-desktop.png");

  const manual = card.getByRole("button", { name: "uploads を手動バックアップ" });
  await manual.click();
  await card.locator('[role="alert"]', { hasText: "一時的な失敗" }).waitFor({ state: "visible" });
  await manual.click();
  await page.waitForTimeout(40);
  assert.equal(requests.filter((item) => item.kind === "backup").length, 2, "a failed backup must remain retryable, without automatic duplicate requests");
  assert.deepEqual(requests.find((item) => item.kind === "backup").input, { serviceId: sourceService.id, volumeName: "uploads" });

  assert.equal(await card.locator('input[name="intervalMinutes"]').getAttribute("min"), "5");
  assert.equal(await card.locator('input[name="intervalMinutes"]').getAttribute("max"), "525600");
  assert.equal(await card.locator('input[name="retainCount"]').getAttribute("min"), "1");
  assert.equal(await card.locator('input[name="retainCount"]').getAttribute("max"), "1000");
  await card.locator('input[name="intervalMinutes"]').fill("4");
  await card.locator('input[name="retainCount"]').fill("0");
  assert.equal(await card.locator('input[name="intervalMinutes"]').evaluate((input) => input.checkValidity()), false);
  assert.equal(await card.locator('input[name="retainCount"]').evaluate((input) => input.checkValidity()), false);
  assert.equal(requests.filter((item) => item.kind === "policy").length, 0, "out-of-range policy values must not reach the API");
  await card.locator('input[name="intervalMinutes"]').fill("5");
  await card.locator('input[name="retainCount"]').fill("1000");
  await card.getByRole("button", { name: "定期設定を保存" }).click();
  await page.waitForTimeout(40);
  assert.deepEqual(requests.find((item) => item.kind === "policy").input, { serviceId: sourceService.id, volumeName: "archive", intervalMinutes: 5, retainCount: 1000 });

  const targetSelect = card.locator("label", { hasText: "復元先サービス" }).locator("select");
  assert.equal(await targetSelect.locator('option[value="service-source"]').count(), 0, "the source environment must never be offered as a restore target");
  assert.equal(await targetSelect.locator('option[value="service-running"]').count(), 0, "a running service must never be offered as a restore target");
  assert.equal(await targetSelect.locator('option[value="service-protected-target"]').count(), 0, "a protected service must never be offered as a restore target");
  await card.getByRole("button", { name: "整合性を検証" }).click();
  await card.getByText("検証済み", { exact: false }).waitFor({ state: "visible" });
  assert.equal(requests.filter((item) => item.kind === "verify").length, 1, "verification must inspect the selected backup once without restore input");
  await targetSelect.selectOption("service-target");
  await card.locator(".platform-volume-confirm input").check();
  await card.getByRole("button", { name: "復元をキューに追加" }).click();
  await page.waitForTimeout(40);
  assert.deepEqual(requests.find((item) => item.kind === "restore").input, { targetServiceId: targetService.id, targetVolumeName: "restored" });

  await card.getByRole("button", { name: "削除" }).click();
  assert.equal(requests.filter((item) => item.kind === "delete").length, 0, "backup deletion must wait for a second explicit confirmation");
  await card.getByRole("button", { name: "確定して削除" }).click();
  await page.waitForTimeout(40);
  assert.equal(requests.filter((item) => item.kind === "delete").length, 1);

  await card.locator("label").filter({ hasText: /^サービス/ }).locator("select").selectOption(legacyService.id);
  await card.getByText("現在のVolume宣言はありません", { exact: false }).waitFor({ state: "visible" });
  assert.equal(await card.getByText(/^すべてのVolumeに定期設定があります/).count(), 0, "a service with no declared Volume must not be described as fully configured");
  await card.getByRole("button", { name: "整合性を検証" }).click();
  await card.getByText("検証済み", { exact: false }).waitFor({ state: "visible" });
  assert.equal(requests.filter((item) => item.kind === "legacy-verify").length, 1, "a historical backup must remain verifiable after its Volume declaration is removed");
  await card.locator("label", { hasText: "復元先サービス" }).locator("select").selectOption(targetService.id);
  await card.locator(".platform-volume-confirm input").check();
  await card.getByRole("button", { name: "復元をキューに追加" }).click();
  await page.waitForTimeout(40);
  assert.deepEqual(requests.find((item) => item.kind === "legacy-restore").input, { targetServiceId: targetService.id, targetVolumeName: "restored" });

  await card.locator("label").filter({ hasText: /^サービス/ }).locator("select").selectOption(configuredService.id);
  await card.getByText(/^すべてのVolumeに定期設定があります/).waitFor({ state: "visible" });
  assert.equal(await card.getByRole("button", { name: "定期設定を保存" }).count(), 0, "a fully configured service must not offer a duplicate policy form");

  await page.setViewportSize({ width: 390, height: 844 });
  await card.scrollIntoViewIfNeeded();
  await capture(page, "service-volume-backups-mobile.png");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "the recovery card must not create mobile horizontal overflow");
  console.log("Knotplane Service Volume backup UI browser check passed.");
} finally {
  await browser?.close();
  await new Promise((done) => server.close(done));
}
