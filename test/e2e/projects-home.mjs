#!/usr/bin/env node
// Build first: npm run build:web
// KNOTPLANE_E2E=1 KNOTPLANE_E2E_CHROMIUM_EXECUTABLE=/path/to/chrome node test/e2e/projects-home.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

if (process.env.KNOTPLANE_E2E !== "1" || !process.env.KNOTPLANE_E2E_CHROMIUM_EXECUTABLE)
  throw new Error("Set KNOTPLANE_E2E=1 and KNOTPLANE_E2E_CHROMIUM_EXECUTABLE to an installed Chrome/Chromium binary.");
const root = new URL("../..", import.meta.url);
await access(new URL("dist/web/index.html", root));

async function freePort() {
  const server = net.createServer();
  await new Promise((ready, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ready);
  });
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}

const temporaryDirectory = await mkdtemp(resolve(tmpdir(), "knotplane-projects-home-"));
const dataDirectory = resolve(temporaryDirectory, "data");
const port = await freePort();
const sitesPort = await freePort();
const origin = `http://127.0.0.1:${port}`;
let control;
let browser;
let controlErrors = "";
try {
  control = spawn(process.execPath, ["--experimental-transform-types", "src/control/main.ts"], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: temporaryDirectory,
      DATA_DIR: dataDirectory,
      HOST: "127.0.0.1",
      PORT: String(port),
      KNOTPLANE_SITES_PORT: String(sitesPort),
      KNOTPLANE_SITES_URL: `http://127.0.0.1:${sitesPort}`,
      AGENT_SOCKET: resolve(temporaryDirectory, "missing-agent.sock"),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  control.stderr.on("data", (chunk) => { controlErrors += chunk; });
  const deadline = Date.now() + 15_000;
  for (;;) {
    try { if ((await fetch(`${origin}/api/v1/session`)).ok) break; } catch {}
    if (control.exitCode !== null || Date.now() >= deadline) throw new Error(`Control failed to start: ${controlErrors}`);
    await sleep(100);
  }
  const token = (await readFile(resolve(dataDirectory, "setup-token"), "utf8")).trim();
  browser = await chromium.launch({ executablePath: process.env.KNOTPLANE_E2E_CHROMIUM_EXECUTABLE, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const post = (ctx, path, data) => ctx.request.post(`${origin}/api/v1/${path}`, { headers: { origin }, data });
  assert.equal((await post(context, "setup", { token, password: "disposable browser test password" })).status(), 201);
  await page.route(`${origin}/api/v1/state`, (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto(origin);
  await page.getByRole("heading", { name: "プロジェクト", exact: true }).waitFor();
  await page.getByRole("alert").getByText("プロジェクトを読み込めませんでした。").waitFor();
  await page.getByRole("button", { name: "再試行" }).click();
  assert.equal(page.url(), origin + "/");
  await page.getByText("まだプロジェクトがありません").waitFor();

  const create = page.getByRole("button", { name: "新規プロジェクト" });
  await create.click();
  const dialog = page.getByRole("dialog", { name: "プロジェクトを作成" });
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await create.evaluate((el) => document.activeElement === el), true, "closing the dialog restores focus");
  await create.click();
  await dialog.getByLabel("プロジェクト名").fill("Northstar");
  await dialog.getByRole("button", { name: "作成", exact: true }).click();
  const picker = page.getByRole("combobox", { name: "プロジェクト", exact: true });
  await picker.locator("option", { hasText: "Northstar" }).waitFor({ state: "attached" });
  const first = new URL(page.url()).searchParams.get("project");
  assert.ok(first);
  assert.equal(await picker.inputValue(), first, "the real API's new project opens in Canvas");
  const productionResponse = await post(context, "environments", { projectId: first, name: "production" });
  assert.equal(productionResponse.status(), 201);
  const otherResponse = await post(context, "projects", { name: "Yuzu" });
  assert.equal(otherResponse.status(), 201);
  const { id: second } = await otherResponse.json();

  await page.getByRole("link", { name: "Knotplane home" }).filter({ visible: true }).click();
  const grid = page.getByRole("list", { name: "プロジェクト一覧" });
  await grid.getByRole("link", { name: /Northstar.*環境 1/ }).waitFor();
  assert.equal(await grid.getByRole("link").count(), 2);
  const search = page.getByRole("searchbox", { name: "プロジェクトを検索" });
  await search.fill("yUzU");
  assert.equal(await grid.getByRole("link").count(), 1);
  await search.fill("inexistent");
  await page.getByText("検索条件に一致するプロジェクトがありません。").waitFor();
  await search.clear();
  await create.click();
  await dialog.getByLabel("プロジェクト名").fill("Northstar");
  await dialog.getByRole("button", { name: "作成", exact: true }).click();
  await dialog.getByRole("alert").getByText("同じ名前のプロジェクトが既にあります。").waitFor();
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  await grid.getByRole("link", { name: /Yuzu/ }).click();
  await page.waitForURL(`${origin}/canvas?project=${second}`);
  await page.reload();
  await picker.locator(`option[value="${second}"]`).waitFor({ state: "attached" });
  assert.equal(await picker.inputValue(), second, "a saved project link survives reload");
  await picker.selectOption(first);
  await page.waitForURL(`${origin}/canvas?project=${first}`);
  await page.goBack();
  assert.equal(await picker.inputValue(), second, "browser Back restores project selection");

  const invitation = await post(context, "team/invitations", { email:"viewer@example.test", role:"viewer", projectId:second });
  assert.equal(invitation.status(), 201);
  const viewer = await browser.newContext({ viewport: { width: 375, height: 760 } });
  const redeemed = await post(viewer, "team/invitations/redeem", { token:(await invitation.json()).token, password:"another disposable browser password" });
  assert.equal(redeemed.status(), 201);
  const mobile = await viewer.newPage();
  mobile.setDefaultTimeout(8_000);
  mobile.on("pageerror", (error) => pageErrors.push(error.message));
  await mobile.goto(origin);
  await mobile.getByRole("link", { name: /Yuzu/ }).waitFor();
  assert.equal(await mobile.getByRole("link", { name: /Northstar/ }).count(), 0);
  assert.equal(await mobile.getByRole("button", { name: "新規プロジェクト" }).count(), 0);
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "mobile home must not overflow");
  await mobile.goto(`${origin}/canvas?project=${first}`);
  await mobile.getByRole("heading", { name: "プロジェクトを開けません" }).waitFor();
  assert.equal(await mobile.getByRole("combobox", { name: "プロジェクト" }).count(), 0, "a missing or private project must not switch to a different canvas");
  await mobile.getByRole("link", { name: "プロジェクト一覧へ戻る" }).click();
  await mobile.getByRole("button", { name: "ログアウト" }).click();
  await mobile.waitForURL(`${origin}/login`);
  await mobile.goto(origin);
  await mobile.waitForURL(`${origin}/login`);
  assert.deepEqual(pageErrors, []);
  console.log("projects home browser test passed (real Control, owner and viewer, desktop and mobile)");
} finally {
  await browser?.close();
  if (control && control.exitCode === null) {
    const signal = setTimeout(() => control.kill("SIGKILL"), 2_000);
    await new Promise((done) => {
      control.once("exit", done);
      control.kill("SIGTERM");
    });
    clearTimeout(signal);
  }
  await rm(temporaryDirectory, { recursive: true, force: true });
}
