#!/usr/bin/env node
/**
 * Opt-in browser proof for the Runtime and Team drawers. It starts a fresh
 * loopback Control process backed by a temporary data directory. Docker,
 * Agent sockets, existing Control data, and network accounts are never used.
 *
 * KNOTPLANE_E2E=1 KNOTPLANE_E2E_HELPER_DIR=/absolute/playwright-helper \
 *   node test/e2e/platform-runtime-ui.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { submitPasskeySetup } from "./project-home-flow.mjs";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_E2E_HELPER_DIR;
const captureDirectory = process.env.KNOTPLANE_UI_CAPTURE_DIR;
if (process.env.KNOTPLANE_E2E !== "1") {
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
}
if (
  !helperDirectory || !isAbsolute(helperDirectory) ||
  !relative(coreDirectory, helperDirectory).startsWith("..")
) {
  throw new Error(
    "KNOTPLANE_E2E_HELPER_DIR must be an absolute Playwright helper directory outside this repository.",
  );
}

let chromium;
try {
  ({ chromium } = createRequire(resolve(helperDirectory, "package.json"))(
    "playwright",
  ));
} catch {
  throw new Error(
    "playwright must be installed in KNOTPLANE_E2E_HELPER_DIR only.",
  );
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) =>
        error ? reject(error) : resolvePort(address?.port)
      );
    });
  });
}

async function waitFor(label, task) {
  const deadline = Date.now() + 10_000;
  let failure = "not ready";
  while (Date.now() < deadline) {
    try {
      return await task();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`${label}: ${failure}`);
}

async function capture(page, name) {
  if (!captureDirectory) return;
  if (!isAbsolute(captureDirectory)) {
    throw new Error("KNOTPLANE_UI_CAPTURE_DIR must be absolute when provided.");
  }
  await mkdir(captureDirectory, { recursive: true });
  await page.screenshot({
    path: resolve(captureDirectory, name),
    fullPage: true,
  });
}

function cookieValue(response) {
  const match = response.headers.get("set-cookie")?.match(
    /(?:^|,\\s*)kp_session=([^;]+)/,
  );
  assert.ok(match?.[1], "owner authentication must return a session cookie");
  return match[1];
}

async function json(origin, path, options = {}) {
  const response = await fetch(
    new URL(`/api/v1/${path.replace(/^\/+/, "")}`, origin),
    {
      method: options.method ?? "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        origin,
        ...(options.cookie ? { cookie: `kp_session=${options.cookie}` } : {}),
      },
      body: options.body === undefined
        ? undefined
        : JSON.stringify(options.body),
    },
  );
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      `${path} returned ${response.status}: ${body?.error ?? "unknown error"}`,
    );
  }
  return { body, response };
}

async function approvedPlatform(origin, session, path, body) {
  const planned = await json(origin, path, { cookie: session, body });
  assert.equal(
    planned.response.status,
    202,
    `${path} must request approval in a protected environment`,
  );
  assert.equal(planned.body.approvalRequired, true);
  return await json(origin, path, {
    cookie: session,
    body: {
      ...body,
      approval: {
        id: planned.body.approval.id,
        specHash: planned.body.approval.specHash,
      },
    },
  });
}

const dataDirectory = await mkdtemp(
  resolve(tmpdir(), "knotplane-platform-ui-"),
);
const port = await freePort();
const sitesPort = await freePort();
const origin = `http://localhost:${port}`;
const control = spawn(process.execPath, ["src/control/main.ts"], {
  cwd: coreDirectory,
  env: {
    ...process.env,
    DATA_DIR: dataDirectory,
    HOST: "127.0.0.1",
    PORT: String(port),
    KNOTPLANE_WEBAUTHN_ORIGIN: origin,
    KNOTPLANE_WEBAUTHN_RP_ID: "localhost",
    KNOTPLANE_SITES_PORT: String(sitesPort),
    KNOTPLANE_SITES_URL: `http://sites.localhost:${sitesPort}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let browser;
try {
  await waitFor("Control did not start", async () => {
    const response = await fetch(new URL("/api/v1/session", origin));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  });
  const token = (await readFile(resolve(dataDirectory, "setup-token"), "utf8"))
    .trim();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  await page.goto(`${origin}/setup`, { waitUntil: "networkidle" });
  await submitPasskeySetup(page, token);
  const sessionCookie = (await context.cookies(origin)).find((cookie) => cookie.name === "kp_session");
  assert.ok(sessionCookie, "passkey setup must create an owner session");
  const session = sessionCookie.value;
  const project = (await json(origin, "projects", {
    cookie: session,
    body: { name: "Runtime UI" },
  })).body;
  const environment = (await json(origin, "environments", {
    cookie: session,
    body: { projectId: project.id, name: "development" },
  })).body;
  const group = (await json(origin, "platform/groups/create", {
    cookie: session,
    body: { environmentId: environment.id, name: "browser-check" },
  })).body;
  const documentStore = (await json(origin, "platform/documents/create", {
    cookie: session,
    body: {
      environmentId: environment.id,
      groupId: group.id,
      name: "browser-events-output",
    },
  })).body;
  await json(origin, "services", {
    cookie: session,
    body: {
      environmentId: environment.id,
      name: "browser-job",
      image: "busybox:1.36",
      kind: "job",
      command: ["echo", "done"],
    },
  });
  await json(origin, "services", {
    cookie: session,
    body: {
      environmentId: environment.id,
      name: "browser-web",
      image: "busybox:1.36",
      kind: "web",
      port: 3000,
      domains: [],
    },
  });

  await page.goto(`${origin}/platform/runtime`, { waitUntil: "networkidle" });
  await page.locator("#platform-drawer").waitFor({ state: "visible" });
  await page.locator(".platform-group select").selectOption(group.id);
  await page.locator(".platform-card", { hasText: "使用量" }).waitFor({
    state: "visible",
  });
  await page.locator(".platform-metering-note").waitFor({ state: "visible" });
  assert.match(
    await page.locator(".platform-metering-note").innerText(),
    /CPU:/,
  );

  const sessionCard = page.locator(".platform-card", { hasText: "Session" });
  await sessionCard.locator('input[name="name"]').fill("browser-session");
  await sessionCard.getByRole("button", { name: "Sessionを作成" }).click();
  await sessionCard.getByText("browser-session", { exact: true }).waitFor({
    state: "visible",
  });
  assert.match(
    await page.locator(".platform-card", { hasText: "使用量" }).innerText(),
    /保存/,
  );

  await page.goto(`${origin}/platform/data`, { waitUntil: "networkidle" });
  await page.locator(".platform-group select").selectOption(group.id);
  const objectStorageCard = page.locator(".platform-card", {
    hasText: "S3 Object Storage",
  });
  const createStore = objectStorageCard.locator("form").last();
  await createStore.locator('input[name="name"]').fill("browser-assets");
  await createStore.getByRole("button", { name: "Storeを作成" }).click();
  await objectStorageCard.getByText("browser-assets", { exact: true }).waitFor({
    state: "visible",
  });
  const uploadForm = objectStorageCard.locator("form").first();
  await uploadForm.locator('input[name="key"]').fill("notes/browser.txt");
  await uploadForm.locator('input[name="file"]').setInputFiles({
    name: "browser.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("browser upload"),
  });
  await uploadForm.getByRole("button", { name: "アップロード" }).click();
  await uploadForm.locator('input[name="file"]').waitFor({ state: "visible" });
  await capture(page, "s3-desktop.png");

  await page.goto(`${origin}/platform/events`, { waitUntil: "networkidle" });
  await page.locator(".platform-group select").selectOption(group.id);
  const streamsCard = page.locator('[data-platform-card="イベントストリーム"]');
  const streamForm = streamsCard.locator("form").first();
  await streamForm.locator('input[name="name"]').fill("browser-events");
  await streamForm.getByRole("button", { name: "ストリームを作成" }).click();
  await streamsCard.getByText("browser-events", { exact: false }).waitFor({
    state: "visible",
  });
  assert.equal(
    await streamsCard.locator("output").filter({ hasText: /.+/ }).count(),
    0,
  );
  assert.doesNotMatch(
    await page.locator("body").innerText(),
    /Cannot read properties of null/,
  );

  const streamList = (await json(origin, "platform/streams/list", {
    cookie: session,
    body: { environmentId: environment.id, groupId: group.id },
  })).body.streams;
  const stream = streamList.find((item) => item.name === "browser-events");
  assert.ok(
    stream,
    "the Stream form should create browser-events without a React form error",
  );
  await json(origin, "platform/streams/publish", {
    cookie: session,
    body: {
      environmentId: environment.id,
      groupId: group.id,
      streamId: stream.id,
      sourceId: "browser",
      body: { kind: "browser-check" },
    },
  });
  const pipeline = (await json(origin, "platform/pipelines/create", {
    cookie: session,
    body: {
      environmentId: environment.id,
      groupId: group.id,
      name: "browser-pipeline",
      streamId: stream.id,
      transform: { select: [] },
      sink: { domain: "documents", resourceId: documentStore.id },
    },
  })).body;
  await json(origin, "platform/pipelines/run", {
    cookie: session,
    body: {
      environmentId: environment.id,
      groupId: group.id,
      pipelineId: pipeline.id,
      limit: 100,
    },
  });
  await page.goto(`${origin}/platform/events`, { waitUntil: "networkidle" });
  await page.locator(".platform-group select").selectOption(group.id);
  const analyticsCard = page.locator('[data-platform-card="分析"]');
  await analyticsCard.getByRole("button", { name: "集計を表示" }).click();
  await analyticsCard.locator(".extension-bars span").first().waitFor({
    state: "visible",
  });
  await capture(page, "events-desktop.png");

  await page.goto(`${origin}/platform/routes`, { waitUntil: "networkidle" });
  await page.locator(".platform-group select").selectOption(group.id);
  await page.locator('[data-platform-card="ルートポリシー"]').waitFor({
    state: "visible",
  });
  await capture(page, "routes-desktop.png");

  await page.goto(`${origin}/platform/config`, { waitUntil: "networkidle" });
  await page.locator(".platform-group select").selectOption(group.id);
  await page.locator('[data-platform-card="設定サービス"]').waitFor({
    state: "visible",
  });
  await capture(page, "config-desktop.png");

  await page.goto(`${origin}/platform/media`, { waitUntil: "networkidle" });
  await page.locator(".platform-group select").selectOption(group.id);
  await page.locator(".platform-card", { hasText: "画像変換" }).waitFor({
    state: "visible",
  });
  await capture(page, "media-desktop.png");

  await page.goto(`${origin}/platform/ai`, { waitUntil: "networkidle" });
  await page.locator(".platform-group select").selectOption(group.id);
  const gatewayCard = page.locator('[data-platform-card="AIゲートウェイ"]');
  const providerForm = gatewayCard.locator("form");
  await providerForm.locator('input[name="name"]').fill("browser-ai");
  await providerForm.locator('input[name="credential"]').fill(
    "not-a-real-provider-key",
  );
  await providerForm.getByRole("button", { name: "プロバイダーを登録" })
    .click();
  await gatewayCard.getByText("browser-ai", { exact: true }).waitFor({
    state: "visible",
  });
  const vectorsCard = page.locator('[data-platform-card="ベクトル検索"]');
  const vectorIndexForm = vectorsCard.locator("form").first();
  await vectorIndexForm.locator('input[name="name"]').fill("browser-vectors");
  await vectorIndexForm.getByRole("button", { name: "インデックスを作成" })
    .click();
  await vectorsCard.locator(".extension-row", { hasText: "browser-vectors" })
    .waitFor({ state: "visible" });
  await capture(page, "ai-desktop.png");

  await page.goto(`${origin}/canvas`, { waitUntil: "networkidle" });
  const webNode = page.locator(".kp-node", { hasText: "browser-web" }).first();
  await webNode.click();
  await page.locator("#inspector").waitFor({ state: "visible" });
  await page.locator('[data-inspector-tab="console"]').click();
  await page.locator(".service-console-form").getByRole("button", {
    name: "実行",
  }).click();
  await page.locator(".service-console-error").waitFor({ state: "visible" });
  assert.match(
    await page.locator(".service-console-error").innerText(),
    /Console/,
  );
  await capture(page, "console-desktop.png");
  await page.locator("#close-inspector").click();
  const jobNode = page.locator(".kp-node", { hasText: "browser-job" }).first();
  await jobNode.click();
  await page.locator("#inspector").waitFor({ state: "visible" });
  assert.match(await page.locator("#inspector").innerText(), /job/);
  await page.locator("#edit-service").click();
  await page.locator('#service-form textarea[name="command"]').waitFor({
    state: "visible",
  });
  await capture(page, "job-editor-desktop.png");
  await page.locator("#modal-close").click();

  await page.goto(`${origin}/platform/team`, { waitUntil: "networkidle" });
  const invitationCard = page.locator(".platform-card", { hasText: "招待" });
  const invitationForm = invitationCard.locator("form");
  await capture(page, "team-desktop.png");
  await invitationForm.locator('input[name="email"]').fill(
    "developer@example.test",
  );
  await invitationForm.locator('select[name="role"]').selectOption("developer");
  await invitationForm.locator('select[name="projectId"]').selectOption(
    project.id,
  );
  await invitationForm.getByRole("button", { name: "招待を発行" }).click();
  await page.locator("#platform-modal").waitFor({ state: "visible" });
  const invitationToken = await page.locator(".platform-token").inputValue();
  assert.match(invitationToken, /^kp_inv_[A-Za-z0-9_-]{32,}$/);
  await page.getByRole("button", { name: "コピー済み" }).click();
  await page.locator("#platform-modal").waitFor({ state: "hidden" });

  const memberPassword = `member-${randomBytes(24).toString("base64url")}`;
  const redeemed = await json(origin, "team/invitations/redeem", {
    body: {
      token: invitationToken,
      password: memberPassword,
      displayName: "Browser developer",
    },
  });
  cookieValue(redeemed.response);
  const login = await json(origin, "team/login", {
    body: { email: "developer@example.test", password: memberPassword },
  });
  const memberCookie = cookieValue(login.response);
  const state = await json(origin, "state", {
    method: "GET",
    cookie: memberCookie,
  });
  assert.deepEqual(state.body.projects.map((item) => item.id), [project.id]);
  assert.deepEqual(state.body.environments.map((item) => item.id), [
    environment.id,
  ]);
  const teamAccess = await fetch(new URL("/api/v1/team", origin), {
    headers: { cookie: `kp_session=${memberCookie}` },
  });
  assert.equal(
    teamAccess.status,
    403,
    "a scoped developer must not administer the team",
  );
  const observabilityAccess = await fetch(
    new URL("/api/v1/observability/metrics", origin),
    {
      headers: { cookie: `kp_session=${memberCookie}` },
    },
  );
  assert.equal(
    observabilityAccess.status,
    403,
    "a scoped developer must not read owner observability",
  );

  const memberContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  await memberContext.addCookies([{
    name: "kp_session",
    value: memberCookie,
    url: origin,
  }]);
  const memberPage = await memberContext.newPage();
  await memberPage.goto(`${origin}/canvas`, { waitUntil: "networkidle" });
  const projectPicker = memberPage.locator('select[aria-label="プロジェクト"]');
  await projectPicker.waitFor({ state: "visible" });
  assert.equal(
    await projectPicker.inputValue(),
    project.id,
    "the member sees only their scoped project",
  );
  await memberPage.locator(".kp-node", { hasText: "browser-job" }).waitFor({
    state: "visible",
  });
  await capture(memberPage, "canvas-mobile.png");
  await memberContext.close();

  await page.reload({ waitUntil: "networkidle" });
  await page.getByText("Browser developer", { exact: true }).waitFor({
    state: "visible",
  });
  await page.goto(`${origin}/platform/observability`, {
    waitUntil: "networkidle",
  });
  await page.locator(".platform-card", { hasText: "Controlのメトリクス" })
    .waitFor({ state: "visible" });
  await page.getByText("監査イベント", { exact: true }).first().waitFor({
    state: "visible",
  });
  await capture(page, "observability-desktop.png");
  await context.close();
  console.log("Platform Runtime and Team UI browser check passed.");
} finally {
  await browser?.close().catch(() => {});
  control.kill("SIGTERM");
  await new Promise((done) => control.once("exit", done));
  await rm(dataDirectory, { recursive: true, force: true });
}
